import { emptyState, type SessionState } from '@harness/engine'
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OperationStores, respondOperations } from '../src/operations-http'
import { pickNextActionableThread, planBulkThreadActions, threadOpenHref } from '../src/thread-workflows'

function makeSession(overrides: Partial<SessionState> & { id: number, workspaceId: number }): SessionState {
  return {
    driverKind: 'claude',
    model: 'claude-sonnet-4',
    providerSessionId: '',
    state: 'idle',
    lastSeq: 10,
    turns: [{ id: 1, role: 'user', status: 'complete', prompt: 'hi', response: 'ok', toolCalls: [], tokensIn: 1, tokensOut: 1, cost: 0 }],
    checkpoints: [],
    followUps: { entries: [], held: false },
    pendingApprovals: [],
    pendingInputs: [],
    isolate: false,
    worktreePath: '',
    branch: '',
    ...overrides,
  }
}

describe('thread UX upgrades (groups, send-next, last-message anchor, standalone, bulk)', () => {
  it('picks the next actionable thread prioritizing pending approvals and computes last-message + standalone hrefs', () => {
    const state = emptyState()
    state.profiles.set(1, { id: 1, name: 'Work', icon: '', tint: '', position: 1, workspaceIds: [10, 11], mcpServers: [] })
    state.workspaces.set(10, { id: 10, profileId: 1, path: '/tmp/a', trusted: true })
    state.workspaces.set(11, { id: 11, profileId: 1, path: '/tmp/b', trusted: true })
    state.sessions.set(1, makeSession({ id: 1, workspaceId: 10, lastSeq: 50 }))
    state.sessions.set(2, makeSession({
      id: 2,
      workspaceId: 11,
      state: 'awaiting-approval',
      lastSeq: 20,
      turns: [
        { id: 1, role: 'user', status: 'complete', prompt: 'p1', response: 'r1', toolCalls: [], tokensIn: 1, tokensOut: 1, cost: 0 },
        { id: 4, role: 'user', status: 'complete', prompt: 'p2', response: 'r2', toolCalls: [], tokensIn: 1, tokensOut: 1, cost: 0 },
      ],
    }))
    state.sessions.set(3, makeSession({ id: 3, workspaceId: 10, lastSeq: 90, navigation: { archivedAt: 1000 } }))

    const next = pickNextActionableThread(state, 1, 1)
    expect(next).toEqual({ sessionId: 2, reason: 'approval', href: '/s/2#turn-4' })
    expect(threadOpenHref(state.sessions.get(2)!, { openAtLastMessage: true, standalone: true })).toBe('/s/2?standalone=1#turn-4')

    const bulk = planBulkThreadActions(state, 1, [1, 2, 999, 1], 'archive')
    expect(bulk).toEqual({ action: 'archive', acceptedSessionIds: [1, 2], skippedSessionIds: [999] })
  })

  it('persists cross-project thread groups and exposes /api/thread-groups, /api/threads/next, and /api/threads/bulk', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-thread-wf-'))
    const dbPath = join(dir, 'state.sqlite')
    const stores = new OperationStores(dbPath)
    try {
      const state = emptyState()
      state.profiles.set(1, { id: 1, name: 'Work', icon: '', tint: '', position: 1, workspaceIds: [10, 11], mcpServers: [] })
      state.workspaces.set(10, { id: 10, profileId: 1, path: '/tmp/a', trusted: true })
      state.workspaces.set(11, { id: 11, profileId: 1, path: '/tmp/b', trusted: true })
      state.sessions.set(1, makeSession({ id: 1, workspaceId: 10, lastSeq: 10 }))
      state.sessions.set(2, makeSession({ id: 2, workspaceId: 11, lastSeq: 20 }))

      const groupUrl = new URL('http://127.0.0.1/api/thread-groups?profile=1')
      const created = await respondOperations(stores, state, dbPath, new Request(groupUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'create', name: 'Release v2', color: '#2563eb', sessionIds: [1] }),
      }), groupUrl)
      expect(created.status).toBe(201)
      const { group } = (await created.json()) as { group: { id: string, sessionIds: number[] } }
      expect(group.sessionIds).toEqual([1])

      const added = await respondOperations(stores, state, dbPath, new Request(groupUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'member', groupId: group.id, sessionId: 2, included: true }),
      }), groupUrl)
      expect(await added.json()).toMatchObject({ group: { id: group.id, sessionIds: [1, 2] } })

      const nextUrl = new URL('http://127.0.0.1/api/threads/next?profile=1&current=1&standalone=1')
      const nextRes = await respondOperations(stores, state, dbPath, new Request(nextUrl), nextUrl)
      expect(await nextRes.json()).toMatchObject({ next: { sessionId: 2, href: '/s/2?standalone=1#turn-1' } })

      const bulkUrl = new URL('http://127.0.0.1/api/threads/bulk?profile=1')
      const bulkRes = await respondOperations(stores, state, dbPath, new Request(bulkUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'pin', sessionIds: [1, 2] }),
      }), bulkUrl)
      expect(await bulkRes.json()).toMatchObject({ plan: { action: 'pin', acceptedSessionIds: [1, 2] } })
    }
    finally {
      stores.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
