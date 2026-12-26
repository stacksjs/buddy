/**
 * Thread navigation & organization enhancements synced with T3 Code v0.1.18:
 * - Cross-project thread groups (#51000)
 * - Send and go to next actionable thread (#49032)
 * - Open threads at your last message (#54974)
 * - Open a thread in its own standalone desktop window (#49694)
 * - Bulk multi-select thread actions (#49756)
 */

import type { Database } from 'bun:sqlite'
import type { HarnessState, SessionState } from '@harness/engine'

export interface ThreadGroup {
  id: string
  profileId: number
  name: string
  color: string | null
  sessionIds: number[]
  createdAt: number
  updatedAt: number
}

type GroupRow = {
  id: string
  profile_id: number
  name: string
  color: string | null
  created_at: number
  updated_at: number
}

const VALID_COLOR = /^#[\da-f]{6}$/iu

export class ThreadGroupStore {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS harness_thread_groups (
        id TEXT PRIMARY KEY,
        profile_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        color TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS harness_thread_group_members (
        group_id TEXT NOT NULL,
        session_id INTEGER NOT NULL,
        added_at INTEGER NOT NULL,
        PRIMARY KEY (group_id, session_id)
      );
      CREATE INDEX IF NOT EXISTS harness_thread_groups_profile ON harness_thread_groups (profile_id);
    `)
  }

  private membersOf(groupId: string): number[] {
    return this.db.query<{ session_id: number }, [string]>(
      'SELECT session_id FROM harness_thread_group_members WHERE group_id = ? ORDER BY added_at, session_id',
    ).all(groupId).map(row => row.session_id)
  }

  private present(row: GroupRow): ThreadGroup {
    return {
      id: row.id,
      profileId: row.profile_id,
      name: row.name,
      color: row.color,
      sessionIds: this.membersOf(row.id),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  list(profileId: number): ThreadGroup[] {
    return this.db.query<GroupRow, [number]>(
      'SELECT * FROM harness_thread_groups WHERE profile_id = ? ORDER BY created_at, id',
    ).all(profileId).map(row => this.present(row))
  }

  create(profileId: number, name: string, color?: string | null, sessionIds: number[] = [], now = Date.now()): ThreadGroup {
    const cleanName = name.trim()
    if (!cleanName || cleanName.length > 80 || /\p{Cc}/u.test(cleanName))
      throw new Error('Thread group name must be 1 to 80 printable characters.')
    const cleanColor = color && VALID_COLOR.test(color.trim()) ? color.trim().toLowerCase() : null
    const id = crypto.randomUUID()
    this.db.query('INSERT INTO harness_thread_groups (id, profile_id, name, color, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, profileId, cleanName, cleanColor, now, now)
    for (const sid of new Set(sessionIds.filter(n => Number.isSafeInteger(n) && n > 0))) {
      this.db.query('INSERT OR IGNORE INTO harness_thread_group_members (group_id, session_id, added_at) VALUES (?, ?, ?)')
        .run(id, sid, now)
    }
    const row = this.db.query<GroupRow, [string]>('SELECT * FROM harness_thread_groups WHERE id = ?').get(id)!
    return this.present(row)
  }

  setMember(profileId: number, groupId: string, sessionId: number, included: boolean, now = Date.now()): ThreadGroup | null {
    const row = this.db.query<GroupRow, [number, string]>(
      'SELECT * FROM harness_thread_groups WHERE profile_id = ? AND id = ?',
    ).get(profileId, groupId)
    if (!row) return null
    if (included) {
      this.db.query('INSERT OR IGNORE INTO harness_thread_group_members (group_id, session_id, added_at) VALUES (?, ?, ?)')
        .run(groupId, sessionId, now)
    }
    else {
      this.db.query('DELETE FROM harness_thread_group_members WHERE group_id = ? AND session_id = ?')
        .run(groupId, sessionId)
    }
    this.db.query('UPDATE harness_thread_groups SET updated_at = ? WHERE id = ?').run(now, groupId)
    return this.present({ ...row, updated_at: now })
  }

  remove(profileId: number, groupId: string): boolean {
    const deleted = this.db.query('DELETE FROM harness_thread_groups WHERE profile_id = ? AND id = ?')
      .run(profileId, groupId).changes === 1
    if (deleted) this.db.query('DELETE FROM harness_thread_group_members WHERE group_id = ?').run(groupId)
    return deleted
  }
}

/**
 * Build the canonical link for opening a thread, optionally anchored at the
 * user's latest message (#54974) or in standalone desktop window mode (#49694).
 */
export function threadOpenHref(
  session: Pick<SessionState, 'id' | 'turns'>,
  options: { openAtLastMessage?: boolean, standalone?: boolean } = {},
): string {
  const query = options.standalone ? '?standalone=1' : ''
  if (options.openAtLastMessage && session.turns.length > 0) {
    const lastTurn = session.turns.at(-1)!
    return `/s/${session.id}${query}#turn-${lastTurn.id}`
  }
  return `/s/${session.id}${query}`
}

/**
 * Pick the next actionable thread in a profile for "Send and go to next thread"
 * (#49032): prioritizes threads waiting on approval/input, then running/idle
 * non-archived, non-snoozed threads ordered by recent activity.
 */
export function pickNextActionableThread(
  state: HarnessState,
  profileId: number,
  currentSessionId: number,
  now = Date.now(),
): { sessionId: number, reason: 'approval' | 'active' | 'recent', href: string } | null {
  const candidates: Array<{ session: SessionState, priority: number, reason: 'approval' | 'active' | 'recent', seq: number }> = []
  for (const session of state.sessions.values()) {
    if (session.id === currentSessionId) continue
    const ws = state.workspaces.get(session.workspaceId)
    if (!ws || ws.profileId !== profileId) continue
    if (session.navigation?.archivedAt) continue
    if (session.navigation?.snoozedUntil && session.navigation.snoozedUntil > now) continue

    const needsAttention = session.state === 'awaiting-approval'
      || session.state === 'awaiting-input'
      || Boolean(session.pendingApprovals?.length)
      || Boolean(session.pendingInputs?.length)
    if (needsAttention) {
      candidates.push({ session, priority: 0, reason: 'approval', seq: session.lastSeq })
    }
    else if (session.state === 'running' || session.state === 'idle') {
      candidates.push({ session, priority: 1, reason: 'active', seq: session.lastSeq })
    }
    else {
      candidates.push({ session, priority: 2, reason: 'recent', seq: session.lastSeq })
    }
  }
  candidates.sort((a, b) => a.priority - b.priority || b.seq - a.seq || b.session.id - a.session.id)
  const chosen = candidates[0]
  if (!chosen) return null
  return {
    sessionId: chosen.session.id,
    reason: chosen.reason,
    href: threadOpenHref(chosen.session, { openAtLastMessage: true }),
  }
}

export type BulkThreadAction = 'archive' | 'pin' | 'unpin' | 'snooze' | 'wake'

export interface BulkThreadActionPlan {
  action: BulkThreadAction
  acceptedSessionIds: number[]
  skippedSessionIds: number[]
}

const VALID_BULK_ACTIONS = new Set<BulkThreadAction>(['archive', 'pin', 'unpin', 'snooze', 'wake'])
const MAX_BULK_THREADS = 100

/** Validate a multi-select bulk thread action scoped strictly to one profile (#49756). */
export function planBulkThreadActions(
  state: HarnessState,
  profileId: number,
  sessionIds: readonly number[],
  action: BulkThreadAction,
): BulkThreadActionPlan {
  if (!VALID_BULK_ACTIONS.has(action)) throw new Error(`Unsupported bulk thread action: ${action}`)
  const unique = [...new Set(sessionIds.filter(id => Number.isSafeInteger(id) && id > 0))].slice(0, MAX_BULK_THREADS)
  const acceptedSessionIds: number[] = []
  const skippedSessionIds: number[] = []
  for (const id of unique) {
    const session = state.sessions.get(id)
    const ws = session && state.workspaces.get(session.workspaceId)
    if (session && ws?.profileId === profileId) acceptedSessionIds.push(id)
    else skippedSessionIds.push(id)
  }
  return { action, acceptedSessionIds, skippedSessionIds }
}
