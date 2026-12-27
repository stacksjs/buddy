import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { emptyState, type SessionState } from '@harness/engine'
import { OperationStores, respondOperations } from '../src/operations-http'
import { computeHarnessWrapped, formatWrappedText, normalizeWrappedProviderLabel } from '../src/wrapped'

function makeSession(overrides: Partial<SessionState> & { id: number, workspaceId: number }): SessionState {
  return {
    driverKind: 'claude',
    model: 'claude-sonnet-4',
    providerSessionId: '',
    state: 'idle',
    lastSeq: 10,
    turns: [],
    checkpoints: [],
    pendingApprovals: [],
    pendingInputs: [],
    followUps: { items: [] },
    isolate: false,
    worktreePath: '',
    ...overrides,
  } as SessionState
}

describe('Harness Wrapped analytics', () => {
  test('computes provider share, model ranks, streaks, busiest windows, and Grok Build normalization', async () => {
    expect(normalizeWrappedProviderLabel('grok')).toBe('Grok Build')

    const now = Date.parse('2026-12-26T18:00:00Z')
    const state = emptyState()
    state.profiles.set(1, { id: 1, name: 'Work', icon: '', tint: '', position: 1, workspaceIds: [10], mcpServers: [] })
    state.workspaces.set(10, { id: 10, profileId: 1, path: '/Users/dev/harness', trusted: true })
    state.sessions.set(1, makeSession({
      id: 1,
      workspaceId: 10,
      driverKind: 'claude',
      model: 'claude-sonnet-4',
      lastActivityAt: Date.parse('2026-12-24T15:00:00Z'),
      turns: [
        { id: 1, role: 'user', status: 'complete', prompt: 'a', response: 'b', toolCalls: [], tokensIn: 1000, tokensOut: 500, cost: 0.02 },
        { id: 2, role: 'user', status: 'complete', prompt: 'c', response: 'd', toolCalls: [], tokensIn: 1200, tokensOut: 600, cost: 0.03 },
      ],
    }))
    state.sessions.set(2, makeSession({
      id: 2,
      workspaceId: 10,
      driverKind: 'grok',
      model: 'grok-code-fast',
      lastActivityAt: Date.parse('2026-12-25T15:00:00Z'),
      turns: [
        { id: 1, role: 'user', status: 'complete', prompt: 'e', response: 'f', toolCalls: [], tokensIn: 800, tokensOut: 400, cost: 0 },
      ],
    }))
    state.sessions.set(3, makeSession({
      id: 3,
      workspaceId: 10,
      driverKind: 'claude',
      model: 'claude-sonnet-4',
      lastActivityAt: Date.parse('2026-12-26T15:00:00Z'),
      turns: [
        { id: 1, role: 'user', status: 'complete', prompt: 'g', response: 'h', toolCalls: [], tokensIn: 500, tokensOut: 250, cost: 0.01 },
      ],
    }))

    const report = computeHarnessWrapped(state, { period: '30d', now })
    expect(report.sessions).toBe(3)
    expect(report.turns).toBe(4)
    expect(report.totalTokens).toBe(5250)
    expect(report.activeDays).toBe(3)
    expect(report.longestStreakDays).toBe(3)
    expect(report.topProviders[0]?.label).toBe('Claude Code')
    expect(report.topProviders[1]?.label).toBe('Grok Build')
    expect(report.busiestHour?.hour).toBe(15)
    expect(formatWrappedText(report)).toContain('Harness Wrapped (30d)')

    const dir = mkdtempSync(join(tmpdir(), 'harness-wrapped-http-'))
    const dbPath = join(dir, 'ops.db')
    const stores = new OperationStores(dbPath)
    try {
      const res = await respondOperations(
        stores,
        state,
        dbPath,
        new Request('http://127.0.0.1/api/usage/wrapped?period=all'),
        new URL('http://127.0.0.1/api/usage/wrapped?period=all'),
      )
      expect(res.status).toBe(200)
      const data = await res.json() as { wrapped: { turns: number } }
      expect(data.wrapped.turns).toBe(4)
    }
    finally {
      stores.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
