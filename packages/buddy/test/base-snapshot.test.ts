import type { GitFixture } from './fixtures/git-repo'
import type { GitProvider } from '../src/git/provider'
import type { BuddyConfig, PackageUpdate, PullRequest, UpdateScanResult } from '../src/types'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Buddy } from '../src/buddy'
import * as scanning from '../src/scanner/scan'
import { GitHubProvider } from '../src/git/github-provider'
import { serializeManifest } from '../src/pr/pr-manifest'
import { Logger } from '../src/utils/logger'
import { withBaseSnapshot } from '../src/utils/worktree'
import { createGitFixture } from './fixtures/git-repo'

const DOCKERFILE = 'FROM node:18.17.0\n'
const logger = Logger.silent()
let fixture: GitFixture

beforeEach(() => {
  fixture = createGitFixture({ 'Dockerfile': DOCKERFILE, 'settings.json': '{"theme":"light"}\n' })
})

afterEach(() => fixture.dispose())

/** Leave the checkout the way a person part-way through something would. */
function startWorking(): void {
  fixture.git(fixture.checkout, 'switch', '--quiet', '-c', 'feature/dark-mode')
  writeFileSync(join(fixture.checkout, 'settings.json'), '{"theme":"dark"}\n')
  writeFileSync(join(fixture.checkout, 'notes.txt'), 'unsaved thoughts\n')
}

/** Assert that nothing about the checkout moved. */
function expectWorkUntouched(): void {
  const { checkout, git } = fixture
  expect(readFileSync(join(checkout, 'settings.json'), 'utf8')).toBe('{"theme":"dark"}\n')
  expect(readFileSync(join(checkout, 'notes.txt'), 'utf8')).toBe('unsaved thoughts\n')
  expect(git(checkout, 'branch', '--show-current')).toBe('feature/dark-mode')
  expect(git(checkout, 'config', 'user.name')).toBe('Developer')
  expect(git(checkout, 'config', 'user.email')).toBe('developer@example.test')
  expect(git(checkout, 'worktree', 'list').split('\n')).toHaveLength(1)
}

describe('withBaseSnapshot', () => {
  it('reads the remote base even when the local one is behind and work is in progress', async () => {
    startWorking()
    fixture.pushAsTeammate({ Dockerfile: `${DOCKERFILE}USER node\n` })

    const content = await withBaseSnapshot({ projectPath: fixture.checkout, baseBranch: 'main', logger }, async (snapshot) => {
      expect(snapshot.isolated).toBeTrue()
      return readFileSync(join(snapshot.path, 'Dockerfile'), 'utf8')
    })

    expect(content).toBe(`${DOCKERFILE}USER node\n`)
    expectWorkUntouched()
  })

  it('discards writes on reset but keeps untracked registry credentials available', async () => {
    writeFileSync(join(fixture.checkout, '.npmrc'), '@acme:registry=https://npm.acme.test\n')

    await withBaseSnapshot({ projectPath: fixture.checkout, baseBranch: 'main', logger }, async (snapshot) => {
      writeFileSync(join(snapshot.path, 'Dockerfile'), 'FROM scratch\n')
      writeFileSync(join(snapshot.path, 'left-behind.txt'), 'x')
      await snapshot.reset()

      expect(readFileSync(join(snapshot.path, 'Dockerfile'), 'utf8')).toBe(DOCKERFILE)
      expect(existsSync(join(snapshot.path, 'left-behind.txt'))).toBeFalse()
      expect(existsSync(join(snapshot.path, '.npmrc'))).toBeTrue()
    })
  })

  it('brings submodules along at the commit the base records', async () => {
    const { checkout, git } = fixture
    const library = createGitFixture({ 'package.json': '{"name":"lib","version":"1.0.0"}\n' })
    try {
      git(checkout, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', library.remote, 'packages/lib')
      git(checkout, 'commit', '--quiet', '-m', 'Add the library')
      git(checkout, 'push', '--quiet', 'origin', 'main')
      const config = git(checkout, 'config', '--list', '--local')
      // The checkout has moved on, which is not what the base says.
      git(join(checkout, 'packages/lib'), '-c', 'user.name=D', '-c', 'user.email=d@example.test', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '--allow-empty', '-m', 'Local')
      writeFileSync(join(checkout, 'packages/lib/package.json'), '{"name":"lib","version":"9.9.9"}\n')

      await withBaseSnapshot({ projectPath: checkout, baseBranch: 'main', logger }, async (snapshot) => {
        expect(readFileSync(join(snapshot.path, 'packages/lib/package.json'), 'utf8')).toContain('1.0.0')
        expect(git(snapshot.path, 'status', '--porcelain')).toBe('')
        await snapshot.reset()
        expect(existsSync(join(snapshot.path, 'packages/lib/package.json'))).toBeTrue()
      })

      expect(git(checkout, 'config', '--list', '--local')).toBe(config)
      expect(git(checkout, 'worktree', 'list').split('\n')).toHaveLength(1)
    }
    finally {
      library.dispose()
    }
  })

  it('leaves large files as pointers instead of downloading them', async () => {
    const { checkout, git } = fixture
    writeFileSync(join(checkout, '.gitattributes'), '*.bin filter=lfs\n')
    writeFileSync(join(checkout, 'a.bin'), 'pointer\n')
    const withoutLfs = ['-c', 'filter.lfs.process=', '-c', 'filter.lfs.clean=', '-c', 'filter.lfs.required=false']
    git(checkout, ...withoutLfs, 'add', '--all')
    git(checkout, ...withoutLfs, 'commit', '--quiet', '-m', 'Add a large file')
    git(checkout, 'push', '--quiet', 'origin', 'main')
    git(checkout, 'config', 'filter.lfs.smudge', 'echo downloaded')
    git(checkout, 'config', 'filter.lfs.required', 'true')

    await withBaseSnapshot({ projectPath: checkout, baseBranch: 'main', logger }, async (snapshot) => {
      expect(readFileSync(join(snapshot.path, 'a.bin'), 'utf8')).toBe('pointer\n')
      await snapshot.reset()
      expect(readFileSync(join(snapshot.path, 'a.bin'), 'utf8')).toBe('pointer\n')
    })
  })

  it('cleans up when it is interrupted', async () => {
    const script = join(fixture.checkout, '..', 'interrupted.ts')
    writeFileSync(script, `
      import { withBaseSnapshot } from ${JSON.stringify(join(import.meta.dir, '../src/utils/worktree'))}
      import { Logger } from ${JSON.stringify(join(import.meta.dir, '../src/utils/logger'))}
      await withBaseSnapshot({ projectPath: ${JSON.stringify(fixture.checkout)}, baseBranch: 'main', logger: Logger.silent() }, async (snapshot) => {
        console.log(snapshot.path)
        await Bun.sleep(15_000)
      })
    `)
    const child = Bun.spawn(['bun', script], { stdout: 'pipe', stderr: 'inherit' })
    const reader = child.stdout.getReader()
    const path = new TextDecoder().decode((await reader.read()).value).trim()
    expect(existsSync(path)).toBeTrue()
    child.kill('SIGINT')
    await child.exited

    expect(child.signalCode).toBe('SIGINT')
    expect(existsSync(path)).toBeFalse()
    expect(fixture.git(fixture.checkout, 'worktree', 'list').split('\n')).toHaveLength(1)
  })

  it('removes the worktree when the work throws, and leaves unrelated entries alone', async () => {
    const elsewhere = join(fixture.checkout, '..', 'elsewhere')
    fixture.git(fixture.checkout, 'worktree', 'add', '--quiet', '--detach', elsewhere)
    renameSync(elsewhere, `${elsewhere}-unmounted`)
    let path = ''

    await expect(withBaseSnapshot({ projectPath: fixture.checkout, baseBranch: 'main', logger }, async (snapshot) => {
      path = snapshot.path
      throw new Error('boom')
    })).rejects.toThrow('boom')

    expect(existsSync(path)).toBeFalse()
    expect(fixture.git(fixture.checkout, 'worktree', 'list')).toContain('elsewhere')
  })

  it('reads the directory in place when there is no git history', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'buddy-no-git-'))
    try {
      const result = await withBaseSnapshot({ projectPath: dir, baseBranch: 'main', logger }, async snapshot => snapshot)
      expect(result).toMatchObject({ path: dir, isolated: false })
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('committing a dependency update', () => {
  it('leaves uncommitted work, the current branch and the git identity alone', async () => {
    startWorking()
    const provider = new GitHubProvider('token', 'acme', 'app', true, undefined, undefined, logger, fixture.checkout)

    await provider.commitChanges('buddy/update-node', 'chore(deps): update node', [
      { path: 'Dockerfile', content: 'FROM node:20.0.0\n', type: 'update' },
    ])

    expectWorkUntouched()
    expect(fixture.git(fixture.remote, 'show', 'buddy/update-node:Dockerfile')).toBe('FROM node:20.0.0')
    expect(fixture.git(fixture.remote, 'log', '-1', '--format=%an', 'buddy/update-node')).toBe('github-actions[bot]')
    // Nothing but the update itself: the feature branch's work must not leak in.
    expect(fixture.git(fixture.remote, 'diff', '--name-only', 'main', 'buddy/update-node')).toBe('Dockerfile')
    expect(fixture.git(fixture.checkout, 'branch', '--list', 'buddy/*')).toBe('')
  })

  it('does not push when the change is already on the base branch', async () => {
    const provider = new GitHubProvider('token', 'acme', 'app', true, undefined, undefined, logger, fixture.checkout)

    await provider.commitChanges('buddy/update-node', 'chore(deps): update node', [
      { path: 'Dockerfile', content: DOCKERFILE, type: 'update' },
    ])

    // A branch level with main makes GitHub close its pull request as merged.
    expect(fixture.git(fixture.remote, 'branch', '--list', 'buddy/*')).toBe('')
  })
})

describe('pull requests built from the base branch', () => {
  const config = {
    logLevel: 'silent',
    security: { enabled: false },
    repository: { provider: 'github', owner: 'acme', name: 'app', baseBranch: 'main' },
  } as BuddyConfig

  const update: PackageUpdate = {
    name: 'node',
    currentVersion: '18.17.0',
    newVersion: '18.19.0',
    updateType: 'minor',
    dependencyType: 'docker-image',
    file: 'Dockerfile',
  }

  const scan = (updates: PackageUpdate[]): UpdateScanResult => ({
    totalPackages: 1,
    updates,
    groups: [{ name: 'Docker', updates, updateType: 'minor', title: 'chore(deps): update docker', body: '' }],
    scannedAt: new Date(),
    duration: 0,
  })

  const pullRequest = (updates: PackageUpdate[]): PullRequest => ({
    number: 7,
    title: 'chore(deps): update docker',
    head: 'buddy/update-docker',
    base: 'main',
    state: 'open',
    author: 'github-actions[bot]',
    url: 'https://github.test/acme/app/pull/7',
    labels: ['dependencies'],
    reviewers: [],
    assignees: [],
    draft: false,
    createdAt: new Date(),
    updatedAt: new Date(),
    body: `- [x] <!-- rebase-check -->${serializeManifest(updates)}`,
  })

  const recorder = (open: PullRequest[]): { provider: GitProvider, calls: string[] } => {
    const calls: string[] = []
    const github = new GitHubProvider('token', 'acme', 'app', true, undefined, undefined, logger, fixture.checkout)
    const provider = Object.assign(Object.create(github), {
      getPullRequests: async () => open,
      createComment: async () => { calls.push('comment') },
      closePullRequest: async () => { calls.push('close') },
      deleteBranch: async () => { calls.push('delete') },
      isBranchBehind: async () => false,
      cancelAutoMerge: async () => false,
      updatePullRequest: async (_number: number, changes: { body?: string }) => {
        calls.push(changes.body?.includes('[x] <!-- rebase-check -->') ? 'update:ticked' : 'update')
      },
    }) as GitProvider
    return { provider, calls }
  }

  it('keeps what a teammate pushed since the last pull', async () => {
    startWorking()
    fixture.pushAsTeammate({ Dockerfile: `${DOCKERFILE}USER node\n` })
    const { provider, calls } = recorder([])

    const outcome = await new Buddy(config, fixture.checkout)
      .refreshPullRequest(provider, pullRequest([update]), { scan: scan([update]), force: true })

    expect(outcome).toBe('refreshed')
    expect(calls).toEqual(['update'])
    expect(fixture.git(fixture.remote, 'show', 'buddy/update-docker:Dockerfile')).toBe('FROM node:18.19.0\nUSER node')
    expectWorkUntouched()
  })

  it('leaves an up-to-date pull request alone unless forced', async () => {
    const { provider, calls } = recorder([])

    const outcome = await new Buddy(config, fixture.checkout)
      .refreshPullRequest(provider, pullRequest([update]), { scan: scan([update]) })

    expect(outcome).toBe('current')
    expect(calls).toEqual([])
  })

  it('clears the checkbox without touching the branch when nothing changes', async () => {
    const landed = { ...update, currentVersion: '18.17.0', newVersion: '18.17.0' }
    const { provider, calls } = recorder([])

    const outcome = await new Buddy(config, fixture.checkout)
      .refreshPullRequest(provider, pullRequest([landed]), { scan: scan([landed]), force: true })

    expect(outcome).toBe('unchanged')
    expect(calls).toEqual(['update'])
    expect(fixture.git(fixture.remote, 'branch', '--list', 'buddy/*')).toBe('')
  })

  it('fails when no group corresponds to the pull request', async () => {
    const { provider } = recorder([])
    const empty = { ...scan([]), groups: [] }

    await expect(new Buddy(config, fixture.checkout).refreshPullRequest(provider, pullRequest([update]), { scan: empty, force: true }))
      .rejects.toThrow('No current update group matches PR #7')
  })

  it('does not close a pull request because its own branch is checked out', async () => {
    const lodash: PackageUpdate = { name: 'lodash', currentVersion: '4.17.20', newVersion: '4.17.21', updateType: 'patch', dependencyType: 'dependencies', file: 'package.json' }
    fixture.pushAsTeammate({ 'package.json': '{"dependencies":{"lodash":"4.17.20","react":"18.0.0"}}' })
    // Ticking the rebase box starts a workflow with the pull request checked
    // out, where lodash already reads as updated and drops out of the scan.
    fixture.git(fixture.checkout, 'pull', '--quiet')
    fixture.git(fixture.checkout, 'switch', '--quiet', '-c', 'buddy/update-lodash')
    writeFileSync(join(fixture.checkout, 'package.json'), '{"dependencies":{"lodash":"4.17.21","react":"18.0.0"}}')
    const scanned: string[] = []
    const scanSpy = spyOn(scanning, 'scanForUpdates').mockImplementation(async ({ projectPath }) => {
      scanned.push(readFileSync(join(projectPath, 'package.json'), 'utf8'))
      return scan([{ ...lodash, name: 'react', currentVersion: '18.0.0', newVersion: '19.0.0' }])
    })

    try {
      const { provider, calls } = recorder([{ ...pullRequest([lodash]), head: 'buddy/update-lodash' }])
      await new Buddy(config, fixture.checkout).checkAndCloseSatisfiedPRs(provider)

      expect(calls).toEqual([])
      expect(scanned).toEqual(['{"dependencies":{"lodash":"4.17.20","react":"18.0.0"}}'])
    }
    finally {
      scanSpy.mockRestore()
    }
  })
})
