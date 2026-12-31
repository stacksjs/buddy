import type { SessionState, WorkspaceState } from '@buddy/engine'
import { pinOrder } from '@buddy/contract'
import { activeThreadOrder, isThreadUnread, isTurnActive, threadShelf } from '@buddy/engine'
import { basename } from 'node:path'
import { threadTitle } from './thread-search'

/** What a thread is waiting for, or what it just did. Empty when there is nothing to say. */
function rowAttention(session: SessionState, unread: boolean) {
  if (session.state === 'awaiting-approval') return 'approval'
  if (session.state === 'awaiting-input') return 'input'
  if (session.state === 'running') return 'working'
  if (session.state === 'failed' || session.turns.at(-1)?.status === 'failed') return 'failed'
  return unread ? 'done' : ''
}

/** Arrange a profile's threads by shelf and project. `sidebar-view.ts` turns this into what is drawn. */
export function threadSidebarLayout(profileId: number, workspaces: WorkspaceState[], sessions: SessionState[]) {
  const activeSections = new Map(workspaces.filter(workspace => !workspace.scratch)
    .map(workspace => [workspace.id, `project-${workspace.id}`]))
  const projectNames = new Map(workspaces.map(workspace => [workspace.id, basename(workspace.path) || workspace.path]))
  const projectless = `projectless-${profileId}`
  const shelves = { pinned: [], working: [], active: [], snoozed: [], settled: [], archived: [] } as Record<ReturnType<typeof threadShelf>, SessionState[]>
  const newestFirst = [...sessions].reverse()
  for (const session of newestFirst) shelves[threadShelf(session)].push(session)
  // Where each open thread stands in its project, whether or not it is working right now.
  const ranks = new Map(newestFirst.filter(session => ['active', 'working'].includes(threadShelf(session)))
    .sort(activeThreadOrder).map((session, index) => [session.id, index]))
  shelves.pinned.sort(pinOrder)
  shelves.active.sort(activeThreadOrder)
  shelves.snoozed.sort((a, b) => (a.navigation?.snoozedUntil ?? 0) - (b.navigation?.snoozedUntil ?? 0))
  shelves.settled.sort((a, b) => (b.navigation?.settledAt ?? 0) - (a.navigation?.settledAt ?? 0))

  const active = new Map<string, SessionState[]>([...activeSections.values(), projectless].map(section => [section, []]))
  for (const session of shelves.active) active.get(activeSections.get(session.workspaceId) ?? projectless)?.push(session)
  const items = (rows: SessionState[]) => rows.map((session) => {
    const unread = isThreadUnread(session)
    return {
      id: session.id,
      seq: session.lastSeq,
      rank: ranks.get(session.id) ?? 0,
      activeSection: activeSections.get(session.workspaceId) ?? projectless,
      title: threadTitle(session),
      at: session.lastActivityAt ?? 0,
      agent: session.driverKind,
      attention: rowAttention(session, unread) as 'approval' | 'input' | 'working' | 'failed' | 'done' | '',
      unread,
      worktree: Boolean(session.isolate || session.worktreePath),
      issues: session.linkedIssues?.length ?? 0,
      pulls: (session.pullRequest ? 1 : 0) + (session.linkedPullRequests?.length ?? 0),
      canSettle: !isTurnActive(session.state),
      canActivate: session.state !== 'stopped' && session.state !== 'running',
      canPin: session.state !== 'stopped',
    }
  })
  return [
    { id: `pinned-${profileId}`, label: 'Pinned', rows: items(shelves.pinned) },
    { id: `working-${profileId}`, label: 'Working', rows: items(shelves.working) },
    ...[...activeSections].map(([workspaceId, id]) => ({ id, workspaceId, label: projectNames.get(workspaceId) ?? 'Project', rows: items(active.get(id) ?? []) })),
    { id: projectless, label: 'Without a project', rows: items(active.get(projectless) ?? []) },
    { id: `snoozed-${profileId}`, label: 'Snoozed', rows: items(shelves.snoozed) },
    { id: `settled-${profileId}`, label: 'Settled', rows: items(shelves.settled) },
  ] as Array<{ id: string, label: string, workspaceId?: number, rows: ReturnType<typeof items> }>
}

export type ThreadSidebarLayout = ReturnType<typeof threadSidebarLayout>
export type ThreadSidebarRow = ThreadSidebarLayout[number]['rows'][number]
