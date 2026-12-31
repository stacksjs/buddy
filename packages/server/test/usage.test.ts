import type { EventPayload } from '@buddy/contract'
import { apply, emptyState, SqliteStore } from '@buddy/engine'
import { Database } from 'bun:sqlite'
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { usageWorkspace } from '../src/usage'

describe('usage workspace', () => {
  it('attributes recorded turns to the provider and model used, with scoped calendar and hourly totals', () => {
    const directory = mkdtempSync(join(tmpdir(), 'harness-usage-'))
    const path = join(directory, 'older-harness.sqlite')
    const db = new Database(path)
    db.exec(`
      CREATE TABLE events (
        id INTEGER PRIMARY KEY, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL,
        type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER,
        created_at TEXT, updated_at TEXT, uuid TEXT
      );
      CREATE TABLE command_receipts (id INTEGER PRIMARY KEY, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT);
    `)
    const store = new SqliteStore(path)
    const now = Date.parse('2026-11-01T10:30:00Z')
    const state = emptyState()
    const write = db.prepare('INSERT INTO events (session_id, seq, type, payload, command_id, at) VALUES (?, ?, ?, ?, ?, ?)')
    let seq = 0
    function append(sessionId: number, payload: EventPayload, at = now) {
      const commandId = 'usage-fixture-' + ++seq
      write.run(sessionId || null, seq, payload.type, JSON.stringify(payload), commandId, at)
      apply(state, { sessionId, seq, commandId, payload, at })
    }
    try {
      append(0, { type: 'profile.created', profileId: 1, name: 'Work' })
      append(0, { type: 'profile.created', profileId: 2, name: 'Personal' })
      append(0, { type: 'workspace.added', workspaceId: 3, profileId: 1, path: '/fixture/work' })
      append(0, { type: 'workspace.trust-changed', workspaceId: 3, trusted: true })
      append(0, { type: 'workspace.added', workspaceId: 4, profileId: 2, path: '/fixture/personal' })
      append(5, { type: 'session.created', workspaceId: 3, driverKind: 'claude', model: 'archived-model' })
      append(5, { type: 'turn.started', role: 'user', turnId: 1, text: 'private prompt' })
      append(5, { type: 'turn.completed', turnId: 1, tokensIn: 600, tokensOut: 400, cost: 2_000_000 }, Date.parse('2026-01-01T00:00:00Z'))
      append(5, { type: 'session.provider-switched', driverKind: 'claude', model: 'fixture-a', afterTurnId: 1 })
      append(5, { type: 'session.provider-bound', providerSessionId: 'fixture-native-claude' })
      append(5, { type: 'turn.started', role: 'user', turnId: 2, text: 'private prompt' }, Date.parse('2026-11-01T08:00:00Z'))
      append(5, { type: 'turn.completed', turnId: 2, tokensIn: 90, tokensOut: 10, cost: 375_000 }, Date.parse('2026-11-01T08:30:00Z'))
      append(5, { type: 'session.provider-switched', driverKind: 'codex', model: 'replaced-model', afterTurnId: 2 })
      append(5, { type: 'turn.started', role: 'user', turnId: 3, codexSelection: { model: 'fixture-b' } })
      append(5, { type: 'turn.completed', turnId: 3, tokensIn: 180, tokensOut: 20, cost: 0 }, Date.parse('2026-11-01T09:30:00Z'))
      append(6, { type: 'session.created', workspaceId: 4, driverKind: 'codex', model: 'fixture-b' })
      append(6, { type: 'turn.started', role: 'user', turnId: 1 })
      append(6, { type: 'turn.completed', turnId: 1, tokensIn: 25, tokensOut: 25, cost: 0 })
      append(7, { type: 'session.created', workspaceId: 3, driverKind: 'codex', model: 'fixture-b',
        forkFrom: { sessionId: 5, turnId: 3 } })
      append(7, { type: 'turn.started', role: 'user', turnId: 4 })
      append(7, { type: 'turn.completed', turnId: 4, tokensIn: 200, tokensOut: 10, cost: 0 }, now + 30_000)

      const usage = (query: string) => usageWorkspace(store, state, new URLSearchParams(query), now)
      const all = usage('tz=America%2FLos_Angeles')
      expect(all).toMatchObject({ total: '$0.375', input: '295', output: '55', turns: 3, unpriced: 2 })
      expect(all.trend).toHaveLength(30)
      expect(all.models.map(({ provider, model, value }) => [provider, model, value])).toEqual([
        ['Claude Code', 'fixture-a', '$0.375'], ['Codex', 'fixture-b', 'Not recorded'],
      ])
      const hourly = usage('metric=tokens&period=1&profile=1&tz=America%2FLos_Angeles')
      expect(hourly).toMatchObject({ total: '300', input: '270', output: '30', turns: 2 })
      expect(hourly.trend.filter(row => row.segments.length).map(row => row.description)).toEqual([
        expect.stringMatching(/1:00\sAM PDT, 100/), expect.stringMatching(/1:00\sAM PST, 200/),
      ])
      expect(usage('metric=tokens&profile=1&provider=codex&model=fixture-b').total).toBe('200')
      expect(usage('metric=limits&from=%2Fs%2F5')).toMatchObject({ limitsUrl: '/drivers?workspace=3&profile=1&usage=1' })
      expect(usage('metric=invalid&period=1000&tz=invalid&from=%2F%2Foutside.invalid'))
        .toMatchObject({ metric: 'cost', period: 30, from: '/' })
      const at = Date.parse('2026-11-01T08:15:00Z')
      const nativeBase = { session: 'fixture-native-claude', model: 'fixture-a', cost: 0, cacheRead: 0, cacheWrite: 0 }
      const withNative = usageWorkspace(store, state, new URLSearchParams('metric=tokens&profile=1&tz=UTC'), now, [{
        provider: 'claude', profiles: [], incomplete: false,
        records: [
          { ...nativeBase, at, input: 91, output: 9 },
          { ...nativeBase, at: at - 3600_000, input: 11, output: 9, cacheRead: 1 },
          { ...nativeBase, at: at - 3600_000, session: 'other-profile', cwd: '/fixture/personal', input: 1, output: 1 },
        ],
      }])
      expect(withNative).toMatchObject({ total: '320', turns: 3, sessions: 1, nativeSessions: 1, cacheRead: '1' })
      expect(JSON.stringify(all)).not.toContain('private prompt')
      expect(JSON.stringify(all)).not.toContain('/fixture/')
    }
    finally {
      store.close()
      db.close()
      rmSync(directory, { recursive: true })
    }
  })
})
