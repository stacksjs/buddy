import type { AiClient, AiCompletionRequest } from '../src/ai/types'
import type { ReviewThread } from '../src/git/provider'
import type { ReviewFinding } from '../src/review/findings'
import type { BuddyConfig } from '../src/types'
import { beforeEach, describe, expect, it } from 'bun:test'
import { createHandlers } from '../src/commands'
import { parseUnifiedDiff } from '../src/review/diff'
import { shouldFail } from '../src/review/local'
import { emptyReviewState, parseFindingMarker, serializeReviewState } from '../src/review/marker'
import { reviewPullRequest } from '../src/review/run'
import { loadReviewState, trackFinding, unreportedFindings } from '../src/review/tracking'
import { Logger } from '../src/utils/logger'
import { InMemoryProvider } from './git/in-memory-provider'

const config: BuddyConfig = { analysis: { enabled: false } }

/** A new file with these lines, as a diff. */
function added(path: string, ...lines: string[]): string {
  return `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map(line => `+${line}\n`).join('')}`
}

/** A pull request whose commit and diff the test moves along. */
class ReviewedProvider extends InMemoryProvider {
  headSha = 'aaaaaaa'
  diff = added('src/a.ts', 'const query = input') + added('src/b.ts', 'export const b = 1')
  threads: ReviewThread[] = []
  maintainers = new Set(['maria'])

  constructor() {
    super({ reviewThreads: true, permissionLookup: true })
  }

  async getPullRequestHeadSha(): Promise<string> {
    return this.headSha
  }

  async getPullRequestDiff(): Promise<string> {
    return this.diff
  }

  async listReviewThreads(): Promise<ReviewThread[]> {
    return this.threads
  }

  async hasWriteAccess(login: string): Promise<boolean> {
    return this.maintainers.has(login)
  }

  push(sha: string, diff: string): void {
    this.headSha = sha
    this.diff = diff
  }

  /** Resolve the thread of the first finding posted, as `login`. */
  resolveFirstThread(login: string): void {
    const body = this.reviews[0]!.review.comments![0]!.body
    this.threads = [{ id: 'T1', isResolved: true, authorLogins: ['github-actions'], body, resolvedBy: login }]
  }
}

const INJECTION = {
  path: 'src/a.ts',
  line: 1,
  severity: 'critical',
  category: 'security',
  message: 'Input reaches the query unescaped.',
}

/** A model that answers from a script and records what it was asked. */
function scripted(...answers: Array<Record<string, unknown>>): AiClient & { prompts: string[] } {
  const prompts: string[] = []
  return {
    prompts,
    complete: async (request: AiCompletionRequest) => {
      prompts.push(request.messages.map(message => message.content).join('\n'))
      const answer = answers[prompts.length - 1]
      if (!answer)
        throw new Error('the model was not expected to be asked again')
      return { json: { summary: 's', effort: 1, walkthrough: [], findings: [], ...answer } }
    },
  } as unknown as AiClient & { prompts: string[] }
}

let provider: ReviewedProvider
let prNumber: number

const review = (ai: AiClient | null, options: { full?: boolean, summaryOnly?: boolean, skipIfReviewed?: boolean } = {}) =>
  reviewPullRequest({ config, provider, prNumber, ai, logger: Logger.silent(), ...options })

beforeEach(async () => {
  provider = new ReviewedProvider()
  prNumber = (await provider.createPullRequest({ title: 't', body: 'b', head: 'feature', base: 'main' })).number
})

describe('findings that are still open', () => {
  it('success case - keep failing when the same commit is reviewed again', async () => {
    const first = await review(scripted({ findings: [INJECTION] }), { skipIfReviewed: true })
    const again = await review(scripted(), { skipIfReviewed: true })

    expect(shouldFail(first.openFindings, 'critical')).toBe(true)
    expect(again.status).toBe('Already reviewed at this commit.')
    expect(shouldFail(again.openFindings, 'critical')).toBe(true)
  })

  it('success case - keep failing after a push that does not touch them', async () => {
    await review(scripted({ findings: [INJECTION] }))
    provider.push('bbbbbbb', added('src/a.ts', 'const query = input') + added('src/b.ts', 'export const b = 2'))

    const ai = scripted({})
    const next = await review(ai)

    expect(ai.prompts[0]).toContain('export const b = 2')
    expect(ai.prompts[0]).not.toContain('const query = input')
    expect(next.result?.findings).toEqual([])
    expect(next.openFindings.map(finding => finding.severity)).toEqual(['critical'])
    expect(provider.reviews.at(-1)?.review.body).toContain('Still open from earlier reviews:** 1')
  })

  it('success case - close once the model confirms the fix', async () => {
    const first = await review(scripted({ findings: [INJECTION] }))
    const id = first.openFindings[0]!.id
    provider.push('bbbbbbb', added('src/a.ts', 'const query = escape(input)') + added('src/b.ts', 'export const b = 1'))

    const ai = scripted({ resolved: [id, 'made-up'] })
    const next = await review(ai)

    expect(ai.prompts[0]).toContain(`[${id}] src/a.ts (security)`)
    expect(next.openFindings).toEqual([])
  })

  it('success case - close when their file leaves the pull request', async () => {
    await review(scripted({ findings: [INJECTION] }))
    provider.push('bbbbbbb', added('src/b.ts', 'export const b = 2'))

    expect((await review(scripted({}))).openFindings).toEqual([])
  })

  it('success case - are not posted twice when reworded', async () => {
    await review(scripted({ findings: [INJECTION] }))
    provider.push('bbbbbbb', added('src/a.ts', 'const query = input', 'run(query)'))

    const next = await review(scripted({ findings: [{ ...INJECTION, message: 'Unescaped input is used in SQL.' }] }))

    expect(next.result?.findings).toEqual([])
    expect(next.openFindings).toHaveLength(1)
  })
})

describe('several findings in one place', () => {
  const OTHER = { ...INJECTION, message: 'The input may be null here.' }

  it('success case - are all posted', async () => {
    const first = await review(scripted({ findings: [OTHER, INJECTION] }))

    expect(first.result?.findings.map(finding => finding.message)).toEqual([OTHER.message, INJECTION.message])
    expect(first.openFindings).toHaveLength(2)
  })

  it('success case - a new one is posted beside one already reported', async () => {
    await review(scripted({ findings: [OTHER] }))
    provider.push('bbbbbbb', added('src/a.ts', 'const query = input', 'run(query)'))

    const next = await review(scripted({ findings: [OTHER, INJECTION] }))

    expect(next.result?.findings.map(finding => finding.message)).toEqual([INJECTION.message])
  })

  it('edge case - an exact repeat is posted once', async () => {
    const first = await review(scripted({ findings: [INJECTION, INJECTION] }))
    expect(first.result?.findings).toHaveLength(1)
  })

  it('success case - a tool is taken at its word', () => {
    const files = new Map(parseUnifiedDiff(provider.diff).files.map(file => [file.path, file]))
    const lint = (message: string) => ({ ...INJECTION, category: 'lint', tool: 'oxlint', message }) as ReviewFinding
    const known = [trackFinding(lint('no-var'), files)]

    expect(unreportedFindings([lint('no-var'), lint('eqeqeq')], known, files).map(finding => finding.message)).toEqual(['eqeqeq'])
  })
})

describe('when the model cannot be reached', () => {
  const down = (): AiClient => ({ complete: async () => { throw new Error('529 overloaded') } }) as unknown as AiClient
  const secret = `const key = '${['AKIA', 'Q7RTZ2MXV9KBW4HD'].join('')}'`
  const reviewSecret = (ai: AiClient, options = {}) => reviewPullRequest({
    config: { analysis: { enabled: true } },
    provider,
    prNumber,
    ai,
    logger: Logger.silent(),
    ...options,
  })

  it('success case - posts what the analyzers found, and reviews the commit next time', async () => {
    provider.push('aaaaaaa', added('src/key.ts', secret))
    await provider.commitChanges('aaaaaaa', 'x', [{ path: 'src/key.ts', content: `${secret}\n`, type: 'update' }])

    const first = await reviewSecret(down(), { skipIfReviewed: true })
    expect(first.openFindings).toHaveLength(1)
    expect(provider.reviews.at(-1)?.review.body).toContain('The AI review could not run')

    const ai = scripted({})
    const next = await reviewSecret(ai, { skipIfReviewed: true })
    expect(ai.prompts).toHaveLength(1)
    expect(next.openFindings).toHaveLength(1)
  })

  it('edge case - posts nothing when there is nothing to say', async () => {
    const outcome = await review(down())
    expect(outcome.status).toContain('The AI review could not run')
    expect(provider.reviews).toEqual([])
  })

  it('failure case - a summary has nothing to fall back on', async () => {
    await expect(review(down(), { summaryOnly: true })).rejects.toThrow('529')
  })
})

describe('without an AI provider', () => {
  const SECRET = `const key = '${['AKIA', 'Q7RTZ2MXV9KBW4HD'].join('')}'`
  const analyze = () => reviewPullRequest({
    config: { analysis: { enabled: true } },
    provider,
    prNumber,
    ai: null,
    logger: Logger.silent(),
  })
  const push = async (sha: string, content: string): Promise<void> => {
    provider.push(sha, added('src/key.ts', content))
    await provider.commitChanges(sha, 'x', [{ path: 'src/key.ts', content: `${content}\n`, type: 'update' }])
  }

  it('success case - records that a finding is gone, so its return is posted', async () => {
    await push('aaaaaaa', SECRET)
    expect((await analyze()).openFindings).toHaveLength(1)

    await push('bbbbbbb', 'const key = read()')
    expect((await analyze()).openFindings).toEqual([])
    expect((await loadReviewState(provider, prNumber))?.findings.map(finding => finding.status)).toEqual(['resolved'])

    await push('ccccccc', SECRET)
    expect((await analyze()).result?.findings).toHaveLength(1)
  })
})

describe('dismissing a finding', () => {
  it('success case - a maintainer resolving the thread closes it', async () => {
    await review(scripted({ findings: [INJECTION] }))
    provider.resolveFirstThread('maria')

    expect((await review(scripted(), { skipIfReviewed: true })).openFindings).toEqual([])
  })

  it('failure case - the author resolving it does not', async () => {
    await review(scripted({ findings: [INJECTION] }))
    provider.resolveFirstThread('mallory')

    expect((await review(scripted(), { skipIfReviewed: true })).openFindings).toHaveLength(1)
  })

  it('success case - stays dismissed on the next push, and a full review brings it back', async () => {
    await review(scripted({ findings: [INJECTION] }))
    provider.resolveFirstThread('maria')
    provider.push('bbbbbbb', added('src/a.ts', 'const query = input', 'run(query)'))

    expect((await review(scripted({ findings: [INJECTION] }))).result?.findings).toEqual([])
    expect((await review(scripted({ findings: [INJECTION] }), { full: true })).result?.findings).toHaveLength(1)
  })
})

describe('review state', () => {
  it('failure case - state in the description is not believed', async () => {
    await provider.updatePullRequest(prNumber, {
      body: serializeReviewState({ ...emptyReviewState(), reviewedSha: provider.headSha, paused: true }),
    })

    const outcome = await review(scripted({ findings: [INJECTION] }), { skipIfReviewed: true })

    expect(outcome.result?.findings).toHaveLength(1)
  })

  it('success case - the description is left alone', async () => {
    await review(scripted({ findings: [INJECTION] }))

    expect((await provider.getPullRequests('open'))[0]?.body).toBe('b')
    expect(provider.reviews[0]?.review.commitId).toBe('aaaaaaa')
  })

  it('success case - an unchanged diff is not sent to the model again', async () => {
    await review(scripted({}))
    provider.push('bbbbbbb', provider.diff)

    expect((await review(scripted())).status).toBe('Nothing has changed since the last review.')
  })

  it('success case - a summary does not count as a review', async () => {
    await review(scripted({}), { summaryOnly: true })

    expect(await loadReviewState(provider, prNumber)).toBeNull()
    expect((await review(scripted({ findings: [INJECTION] }), { skipIfReviewed: true })).result?.findings).toHaveLength(1)
  })

  it('success case - each inline comment names its finding', async () => {
    const { openFindings } = await review(scripted({ findings: [INJECTION] }))

    expect(parseFindingMarker(provider.reviews[0]!.review.comments![0]!.body)).toBe(openFindings[0]!.id)
  })
})

describe('pausing', () => {
  const run = async (name: 'pause' | 'resume') => {
    const handlers = createHandlers({ config, provider } as unknown as Parameters<typeof createHandlers>[0])
    const outcome = await handlers[name]!({ number: prNumber, isPullRequest: true } as Parameters<typeof handlers[string]>[0])
    await provider.createComment(prNumber, outcome.reply!)
  }

  it('success case - pauses and resumes without losing what was reported', async () => {
    await review(scripted({ findings: [INJECTION] }))
    await run('pause')
    provider.push('bbbbbbb', added('src/b.ts', 'export const b = 2'))

    const paused = await review(scripted())
    expect(paused.status).toContain('paused')
    expect(paused.openFindings).toHaveLength(1)

    await run('resume')
    expect((await review(scripted({}))).openFindings).toEqual([])
  })

  it('edge case - a pause during a review survives it', async () => {
    const ai = scripted({})
    const complete = ai.complete
    ai.complete = async (request) => {
      await run('pause')
      return complete(request)
    }
    await review(ai)

    expect((await loadReviewState(provider, prNumber))?.paused).toBe(true)
  })
})
