import { GLOBAL_SESSION_ID } from '@buddy/contract'
import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SqliteStore } from '../src/sqlite-store'

const tempDirs: string[] = []

function createTempStore(): { store: SqliteStore, dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'buddy-sqlite-batch-'))
  tempDirs.push(dir)
  const dbPath = join(dir, 'test.sqlite')
  const db = new Database(dbPath)
  db.exec(`
    CREATE TABLE events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER,
      turn_id INTEGER,
      seq INTEGER NOT NULL,
      type TEXT NOT NULL,
      payload TEXT NOT NULL,
      command_id TEXT NOT NULL,
      at INTEGER,
      created_at TEXT,
      updated_at TEXT,
      uuid TEXT
    );
    CREATE TABLE command_receipts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      command_id TEXT UNIQUE NOT NULL,
      seqs TEXT NOT NULL,
      at INTEGER,
      created_at TEXT,
      updated_at TEXT,
      uuid TEXT
    );
  `)
  db.close()
  return { store: new SqliteStore(dbPath), dbPath }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('SqliteStore batch sequencing and pragmas', () => {
  test('assigns contiguous per-session sequences across multi-session batches', async () => {
    const { store } = createTempStore()
    try {
      const committed = await store.commitCommand(
        { commandId: 'cmd-1', at: 1000 },
        [
          { sessionId: GLOBAL_SESSION_ID, commandId: 'cmd-1', at: 1000, payload: { type: 'profile.created', profileId: 1, name: 'Work' } },
          { sessionId: GLOBAL_SESSION_ID, commandId: 'cmd-1', at: 1001, payload: { type: 'profile.created', profileId: 2, name: 'Home' } },
          { sessionId: 42, commandId: 'cmd-1', at: 1002, payload: { type: 'turn.started', turnId: 1, role: 'user', text: 'first' } },
          { sessionId: 42, commandId: 'cmd-1', at: 1003, payload: { type: 'assistant.delta', turnId: 1, text: 'hello' } },
          { sessionId: 42, commandId: 'cmd-1', at: 1004, payload: { type: 'turn.completed', turnId: 1, tokensIn: 10, tokensOut: 20, cost: 0 } },
        ],
      )

      expect(committed.map(e => [e.sessionId, e.seq])).toEqual([
        [0, 1],
        [0, 2],
        [42, 1],
        [42, 2],
        [42, 3],
      ])

      const second = await store.commitCommand(
        { commandId: 'cmd-2', at: 2000 },
        [
          { sessionId: 42, commandId: 'cmd-2', at: 2000, payload: { type: 'turn.started', turnId: 2, role: 'user', text: 'second' } },
          { sessionId: GLOBAL_SESSION_ID, commandId: 'cmd-2', at: 2001, payload: { type: 'profile.created', profileId: 3, name: 'Lab' } },
        ],
      )

      expect(second.map(e => [e.sessionId, e.seq])).toEqual([
        [42, 4],
        [0, 3],
      ])

      const read42 = await store.read(42, 2)
      expect(read42.map(e => e.seq)).toEqual([3, 4])

      const receiptEvents = await store.readCommand('cmd-1')
      expect(receiptEvents).toHaveLength(5)
      expect(await store.readCommand('missing')).toBeNull()
    }
    finally {
      store.close()
    }
  })

  test('enables WAL mode and tuned pragmas on open', () => {
    const { store, dbPath } = createTempStore()
    try {
      const probe = new Database(dbPath, { readonly: true })
      const mode = probe.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get()
      expect(mode?.journal_mode.toLowerCase()).toBe('wal')
      probe.close()
    }
    finally {
      store.close()
    }
  })
})
