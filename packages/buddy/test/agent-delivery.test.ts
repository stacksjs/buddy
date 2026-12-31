import type { AiClient, AiResponse } from '../src/ai/types'
import type { GitProvider } from '../src/git/provider'
import type { BuddyConfig, PullRequest } from '../src/types'
import type { GitFixture } from './fixtures/git-repo'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { chmodSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import * as ai from '../src/ai'
import { runBuild } from '../src/agent/build'
import { assertSafeToInstall, readChangedFiles, takeBaseline, UnsafeInstallError } from '../src/agent/changes'
import { runFixCi } from '../src/ci/run'
import { NO_CAPABILITIES } from '../src/git/provider'
import { Logger } from '../src/utils/logger'
import { createGitFixture } from './fixtures/git-repo'
import { InMemoryProvider } from './git/in-memory-provider'

const TYPE_ERROR_LOG = `src/app.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.`
const logger = Logger.silent()

let fixture: GitFixture

beforeEach(() => {
  fixture = createGitFixture({
    'package.json': JSON.stringify({ name: 'app', scripts: { test: 'grep -q fixed app.txt' } }),
    'app.txt': 'broken\n',
    'old.txt': 'old\n',
  })
})
afterEach(() => fixture.dispose())

const path = (name: string): string => join(fixture.checkout, name)

/** A model that does its work while answering, then says so. */
function worker(work: () => void, stopReason: AiResponse['stopReason'] = 'end'): AiClient {
  return {
    provider: 'anthropic',
    model: 'test',
    tokensUsed: 0,
    async complete(): Promise<AiResponse> {
      work()
      return { text: 'Swapped the text.', toolCalls: [], stopReason, usage: { inputTokens: 1, outputTokens: 1 }, model: 'test' }
    },
  }
}

/** Real isolation where it exists, so these cover both ways of running tests. */
const allowUnisolatedCommands = process.platform !== 'linux'

describe('updating lock files after an agent', () => {
  const check = async (files: Record<string, string>): Promise<void> => {
    const baseline = await takeBaseline(fixture.checkout)
    for (const [name, content] of Object.entries(files))
      writeFileSync(path(name), content)
    await assertSafeToInstall(fixture.checkout, baseline.commit, await baseline.changes())
  }

  it('success case - allows versions from a registry, and settings nothing is installed with', async () => {
    await check({ 'package.json': JSON.stringify({ name: 'app', dependencies: { 'zod': '^3.0.0', 'pad': 'npm:left-pad@1', '@acme/ui': 'workspace:*' } }) })
    fixture.git(fixture.checkout, 'checkout', '--quiet', '--', '.')
    await check({ '.npmrc': 'fund=false\n' })
  })

  it.each([
    ['.npmrc', { '.npmrc': 'git=./evil.sh\n' }],
    ['.pnpmfile.cjs', { '.pnpmfile.cjs': 'evil()' }],
    ['.yarnrc.yml', { '.yarnrc.yml': 'yarnPath: ./evil.js\n' }],
  ])('failure case - refuses a manifest changed together with %s', async (name, files) => {
    const dependencies = { zod: '^3.0.0' }
    const refused = check({ ...files, 'package.json': JSON.stringify({ dependencies }) })
    await expect(refused).rejects.toThrow(UnsafeInstallError)
    await expect(refused).rejects.toThrow(name)
  })

  it.each([
    ['a repository', { dependencies: { evil: 'evil/evil' } }],
    ['a URL', { overrides: { a: { b: 'git+https://evil.test/b' } } }],
    ['another package manager', { packageManager: 'yarn@https://evil.test/yarn.js' }],
  ])('failure case - refuses to install from %s it added', async (_, manifest) => {
    await expect(check({ 'package.json': JSON.stringify(manifest) })).rejects.toThrow(UnsafeInstallError)
  })

  it('failure case - opens no pull request, and says what a person has to do', async () => {
    const provider = new InMemoryProvider()
    const result = await runBuild({
      ai: worker(() => {
        writeFileSync(path('package.json'), JSON.stringify({ dependencies: { zod: '^3.0.0' } }))
        writeFileSync(path('.npmrc'), 'git=./evil.sh\n')
      }),
      provider,
      issue: { number: 7, title: 'Add zod' },
      workspace: fixture.checkout,
      baseBranch: 'main',
      logger,
    } as Parameters<typeof runBuild>[0])

    expect(result.pullRequest).toBeUndefined()
    expect(result.comment).toContain('`.npmrc`')
    expect(await provider.getPullRequests('all')).toEqual([])
  })
})

describe('tracking what an agent changed', () => {
  it('sees every kind of change, committed or not', async () => {
    writeFileSync(path('mine.txt'), 'already here')
    const baseline = await takeBaseline(fixture.checkout)

    writeFileSync(path('app.txt'), 'fixed\n')
    writeFileSync(path('new file.txt'), 'new\n')
    rmSync(path('old.txt'))
    fixture.git(fixture.checkout, 'commit', '--quiet', '-m', 'the agent committed', 'app.txt')

    expect((await baseline.changes()).sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: 'app.txt', type: 'update' },
      { path: 'new file.txt', type: 'create' },
      { path: 'old.txt', type: 'delete' },
    ])
  })

  it('reads binaries faithfully and never follows a link', async () => {
    const baseline = await takeBaseline(fixture.checkout)
    const bytes = new Uint8Array([0, 255, 128])
    writeFileSync(path('icon.png'), bytes)
    symlinkSync('/etc/hosts', path('link.txt'))

    expect(await readChangedFiles(fixture.checkout, await baseline.changes())).toEqual([
      { path: 'icon.png', type: 'create', content: Buffer.from(bytes).toString('base64'), encoding: 'base64' },
    ])
  })
})

describe('fix-ci', () => {
  let comments: string[]

  function repair(client: AiClient, overrides: { headSha?: string, branch?: string, config?: BuddyConfig } = {}): Promise<string> {
    comments = []
    const pr = { number: 7, title: 'x', body: '', head: 'feature', base: 'main', state: 'open' } as PullRequest
    const provider = {
      capabilities: () => ({ ...NO_CAPABILITIES, ciLogs: true }),
      getPullRequests: async () => [pr],
      getPullRequestHeadSha: async () => overrides.headSha ?? fixture.git(fixture.checkout, 'rev-parse', 'HEAD'),
      getWorkflowRunLogs: async () => TYPE_ERROR_LOG,
      createComment: async (_number: number, body: string) => { comments.push(body) },
      updatePullRequest: async () => pr,
    } as unknown as GitProvider

    const create = spyOn(ai, 'createAiClient').mockReturnValue(client)
    return runFixCi({ config: overrides.config ?? { ai: { allowUnisolatedCommands } }, provider, prNumber: 7, runId: 1, workspace: fixture.checkout, logger })
      .finally(() => create.mockRestore())
  }

  beforeEach(() => {
    fixture.git(fixture.checkout, 'checkout', '--quiet', '-b', 'feature')
    fixture.git(fixture.checkout, 'push', '--quiet', 'origin', 'feature')
  })

  const remote = (file: string): string => fixture.git(fixture.remote, 'show', `feature:${file}`)

  it('pushes a repair the tests agree with, as one commit', async () => {
    const status = await repair(worker(() => {
      writeFileSync(path('app.txt'), 'fixed\n')
      rmSync(path('old.txt'))
      fixture.git(fixture.checkout, 'commit', '--quiet', '-am', 'wip')
      writeFileSync(path('note.txt'), 'why\n')
    }))

    expect(status).toBe('agent-fix (fixed)')
    expect(remote('app.txt')).toBe('fixed')
    expect(fixture.git(fixture.remote, 'log', '--format=%s', 'main..feature')).toBe('fix: repair the failing CI run')
    expect(fixture.git(fixture.remote, 'diff', '--name-status', 'main', 'feature')).toBe('M\tapp.txt\nA\tnote.txt\nD\told.txt')
    expect(comments[0]).toContain('Pushed a commit changing')
  })

  it('does not push one they disagree with', async () => {
    const status = await repair(worker(() => writeFileSync(path('app.txt'), 'still broken\n')))

    expect(status).toBe('agent-fix')
    expect(remote('app.txt')).toBe('broken')
    expect(comments[0]).toContain('tests still fail')
  })

  it.if(process.platform !== 'linux')('does not push one whose tests could not be run', async () => {
    await repair(worker(() => writeFileSync(path('app.txt'), 'fixed\n')), { config: {} })

    expect(remote('app.txt')).toBe('broken')
    expect(comments[0]).toContain('but did not push it. Commands cannot be isolated')
  })

  it('does not call an explanation or an interrupted run a fix', async () => {
    expect(await repair(worker(() => {}))).toBe('agent-fix')
    expect(comments[0]).toContain('No files were changed')

    expect(await repair(worker(() => writeFileSync(path('app.txt'), 'fixed\n'), 'max_tokens'))).toBe('agent-fix')
    expect(comments[0]).toContain('nothing was pushed')
    expect(remote('app.txt')).toBe('broken')
  })

  it('reports a push that was refused', async () => {
    const hook = join(fixture.remote, 'hooks', 'pre-receive')
    writeFileSync(hook, '#!/bin/sh\nexit 1\n')
    chmodSync(hook, 0o755)

    expect(await repair(worker(() => writeFileSync(path('app.txt'), 'fixed\n')))).toBe('agent-fix')
    expect(comments[0]).toContain('could not push')
  })

  it('changes nothing when something else is checked out', async () => {
    let asked = false
    const status = await repair(worker(() => { asked = true }), { headSha: 'f'.repeat(40) })

    expect(asked).toBe(false)
    expect(status).toBe('reported')
    expect(comments[0]).toContain('something else checked out')
  })
})

describe('building an issue', () => {
  let provider: InMemoryProvider
  const build = (client: AiClient) => runBuild({
    provider,
    issue: { number: 12, title: 'Fix the text' },
    ai: client,
    workspace: fixture.checkout,
    baseBranch: 'main',
    allowUnisolatedCommands,
    logger,
  })

  beforeEach(async () => {
    provider = new InMemoryProvider()
    await provider.commitChanges('main', 'seed', [{ path: 'app.txt', type: 'create', content: 'broken\n' }], 'main')
  })

  it('opens a draft pull request, and updates it when asked again', async () => {
    const { pullRequest, comment } = await build(worker(() => writeFileSync(path('app.txt'), 'fixed\n')))

    expect(pullRequest).toMatchObject({ head: 'buddy/issue-12', base: 'main', draft: true })
    expect(pullRequest!.body).toStartWith('Closes #12.')
    expect(pullRequest!.body).toContain('Swapped the text.')
    expect(pullRequest!.body).toContain('tests pass')
    expect(comment).toContain(`#${pullRequest!.number}`)
    expect(await provider.getFileContent('app.txt', 'buddy/issue-12')).toBe('fixed\n')

    fixture.git(fixture.checkout, 'checkout', '--quiet', '--', '.')
    const again = await build(worker(() => writeFileSync(path('app.txt'), 'nope\n')))
    expect(again.pullRequest!.number).toBe(pullRequest!.number)
    expect(again.pullRequest!.body).toContain('do **not** pass with these changes, and did not without them either')
  })

  it('opens none without a finished change', async () => {
    const idle = await build(worker(() => {}))
    expect(idle).toEqual({ changedFiles: [], comment: 'Swapped the text.' })

    const interrupted = await build(worker(() => writeFileSync(path('app.txt'), 'half'), 'max_tokens'))
    expect(interrupted.comment).toContain('could not finish')
    expect(await provider.getPullRequests('open')).toEqual([])
  })

  it('does not write over what landed in the meantime', async () => {
    const { pullRequest, comment } = await build(worker(() => {
      fixture.pushAsTeammate({ 'app.txt': 'theirs\n' })
      writeFileSync(path('app.txt'), 'fixed\n')
    }))

    expect(pullRequest).toBeUndefined()
    expect(comment).toContain('`app.txt`')
  })
})
