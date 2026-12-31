import type { CommandEnvelope } from '@harness/contract'
import { Database } from 'bun:sqlite'
import { emptyState, type SessionState } from '@harness/engine'
import { describe, expect, test } from 'bun:test'
import { ThreadTagStore } from '../src/thread-tags'
import { organizeThreads, threadsResult, threadsWorkspace } from '../src/threads-workspace'

const now = Date.UTC(2026, 11, 26, 12)

function session(id: number, overrides: Partial<SessionState> = {}): SessionState {
  return {
    id, workspaceId: 10, driverKind: 'claude', model: 'opus', providerSessionId: '', state: 'idle', lastSeq: id, lastActivityAt: now - id * 3_600_000,
    turns: [], checkpoints: [], followUps: { entries: [], held: false }, pendingApprovals: [], pendingInputs: [], isolate: false, worktreePath: '', branch: '',
    navigation: { title: `Thread ${id}` }, ...overrides,
  } as SessionState
}

function fixture() {
  const state = emptyState()
  for (const id of [1, 2]) state.profiles.set(id, { id, name: `Profile ${id}`, icon: '', tint: '', position: id, workspaceIds: [], mcpServers: [] })
  state.workspaces.set(10, { id: 10, profileId: 1, path: '/code/api', trusted: true })
  state.workspaces.set(11, { id: 11, profileId: 1, path: '/code/web', trusted: true })
  state.workspaces.set(20, { id: 20, profileId: 2, path: '/code/other', trusted: true })
  for (const thread of [
    session(1, { navigation: { title: 'Fix sign-in' } }),
    session(2, { workspaceId: 11, driverKind: 'codex', state: 'running' }),
    session(3, { state: 'failed' }),
    session(4, { navigation: { title: 'Old', archivedAt: 1 } }),
    session(5, { state: 'failed', navigation: { title: 'Put away', settledAt: 1 } }),
    session(6, { navigation: { title: 'Later', snoozedUntil: now + 1000 } }),
    session(9, { workspaceId: 20 }),
  ]) state.sessions.set(thread.id, thread)
  const tags = new ThreadTagStore(new Database(':memory:'))
  tags.set(1, ['auth', 'P0'])
  tags.set(2, ['P0'])
  tags.set(9, ['private'])
  const view = (query = '') => threadsWorkspace(state, new URLSearchParams(query), tags, now)
  const ids = (query = '') => view(query).groups.flatMap(group => group.rows.map(row => row.id))
  return { state, tags, view, ids }
}

describe('the Threads page', () => {
  test('lists one profile, newest first, and leaves put-away threads out until asked', () => {
    const { ids, view } = fixture()
    expect(ids()).toEqual([1, 2, 3])
    expect(ids('state=attention')).toEqual([3])
    expect(ids('state=running')).toEqual([2])
    expect(ids('state=settled')).toEqual([5])
    expect(ids('state=snoozed')).toEqual([6])
    expect(ids('state=archived')).toEqual([4])
    expect(ids('state=all')).toEqual([1, 2, 3, 4, 5, 6])
    expect(ids('state=constructor&group=toString')).toEqual([1, 2, 3])
    expect(ids('profile=2')).toEqual([9])
    expect(view().tags).toEqual([{ name: 'auth', threads: 1 }, { name: 'P0', threads: 2 }])
    expect(view().groups[0]!.rows[0]).toMatchObject({ project: 'api', agent: 'Claude Code', when: '1 hr. ago', state: 'Active' })
  })

  test('narrows by project, agent, tag, and every search word', () => {
    const { ids } = fixture()
    expect(ids('project=11')).toEqual([2])
    expect(ids('agent=codex')).toEqual([2])
    expect(ids('tag=P0')).toEqual([1, 2])
    expect(ids('q=API+sign')).toEqual([1])
    expect(ids('q=sign+web')).toEqual([])
  })

  test('groups by tag with untagged threads last', () => {
    const { view } = fixture()
    expect(view('group=tag').groups.map(group => [group.name, group.rows.map(row => row.id)])).toEqual([
      ['auth', [1]], ['P0', [1, 2]], ['No tags', [3]],
    ])
  })

  test('keeps filters, but not the last result, in links and saved views', () => {
    const { view } = fixture()
    const page = view('profile=1&tag=P0&group=project&changed=2&did=archive')
    expect(page.scope).toBe('profile=1&tag=P0&group=project')
    expect(page.action).toBe('/threads?profile=1&tag=P0&group=project')
    expect(page.groups[0]!.rows[0]!.tags[0]!.href).toBe('/threads?profile=1&tag=auth&group=project')
  })

  test('pages long lists', () => {
    const { state, view } = fixture()
    for (let id = 100; id < 250; id++) state.sessions.set(id, session(id))
    expect(view()).toMatchObject({ total: 153, pages: 2, previousHref: '', nextHref: '/threads?profile=1&page=2' })
    expect(view('page=99')).toMatchObject({ page: 2, nextHref: '' })
    expect(view('page=2').groups[0]!.rows).toHaveLength(53)
  })
})

describe('changing several threads', () => {
  const form = (action: string, threads: unknown[], tag = '') =>
    new URLSearchParams([['action', action], ['tag', tag], ...threads.map(id => ['thread', String(id)])])

  test('organizes each selected thread once and reports the ones that refuse', async () => {
    const { state, tags } = fixture()
    const sent: CommandEnvelope['command'][] = []
    const result = await organizeThreads(state, 1, tags, form('archive', [1, 1, 2, 9]), async ({ command }) => {
      if ('sessionId' in command && command.sessionId === 2) throw new Error('Stop this thread first.')
      sent.push(command)
    })
    expect(sent).toEqual([{ type: 'session.organize', sessionId: 1, action: 'archive' }])
    expect(result).toMatchObject({ changed: 1, message: '1 of 3 threads archived.', failures: [
      { title: 'Thread 2', error: 'Stop this thread first.' }, { title: 'Thread 9', error: 'This thread is no longer in this profile.' },
    ] })
  })

  test('adds and removes a tag without touching another profile', async () => {
    const { state, tags } = fixture()
    const never = async () => { throw new Error('unexpected') }
    expect(await organizeThreads(state, 1, tags, form('tag', [2, 3, 9], ' review '), never)).toMatchObject({ changed: 2 })
    expect([tags.list(2), tags.list(3), tags.list(9)]).toEqual([['P0', 'review'], ['review'], ['private']])
    expect(await organizeThreads(state, 1, tags, form('untag', [2], 'P0'), never)).toMatchObject({ changed: 1, failures: [] })
    expect(tags.list(2)).toEqual(['review'])
    expect(await organizeThreads(state, 1, tags, form('tag', [2]), never)).toMatchObject({ changed: 0, message: 'Enter a tag of 1 to 64 characters.' })
    expect(await organizeThreads(state, 1, tags, form('archive', []), never)).toMatchObject({ message: 'Select at least one thread.' })
    for (const bad of [form('toString', [1]), form('archive', ['x']), form('archive', Array.from({ length: 201 }, (_, id) => id + 1))])
      expect(await organizeThreads(state, 1, tags, bad, never)).toBeNull()
  })

  test('only repeats a result it could have produced', () => {
    expect(threadsResult(new URLSearchParams('changed=1&did=wake'))?.message).toBe('1 thread woken.')
    for (const query of ['', 'changed=0&did=archive', 'changed=3&did=toString', 'changed=1e9&did=archive'])
      expect(threadsResult(new URLSearchParams(query))).toBeUndefined()
  })
})
