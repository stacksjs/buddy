/**
 * Thread tags and saved sidebar views (adapted conceptually from T3 Code's
 * threadTags.ts and SavedViewsMenu.tsx).
 *
 * Tags match by exact trimmed spelling and case, are limited to 64 single-line
 * printable characters, and decode leniently from storage.
 */

import type { Database } from 'bun:sqlite'
import type { HarnessState, SessionState } from '@harness/engine'
import { threadDisplayTitle } from '@harness/contract'

export const MAX_THREAD_TAG_LENGTH = 64
export const MAX_TAGS_PER_THREAD = 24

export function validateThreadTag(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_THREAD_TAG_LENGTH || /\p{Cc}/u.test(trimmed)) return null
  return trimmed
}

export function normalizeThreadTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of raw) {
    const valid = validateThreadTag(entry)
    if (!valid || seen.has(valid)) continue
    seen.add(valid)
    out.push(valid)
    if (out.length >= MAX_TAGS_PER_THREAD) break
  }
  return out
}

function lenientDecodeTags(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
  }
  catch {
    return []
  }
}

export class ThreadTagStore {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS harness_thread_tags (
        session_id INTEGER PRIMARY KEY,
        tags_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `)
  }

  list(sessionId: number): string[] {
    const row = this.db.query<{ tags_json: string }, [number]>(
      'SELECT tags_json FROM harness_thread_tags WHERE session_id = ?',
    ).get(sessionId)
    return row ? lenientDecodeTags(row.tags_json) : []
  }

  set(sessionId: number, tags: unknown[]): string[] {
    if (!Number.isSafeInteger(sessionId) || sessionId <= 0) {
      throw new Error('sessionId must be a positive integer.')
    }
    const normalized = normalizeThreadTags(tags)
    this.db.query(`
      INSERT INTO harness_thread_tags (session_id, tags_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET tags_json = excluded.tags_json, updated_at = excluded.updated_at
    `).run(sessionId, JSON.stringify(normalized), Date.now())
    return normalized
  }

  add(sessionId: number, tag: string): string[] {
    const valid = validateThreadTag(tag)
    if (!valid) throw new Error('A thread tag must be 1 to 64 single-line characters.')
    const current = this.list(sessionId)
    if (current.includes(valid)) return current
    return this.set(sessionId, [...current, valid])
  }

  remove(sessionId: number, tag: string): string[] {
    const trimmed = tag.trim()
    const current = this.list(sessionId)
    return this.set(sessionId, current.filter(item => item !== trimmed))
  }

  mapForProfile(sessionIds: number[]): Map<number, string[]> {
    const map = new Map<number, string[]>()
    if (!sessionIds.length) return map
    const rows = this.db.query<{ session_id: number, tags_json: string }, []>(
      'SELECT session_id, tags_json FROM harness_thread_tags',
    ).all()
    const wanted = new Set(sessionIds)
    for (const row of rows) {
      if (wanted.has(row.session_id)) {
        map.set(row.session_id, lenientDecodeTags(row.tags_json))
      }
    }
    return map
  }
}

export interface SavedViewFilter {
  tags?: string[]
  states?: string[]
  providers?: string[]
  workspaceId?: number | null
  groupId?: string | null
  needsAttentionOnly?: boolean
  query?: string
}

export interface SavedView {
  id: string
  profileId: number
  name: string
  filter: SavedViewFilter
  builtIn: boolean
  createdAt: number
  updatedAt: number
}

export function builtInSavedViews(profileId: number): SavedView[] {
  return [
    {
      id: 'builtin:needs-attention',
      profileId,
      name: 'Needs Attention',
      filter: { needsAttentionOnly: true },
      builtIn: true,
      createdAt: 0,
      updatedAt: 0,
    },
    {
      id: 'builtin:approvals',
      profileId,
      name: 'Awaiting Approval',
      filter: { states: ['awaiting-approval'] },
      builtIn: true,
      createdAt: 0,
      updatedAt: 0,
    },
    {
      id: 'builtin:failed',
      profileId,
      name: 'Failed Turns',
      filter: { states: ['failed'] },
      builtIn: true,
      createdAt: 0,
      updatedAt: 0,
    },
    {
      id: 'builtin:running',
      profileId,
      name: 'Active Runs',
      filter: { states: ['running'] },
      builtIn: true,
      createdAt: 0,
      updatedAt: 0,
    },
  ]
}

export class SavedViewStore {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS harness_saved_views (
        id TEXT PRIMARY KEY,
        profile_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        filter_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS harness_saved_views_profile ON harness_saved_views (profile_id);
    `)
  }

  list(profileId: number): SavedView[] {
    const rows = this.db.query<{
      id: string
      profile_id: number
      name: string
      filter_json: string
      created_at: number
      updated_at: number
    }, [number]>(
      'SELECT * FROM harness_saved_views WHERE profile_id = ? ORDER BY created_at ASC',
    ).all(profileId)

    const custom: SavedView[] = rows.map((row) => {
      let filter: SavedViewFilter = {}
      try {
        filter = JSON.parse(row.filter_json) as SavedViewFilter
      }
      catch {}
      return {
        id: row.id,
        profileId: row.profile_id,
        name: row.name,
        filter,
        builtIn: false,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }
    })
    return [...builtInSavedViews(profileId), ...custom]
  }

  save(profileId: number, input: { id?: string, name: string, filter: SavedViewFilter }): SavedView {
    const name = input.name.trim()
    if (!name || name.length > 64 || /\p{Cc}/u.test(name)) {
      throw new Error('Saved view name must be 1 to 64 printable characters.')
    }
    const now = Date.now()
    const id = input.id?.trim() && !input.id.startsWith('builtin:') ? input.id.trim() : crypto.randomUUID()
    const sanitizedFilter: SavedViewFilter = {
      ...(input.filter.tags?.length ? { tags: normalizeThreadTags(input.filter.tags) } : {}),
      ...(input.filter.states?.length ? { states: input.filter.states.map(s => s.trim()).filter(Boolean) } : {}),
      ...(input.filter.providers?.length ? { providers: input.filter.providers.map(p => p.trim().toLowerCase()).filter(Boolean) } : {}),
      ...(typeof input.filter.workspaceId === 'number' ? { workspaceId: input.filter.workspaceId } : {}),
      ...(typeof input.filter.groupId === 'string' && input.filter.groupId.trim() ? { groupId: input.filter.groupId.trim() } : {}),
      ...(input.filter.needsAttentionOnly ? { needsAttentionOnly: true } : {}),
      ...(typeof input.filter.query === 'string' && input.filter.query.trim() ? { query: input.filter.query.trim().slice(0, 120) } : {}),
    }

    // An id names a row in this profile only.
    const { changes } = this.db.query(`
      INSERT INTO harness_saved_views (id, profile_id, name, filter_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, filter_json = excluded.filter_json, updated_at = excluded.updated_at
      WHERE profile_id = excluded.profile_id
    `).run(id, profileId, name, JSON.stringify(sanitizedFilter), now, now)
    if (!changes) throw new Error('This saved view belongs to another profile.')

    return {
      id,
      profileId,
      name,
      filter: sanitizedFilter,
      builtIn: false,
      createdAt: now,
      updatedAt: now,
    }
  }

  remove(profileId: number, viewId: string): boolean {
    if (viewId.startsWith('builtin:')) return false
    return this.db.query('DELETE FROM harness_saved_views WHERE profile_id = ? AND id = ?').run(profileId, viewId).changes === 1
  }
}

export function sessionNeedsAttention(session: SessionState): boolean {
  if (session.state === 'awaiting-approval' || session.state === 'awaiting-input' || session.state === 'failed') return true
  if (session.pendingApprovals && session.pendingApprovals.length > 0) return true
  if (session.pendingInputs && session.pendingInputs.length > 0) return true
  const lastTurn = session.turns.at(-1)
  return lastTurn?.status === 'failed'
}

export function applySavedView(
  state: HarnessState,
  profileId: number,
  filter: SavedViewFilter,
  tagsBySession: ReadonlyMap<number, string[]>,
  groupSessionIds?: ReadonlySet<number>,
): SessionState[] {
  const results: SessionState[] = []
  const queryLower = filter.query?.trim().toLowerCase() ?? ''

  for (const session of state.sessions.values()) {
    const workspace = state.workspaces.get(session.workspaceId)
    if (!workspace || workspace.profileId !== profileId) continue
    if (session.navigation?.archivedAt) continue
    if (filter.workspaceId && session.workspaceId !== filter.workspaceId) continue
    if (groupSessionIds && !groupSessionIds.has(session.id)) continue
    if (filter.providers?.length && !filter.providers.includes(session.driverKind.toLowerCase())) continue
    if (filter.states?.length && !filter.states.includes(session.state)) continue
    if (filter.needsAttentionOnly && !sessionNeedsAttention(session)) continue

    if (filter.tags?.length) {
      const sessionTags = tagsBySession.get(session.id) ?? []
      if (!filter.tags.every(tag => sessionTags.includes(tag))) continue
    }

    if (queryLower) {
      const haystack = [
        threadDisplayTitle(session.navigation?.title, session.turns[0]?.prompt),
        session.driverKind,
        session.model,
        session.turns.at(-1)?.prompt ?? '',
      ].join(' ').toLowerCase()
      if (!haystack.includes(queryLower)) continue
    }

    results.push(session)
  }

  return results.sort((a, b) => b.lastSeq - a.lastSeq)
}
