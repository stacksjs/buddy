import type { AiClient, AiCompletionRequest } from '../src/ai/types'
import type { ReviewThread } from '../src/git/provider'
import type { BuddyConfig } from '../src/types'
import { beforeEach, describe, expect, it } from 'bun:test'
import { createHandlers } from '../src/commands'
import { shouldFail } from '../src/review/local'
import { emptyReviewState, parseFindingMarker, serializeReviewState } from '../src/review/marker'
import { reviewPullRequest } from '../src/review/run'
import { loadReviewState } from '../src/review/tracking'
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
