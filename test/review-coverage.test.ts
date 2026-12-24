import type { AiClient } from '../src/ai/types'
import type { GitProvider, ReviewSubmission } from '../src/git/provider'
import type { PullRequest } from '../src/types'
import { afterEach, describe, expect, it } from 'bun:test'
import { GitHubProvider } from '../src/git/github-provider'
import { GitLabProvider } from '../src/git/gitlab-provider'
import { NO_CAPABILITIES } from '../src/git/provider'
import { joinFileDiffs, parseUnifiedDiff } from '../src/review/diff'
import { findingsAboutChange } from '../src/review/engine'
import { latestReviewState } from '../src/review/marker'
import { reviewPullRequest } from '../src/review/run'
import { Logger } from '../src/utils/logger'

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

const TOKEN = `ghp_${'0123456789abcdefghijklmnopqrstuvwxyzAB'}`

/** Diff of a new file with these lines. */
const added = (path: string, lines: string[]): string =>
  `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map(line => `+${line}\n`).join('')}`

/** Review a diff with a scripted model, returning what was posted. */
async function review(diff: string, contents: Record<string, string>, findings: unknown[] = []) {
  const reviews: ReviewSubmission[] = []
  const prompts: string[] = []
  const provider = {
    capabilities: () => ({ ...NO_CAPABILITIES, inlineReviewComments: true }),
    getPullRequests: async () => [{ number: 7, title: 't', body: '', head: 'feature', base: 'main', state: 'open', labels: [] }] as unknown as PullRequest[],
    getPullRequestDiff: async () => diff,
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

  const run = () => reviewPullRequest({ config: {}, provider, prNumber: 7, ai, logger: Logger.silent() })
  const outcome = await run()
  return { outcome, reviews, prompts, run, state: () => latestReviewState(reviews.map(posted => posted.body)) }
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

  it('edge case - does not record a file it only saw part of as reviewed', async () => {
    const lines = Array.from({ length: 9000 }, (_, index) => `const value${index} = ${index}`)
    const { reviews, state } = await review(added('big.ts', lines) + added('small.ts', ['const a = 1']), {
      'big.ts': lines.join('\n'),
      'small.ts': 'const a = 1\n',
    })

    expect(Object.keys(state()?.files ?? {})).toEqual(['small.ts'])
    expect(reviews[0]!.body).toContain('1 file(s) too large to review in full')
  })

  it('edge case - names a file the platform withholds once, and does not ask again', async () => {
    const diff = added('a.ts', ['const a = 1']) + joinFileDiffs([{ path: 'huge.ts', status: 'modified', patch: '', unavailable: 'sha1' }])
    const { reviews, prompts, run } = await review(diff, { 'a.ts': 'const a = 1\n', 'huge.ts': 'x\n' })
    expect(reviews[0]!.body).toContain('- `huge.ts`')

    await run()
    expect(prompts).toHaveLength(1)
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
        { filename: 'logo.png', status: 'modified', changes: 0 },
      ])
    }) as unknown as typeof fetch

    const { files } = parseUnifiedDiff(await new GitHubProvider('t', 'acme', 'app', false, undefined, undefined, Logger.silent()).getPullRequestDiff(5))
    expect(files.map(file => [file.path, file.previousPath, file.status, [...file.commentableLines], file.unavailable])).toEqual([
      ['new.ts', undefined, 'added', [1], undefined],
      ['to.ts', 'from.ts', 'renamed', [1], undefined],
      ['gone.ts', undefined, 'deleted', [], undefined],
      ['huge.ts', undefined, 'modified', [], 'abc'],
      ['logo.png', undefined, 'modified', [], undefined],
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
        ],
      })
    }) as unknown as typeof fetch

    const { files } = parseUnifiedDiff(await new GitLabProvider('t', 'acme', 'app', undefined, Logger.silent()).getPullRequestDiff(5))
    expect(asked).toContain('access_raw_diffs=true')
    expect(files.map(file => [file.path, file.status, file.unavailable])).toEqual([['a.ts', 'added', undefined], ['huge.ts', 'modified', 'too large']])
  })
})
