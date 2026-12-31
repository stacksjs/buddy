import type { Command, CommandEnvelope } from '@harness/contract'
import { usageLimitContinuation } from '@harness/contract'
import { describe, expect, it } from 'bun:test'
import { Engine } from '../src/engine'
import { replay, usageLimitDeadline } from '../src/projections'
import { derivedId, reduce } from '../src/reducer'
import { MemoryStore } from '../src/store'

const start = 1786000000000
const reset = start + 60_000

async function limitedThread(settings?: { resumeAfterUsageLimit: boolean }, resetsAt: number | undefined = reset) {
  const store = new MemoryStore()
  const engine = new Engine({ store, reducer: reduce })
  await engine.hydrate()
  let ids = 0
  const envelope = (command: Command, at = start): CommandEnvelope => ({ id: `cmd_${++ids}`, command, at })
  const dispatch = async (command: Command, at?: number) => {
    const sent = envelope(command, at)
    await engine.dispatch(sent)
    return derivedId(sent.id)
  }
  const internal = (command: Command, at?: number) => engine.dispatchInternal(envelope(command, at))
  const profileId = await dispatch({ type: 'profile.create', name: 'Work' })
  const workspaceId = await dispatch({ type: 'workspace.add', profileId, path: '/tmp/repo' })
  await dispatch({ type: 'workspace.trust', workspaceId, trusted: true })
  if (settings) await dispatch({ type: 'settings.update', changes: settings })
  const sessionId = await dispatch({ type: 'session.create', workspaceId, driverKind: 'claude' })
  await dispatch({ type: 'session.turn.start', sessionId, text: 'Refactor the parser' })
  await dispatch({ type: 'session.queue.add', sessionId, text: 'Then update the docs' })
  await internal({ type: 'thread.error', sessionId, message: 'You have hit your limit', usageLimit: resetsAt === undefined ? {} : { resetsAt } })
  const session = () => engine.current.sessions.get(sessionId)!
  const deadline = () => usageLimitDeadline(session(), engine.current.workspaces.get(workspaceId))
  return { engine, store, dispatch, internal, session, deadline, sessionId, workspaceId }
}

describe('a thread stopped by a usage limit', () => {
  it('waits for the person unless they ask it to continue', async () => {
    const thread = await limitedThread()
    expect(thread.session().usageLimit).toEqual({ turnId: 1, resetsAt: reset, resume: false })
    expect(thread.deadline()).toBeUndefined()

    await thread.dispatch({ type: 'session.usage-limit.resume', sessionId: thread.sessionId, turnId: 1, resume: true })
    expect(thread.deadline()).toBe(reset)
    const elapsed = { type: 'thread.usage-limit.elapsed', sessionId: thread.sessionId, turnId: 1 } as const
    expect((await thread.internal(elapsed, reset - 1)).events).toHaveLength(0)
    const [event] = (await thread.internal(elapsed, reset)).events
    expect(event?.payload).toMatchObject({ type: 'turn.started', turnId: 2, text: usageLimitContinuation, continuesLimitedTurnId: 1 })
    expect(thread.session().usageLimit).toBeUndefined()
    // The queued message still goes out once this turn finishes.
    expect(thread.session().followUps).toMatchObject({ held: false, entries: [{ text: 'Then update the docs' }] })
    expect((await thread.internal(elapsed, reset)).events).toHaveLength(0)
    expect(replay(await thread.store.readAll()).sessions.get(thread.sessionId)).toEqual(thread.session())
  })

  it('continues by itself when the setting is on, and stays on through a second refusal', async () => {
    const thread = await limitedThread({ resumeAfterUsageLimit: true })
    expect(thread.deadline()).toBe(reset)
    await thread.dispatch({ type: 'settings.update', changes: { resumeAfterUsageLimit: false } })
    await thread.internal({ type: 'thread.usage-limit.elapsed', sessionId: thread.sessionId, turnId: 1 }, reset)
    await thread.internal({ type: 'thread.error', sessionId: thread.sessionId, message: 'Weekly limit', usageLimit: { resetsAt: reset + 5000 } }, reset + 1)
    expect(thread.session().usageLimit).toEqual({ turnId: 2, resetsAt: reset + 5000, resume: true })
  })

  it('never retries when the reset is unknown or already past', async () => {
    for (const resetsAt of [undefined, start]) {
      const thread = await limitedThread({ resumeAfterUsageLimit: true }, resetsAt as number)
      if (resetsAt === undefined) await thread.internal({ type: 'thread.error', sessionId: thread.sessionId, message: 'Limit', usageLimit: {} })
      expect(thread.session().usageLimit).toEqual({ turnId: 1, resume: false })
      expect(thread.deadline()).toBeUndefined()
      expect(thread.dispatch({ type: 'session.usage-limit.resume', sessionId: thread.sessionId, turnId: 1, resume: true })).rejects.toThrow('no longer waiting')
    }
  })

  it('stays put in an untrusted project, an archived thread, or a snooze', async () => {
    const thread = await limitedThread({ resumeAfterUsageLimit: true })
    await thread.dispatch({ type: 'session.organize', sessionId: thread.sessionId, action: 'snooze', until: reset + 9000 })
    expect(thread.deadline()).toBe(reset + 9000)
    await thread.dispatch({ type: 'workspace.trust', workspaceId: thread.workspaceId, trusted: false })
    expect(thread.deadline()).toBeUndefined()
    await thread.dispatch({ type: 'workspace.trust', workspaceId: thread.workspaceId, trusted: true })
    await thread.dispatch({ type: 'session.organize', sessionId: thread.sessionId, action: 'archive' })
    expect(thread.deadline()).toBeUndefined()
  })
})
