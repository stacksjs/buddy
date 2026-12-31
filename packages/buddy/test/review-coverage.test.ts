import type { AiClient } from '../src/ai/types'
import type { GitProvider, ReviewSubmission } from '../src/git/provider'
import type { ReviewOptions } from '../src/review/engine'
import type { BuddyConfig, PullRequest } from '../src/types'
import { afterEach, describe, expect, it } from 'bun:test'
import { GitHubProvider } from '../src/git/github-provider'
import { GitLabProvider } from '../src/git/gitlab-provider'
import { NO_CAPABILITIES } from '../src/git/provider'
import { joinFileDiffs, parseUnifiedDiff } from '../src/review/diff'
import { findingsAboutChange, reviewDiff } from '../src/review/engine'
import { latestReviewState } from '../src/review/marker'
import { reviewPullRequest } from '../src/review/run'
import { Logger } from '../src/utils/logger'

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

const TOKEN = ['ghp', 'q7ZlM2vX9rTb4WnCk8PdHs5YgJ3fUa6EeRt1'].join('_')

/** Diff of a new file with these lines. */
const added = (path: string, lines: string[]): string =>
  `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map(line => `+${line}\n`).join('')}`

/** Review a diff with a scripted model, returning what was posted. */
async function review(diff: string, contents: Record<string, string>, findings: unknown[] = [], config: BuddyConfig = {}) {
  const reviews: ReviewSubmission[] = []
  let current = diff
  const prompts: string[] = []
  const provider = {
    capabilities: () => ({ ...NO_CAPABILITIES, inlineReviewComments: true }),
    getPullRequests: async () => [{ number: 7, title: 't', body: '', head: 'feature', base: 'main', state: 'open', labels: [] }] as unknown as PullRequest[],
    getPullRequestDiff: async () => current,
    getPullRequestHeadSha: async () => 'head',
    getFileContent: async (path: string, ref: string) => ref === 'head' ? contents[path] ?? null : null,
    listOwnComments: async () => reviews.map(posted => posted.body),
    createReview: async (_number: number, submission: ReviewSubmission) => {
      reviews.push(submission)
      return { posted: true, inlineComments: submission.comments?.length ?? 0 }
    },
  } as unknown as GitProvider
  const ai = {
    complete: async (request: { messages: Array<{ content: string }> }) => {
      prompts.push(request.messages[0]!.content)
      return { text: '', stopReason: 'end', json: { summary: 's', effort: 1, walkthrough: [], findings } }
    },
  } as unknown as AiClient

  const run = () => reviewPullRequest({ config, provider, prNumber: 7, ai, logger: Logger.silent() })
  const outcome = await run()
  const setDiff = (next: string): void => {
    current = next
  }
  return { outcome, reviews, prompts, run, setDiff, state: () => latestReviewState(reviews.map(posted => posted.body)) }
}

describe('findings a review must not lose', () => {
  it('success case - lists a finding on an unchanged line in the summary and keeps it open', async () => {
    const { outcome, reviews } = await review(added('a.ts', ['const a = 1']), { 'a.ts': 'const a = 1\n' }, [
      { path: 'a.ts', line: 40, severity: 'major', category: 'correctness', message: 'The handle is never closed.', suggestion: 'x' },
    ])

    expect(reviews[0]!.comments).toEqual([])
    expect(reviews[0]!.body).toContain('`a.ts:40`')
    expect(reviews[0]!.body).toContain('The handle is never closed.')
    expect(reviews[0]!.body).not.toContain('```')
    expect(outcome.openFindings).toHaveLength(1)
    expect(outcome.status).toContain('Posted 1 finding(s)')
  })

  it('failure case - a finding about a file outside the change is still dropped', async () => {
    const { outcome } = await review(added('a.ts', ['const a = 1']), { 'a.ts': 'const a = 1\n' }, [
      { path: 'other.ts', line: 1, severity: 'major', category: 'correctness', message: 'Unrelated.' },
    ])
    expect(outcome.openFindings).toEqual([])
  })

  it('success case - finds a secret in build output, which is not otherwise reviewed', async () => {
    const line = `const token = "${TOKEN}"`
    const { reviews } = await review(added('dist/app.js', [line]), { 'dist/app.js': `${line}\n` })

    expect(reviews[0]!.comments).toMatchObject([{ path: 'dist/app.js', line: 1 }])
  })

  it('success case - goes on where it stopped until it has seen all of a large change', async () => {
    // Six files that fill a request between them, and one that has to wait.
    const names = Array.from({ length: 6 }, (_, index) => `big${index}.ts`)
    const lines = Array.from({ length: 2500 }, (_, index) => `const value${index} = ${index}`)
    const diff = names.map(name => added(name, lines)).join('') + added('late.ts', ['const late = true'])
    const { reviews, prompts, run, state } = await review(diff, {}, [], { ai: { review: { maxPasses: 1 } } })

    expect(reviews[0]!.body).toContain('6 file(s) too large to review in full')
    expect(reviews[0]!.body).toContain('1 file(s) there was no room for')
    expect(reviews[0]!.body).toContain('comment `@buddy review`')
    expect(Object.values(state()!.files).every(hash => /@\d+$/.test(hash))).toBe(true)

    await run()
    expect(prompts[1]).toContain('const late = true')
    for (let more = 0; more < 6 && Object.values(state()!.files).some(hash => hash.includes('@')); more++)
      await run()

    expect(Object.keys(state()!.files).sort()).toEqual([...names, 'late.ts'].sort())
    expect(Object.values(state()!.files).some(hash => hash.includes('@'))).toBe(false)
    // Every line once: nothing skipped at the seams, nothing paid for twice.
    const shown = prompts.join('\n')
    for (const name of names) {
      const sections = shown.split(/^--- /m).filter(section => section.startsWith(`${name} `)).join('\n')
      expect(sections.match(/^ *\d+ \+/gm)).toHaveLength(lines.length)
    }

    const asked = prompts.length
    await run()
    expect(prompts).toHaveLength(asked)
  })

  it('success case - starts a file over when it changed since', async () => {
    const lines = Array.from({ length: 9000 }, (_, index) => `const value${index} = ${index}`)
    const provider = await review(added('big.ts', lines), {}, [], { ai: { review: { maxPasses: 1 } } })
    provider.setDiff(added('big.ts', ['const first = 0', ...lines]))
    await provider.run()

    expect(provider.prompts[1]).toContain('const first = 0')
    expect(provider.prompts[1]).not.toContain('reviewed already')
  })

  it('edge case - names a file the platform withholds once, and does not ask again', async () => {
    const diff = added('a.ts', ['const a = 1']) + joinFileDiffs([{ path: 'huge.ts', status: 'modified', patch: '', unavailable: 'sha1' }])
    const { reviews, prompts, run } = await review(diff, { 'a.ts': 'const a = 1\n', 'huge.ts': 'x\n' })
    expect(reviews[0]!.body).toContain('- `huge.ts`')

    await run()
    expect(prompts).toHaveLength(1)
  })
})

describe('reviewing in parts', () => {
  const lines = Array.from({ length: 9000 }, (_, index) => `const value${index} = ${index}`)
  type Answer = { stopReason?: string, summary?: string, walkthrough?: unknown[], findings?: unknown[] } | Error

  /** Review a diff with one scripted answer per request. */
  async function reviewWith(diff: string, answers: Answer[], options: Partial<ReviewOptions> = {}) {
    const prompts: string[] = []
    const ai = {
      complete: async (request: { messages: Array<{ content: string }> }) => {
        const answer = answers[prompts.length] ?? answers.at(-1)!
        prompts.push(request.messages[0]!.content)
        if (answer instanceof Error)
          throw answer
        return { text: '', stopReason: 'end', json: { summary: 's', effort: 1, walkthrough: [], findings: [], ...answer }, ...answer }
      },
    } as unknown as AiClient
    return { prompts, pass: await reviewDiff(ai, { diff, logger: Logger.silent(), ...options }) }
  }

  it('success case - covers a large change in one review', async () => {
    const { prompts, pass } = await reviewWith(added('big.ts', lines), [
      { summary: 'Adds values.', walkthrough: [{ path: 'big.ts', description: 'First half.' }], findings: [{ path: 'big.ts', line: 1, severity: 'major', category: 'c', message: 'one' }] },
      { summary: 'Adds many values.', walkthrough: [{ path: 'big.ts', description: 'Second half.' }], findings: [{ path: 'big.ts', line: 9000, severity: 'critical', category: 'c', message: 'two' }] },
    ])

    expect(prompts.length).toBeGreaterThan(1)
    expect(prompts[1]).toContain('Summary so far:\n<untrusted-content>\nAdds values.')
    expect(pass.findings.map(finding => finding.line)).toEqual([9000, 1])
    expect(pass).toMatchObject({
      summary: 'Adds many values.',
      walkthrough: [{ path: 'big.ts', description: 'First half. Second half.' }],
      reviewedFiles: ['big.ts'],
      partialFiles: [],
      remainingFiles: [],
    })
  })

  it('failure case - keeps what it has when a later part fails', async () => {
    const { pass } = await reviewWith(added('big.ts', lines), [
      { findings: [{ path: 'big.ts', line: 1, severity: 'major', category: 'c', message: 'one' }] },
      new Error('out of budget'),
    ])

    expect(pass.findings).toHaveLength(1)
    expect(pass.partialFiles).toEqual(['big.ts'])
    expect(pass.resumeAt.get('big.ts')).toBeGreaterThan(1)
  })

  it('success case - shows less at once when the answer was cut off', async () => {
    const { prompts, pass } = await reviewWith(added('big.ts', lines.slice(0, 2000)), [{ stopReason: 'max_tokens' }, {}])

    expect(prompts[1]!.length).toBeLessThan(prompts[0]!.length * 0.6)
    expect(pass.reviewedFiles).toEqual(['big.ts'])
  })

  it('edge case - a line too long for any request does not keep the review going', async () => {
    const { prompts, pass } = await reviewWith(added('min.ts', [`const data = '${'x'.repeat(200_000)}'`]), [{}])

    expect(prompts.length).toBeLessThanOrEqual(2)
    expect(pass).toMatchObject({ reviewedFiles: ['min.ts'], partialFiles: ['min.ts'], remainingFiles: [] })
  })
})

describe('findingsAboutChange', () => {
  const files = parseUnifiedDiff(added('src/a.ts', ['a']) + added('dist/a.js', ['a']) + added('conf.json', ['{'])).files
  const finding = (path: string, line: number, tool: string) => ({ path, line, tool, severity: 'major' as const, category: 'c', message: 'm' })

  it('success case - keeps what is on a changed line', () => {
    expect(findingsAboutChange([finding('src/a.ts', 1, 'eslint')], files).anchored).toHaveLength(1)
  })

  it('failure case - leaves out old lint, build output and filtered paths', () => {
    const { anchored, unplaced } = findingsAboutChange([
      finding('src/a.ts', 90, 'eslint'),
      finding('dist/a.js', 1, 'eslint'),
      finding('src/a.ts', 1, 'eslint'),
    ], files, ['!src/**'])
    expect([anchored, unplaced]).toEqual([[], []])
  })

  it('edge case - a file that stopped parsing counts wherever the parser gave up', () => {
    expect(findingsAboutChange([finding('conf.json', 30, 'syntax')], files).unplaced).toHaveLength(1)
  })
})

describe('diffs the platform cuts short', () => {
  it('success case - GitHub: reads the file list when the diff is too large', async () => {
    globalThis.fetch = (async (url: string) => {
      if (!url.includes('/files'))
        return new Response('too large', { status: 406 })
      return Response.json([
        { filename: 'new.ts', status: 'added', changes: 1, patch: '@@ -0,0 +1 @@\n+const a = 1' },
        { filename: 'to.ts', previous_filename: 'from.ts', status: 'renamed', changes: 2, patch: '@@ -1 +1 @@\n-a\n+b' },
        { filename: 'gone.ts', status: 'removed', changes: 1, patch: '@@ -1 +0,0 @@\n-a' },
        { filename: 'huge.ts', status: 'modified', changes: 90000, sha: 'abc' },
        { filename: 'logo.png', status: 'modified', changes: 0, sha: 'def' },
        { filename: 'empty.txt', status: 'added', changes: 0, sha: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391' },
      ])
    }) as unknown as typeof fetch

    const { files } = parseUnifiedDiff(await new GitHubProvider('t', 'acme', 'app', false, undefined, undefined, Logger.silent()).getPullRequestDiff(5))
    expect(files.map(file => [file.path, file.previousPath, file.status, [...file.commentableLines], file.unavailable])).toEqual([
      ['new.ts', undefined, 'added', [1], undefined],
      ['to.ts', 'from.ts', 'renamed', [1], undefined],
      ['gone.ts', undefined, 'deleted', [], undefined],
      ['huge.ts', undefined, 'modified', [], 'abc'],
      // Binary, or only a new mode: there is something nobody looked at.
      ['logo.png', undefined, 'modified', [], 'def'],
      ['empty.txt', undefined, 'added', [], undefined],
    ])
  })

  it('failure case - GitLab: marks a file it leaves out', async () => {
    let asked = ''
    globalThis.fetch = (async (url: string) => {
      asked = url
      return Response.json({
        changes: [
          { old_path: 'a.ts', new_path: 'a.ts', new_file: true, diff: '@@ -0,0 +1 @@\n+const a = 1\n' },
          { old_path: 'huge.ts', new_path: 'huge.ts', diff: '', too_large: true },
          { old_path: 'run.sh', new_path: 'run.sh', diff: '', a_mode: '100644', b_mode: '100755' },
          { old_path: 'x.png', new_path: 'x.png', diff: 'Binary files a/x.png and b/x.png differ\n' },
        ],
      })
    }) as unknown as typeof fetch

    const { files } = parseUnifiedDiff(await new GitLabProvider('t', 'acme', 'app', undefined, Logger.silent()).getPullRequestDiff(5))
    expect(asked).toContain('access_raw_diffs=true')
    expect(files.map(file => [file.path, file.status, file.unavailable ?? file.note])).toEqual([
      ['a.ts', 'added', undefined],
      ['huge.ts', 'modified', 'too large'],
      ['run.sh', 'modified', 'mode changed from 100644 to 100755'],
      ['x.png', 'modified', 'binary'],
    ])
  })
})

describe('reviews limited to some paths', () => {
  const config: BuddyConfig = { ai: { review: { paths: ['src/**'] } } }
  const attempt = async (path: string, trigger: 'automatic' | 'requested') => {
    let isAsked = false
    const outcome = await reviewPullRequest({
      config,
      trigger,
      prNumber: 7,
      dryRun: true,
      logger: Logger.silent(),
      ai: {
        complete: async () => {
          isAsked = true
          return { text: '', stopReason: 'end', json: { summary: 's', effort: 1, walkthrough: [], findings: [] } }
        },
      } as unknown as AiClient,
      provider: {
        capabilities: () => NO_CAPABILITIES,
        getPullRequests: async () => [{ number: 7, title: 't', body: '', head: 'feature', base: 'main', state: 'open', labels: [] }],
        getPullRequestDiff: async () => added(path, ['const a = 1']),
        getPullRequestHeadSha: async () => 'head',
        getFileContent: async () => null,
      } as unknown as GitProvider,
    })
    return { isAsked, status: outcome.status, hasFailed: outcome.hasFailed ?? false }
  }

  it('success case - reviews a change to one of them', async () => {
    expect((await attempt('src/a.ts', 'automatic')).isAsked).toBe(true)
  })

  it('failure case - spends nothing on any other, unless somebody asks', async () => {
    expect(await attempt('docs/a.md', 'automatic')).toEqual({ isAsked: false, status: 'Nothing it changes is in `ai.review.paths`.', hasFailed: false })
    expect((await attempt('docs/a.md', 'requested')).isAsked).toBe(true)
  })
})
