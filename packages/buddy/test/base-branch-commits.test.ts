import type { GitFixture } from './fixtures/git-repo'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { chmodSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { runPostMerge } from '../src/gates/post-merge'
import { editFileOnBranch } from '../src/git/edit-file'
import { GitHubProvider } from '../src/git/github-provider'
import { GitLabProvider } from '../src/git/gitlab-provider'
import { BranchMovedError } from '../src/git/provider'
import { HISTORY_BRANCH, HISTORY_PATH, loadHistory, recordHistory } from '../src/reports'
import { Logger } from '../src/utils/logger'
import { createGitFixture } from './fixtures/git-repo'
import { InMemoryProvider } from './git/in-memory-provider'

const CHANGELOG = '# Changelog\n\n## Unreleased\n\n- Earlier entry\n'

/**
 * A commit to the base branch was force-pushed with a lease read after the
 * fetch, so whatever landed in between was erased from main.
 */
describe('commits to the base branch', () => {
  const previousDirectory = process.cwd()
  let fixture: GitFixture
  let provider: GitHubProvider

  beforeEach(() => {
    fixture = createGitFixture({ 'CHANGELOG.md': CHANGELOG })
    process.chdir(fixture.checkout)
    provider = new GitHubProvider('fixture-token', 'example', 'fixture', true)
    Object.assign(provider, {
      logger: Logger.silent(),
      commitChangesWithAPI: async () => { throw new Error('fell back to the API') },
      getFileContent: async (path: string, ref: string) => {
        try {
          return `${fixture.git(fixture.remote, 'show', `${ref}:${path}`)}\n`
        }
        catch {
          return null
        }
      },
    })
  })

  afterEach(() => {
    process.chdir(previousDirectory)
    fixture.dispose()
  })

  /** Push as somebody else right before each of Buddy's first pushes. */
  function raceWith(changes: Array<Record<string, string>>): { pushes: string[][] } {
    const pushes: string[][] = []
    const runCommand = provider.runCommand.bind(provider)
    provider.runCommand = async (command, args, token, cwd) => {
      if (command === 'git' && args[0] === 'push') {
        const change = changes[pushes.length]
        pushes.push(args)
        if (change)
          fixture.pushAsTeammate(change)
      }
      return runCommand(command, args, token, cwd)
    }
    return { pushes }
  }

  const show = (path: string): string => fixture.git(fixture.remote, 'show', `main:${path}`)

  it('success case - a commit that lands in between is kept', async () => {
    const { pushes } = raceWith([{ 'feature.ts': 'export {}' }])

    await editFileOnBranch(provider, { branch: 'main', path: 'notes.md', message: 'docs: note', edit: () => 'noted\n' })

    expect(show('notes.md')).toBe('noted')
    expect(show('feature.ts')).toBe('export {}')
    expect(pushes).toHaveLength(2)
    expect(pushes.flat().some(arg => arg.startsWith('--force'))).toBe(false)
  }, 20_000)

  it('success case - an entry added to the same file in between is kept', async () => {
    raceWith([{ 'CHANGELOG.md': CHANGELOG.replace('- Earlier', '- Someone else\'s entry\n- Earlier') }])
    const pr = { number: 7, title: 'Add search', body: '', url: '', base: 'main' }

    const outcome = await runPostMerge(provider, pr as never, { changelog: { enabled: true } }, { baseBranch: 'main', logger: Logger.silent() })

    expect(outcome.performed).toEqual(['changelog'])
    const written = show('CHANGELOG.md')
    for (const entry of ['Add search (#7)', 'Someone else\'s entry', 'Earlier entry'])
      expect(written).toContain(entry)
  }, 20_000)

  it('failure case - gives up on a branch that never stops moving', async () => {
    raceWith(Array.from({ length: 9 }, (_, index) => ({ 'feature.ts': String(index) })))

    await expect(editFileOnBranch(provider, { branch: 'main', path: 'notes.md', message: 'docs: note', edit: () => 'noted\n' }))
      .rejects.toThrow(BranchMovedError)
  }, 30_000)

  it('failure case - a protected branch is reported, and nothing is retried', async () => {
    const hook = join(fixture.remote, 'hooks', 'pre-receive')
    writeFileSync(hook, '#!/bin/sh\necho "GH006: Protected branch update failed" >&2\nexit 1\n')
    chmodSync(hook, 0o755)
    const { pushes } = raceWith([])
    const pr = { number: 7, title: 'Add search', body: '', url: '', base: 'main' }

    const outcome = await runPostMerge(provider, pr as never, { changelog: { enabled: true } }, { baseBranch: 'main', logger: Logger.silent() })

    expect(outcome.skipped).toEqual([{ action: 'changelog', reason: 'main takes no direct commits' }])
    expect(pushes).toHaveLength(1)
  }, 20_000)
})

describe('GitLab commits to the base branch', () => {
  const realFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = realFetch
  })

  it('success case - names the commit it edits, and starts over when GitLab refuses it', async () => {
    const bodies: Array<{ actions: Array<{ last_commit_id?: string }> }> = []
    let reads = 0
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      if (init?.method !== 'POST') {
        const content = Buffer.from(`version ${++reads > 2 ? 2 : 1}\n`).toString('base64')
        return Response.json({ content, encoding: 'base64', last_commit_id: reads > 2 ? 'second' : 'first' })
      }
      bodies.push(JSON.parse(String(init.body)))
      return bodies.length === 1
        ? Response.json({ message: 'You are attempting to update a file that has changed since you started editing it.' }, { status: 400 })
        : Response.json({ id: 'done' })
    }) as unknown as typeof fetch
    const provider = new GitLabProvider('fixture-token', 'example', 'fixture', undefined, Logger.silent())

    await editFileOnBranch(provider, { branch: 'main', path: 'notes.md', message: 'docs: note', edit: current => `${current}noted\n` })

    expect(bodies.map(body => body.actions[0]!.last_commit_id)).toEqual(['first', 'second'])
  })
})

describe('report history on a protected branch', () => {
  const snapshot = {
    period: '30d',
    generatedAt: '2026-12-01T00:00:00.000Z',
    health: { outdated: 1, majorBehind: 0, vulnerable: 0, deprecated: 0, byEcosystem: {} },
    activity: { opened: 1, merged: 1, mergeRate: 1 },
  } as never

  class ProtectedProvider extends InMemoryProvider {
    override async commitChanges(...args: Parameters<InMemoryProvider['commitChanges']>): Promise<void> {
      if (args[0] === 'main')
        throw new Error('GH013: Repository rule violations found for refs/heads/main')
      return super.commitChanges(...args)
    }
  }

  it('success case - it is kept on a branch of its own and read back from there', async () => {
    const provider = new ProtectedProvider()

    await recordHistory(provider, 'main', snapshot, Logger.silent())
    await recordHistory(provider, 'main', snapshot, Logger.silent())

    expect(await provider.getFileContent(HISTORY_PATH, HISTORY_BRANCH)).toContain('30d')
    expect(await loadHistory(provider, 'main', Logger.silent())).toHaveLength(2)
  })

  it('edge case - any other refusal is an error, not a reason to branch off', async () => {
    const provider = new InMemoryProvider()
    provider.commitChanges = async () => { throw new Error('HTTP 502') }

    await expect(recordHistory(provider, 'main', snapshot, Logger.silent())).rejects.toThrow('502')
    expect(await provider.branchExists(HISTORY_BRANCH)).toBe(false)
  })
})
