import type { CommandEnvelope, ThreadOrganizationAction } from '@harness/contract'
import type { HarnessState, SessionState } from '@harness/engine'
import type { ThreadTagStore } from './thread-tags'
import { providerNames, snoozeUntilWoken, threadDisplayTitle } from '@harness/contract'
import { isTurnActive, threadShelf } from '@harness/engine'
import { basename } from 'node:path'
import { validateThreadTag } from './thread-tags'

const PAGE_SIZE = 100
const MAX_SELECTED = 200

const stateFilters = {
  active: 'Active', attention: 'Needs attention', running: 'Running', failed: 'Failed',
  settled: 'Settled', snoozed: 'Snoozed', archived: 'Archived', all: 'All threads',
} as const
type StateFilter = keyof typeof stateFilters
const groupings = { none: 'No grouping', project: 'Project', tag: 'Tag', agent: 'Agent', state: 'State' } as const
type Grouping = keyof typeof groupings

function failed(session: SessionState): boolean {
  return session.state === 'failed' || session.turns.at(-1)?.status === 'failed'
}

function needsAttention(session: SessionState): boolean {
  return session.pendingApprovals.length > 0 || session.pendingInputs.length > 0 || failed(session)
}

function stateLabel(session: SessionState): string {
  const shelf = threadShelf(session)
  if (shelf === 'archived') return 'Archived'
  if (session.pendingApprovals.length) return 'Needs approval'
  if (session.pendingInputs.length) return 'Needs an answer'
  if (isTurnActive(session.state)) return 'Running'
  if (shelf === 'snoozed') return 'Snoozed'
  if (shelf === 'settled') return 'Settled'
  if (failed(session)) return 'Failed'
  return shelf === 'pinned' ? 'Pinned' : 'Active'
}

function matchesState(session: SessionState, filter: StateFilter): boolean {
  const shelf = threadShelf(session)
  if (filter === 'all') return true
  // Someone already put these away, so they only show when asked for by name.
  if (shelf === 'archived' || shelf === 'snoozed' || shelf === 'settled') return shelf === filter
  if (filter === 'attention') return needsAttention(session)
  if (filter === 'running') return isTurnActive(session.state)
  if (filter === 'failed') return failed(session)
  return filter === 'active'
}

const relative = new Intl.RelativeTimeFormat('en', { numeric: 'auto', style: 'short' })
function ago(at: number, now: number): string {
  const seconds = (at - now) / 1000
  for (const [unit, size] of [['day', 86_400], ['hour', 3600], ['minute', 60]] as const)
    if (Math.abs(seconds) >= size) return relative.format(Math.trunc(seconds / size), unit)
  return 'just now'
}

/** Every thread of one profile, narrowed and grouped by the address of the page. */
export function threadsWorkspace(state: HarnessState, query: URLSearchParams, tags: Pick<ThreadTagStore, 'all'>, now = Date.now()) {
  const requested = Number(query.get('profile'))
  const profile = state.profiles.has(requested) ? requested : state.profiles.keys().next().value ?? 0
  const search = (query.get('q') ?? '').trim().slice(0, 160)
  const show = (Object.hasOwn(stateFilters, query.get('state') ?? '') ? query.get('state') : 'active') as StateFilter
  const groupBy = (Object.hasOwn(groupings, query.get('group') ?? '') ? query.get('group') : 'none') as Grouping
  const project = Number(query.get('project')) || 0
  const agent = query.get('agent') ?? ''
  const tag = query.get('tag') ?? ''

  const tagsOf = tags.all()
  const owned = [...state.sessions.values()].filter(session => state.workspaces.get(session.workspaceId)?.profileId === profile)
  const projectName = (id: number) => {
    const workspace = state.workspaces.get(id)
    return workspace?.scratch ? 'No project' : basename(workspace?.path ?? '') || 'Project'
  }
  const words = search.toLowerCase().split(/\s+/u).filter(Boolean)
  const matching = owned.filter((session) => {
    if (!matchesState(session, show) || (project && session.workspaceId !== project) || (agent && session.driverKind !== agent)) return false
    const own = tagsOf.get(session.id) ?? []
    if (tag && !own.includes(tag)) return false
    const text = [threadDisplayTitle(session.navigation?.title, session.turns[0]?.prompt), projectName(session.workspaceId),
      providerNames[session.driverKind], session.modelName ?? session.model, session.branch, ...own].join(' ').toLowerCase()
    return words.every(word => text.includes(word))
  }).sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0) || b.id - a.id)

  const scope = new URLSearchParams({ profile: String(profile) })
  for (const [key, value] of Object.entries({ q: search, state: show === 'active' ? '' : show, project: project ? String(project) : '', agent, tag, group: groupBy === 'none' ? '' : groupBy }))
    if (value) scope.set(key, value)
  const href = (changes: Record<string, string>) => {
    const target = new URLSearchParams(scope)
    for (const [key, value] of Object.entries(changes)) {
      if (value) target.set(key, value)
      else target.delete(key)
    }
    return '/threads?' + target
  }

  const pages = Math.max(1, Math.ceil(matching.length / PAGE_SIZE))
  const page = Math.min(pages, Math.max(1, Math.trunc(Number(query.get('page'))) || 1))
  const rows = matching.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map(session => ({
    id: session.id,
    href: `/s/${session.id}`,
    title: threadDisplayTitle(session.navigation?.title, session.turns[0]?.prompt),
    project: projectName(session.workspaceId),
    agent: providerNames[session.driverKind],
    state: stateLabel(session),
    attention: needsAttention(session),
    when: session.lastActivityAt ? ago(session.lastActivityAt, now) : '',
    tags: (tagsOf.get(session.id) ?? []).map(name => ({ name, href: href({ tag: name }) })),
  }))
  const keysOf = (row: typeof rows[number]): string[] => groupBy === 'project' ? [row.project] : groupBy === 'agent' ? [row.agent]
    : groupBy === 'state' ? [row.state] : groupBy === 'tag' ? row.tags.length ? row.tags.map(({ name }) => name) : ['No tags'] : ['']
  // A thread with several tags is listed under each of them.
  const groups = Map.groupBy(rows.flatMap(row => keysOf(row).map(key => ({ key, row }))), ({ key }) => key)

  const count = <T>(values: Iterable<T>) => [...values].reduce((all, value) => all.set(value, (all.get(value) ?? 0) + 1), new Map<T, number>())
  const projects = count(owned.map(({ workspaceId }) => workspaceId))
  const agents = count(owned.map(({ driverKind }) => driverKind))
  const usedTags = count(owned.flatMap(({ id }) => tagsOf.get(id) ?? []))
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
  return {
    profile, search, show, groupBy, project, agent, tag, page, pages, total: matching.length, threads: owned.length,
    profiles: [...state.profiles.values()].map(({ id, name }) => ({ id, name })),
    states: Object.entries(stateFilters).map(([value, name]) => ({ value, name })),
    groupings: Object.entries(groupings).map(([value, name]) => ({ value, name })),
    projects: [...projects.keys()].map(id => ({ id, name: projectName(id) })).sort(byName),
    agents: [...agents.keys()].map(id => ({ id, name: providerNames[id] })).sort(byName),
    tags: [...usedTags].map(([name, threads]) => ({ name, threads })).sort(byName),
    groups: [...groups].map(([name, entries]) => ({ name, rows: entries.map(({ row }) => row) }))
      .sort((a, b) => Number(a.name === 'No tags') - Number(b.name === 'No tags') || (groupBy === 'none' ? 0 : byName(a, b))),
    actions: show === 'archived' ? [{ value: 'restore', name: 'Restore' }]
      : [...(show === 'snoozed' ? [{ value: 'wake', name: 'Wake' }] : [{ value: 'pin', name: 'Pin' }, { value: 'unpin', name: 'Unpin' }, { value: 'snooze', name: 'Snooze' }]),
          { value: 'archive', name: 'Archive' }, ...(show === 'all' ? [{ value: 'restore', name: 'Restore' }] : [])],
    scope: scope.toString(),
    action: href(page > 1 ? { page: String(page) } : {}),
    filtered: scope.size > 1,
    clearHref: `/threads?profile=${profile}`,
    previousHref: page > 1 ? href({ page: String(page - 1) }) : '',
    nextHref: page < pages ? href({ page: String(page + 1) }) : '',
  }
}

const threadActions: Record<string, { done: string, organize?: ThreadOrganizationAction }> = {
  archive: { done: 'archived', organize: { action: 'archive' } },
  restore: { done: 'restored', organize: { action: 'restore' } },
  pin: { done: 'pinned', organize: { action: 'pin' } },
  unpin: { done: 'unpinned', organize: { action: 'unpin' } },
  snooze: { done: 'snoozed', organize: { action: 'snooze', until: snoozeUntilWoken } },
  wake: { done: 'woken', organize: { action: 'wake' } },
  tag: { done: 'tagged' },
  untag: { done: 'untagged' },
}

export interface ThreadsResult {
  message: string
  failures: { title: string, error: string }[]
}

/** What the last action did, carried through the redirect that follows it. */
export function threadsResult(query: URLSearchParams): ThreadsResult | undefined {
  const count = Number(query.get('changed'))
  const action = query.get('did') ?? ''
  if (!Number.isSafeInteger(count) || count < 1 || count > MAX_SELECTED || !Object.hasOwn(threadActions, action)) return undefined
  return { message: `${count} ${count === 1 ? 'thread' : 'threads'} ${threadActions[action]!.done}.`, failures: [] }
}

/** Do one thing to several threads. A thread that refuses does not stop the others. */
export async function organizeThreads(
  state: HarnessState, profileId: number, tags: Pick<ThreadTagStore, 'add' | 'remove'>, form: URLSearchParams,
  dispatch: (envelope: CommandEnvelope) => Promise<unknown>,
): Promise<{ action: string, changed: number } & ThreadsResult | null> {
  const ids = [...new Set(form.getAll('thread').map(Number))]
  const action = form.get('action') ?? ''
  if (!Object.hasOwn(threadActions, action) || ids.length > MAX_SELECTED || !ids.every(id => Number.isSafeInteger(id) && id > 0)) return null
  const { organize, done } = threadActions[action]!
  const result = { action, changed: 0, message: '', failures: [] as ThreadsResult['failures'] }
  if (!ids.length) return { ...result, message: 'Select at least one thread.' }
  const tag = validateThreadTag(form.get('tag'))
  if (!organize && !tag) return { ...result, message: 'Enter a tag of 1 to 64 characters.' }
  for (const id of ids) {
    const session = state.sessions.get(id)
    if (!session || state.workspaces.get(session.workspaceId)?.profileId !== profileId) {
      result.failures.push({ title: `Thread ${id}`, error: 'This thread is no longer in this profile.' })
      continue
    }
    try {
      if (organize) await dispatch({ id: crypto.randomUUID(), at: Date.now(), command: { type: 'session.organize', sessionId: id, ...organize } })
      else tags[action === 'tag' ? 'add' : 'remove'](id, tag!)
      result.changed++
    }
    catch (error) {
      result.failures.push({ title: threadDisplayTitle(session.navigation?.title, session.turns[0]?.prompt),
        error: error instanceof Error ? error.message : 'This thread could not be changed.' })
    }
  }
  result.message = `${result.changed} of ${ids.length} threads ${done}.`
  return result
}
