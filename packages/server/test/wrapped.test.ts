import type { EventPayload } from '@harness/contract'
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { emptyState, SqliteStore } from '@harness/engine'
import { OperationStores, respondOperations } from '../src/operations-http'
import { computeHarnessWrapped, formatWrappedText, normalizeWrappedProviderLabel } from '../src/wrapped'

const now = Date.parse('2026-12-26T18:00:00Z')

type Row = ReturnType<SqliteStore['usageEvents']> extends Iterable<infer T> ? T : never

/** The columns `usageEvents` reads, from the events a thread really writes. */
function usageLog(events: { sessionId: number | null, at: number, payload: EventPayload }[]): Pick<SqliteStore, 'usageEvents'> {
  return {
    usageEvents: (from, until) => events
      .filter(({ payload, at }) => payload.type !== 'turn.completed' || (at >= from && at <= until))
      .map(({ sessionId, at, payload }) => {
        const p = payload as Record<string, any>
        const read = (key: string) => p[key] ?? null
        return {
          type: payload.type, session_id: sessionId, at, recordedAt: at,
          providerSessionId: read('providerSessionId'), providerTurnId: read('providerTurnId'),
          workspaceId: read('workspaceId'), profileId: read('profileId'), driverKind: read('driverKind'), model: read('model'),
          tokensIn: read('tokensIn'), tokensOut: read('tokensOut'), cacheRead: read('cacheRead'), cacheWrite: read('cacheWrite'), cost: read('cost'),
        } as Row
      }),
  }
}

function fixture() {
  const state = emptyState()
  state.workspaces.set(10, { id: 10, profileId: 1, path: '/projects/harness', trusted: true })
  const early = Date.parse('2026-01-01T00:00:00Z')
  const events: Parameters<typeof usageLog>[0] = [
    { sessionId: null, at: early, payload: { type: 'workspace.added', workspaceId: 10, profileId: 1, path: '/projects/harness' } },
    { sessionId: null, at: early, payload: { type: 'workspace.added', workspaceId: 11, profileId: 2, path: '/projects/other' } },
    { sessionId: 1, at: early, payload: { type: 'session.created', workspaceId: 10, driverKind: 'claude', model: 'claude-sonnet-4' } },
    { sessionId: 2, at: early, payload: { type: 'session.created', workspaceId: 10, driverKind: 'grok', model: 'grok-code-fast' } },
    { sessionId: 3, at: early, payload: { type: 'session.created', workspaceId: 11, driverKind: 'claude', model: 'claude-sonnet-4' } },
  ]
  const finish = (sessionId: number, at: string, tokensIn: number, tokensOut: number, cost: number) => events.push({
    sessionId, at: Date.parse(at), payload: { type: 'turn.completed', turnId: events.length, tokensIn, tokensOut, cost },
  })
  // An old turn in a thread that is still being used.
  finish(1, '2026-06-01T15:00:00Z', 70_000, 70_000, 9_000_000)
  finish(1, '2026-12-24T15:00:00Z', 1000, 500, 20_000)
  finish(1, '2026-12-25T15:00:00Z', 1200, 600, 30_000)
  finish(2, '2026-12-25T15:30:00Z', 800, 400, 0)
  finish(1, '2026-12-26T03:00:00Z', 500, 250, 10_000)
  finish(3, '2026-12-26T04:00:00Z', 10, 5, 5000)
  return { state, log: usageLog(events) }
}

describe('Harness Wrapped analytics', () => {
  test('dates each turn by when it finished and reads recorded costs as millionths of a dollar', () => {
    expect(normalizeWrappedProviderLabel('grok')).toBe('Grok Build')
    const { state, log } = fixture()
    const report = computeHarnessWrapped(log, state, { period: '30d', now, profileId: 1, timeZone: 'UTC' })
    expect(report).toMatchObject({
      sessions: 2, turns: 4, totalTokens: 5250, activeDays: 3, longestStreakDays: 3, recordedCostMicros: 60_000,
      busiestHour: { hour: 15, turns: 3 }, topWorkspaces: [{ workspaceId: 10, name: 'harness', sessions: 2, turns: 4 }],
    })
    expect(report.topProviders.map(entry => entry.label)).toEqual(['Claude Code', 'Grok Build'])
    expect(formatWrappedText(report)).toContain('Harness Wrapped (30d)')

    expect(computeHarnessWrapped(log, state, { period: 'all', now, profileId: 1 }).turns).toBe(5)
    expect(computeHarnessWrapped(log, state, { period: '30d', now }).turns).toBe(5)
  })

  test('counts days and hours in the reader\'s time zone', () => {
    const { state, log } = fixture()
    // 03:00 UTC on the 26th is still the evening of the 25th in New York.
    expect(computeHarnessWrapped(log, state, { period: '30d', now, profileId: 1, timeZone: 'America/New_York' }))
      .toMatchObject({ activeDays: 2, longestStreakDays: 2, busiestHour: { hour: 10 } })
  })

  test('serves the summary over HTTP', async () => {
    const { state, log } = fixture()
    const dir = mkdtempSync(join(tmpdir(), 'harness-wrapped-http-'))
    const dbPath = join(dir, 'ops.db')
    const stores = new OperationStores(dbPath)
    try {
      const url = new URL('http://127.0.0.1/api/usage/wrapped?period=all&profile=1')
      const res = await respondOperations(stores, state, dbPath, new Request(url), url, log)
      expect(res.status).toBe(200)
      expect(((await res.json()) as { wrapped: { turns: number } }).wrapped.turns).toBe(5)
    }
    finally {
      stores.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
