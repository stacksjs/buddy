import type { GitProvider } from '../src/git/provider'
import type { PullRequest } from '../src/types'
import type { GitFixture } from './fixtures/git-repo'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runFixCi } from '../src/ci/run'
import { NO_CAPABILITIES } from '../src/git/provider'
import { commitAndPush } from '../src/utils/git'
import { Logger } from '../src/utils/logger'
import { createGitFixture } from './fixtures/git-repo'

const LOCK_DRIFT = 'error: lockfile had changes, but lockfile is frozen'
const MANIFEST = { name: 'app', dependencies: { local: 'file:./local' } }

/** A pull request whose lock file does not match its manifest, on real git. */
function brokenPullRequest(fixture: GitFixture, branch: string, details: Partial<PullRequest> = {}): GitProvider {
  if (branch !== 'main')
    fixture.git(fixture.checkout, 'switch', '--quiet', '-c', branch)
  writeFileSync(join(fixture.checkout, 'package.json'), `${JSON.stringify(MANIFEST, null, 2)}\n`)
  fixture.git(fixture.checkout, 'commit', '--quiet', '-am', 'Add local')
  const pr = { number: 7, title: 'Add local', body: '', head: branch, base: 'main', state: 'open', ...details } as PullRequest
  return {
    capabilities: () => ({ ...NO_CAPABILITIES, ciLogs: true }),
    getPullRequests: async () => [pr],
    getPullRequestHeadSha: async () => fixture.git(fixture.checkout, 'rev-parse', 'HEAD'),
    getWorkflowRunLogs: async () => LOCK_DRIFT,
    createComment: async () => {},
    updatePullRequest: async () => pr,
  } as unknown as GitProvider
}

describe('what a CI repair pushes', () => {
  let fixture: GitFixture
  let main: string

  beforeEach(() => {
    fixture = createGitFixture({
      'package.json': '{\n  "name": "app"\n}\n',
      'local/package.json': '{ "name": "local", "version": "1.0.0" }\n',
      'bun.lock': '{\n  "lockfileVersion": 1,\n  "workspaces": {\n    "": {\n      "name": "app",\n    },\n  },\n  "packages": {}\n}\n',
      '.gitignore': 'node_modules\n',
    })
    main = fixture.git(fixture.remote, 'rev-parse', 'main')
  })

  afterEach(() => fixture.dispose())

  const repair = (provider: GitProvider): Promise<string> =>
    runFixCi({ config: { repository: { provider: 'github', owner: 'o', name: 'r', baseBranch: 'main' } }, provider, runId: 1, prNumber: 7, workspace: fixture.checkout, logger: Logger.silent() })

  it('success case - the lock file reaches the branch of the pull request', async () => {
    const status = await repair(brokenPullRequest(fixture, 'feature/local'))

    expect(status).toBe('mechanical-fix (fixed)')
    expect(fixture.git(fixture.remote, 'show', '--name-only', '--format=%s', 'feature/local')).toContain('bun.lock')
    expect(fixture.git(fixture.remote, 'show', 'feature/local:bun.lock')).toContain('local')
    expect(fixture.git(fixture.remote, 'rev-parse', 'main')).toBe(main)
  })

  it.each(['main', 'feature/local'])('failure case - nothing of a fork\'s %s reaches a branch here', async (branch) => {
    const status = await repair(brokenPullRequest(fixture, branch, { isFromFork: true }))

    expect(status).not.toContain('fixed')
    expect(fixture.git(fixture.remote, 'rev-parse', 'main')).toBe(main)
    expect(fixture.git(fixture.remote, 'branch', '--list', 'feature/*')).toBe('')
  })

  it('failure case - never the base branch, even where the provider does not tell forks apart', async () => {
    await repair(brokenPullRequest(fixture, 'main'))
    expect(fixture.git(fixture.remote, 'rev-parse', 'main')).toBe(main)
  })
})

describe('commitAndPush', () => {
  let fixture: GitFixture

  beforeEach(() => {
    fixture = createGitFixture({ 'a.txt': 'a\n', 'b.txt': 'b\n' })
  })

  afterEach(() => fixture.dispose())

  it('success case - commits the named paths only, also from a detached checkout', async () => {
    fixture.git(fixture.checkout, 'switch', '--quiet', '--detach')
    writeFileSync(join(fixture.checkout, 'a.txt'), 'changed\n')
    writeFileSync(join(fixture.checkout, 'b.txt'), 'somebody else\'s work\n')

    expect(await commitAndPush(['a.txt'], 'fix: a', fixture.checkout, 'topic')).toBe(true)
    expect(fixture.git(fixture.remote, 'show', '--name-only', '--format=%s', 'topic')).toBe('fix: a\n\na.txt')
    expect(fixture.git(fixture.checkout, 'status', '--porcelain')).toBe('M b.txt')
  })

  it('edge case - pushes nothing when the files are what they were', async () => {
    expect(await commitAndPush(['a.txt'], 'fix: a', fixture.checkout, 'topic')).toBe(false)
    expect(await commitAndPush([], 'fix: a', fixture.checkout, 'topic')).toBe(false)
    expect(fixture.git(fixture.remote, 'branch', '--list', 'topic')).toBe('')
  })

  it('failure case - refuses a branch it cannot name, and paths outside the checkout', async () => {
    fixture.git(fixture.checkout, 'switch', '--quiet', '--detach')
    writeFileSync(join(fixture.checkout, 'a.txt'), 'changed\n')

    await expect(commitAndPush(['a.txt'], 'fix: a', fixture.checkout)).rejects.toThrow('valid target branch')
    await expect(commitAndPush(['a.txt'], 'fix: a', fixture.checkout, '--force')).rejects.toThrow('valid target branch')
    await expect(commitAndPush(['../a.txt'], 'fix: a', fixture.checkout, 'topic')).rejects.toThrow()
  })

  it('failure case - does not overwrite commits somebody pushed meanwhile', async () => {
    fixture.pushAsTeammate({ 'a.txt': 'teammate\n' })
    writeFileSync(join(fixture.checkout, 'a.txt'), 'changed\n')

    await expect(commitAndPush(['a.txt'], 'fix: a', fixture.checkout, 'main')).rejects.toThrow()
    expect(fixture.git(fixture.remote, 'show', 'main:a.txt')).toBe('teammate')
  })
})
