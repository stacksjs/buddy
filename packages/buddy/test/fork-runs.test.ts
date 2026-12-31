import type { AiClient } from '../src/ai/types'
import type { PullRequest } from '../src/types'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { reviewPullRequest } from '../src/review/run'
import { GitHubApiError } from '../src/utils/errors'
import { isRefusedToFork, writeJobSummary } from '../src/utils/job-summary'
import { Logger } from '../src/utils/logger'
import { InMemoryProvider } from './git/in-memory-provider'

const VARIABLES = ['GITHUB_EVENT_NAME', 'GITHUB_EVENT_PATH', 'GITHUB_STEP_SUMMARY']
const saved = Object.fromEntries(VARIABLES.map(name => [name, process.env[name]]))
let dir: string

async function runFor(head: string | null, event = 'pull_request'): Promise<void> {
  process.env.GITHUB_EVENT_NAME = event
  process.env.GITHUB_EVENT_PATH = join(dir, 'event.json')
  process.env.GITHUB_STEP_SUMMARY = join(dir, 'summary.md')
  await Bun.write(process.env.GITHUB_EVENT_PATH, JSON.stringify({
    repository: { full_name: 'acme/app' },
    pull_request: { head: { repo: head ? { full_name: head } : null } },
  }))
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'buddy-fork-'))
})

afterEach(async () => {
  for (const name of VARIABLES) {
    if (saved[name] === undefined)
      delete process.env[name]
    else
      process.env[name] = saved[name]
  }
  await rm(dir, { recursive: true, force: true })
})

const refusal = (message = 'Resource not accessible by integration', status = 403): GitHubApiError =>
  new GitHubApiError(message, status, 'POST', '/reviews', 'acme/app')

describe('a refusal on a fork pull request', () => {
  it('success case - is told from other failures', async () => {
    await runFor('somebody/app')
    expect(await isRefusedToFork(refusal())).toBe(true)
    expect(await isRefusedToFork(refusal('API rate limit exceeded'))).toBe(false)
    expect(await isRefusedToFork(refusal('Bad credentials', 401))).toBe(false)
    expect(await isRefusedToFork(new Error('403'))).toBe(false)

    await runFor(null)
    expect(await isRefusedToFork(refusal())).toBe(true)
  })

  it('failure case - a token without permission on one\'s own branch is a mistake to report', async () => {
    await runFor('acme/app')
    expect(await isRefusedToFork(refusal())).toBe(false)
    await runFor('somebody/app', 'issue_comment')
    expect(await isRefusedToFork(refusal())).toBe(false)
  })

  it('edge case - there is no summary outside GitHub Actions', async () => {
    delete process.env.GITHUB_STEP_SUMMARY
    expect(await writeJobSummary('hello')).toBe(false)
  })
})

describe('reviewing a fork pull request', () => {
  const ai = {
    name: 'stub',
    complete: async () => ({
      json: { summary: 'Adds b.', walkthrough: [], findings: [{ path: 'a.ts', line: 2, severity: 'critical', category: 'bug', message: 'This drops the last row.' }] },
      outputTokens: 1,
    }),
  } as unknown as AiClient

  function provider(): InMemoryProvider {
    const inner = new InMemoryProvider()
    return Object.assign(inner, {
      getPullRequests: async () => [{ number: 7, title: 't', body: '', head: 'main', base: 'main', state: 'open', labels: [], draft: false } as unknown as PullRequest],
      getPullRequestDiff: async () => 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1,2 @@\n const a = 1\n+const b = 2\n',
      getPullRequestHeadSha: async () => 'head1',
      createReview: async () => {
        throw refusal()
      },
    })
  }
  const review = () => reviewPullRequest({ config: { analysis: { enabled: false } }, provider: provider(), prNumber: 7, ai, logger: Logger.silent() })

  it('success case - puts the review in the job summary and keeps its verdict', async () => {
    await runFor('somebody/app')
    const outcome = await review()

    expect(outcome.status).toBe('Wrote 1 finding(s) to the job summary.')
    expect(outcome.openFindings).toHaveLength(1)
    const summary = await Bun.file(join(dir, 'summary.md')).text()
    expect(summary).toContain('Adds b.')
    expect(summary).toContain('### `a.ts:2`')
    expect(summary).toContain('This drops the last row.')
  })

  it('failure case - still fails on a branch of this repository', async () => {
    await runFor('acme/app')
    expect(review()).rejects.toThrow('Resource not accessible')
  })
})
