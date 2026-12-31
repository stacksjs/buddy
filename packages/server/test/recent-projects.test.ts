import { expect, it } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { recentProjects } from '../src/recent-projects'
import { scanProjectThreadImport } from '../src/project-history-import'
import { nativeHistoryScope, nativeImportedConversation } from '../src/native-history-scope'
import { readNativeHistoryLines } from '../src/native-usage'
import { workspaceGitEnvironment } from '../src/git-environment'

it('discovers recent projects from native history without importing sessions', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-recent-projects-')))
  const now = Date.now()
  try {
    const repo = join(root, 'repository')
    const folder = join(root, 'folder')
    const alias = join(root, 'alias')
    const registered = join(root, 'registered')
    const old = join(root, 'old')
    const external = join(root, 'external')
    for (const directory of [join(repo, '.git'), folder, registered, old, external]) mkdirSync(directory, { recursive: true })
    symlinkSync(repo, alias, 'junction')
    function history(file: string, row: object, age: number): string {
      const path = join(root, file)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, JSON.stringify(row) + '\n')
      utimesSync(path, new Date(now - age), new Date(now - age))
      return path
    }
    history('claude/project/repository.jsonl', { type: 'user', cwd: alias, sessionId: 'fixture-repeated', message: 'private prompt' }, 2_000)
    history('claude/backup/repository.jsonl', { type: 'user', cwd: repo, sessionId: 'fixture-repeated' }, 3_000)
    history('claude/project/sidechain.jsonl', { type: 'user', cwd: repo, sessionId: 'fixture-sidechain', isSidechain: true }, 0)
    history('claude/project/registered.jsonl', { type: 'user', cwd: registered }, 0)
    history('claude/project/old.jsonl', { type: 'user', cwd: old }, 31 * 86_400_000)
    history('codex/2026/11/29/repository.jsonl', { type: 'session_meta', payload: { cwd: repo, id: 'fixture-repeated' } }, 1_000)
    history('codex/2026/11/29/deleted.jsonl', { type: 'session_meta', payload: { cwd: join(root, 'deleted') } }, 0)
    history('pi/folder.jsonl', { type: 'session', cwd: folder, id: 'fixture-pi' }, 0)
    const other = history('outside/external.jsonl', { type: 'session', cwd: external }, 0)
    symlinkSync(other, join(root, 'pi', 'linked.jsonl'))
    writeFileSync(join(root, 'pi', 'broken.jsonl'), '{malformed}\n')

    const result = await recentProjects([
      { provider: 'claude', directories: [join(root, 'claude')] },
      { provider: 'codex', directories: [join(root, 'codex')] },
      { provider: 'pi', directories: [join(root, 'pi')] },
    ], new Set([registered]), now)
    expect(result.incomplete).toBe(true)
    expect(result.projects.map(({ path, name, providers, git }) => ({ path, name, providers, git }))).toEqual([
      { path: repo, name: 'repository', providers: ['claude', 'codex'], git: true },
      { path: folder, name: 'folder', providers: ['pi'], git: false },
    ])
    expect(JSON.stringify(result)).not.toContain('private prompt')
    expect(result.projects.map(project => project.threadCount)).toEqual([2, 1])
    expect(JSON.stringify(result)).not.toContain('fixture-repeated')
  }
  finally { rmSync(root, { recursive: true, force: true }) }
})

it('counts linked checkout history toward the main checkout and keeps bare worktrees independent', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-recent-worktrees-')))
  const main = join(root, 'notebook-main')
  const linked = join(root, 'detached notebook')
  const sibling = join(root, 'notebook-feature')
  const bare = join(root, 'mirror.git')
  const first = join(root, 'mirror-one')
  const second = join(root, 'mirror-two')
  const history = join(root, 'history')
  const now = Date.now()
  function git(cwd: string, ...args: string[]): void {
    execFileSync('git', args, { cwd, env: workspaceGitEnvironment(), stdio: 'pipe' })
  }

  try {
    mkdirSync(main)
    mkdirSync(history)
    git(main, 'init', '-qb', 'main')
    git(main, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-qm', 'Fixture history')
    git(main, 'worktree', 'add', '-q', '--detach', linked)
    git(main, 'worktree', 'add', '-qb', 'notes', sibling)
    git(root, 'clone', '-q', '--bare', main, bare)
    git(bare, 'worktree', 'add', '-q', '--detach', first)
    git(bare, 'worktree', 'add', '-qb', 'other', second)

    for (const [index, folder] of [linked, sibling, first, second].entries()) {
      const file = join(history, 'agent-' + index + '.jsonl')
      const modified = new Date(now - 1000 * index)
      writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { cwd: folder } }) + '\n')
      utimesSync(file, modified, modified)
    }

    const sources = [{ provider: 'codex' as const, directories: [history] }]
    const result = await recentProjects(sources, new Set(), now)
    expect(result.incomplete).toBe(false)
    expect(result.projects.map(project => project.path)).toEqual([main, first, second])
    expect(result.projects[0]?.lastActiveAt).toBeCloseTo(now, -1)
    expect(result.projects.every(project => project.git)).toBe(true)

    const known = await recentProjects(sources, new Set([main]), now)
    expect(known.projects.map(project => project.path)).toEqual([first, second])
  }
  finally { rmSync(root, { recursive: true, force: true }) }
})

it('identifies clones by their origin without returning remote credentials', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-recent-clones-')))
  const history = join(root, 'history')
  const remotes = [
    ['notebook', 'https://fixture:opaque-token@github.com/Fixture/Notebook.git?token=query-secret'],
    ['notebook-copy', 'git@github.com:fixture/notebook.git'],
    ['another-host', 'ssh://git@gitlab.com/fixture/notebook'],
    ['project-ssh', 'git@ssh.dev.azure.com:v3/Fixture/Team/Project.git'],
    ['project-web', 'https://dev.azure.com/fixture/team/_git/project.git'],
    ['workspace-ssh', 'git@altssh.bitbucket.org:Fixture/workspace.git'],
    ['workspace-web', 'https://bitbucket.org/fixture/workspace.git'],
  ] as const
  try {
    mkdirSync(history)
    for (const [index, [name, origin]] of remotes.entries()) {
      const path = join(root, name)
      mkdirSync(path)
      const git = (...args: string[]) => execFileSync('git', args, { cwd: path, env: workspaceGitEnvironment(), stdio: 'pipe' })
      git('init', '-q')
      git('remote', 'add', 'origin', origin)
      writeFileSync(join(history, 'clone-' + index + '.jsonl'), JSON.stringify({ type: 'session', cwd: path }) + '\n')
    }
    const result = await recentProjects([{ provider: 'pi', directories: [history] }], new Set())
    const projects = new Map(result.projects.map(folder => [folder.name, folder.repository]))
    expect(projects.get('notebook')).toEqual({ key: 'github.com/fixture/notebook', label: 'fixture/notebook' })
    expect(projects.get('notebook-copy')).toEqual(projects.get('notebook'))
    expect(projects.get('another-host')).toEqual({ key: 'gitlab.com/fixture/notebook', label: 'gitlab.com/fixture/notebook' })
    expect(projects.get('project-ssh')).toEqual(projects.get('project-web'))
    expect(projects.get('project-web')?.key).toBe('dev.azure.com/fixture/team/_git/project.git')
    expect(projects.get('workspace-ssh')).toEqual(projects.get('workspace-web'))
    expect(projects.get('workspace-web')?.key).toBe('bitbucket.org/fixture/workspace')
    expect(JSON.stringify(result)).not.toMatch(/opaque-token|query-secret/)
  }
  finally { rmSync(root, { recursive: true, force: true }) }
})

it('reads Codex prompts once and imports only the active branch in Pi', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-import-project-')))
  const project = join(root, 'project')
  const codex = join(root, 'codex')
  const pi = join(root, 'pi')
  try {
    for (const directory of [project, codex, pi]) mkdirSync(directory)
    function jsonl(path: string, rows: object[]) {
      writeFileSync(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
    }
    jsonl(join(codex, 'rollout.jsonl'), [
      { type: 'session_meta', payload: { id: 'codex-fixture', cwd: project } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Find the duplicate.' }] } },
      { type: 'event_msg', payload: { type: 'user_message', message: 'Find the duplicate.' } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'One prompt.' }] } },
    ])
    jsonl(join(pi, 'session.jsonl'), [
      { type: 'session', id: 'pi-fixture', cwd: project },
      { type: 'message', id: 'a', parentId: null, message: { role: 'user', content: 'Which branch?' } },
      { type: 'message', id: 'b', parentId: 'a', message: { role: 'assistant', content: 'Stale branch.' } },
      { type: 'message', id: 'c', parentId: 'a', message: { role: 'assistant', content: 'Current branch.' } },
    ])
    jsonl(join(pi, 'other.jsonl'), [
      { type: 'session', id: 'foreign', cwd: root },
      { type: 'message', message: { role: 'user', content: 'Foreign prompt.' } },
      { type: 'message', message: { role: 'assistant', content: 'Foreign reply.' } },
    ])
    const result = await scanProjectThreadImport([
      { provider: 'codex', directories: [codex] },
      { provider: 'pi', directories: [pi] },
    ], project, AbortSignal.timeout(5_000))
    expect(result.incomplete).toBe(false)
    expect(result.threads.map(thread => [thread.provider, thread.history.turns]).sort()).toEqual([
      ['codex', [{ prompt: 'Find the duplicate.', response: 'One prompt.' }]],
      ['pi', [{ prompt: 'Which branch?', response: 'Current branch.' }]],
    ])
  }
  finally { rmSync(root, { recursive: true, force: true }) }
})

it('does not guess a Codex account when two credential homes share the transcript store', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-import-shared-codex-')))
  const project = join(root, 'project')
  const work = join(root, 'work-account')
  const personal = join(root, 'personal-account')
  const shared = join(root, 'shared')
  const sessions = join(shared, 'sessions')
  try {
    for (const directory of [project, work, personal, sessions]) mkdirSync(directory, { recursive: true })
    const accounts = await Promise.all([work, personal].map(async (home, index) => ({
      providerInstanceId: index + 1,
      scope: await nativeHistoryScope('codex', project, { home, codexSharedHome: shared }),
    })))
    const id = '19812f41-0516-4a87-a34a-02944483af7d'
    const candidate = { provider: 'codex' as const, cwd: project, id, path: join(sessions, id + '.jsonl'), size: 0, lastActiveAt: 1 }
    expect(await nativeImportedConversation(candidate, project, accounts.slice(0, 1))).toMatchObject({
      providerInstanceId: 1, native: { sessionId: id },
    })
    expect(await nativeImportedConversation(candidate, project, accounts)).toBeUndefined()
  }
  finally { rmSync(root, { recursive: true, force: true }) }
})

it('discovers compressed Codex archives and retains the opening and latest exchanges of a long history', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-import-compressed-codex-')))
  const project = join(root, 'project')
  const archive = join(root, 'archived_sessions')
  try {
    mkdirSync(project)
    mkdirSync(archive)
    const rows: object[] = [{ type: 'session_meta', payload: { id: 'compressed-fixture', cwd: project } }]
    for (let index = 0; index < 104; index++) {
      rows.push({ type: 'event_msg', payload: { type: 'user_message', message: 'Prompt ' + index } })
      rows.push({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: 'Reply ' + index } })
    }
    const archiveBytes = (records: object[]) => Bun.zstdCompressSync(new TextEncoder().encode(records.map(row => JSON.stringify(row)).join('\n') + '\n'))
    writeFileSync(join(archive, 'conversation.jsonl.zst'), archiveBytes(rows))
    writeFileSync(join(archive, 'corrupt.jsonl.zst'), 'Corrupt zstd data')
    const sources = [{ provider: 'codex' as const, directories: [archive] }]
    const discovered = await recentProjects(sources, new Set())
    expect(discovered.projects).toMatchObject([{ path: project, threadCount: 1 }])
    const imported = await scanProjectThreadImport(sources, project, AbortSignal.timeout(5_000))
    expect(imported.incomplete).toBe(true)
    expect(imported.threads).toHaveLength(1)
    const history = imported.threads[0]?.history
    expect(history).toMatchObject({ title: 'Prompt 0', omittedTurns: 4 })
    expect(history?.turns).toHaveLength(100)
    expect(history?.turns[0]).toEqual({ prompt: 'Prompt 0', response: 'Reply 0' })
    expect(history?.turns[1]).toEqual({ prompt: 'Prompt 5', response: 'Reply 5' })
    expect(history?.turns.at(-1)).toEqual({ prompt: 'Prompt 103', response: 'Reply 103' })
    const scan = { incomplete: false }
    const prefix: string[] = []
    const prefixBytes = Buffer.byteLength(JSON.stringify(rows[0])) + 8
    for await (const line of readNativeHistoryLines(join(archive, 'conversation.jsonl.zst'), scan, prefixBytes))
      prefix.push(line)
    expect(prefix).toHaveLength(1)
    expect(scan.incomplete).toBe(true)
  }
  finally { rmSync(root, { recursive: true, force: true }) }
})
