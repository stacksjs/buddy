import type { EventPayload } from '@harness/contract'
import { apply, emptyState } from '@harness/engine'
import { describe, expect, it } from 'bun:test'
import { accountThreads, disconnectManagedChatGpt } from '../src/managed-chatgpt'

function fixtureState(): ReturnType<typeof emptyState> {
  const state = emptyState()
  let seq = 0
  const append = (sessionId: number, payload: EventPayload): void => {
    seq += 1
    apply(state, { sessionId, seq, commandId: `managed-fixture-${seq}`, payload, at: seq })
  }

  append(0, { type: 'profile.created', profileId: 1, name: 'Work' })
  append(0, { type: 'profile.created', profileId: 2, name: 'Personal' })
  append(0, { type: 'workspace.added', workspaceId: 10, profileId: 1, path: '/fixture/work' })
  append(0, { type: 'workspace.trust-changed', workspaceId: 10, trusted: true })
  append(0, { type: 'workspace.added', workspaceId: 20, profileId: 2, path: '/fixture/personal' })
  append(0, { type: 'workspace.trust-changed', workspaceId: 20, trusted: true })

  // Idle, and still holding a provider instance behind the managed plan.
  append(100, { type: 'session.created', workspaceId: 10, driverKind: 'codex', providerInstanceId: 7 })
  // Mid-turn on the same account.
  append(101, { type: 'session.created', workspaceId: 10, driverKind: 'codex', providerInstanceId: 7 })
  append(101, { type: 'turn.started', role: 'user', turnId: 1, text: 'fixture prompt' })
  // Already over: history to keep, nothing to stop.
  append(102, { type: 'session.created', workspaceId: 10, driverKind: 'codex', providerInstanceId: 7 })
  append(102, { type: 'turn.started', role: 'user', turnId: 1, text: 'fixture prompt' })
  append(102, { type: 'turn.completed', turnId: 1, tokensIn: 5, tokensOut: 5, cost: 0 })
  append(102, { type: 'session.stopped' })
  append(103, { type: 'session.created', workspaceId: 10, driverKind: 'codex', providerInstanceId: 7 })
  append(103, { type: 'session.failed', message: 'fixture failure' })
  // Another account, and the same account in another profile.
  append(104, { type: 'session.created', workspaceId: 10, driverKind: 'codex', providerInstanceId: 8 })
  append(105, { type: 'session.created', workspaceId: 20, driverKind: 'codex', providerInstanceId: 7 })
  // The provider's own default login, with no saved account at all.
  append(106, { type: 'session.created', workspaceId: 10, driverKind: 'codex' })
  return state
}

describe('threads held by a managed ChatGPT account', () => {
  it('collects the live threads of that account in that profile', () => {
    const state = fixtureState()
    expect(state.sessions.get(100)?.state).toBe('idle')
    expect(state.sessions.get(101)?.state).toBe('running')
    expect(accountThreads(state, 1, 7)).toEqual([100, 101])
  })

  it('leaves a thread that already ended alone, because its history is the point', () => {
    const state = fixtureState()
    const threads = accountThreads(state, 1, 7)
    expect(threads).not.toContain(102)
    expect(threads).not.toContain(103)
    expect(state.sessions.get(102)?.state).toBe('stopped')
    expect(state.sessions.get(102)?.turns.map(turn => turn.status)).toEqual(['complete'])
    expect(state.sessions.get(103)?.state).toBe('failed')
  })

  it('does not reach another account, another profile, or the default login', () => {
    const state = fixtureState()
    expect(accountThreads(state, 1, 7)).not.toContain(104)
    expect(accountThreads(state, 1, 7)).not.toContain(105)
    expect(accountThreads(state, 1, 7)).not.toContain(106)
    expect(accountThreads(state, 2, 7)).toEqual([105])
    expect(accountThreads(state, 1, 8)).toEqual([104])
    expect(accountThreads(state, 1, 999)).toEqual([])
  })
})

describe('disconnecting a managed ChatGPT plan', () => {
  it('stops every thread before the credential goes', async () => {
    const order: string[] = []
    const result = await disconnectManagedChatGpt({
      threads: [100, 101],
      stopThread: async (sessionId) => { order.push(`stop:${sessionId}`) },
      signOut: async () => {
        order.push('sign-out')
        return { revoked: true }
      },
    })
    // A turn that discovers mid-flight that its token stopped working reports a
    // provider authentication error on a thread nobody touched. Stopping first
    // is what keeps that from happening.
    expect(order).toEqual(['stop:100', 'stop:101', 'sign-out'])
    expect(result).toEqual({ stopped: [100, 101], revoked: true })
  })

  it('reports an unconfirmed revocation rather than claiming one', async () => {
    const result = await disconnectManagedChatGpt({
      threads: [],
      stopThread: async () => {},
      signOut: async () => ({ revoked: false }),
    })
    expect(result).toEqual({ stopped: [], revoked: false })
  })

  it('takes the credential away even when a thread will not stop', async () => {
    let signedOut = false
    const result = await disconnectManagedChatGpt({
      threads: [100, 101],
      stopThread: async (sessionId) => {
        if (sessionId === 100) throw new Error('this provider will not shut down')
      },
      signOut: async () => {
        signedOut = true
        return { revoked: true }
      },
    })
    // A provider that will not shut down cleanly is the strongest reason to
    // take its credential away, not a reason to leave it in place.
    expect(signedOut).toBe(true)
    expect(result).toEqual({ stopped: [101], revoked: true })
  })
})
