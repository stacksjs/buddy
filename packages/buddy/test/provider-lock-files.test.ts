import type { GitProvider } from '../src/git/provider'
import type { FakeRepo } from './git/fake-api'
import type { GitFixture } from './fixtures/git-repo'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { Buffer } from 'node:buffer'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { BitbucketProvider } from '../src/git/bitbucket-provider'
import { GitLabProvider } from '../src/git/gitlab-provider'
import { LockfileRegenerationError, outdatedLockFiles, withLockFiles } from '../src/git/lock-files'
import { Logger } from '../src/utils/logger'
import { withBaseSnapshot } from '../src/utils/worktree'
import { createGitFixture } from './fixtures/git-repo'
import { bitbucketApi, createRepo, gitlabApi } from './git/fake-api'

const realFetch = globalThis.fetch
const manifest = (folder: string): string => JSON.stringify({ name: 'lock-test', dependencies: { fixture: `file:./${folder}` } })
const logger = Logger.silent()

let fixture: GitFixture

beforeEach(() => {
  fixture = createGitFixture({
    'before/package.json': '{"name":"fixture","version":"1.0.0"}',
    'after/package.json': '{"name":"fixture","version":"2.0.0"}',
    'package.json': manifest('before'),
  })
  Bun.spawnSync([process.execPath, 'install', '--lockfile-only', '--ignore-scripts'], { cwd: fixture.checkout })
  fixture.git(fixture.checkout, 'add', 'bun.lock')
  fixture.git(fixture.checkout, 'commit', '--quiet', '-m', 'Lock')
  fixture.git(fixture.checkout, 'push', '--quiet', 'origin', 'HEAD:main')
})

afterEach(() => {
  globalThis.fetch = realFetch
  fixture.dispose()
})

const platforms: Array<[string, (repo: FakeRepo) => typeof fetch, () => GitProvider]> = [
  ['GitLab', gitlabApi, () => new GitLabProvider('t', 'group', 'repo', 'https://gitlab.test/api/v4', logger, fixture.checkout)],
  ['Bitbucket', bitbucketApi, () => new BitbucketProvider('t', 'workspace', 'repo', 'https://api.bitbucket.test/2.0', logger, fixture.checkout)],
]

describe.each(platforms)('lock files on %s', (_name, api, create) => {
  it('are committed with the manifest that changed', async () => {
    const repo = createRepo()
    repo.branches.get('main')!.set('package.json', manifest('before')).set('bun.lock', 'stale')
    globalThis.fetch = api(repo)

    await create().commitChanges('buddy/update', 'chore(deps): update fixture', [
      { path: 'package.json', type: 'update', content: manifest('after') },
    ], 'main')

    const branch = repo.branches.get('buddy/update')!
    expect(branch.get('package.json')).toBe(manifest('after'))
    expect(branch.get('bun.lock')).toContain('fixture@file:after')
    // The checkout somebody may be working in is left as it was.
    expect(fixture.git(fixture.checkout, 'status', '--porcelain')).toBe('')
    expect(fixture.git(fixture.checkout, 'worktree', 'list').split('\n')).toHaveLength(1)
  })

  it('stop the commit when they cannot be regenerated', async () => {
    const repo = createRepo()
    globalThis.fetch = api(repo)

    await expect(create().commitChanges('buddy/update', 'chore(deps): update', [
      { path: 'package.json', type: 'update', content: manifest('nowhere') },
    ], 'main')).rejects.toBeInstanceOf(LockfileRegenerationError)
    expect(repo.branches.has('buddy/update')).toBe(false)
  })
})

describe('withLockFiles', () => {
  it('leaves changes without a manifest alone', async () => {
    const files = [{ path: 'CHANGELOG.md', type: 'update' as const, content: 'x' }]
    expect(await withLockFiles(files, { projectPath: '/nowhere', baseBranch: 'main', logger })).toBe(files)
  })

  it('refuses to guess outside a git checkout', async () => {
    const root = await mkdtemp(join(tmpdir(), 'buddy-no-git-'))
    const files = [{ path: 'package.json', type: 'update' as const, content: '{}' }]
    const context = { projectPath: root, baseBranch: 'main', logger }
    try {
      // Nothing to keep in step when the project commits no lock file.
      expect(await withLockFiles(files, context)).toBe(files)
      await Bun.write(join(root, 'bun.lock'), '{}')
      await expect(withLockFiles(files, context)).rejects.toThrow('bun.lock')
      expect(await readdir(root)).toEqual(['bun.lock'])
    }
    finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('outdatedLockFiles', () => {
  const change = (content: string) => [{ path: 'package.json', type: 'update' as const, content }]
  const inSnapshot = <T>(use: Parameters<typeof withBaseSnapshot<T>>[1]): Promise<T> =>
    withBaseSnapshot({ projectPath: fixture.checkout, baseBranch: 'main', logger }, use)

  it('names a lock file the change alters', async () => {
    expect(await inSnapshot(snapshot => outdatedLockFiles(['bun.lock'], change(manifest('after')), snapshot))).toEqual(['bun.lock'])
  })

  it('leaves out one the change does not reach', async () => {
    const described = JSON.stringify({ ...JSON.parse(manifest('before')), description: 'Not in any lock file' })
    expect(await inSnapshot(snapshot => outdatedLockFiles(['bun.lock'], change(described), snapshot))).toEqual([])
  })

  it('leaves the snapshot as it found it', async () => {
    const content = await inSnapshot(async (snapshot) => {
      await outdatedLockFiles(['bun.lock'], change(manifest('after')), snapshot)
      return Promise.all(['package.json', 'bun.lock'].map(path => Bun.file(join(snapshot.path, path)).text()))
    })
    expect(content[0]).toBe(manifest('before'))
    expect(content[1]).toContain('fixture@file:before')
  })

  it('fails when the package manager does, and still cleans up', async () => {
    await inSnapshot(async (snapshot) => {
      await expect(outdatedLockFiles(['bun.lock'], change(manifest('nowhere')), snapshot)).rejects.toBeInstanceOf(LockfileRegenerationError)
      expect(await Bun.file(join(snapshot.path, 'package.json')).text()).toBe(manifest('before'))
    })
  })

  it('takes the word of the paths where there is no checkout to try it in', async () => {
    const snapshot = { path: '/nowhere', isolated: false, reset: async () => {} }
    expect(await outdatedLockFiles(['pantry.lock'], change('{}'), snapshot)).toEqual(['pantry.lock'])
  })
})

describe('binary content', () => {
  const bytes = Buffer.from([0, 255, 10, 128])
  const file = { path: 'bun.lockb', type: 'update' as const, content: bytes.toString('base64'), encoding: 'base64' as const }

  it('is declared as such to GitLab', async () => {
    let actions: unknown
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      if (init?.method !== 'POST')
        return new Response('{}', { status: 404 })
      actions = JSON.parse(String(init.body)).actions
      return Response.json({ id: 'sha' })
    }) as unknown as typeof fetch

    await new GitLabProvider('t', 'g', 'r', undefined, logger).commitChanges('feature', 'msg', [file], 'main')
    expect(actions).toEqual([{ action: 'create', file_path: 'bun.lockb', content: file.content, encoding: 'base64' }])
  })

  it('is uploaded to Bitbucket byte for byte', async () => {
    let form: FormData | undefined
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      if (init?.method !== 'POST')
        return new Response('{}', { status: 404 })
      expect(new Headers(init.headers).has('Content-Type')).toBe(false)
      form = init.body as FormData
      return new Response(null, { status: 201 })
    }) as unknown as typeof fetch

    await new BitbucketProvider('t', 'w', 'r', undefined, logger).commitChanges('feature', 'msg', [file], 'main')
    expect(form!.get('branch')).toBe('feature')
    expect(Buffer.from(await (form!.get('/bun.lockb') as Blob).arrayBuffer())).toEqual(bytes)
  })
})
