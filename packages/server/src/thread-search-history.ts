import { Database } from 'bun:sqlite'

const DAY_MS = 86_400_000
const OPEN_DEDUPE_MS = 10 * 60_000
export const THREAD_SEARCH_PICK_WINDOW_MS = 21 * DAY_MS

interface SearchPick { query: string, at: number }

export interface ThreadSearchUsage {
  openedAt: number
  score: number
  picks: SearchPick[]
}

interface SearchHistoryRow extends Omit<ThreadSearchUsage, 'picks'> {
  sessionId: number
  picks: string
}

export function threadSearchDecay(age: number): number {
  return 2 ** (-Math.max(0, age) / (14 * DAY_MS))
}

/** Host-owned search preferences stay out of the replayed conversation log. */
export class ThreadSearchHistory {
  private db?: Database

  constructor(private readonly databasePath: string) {}

  private database(): Database {
    if (this.db) return this.db
    const db = new Database(this.databasePath)
    db.exec('PRAGMA busy_timeout = 250; PRAGMA secure_delete = ON')
    db.exec(`CREATE TABLE IF NOT EXISTS harness_thread_search_history (
      profileId INTEGER NOT NULL,
      sessionId INTEGER NOT NULL,
      openedAt INTEGER NOT NULL,
      score REAL NOT NULL,
      picks TEXT NOT NULL,
      PRIMARY KEY (profileId, sessionId)
    ) WITHOUT ROWID`)
    this.db = db
    return db
  }

  read(profileId: number): Map<number, ThreadSearchUsage> {
    const rows = this.database().query<SearchHistoryRow, [number]>(
      'SELECT sessionId, openedAt, score, picks FROM harness_thread_search_history WHERE profileId = ?',
    ).all(profileId)
    return new Map(rows.map(row => [
      row.sessionId,
      { openedAt: row.openedAt, score: row.score, picks: JSON.parse(row.picks) as SearchPick[] },
    ]))
  }

  record(profileId: number, sessionId: number, at: number, query: string): void {
    const db = this.database()
    db.transaction(() => {
      const previous = db.query<SearchHistoryRow, [number, number]>(
        'SELECT sessionId, openedAt, score, picks FROM harness_thread_search_history WHERE profileId = ? AND sessionId = ?',
      ).get(profileId, sessionId)
      const countOpen = !previous || at - previous.openedAt >= OPEN_DEDUPE_MS
      if (!countOpen && !query) return

      const priorPicks = previous ? JSON.parse(previous.picks) as SearchPick[] : []
      const recent = priorPicks.filter(pick => at - pick.at <= THREAD_SEARCH_PICK_WINDOW_MS && pick.query !== query)
      const picks = query ? [{ query, at }, ...recent].slice(0, 3) : recent
      const score = countOpen
        ? 1 + (previous ? previous.score * threadSearchDecay(at - previous.openedAt) : 0)
        : previous.score
      db.query(`INSERT INTO harness_thread_search_history (profileId, sessionId, openedAt, score, picks)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT(profileId, sessionId) DO UPDATE SET
        openedAt = excluded.openedAt, score = excluded.score, picks = excluded.picks`)
        .run(profileId, sessionId, countOpen ? at : previous.openedAt, score, JSON.stringify(picks))
    }).immediate()
  }

  clearProfile(profileId: number): void {
    this.database().query('DELETE FROM harness_thread_search_history WHERE profileId = ?').run(profileId)
  }

  close(): void {
    this.db?.close()
    this.db = undefined
  }
}
