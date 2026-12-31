/**
 * Thread tags (adapted conceptually from T3 Code's threadTags.ts).
 *
 * Tags match by exact trimmed spelling and case, are limited to 64 single-line
 * printable characters, and decode leniently from storage.
 */

import type { Database } from 'bun:sqlite'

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

  /** The tags of every thread that has any. */
  all(): Map<number, string[]> {
    const rows = this.db.query<{ session_id: number, tags_json: string }, []>('SELECT session_id, tags_json FROM harness_thread_tags').all()
    return new Map(rows.map(row => [row.session_id, lenientDecodeTags(row.tags_json)]))
  }
}
