/**
 * The durable `EngineStore`, over the `events` and `command_receipts` tables.
 *
 * Talks to SQLite directly rather than through the ORM: the engine's hot path
 * is "append N rows and assign each a per-session sequence", which wants one
 * transaction and one prepared statement, not a model round-trip per row. The
 * rules it implements are identical to `MemoryStore`'s — only durability
 * differs — so the engine tests exercise the same behaviour.
 */

import type { DriverKind, EventPayload, HarnessEvent } from '@buddy/contract'
import { createHash } from 'node:crypto'
import { Database } from 'bun:sqlite'
import { GLOBAL_SESSION_ID } from '@buddy/contract'
import type { AppendableEvent, CommandIdentity, EngineStore } from './store'
import { recordsThreadActivity } from './projections'

interface EventRow {
  session_id: number | null
  seq: number
  payload: string
  command_id: string
  at: number | null
  recorded_at: number | null
}

interface UsageEventRow {
  type: 'workspace.added' | 'session.created' | 'session.provider-switched' | 'session.provider-bound'
    | 'session.fork-finished' | 'turn.started' | 'turn.completed'
  session_id: number | null
  at: number
  recordedAt: number | null
  providerSessionId: string | null
  providerTurnId: string | null
  workspaceId: number | null
  profileId: number | null
  driverKind: DriverKind | null
  model: string | null
  tokensIn: number | null
  tokensOut: number | null
  cacheRead: number | null
  cacheWrite: number | null
  cost: number | null
}

export interface EventLogCursor {
  position: number
  stamp: string | null
}

const eventColumns = "session_id, seq, payload, command_id, at, CAST(unixepoch(created_at) * 1000 AS INTEGER) AS recorded_at"

/**
 * The engine uses the sentinel 0 for facts that belong to no session, because
 * a number keys a Map and reads cleanly in the reducer. A table with a foreign
 * key to `sessions` cannot store 0 — that is what NULL is for. Translate at the
 * boundary rather than weakening the constraint: the schema should keep
 * catching a real dangling session reference.
 */
function toColumn(sessionId: number): number | null {
  return sessionId === GLOBAL_SESSION_ID ? null : sessionId
}

function fromColumn(sessionId: number | null): number {
  return sessionId ?? GLOBAL_SESSION_ID
}

function fromRow(row: EventRow): HarnessEvent {
  const payload = JSON.parse(row.payload) as EventPayload
  return {
    seq: row.seq,
    sessionId: fromColumn(row.session_id),
    commandId: row.command_id,
    at: row.at ?? 0,
    payload,
    ...(recordsThreadActivity(payload) && { recordedAt: row.recorded_at }),
  }
}

/** The file is new, or was never migrated, so there is no log to read or append to. */
export class DatabaseNotReadyError extends Error {
  constructor(path: string) {
    super(`The Buddy database at ${path} is not set up yet. Run ./buddy migrate, then try again.`)
    this.name = 'DatabaseNotReadyError'
  }
}

export class SqliteStore implements EngineStore {
  private db: Database
  private readonly nextSeqStmt: ReturnType<Database['query']>
  private readonly insertEventStmt: ReturnType<Database['query']>
  private readonly insertReceiptStmt: ReturnType<Database['query']>
  private readonly readSessionStmt: ReturnType<Database['query']>
  private readonly readCommandReceiptStmt: ReturnType<Database['query']>
  private readonly readCommandEventsStmt: ReturnType<Database['query']>

  constructor(path: string) {
    this.db = new Database(path)
    // WAL keeps readers from blocking the single writer. The engine serialises
    // writes itself, so the only contention is projections reading while a
    // command appends.
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA synchronous = NORMAL')
    this.db.exec('PRAGMA temp_store = MEMORY')
    this.db.exec('PRAGMA cache_size = -16000')
    this.db.exec('PRAGMA foreign_keys = ON')
    // Buddy opens this file from several places: the thread index, saved
    // accounts, a CLI command. Wait for their write rather than fail ours.
    this.db.exec('PRAGMA busy_timeout = 5000')
    const tables = this.db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name IN ('events', 'command_receipts')").all()
    if (tables.length < 2) {
      this.db.close()
      throw new DatabaseNotReadyError(path)
    }

    // Prepare hot-path statements once per connection instead of re-compiling
    // SQL on every command dispatch and projection read.
    this.nextSeqStmt = this.db.query(
      'SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM events WHERE session_id IS ?',
    )
    this.insertEventStmt = this.db.query(
      `INSERT INTO events (session_id, turn_id, seq, type, payload, command_id, at, created_at, updated_at, uuid)
      VALUES (?, ?, ?, ?, ?, ?, ?, datetime(?, 'unixepoch'), datetime('now'), lower(hex(randomblob(16))))`,
    )
    this.insertReceiptStmt = this.db.query(
      `INSERT INTO command_receipts (command_id, seqs, at, created_at, updated_at, uuid)
       VALUES (?, ?, ?, datetime('now'), datetime('now'), lower(hex(randomblob(16))))`,
    )
    this.readSessionStmt = this.db.query(
      `SELECT ${eventColumns} FROM events WHERE session_id IS ? AND seq > ? ORDER BY seq ASC`,
    )
    this.readCommandReceiptStmt = this.db.query(
      'SELECT 1 FROM command_receipts WHERE command_id = ?',
    )
    this.readCommandEventsStmt = this.db.query(
      `SELECT ${eventColumns} FROM events WHERE command_id = ? ORDER BY id ASC`,
    )
  }

  close(): void {
    this.db.close()
  }

  private appendEvents(events: AppendableEvent[]): HarnessEvent[] {
    const out: HarnessEvent[] = []
    const recordedSeconds = Math.floor(Date.now() / 1000)
    // Cache the next sequence per touched session across the batch so a multi-event
    // command only queries MAX(seq) once per session instead of once per row.
    const nextBySession = new Map<number | null, number>()

    for (const event of events) {
      const column = toColumn(event.sessionId)
      let seq = nextBySession.get(column)
      if (seq === undefined) {
        const row = this.nextSeqStmt.get(column) as { next: number } | null
        seq = row?.next ?? 1
      }
      nextBySession.set(column, seq + 1)
      // `turnId` is denormalised out of the payload so the column can be
      // filtered on without parsing every row's JSON.
      const turnId = (event.payload as { turnId?: number }).turnId ?? null
      this.insertEventStmt.run(
        column,
        turnId,
        seq,
        event.payload.type,
        JSON.stringify(event.payload),
        event.commandId,
        event.at,
        recordedSeconds,
      )
      out.push({
        seq,
        sessionId: event.sessionId,
        commandId: event.commandId,
        at: event.at,
        payload: event.payload,
        ...(recordsThreadActivity(event.payload) && { recordedAt: recordedSeconds * 1000 }),
      })
    }

    return out
  }

  async read(sessionId: number, sinceSeq = 0): Promise<HarnessEvent[]> {
    const rows = this.readSessionStmt.all(toColumn(sessionId), sinceSeq) as EventRow[]

    return rows.map(fromRow)
  }

  /**
   * Every event in append order.
   *
   * Ordered by the rowid, not by `seq`: `seq` restarts per session, so it
   * cannot order two events from different sessions against each other. The
   * insertion id is the log's only total order.
   */
  async readAll(): Promise<HarnessEvent[]> {
    const rows = this.db
      .query<EventRow, []>(
        `SELECT ${eventColumns} FROM events ORDER BY id ASC`,
      )
      .all()

    return rows.map(fromRow)
  }

  /** Identify a position across restarts and detect a replaced or rewound database. */
  eventLogCursor(): EventLogCursor
  eventLogCursor(position: number): EventLogCursor | undefined
  eventLogCursor(position?: number): EventLogCursor | undefined {
    if (position === 0) return { position: 0, stamp: null }
    const columns = 'id AS position, uuid, command_id'
    type CursorRow = { position: number, uuid: string | null, command_id: string | null }
    const row = position === undefined
      ? this.db.query<CursorRow, []>(`SELECT ${columns} FROM events ORDER BY id DESC LIMIT 1`).get()
      : this.db.query<CursorRow, [number]>(`SELECT ${columns} FROM events WHERE id = ?`).get(position)
    if (!row) return position === undefined ? { position: 0, stamp: null } : undefined
    return { position: row.position, stamp: row.uuid ?? createHash('sha256').update(row.command_id ?? '').digest('hex') }
  }

  /** Read relevant rows in append order, without decoding transcript events. */
  readEventWindow(after: number, through: number, types: readonly EventPayload['type'][]): HarnessEvent[] {
    if (after >= through || !types.length) return []
    const placeholders = types.map(() => '?').join(', ')
    return this.db.query<EventRow, [number, number, ...string[]]>(
      `SELECT ${eventColumns} FROM events WHERE id > ? AND id <= ?
       AND session_id IS NOT NULL AND type IN (${placeholders}) ORDER BY id ASC`,
    ).all(after, through, ...types).map(fromRow)
  }

  /**
   * Read the small fields needed for usage in append order. Turn IDs are
   * local to a session, and a later switch must not reattribute old usage.
   * Forks copy transcript state, so only recorded completions count.
   */
  usageEvents(from: number, until: number): Iterable<UsageEventRow> {
    return this.db.query<UsageEventRow, [number, number]>(`
      SELECT type, session_id, at,
        CAST(unixepoch(created_at) * 1000 AS INTEGER) AS recordedAt,
        json_extract(payload, '$.providerSessionId') AS providerSessionId,
        json_extract(payload, '$.providerTurnId') AS providerTurnId,
        json_extract(payload, '$.workspaceId') AS workspaceId,
        json_extract(payload, '$.profileId') AS profileId,
        json_extract(payload, '$.driverKind') AS driverKind,
        CASE type WHEN 'turn.started' THEN COALESCE(json_extract(payload, '$.modelSelection.model'), json_extract(payload, '$.codexSelection.model'))
          ELSE json_extract(payload, '$.model') END AS model,
        json_extract(payload, '$.tokensIn') AS tokensIn,
        json_extract(payload, '$.tokensOut') AS tokensOut,
        json_extract(payload, '$.cacheRead') AS cacheRead,
        json_extract(payload, '$.cacheWrite') AS cacheWrite,
        json_extract(payload, '$.cost') AS cost
      FROM events
      WHERE type IN ('workspace.added', 'session.created', 'session.provider-switched',
        'session.provider-bound', 'session.fork-finished', 'turn.started')
        OR (type = 'turn.completed' AND at >= ? AND at <= ?)
      ORDER BY id
    `).iterate(from, until)
  }

  async sessionIds(): Promise<number[]> {
    const rows = this.db
      .query<{ session_id: number | null }, []>(
        'SELECT DISTINCT session_id FROM events ORDER BY session_id ASC',
      )
      .all()
    return rows.map(row => fromColumn(row.session_id))
  }

  async commitCommand(command: CommandIdentity, events: AppendableEvent[],
    saveIntents?: (database: Database, events: readonly HarnessEvent[]) => void,
  ): Promise<HarnessEvent[]> {
    return this.db.transaction(() => {
      const committed = events.length > 0 ? this.appendEvents(events) : []
      this.insertReceiptStmt.run(command.commandId, JSON.stringify(committed.map(event => event.seq)), command.at)
      saveIntents?.(this.db, committed)
      return committed
    }).immediate()
  }

  async readCommand(commandId: string): Promise<HarnessEvent[] | null> {
    const receipt = this.readCommandReceiptStmt.get(commandId)
    if (!receipt) return null

    return (this.readCommandEventsStmt.all(commandId) as EventRow[]).map(fromRow)
  }

  async recoverReceipts(): Promise<void> {
    // Older servers could stop after appending a batch and before recording
    // its receipt. The committed events are still authoritative.
    // Bun uses the Mac's own SQLite, and macOS 15 has 3.43. It cannot order
    // inside an aggregate (3.44), but a window keeps the order there too.
    this.db.exec(`
      INSERT INTO command_receipts (command_id, seqs, at, created_at, updated_at, uuid)
      SELECT command_id, seqs, COALESCE(first_at, 0),
        datetime('now'), datetime('now'), lower(hex(randomblob(16)))
      FROM (
        SELECT command_id, json_group_array(seq) OVER batch AS seqs, MIN(at) OVER batch AS first_at,
          ROW_NUMBER() OVER (PARTITION BY command_id ORDER BY id) AS position
        FROM events
        WHERE command_id IS NOT NULL AND command_id != ''
          AND NOT EXISTS (SELECT 1 FROM command_receipts WHERE command_receipts.command_id = events.command_id)
        WINDOW batch AS (PARTITION BY command_id ORDER BY id ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)
      )
      WHERE position = 1
    `)
  }
}
