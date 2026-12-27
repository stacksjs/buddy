import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { emptyState, type SessionState } from '@harness/engine'
import { OperationStores, respondOperations } from '../src/operations-http'
import { validateThreadTag } from '../src/thread-tags-and-views'

function makeSession(overrides: Partial<SessionState> & { id: number, workspaceId: number }): SessionState {
  return {
    driverKind: 'claude',
    model: 'claude-sonnet-4',
    providerSessionId: '',
    state: 'idle',
    lastSeq: 10,
    turns: [],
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

describe('thread tags, saved views, and interactive triage queue', () => {
  test('validates single-line tags and serves /api/thread-tags, /api/saved-views, and /api/triage', async () => {
    expect(validateThreadTag('  backend  ')).toBe('backend')
    expect(validateThreadTag('bad\nline')).toBeNull()
    expect(validateThreadTag('x'.repeat(65))).toBeNull()

    const dir = mkdtempSync(join(tmpdir(), 'harness-tags-triage-'))
    const dbPath = join(dir, 'ops.db')
    const stores = new OperationStores(dbPath)
    const state = emptyState()
    state.profiles.set(1, { id: 1, name: 'Work', icon: '', tint: '', position: 1, workspaceIds: [10], mcpServers: [] })
    state.workspaces.set(10, { id: 10, profileId: 1, path: dir, trusted: true })
    state.sessions.set(1, makeSession({
      id: 1,
      workspaceId: 10,
      navigation: { title: 'Fix auth token' },
      state: 'awaiting-approval',
      lastSeq: 20,
    }))
    state.sessions.set(2, makeSession({
      id: 2,
      workspaceId: 10,
      navigation: { title: 'Migrate billing' },
      state: 'failed',
      driverKind: 'codex',
      lastSeq: 30,
    }))
    state.sessions.set(3, makeSession({
      id: 3,
      workspaceId: 10,
      navigation: { title: 'Docs polish' },
      state: 'idle',
      lastSeq: 40,
      turns: [{ id: 1, role: 'user', status: 'complete', prompt: 'docs', response: 'done', toolCalls: [], tokensIn: 1, tokensOut: 1, cost: 0 }],
    }))

    try {
      // Add tags to session 1
      const addTag = await respondOperations(
        stores,
        state,
        dbPath,
        new Request('http://127.0.0.1/api/thread-tags?session=1', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'add', tag: 'P0' }),
        }),
        new URL('http://127.0.0.1/api/thread-tags?session=1'),
      )
      expect(await addTag.json()).toEqual({ sessionId: 1, tags: ['P0'] })

      // Save a custom view filtering by tag P0
      const saveView = await respondOperations(
        stores,
        state,
        dbPath,
        new Request('http://127.0.0.1/api/saved-views?profile=1', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Urgent P0', filter: { tags: ['P0'] } }),
        }),
        new URL('http://127.0.0.1/api/saved-views?profile=1'),
      )
      expect(saveView.status).toBe(201)
      const { view } = await saveView.json() as { view: { id: string } }

      // Evaluate saved view
      const runView = await respondOperations(
        stores,
        state,
        dbPath,
        new Request(`http://127.0.0.1/api/saved-views?profile=1&view=${encodeURIComponent(view.id)}`),
        new URL(`http://127.0.0.1/api/saved-views?profile=1&view=${encodeURIComponent(view.id)}`),
      )
      expect(await runView.json()).toMatchObject({ sessionIds: [1] })

      // Evaluate built-in Needs Attention view
      const attention = await respondOperations(
        stores,
        state,
        dbPath,
        new Request('http://127.0.0.1/api/saved-views?profile=1&view=builtin:needs-attention'),
        new URL('http://127.0.0.1/api/saved-views?profile=1&view=builtin:needs-attention'),
      )
      expect(await attention.json()).toMatchObject({ sessionIds: [2, 1] })

      // Triage queue ranks approval above failed above review-ready
      const triage = await respondOperations(
        stores,
        state,
        dbPath,
        new Request('http://127.0.0.1/api/triage?profile=1'),
        new URL('http://127.0.0.1/api/triage?profile=1'),
      )
      const queue = await triage.json() as { items: Array<{ sessionId: number, category: string }>, nextItem: { sessionId: number }, prompt: string }
      expect(queue.items.map(i => [i.sessionId, i.category])).toEqual([
        [1, 'approval'],
        [2, 'failed'],
        [3, 'review-ready'],
      ])
      expect(queue.nextItem.sessionId).toBe(1)
      expect(queue.prompt).toContain('Fix auth token [P0]')

      // What someone put away is not waiting, and finished work is not a decision.
      const next = async () => {
        const url = new URL('http://127.0.0.1/api/triage?profile=1')
        return (await (await respondOperations(stores, state, dbPath, new Request(url), url)).json() as typeof queue).nextItem
      }
      const [approval, failed] = [state.sessions.get(1)!, state.sessions.get(2)!]
      approval.navigation = { ...approval.navigation, snoozedUntil: Date.now() + 60_000 } as typeof approval.navigation
      expect((await next()).sessionId).toBe(2)
      failed.navigation = { ...failed.navigation, settledAt: Date.now() } as typeof failed.navigation
      expect(await next()).toBeNull()
    }
    finally {
      stores.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
