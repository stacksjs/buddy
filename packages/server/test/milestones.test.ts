import type { EventPayload } from '@harness/contract'
import type { Milestone } from '../src/milestones'
import { expect, test } from 'bun:test'
import { MilestoneHub } from '../src/milestones'

// Threads 10 to 19 belong to profile 1, and 20 to 29 to profile 2.
const newHub = () => new MilestoneHub(thread => thread >= 10 && thread < 30 ? Math.floor(thread / 10) : undefined)
const all = () => true
let seq = 0
const tell = (hub: MilestoneHub, sessionId: number, payload: EventPayload, at = 1000) =>
  hub.handle({ seq: ++seq, sessionId, at, payload } as Parameters<MilestoneHub['handle']>[0])
const news = (hub: MilestoneHub, profile = 1) => hub.read(profile, 0, all, 100).entries.map(({ milestone: { type, threadId, data } }) => [type, threadId, data])
const requested = (approvalId: number) => ({ type: 'approval.requested', approvalId, turnId: 1, requestId: 'r' + approvalId, toolName: 'Bash' }) as EventPayload
const streaming = (hub: MilestoneHub, options: Partial<Parameters<MilestoneHub['stream']>[0]> = {}) => {
  const stream = hub.stream({ agentId: 1, profileId: 1, requestId: 's', cursor: null, wanted: all, active: () => true, occurrence: (item: Milestone) => ({ thread: item.threadId }), ...options })
  const reader = stream?.getReader()
  return { stream, reader, async frame() {
    const { value, done } = await reader!.read()
    return done ? null : JSON.parse(new TextDecoder().decode(value).slice('data: '.length))
  } }
}

test('turns, questions, and approvals become news once', () => {
  const hub = newHub()
  tell(hub, 10, requested(1))
  tell(hub, 10, requested(1))
  tell(hub, 10, { type: 'approval.resolved', approvalId: 1, outcome: 'approved' } as unknown as EventPayload)
  tell(hub, 10, { type: 'approval.resolved', approvalId: 1, outcome: 'approved' } as unknown as EventPayload)
  tell(hub, 10, { type: 'input.requested', requestId: 'q', turnId: 1, questions: [] })
  tell(hub, 10, { type: 'assistant.delta', turnId: 1, text: 'secret words' })
  tell(hub, 10, { type: 'turn.failed', turnId: 1, message: 'secret words' })
  tell(hub, 20, { type: 'turn.interrupted', turnId: 2 })
  tell(hub, 99, { type: 'turn.interrupted', turnId: 3 })
  expect(news(hub)).toEqual([
    ['thread.needs_input', 10, { kind: 'approval' }],
    ['thread.input_resolved', 10, { kind: 'approval', resolution: 'resolved' }],
    ['thread.needs_input', 10, { kind: 'question' }],
    ['thread.input_resolved', 10, { kind: 'question', resolution: 'expired' }],
    ['thread.run_settled', 10, { turn_id: 1, outcome: 'failed' }],
  ])
  expect(news(hub, 2)).toEqual([['thread.run_settled', 20, { turn_id: 2, outcome: 'interrupted' }]])
})

test('a cursor resumes, and says when something was missed', () => {
  const hub = newHub()
  const publish = (at = 1000) => hub.publish('pr.watch_wake', 10, { number: at }, at)
  expect(hub.start(1, null)).toEqual({ position: 0, truncated: false })
  const first = hub.cursor(0)
  for (let index = 1; index <= 3; index++) publish(index * 1000)
  const page = hub.read(1, hub.start(1, first).position, all, 2)
  expect(page).toMatchObject({ position: 2, hasMore: true })
  expect(hub.read(1, page.position, all, 2)).toMatchObject({ position: 3, hasMore: false })
  // News that did not match still moves the position on.
  expect(hub.read(1, 0, () => false, 5)).toMatchObject({ entries: [], position: 3 })
  expect(hub.start(1, first, 1500, 4000)).toEqual({ position: 2, truncated: true })
  expect(hub.start(1, newHub().cursor(2))).toEqual({ position: 0, truncated: true })
  for (const odd of ['', 'x', hub.cursor(99), hub.cursor(0).replace('.0', '.-1')]) expect(hub.start(1, odd), odd).toEqual({ position: 0, truncated: true })
  // Another profile's news moves nothing here.
  for (let index = 0; index < 1200; index++) hub.publish('pr.watch_wake', 20, {})
  expect(hub.start(1, first)).toEqual({ position: 0, truncated: false })
  expect(hub.start(2, first)).toEqual({ position: 200, truncated: true })
})

test('a stream carries each event once, and a slow reader is told of a gap', async () => {
  const hub = newHub()
  hub.publish('pr.watch_wake', 10, {})
  const live = streaming(hub, { cursor: hub.cursor(0) })
  expect(await live.frame()).toMatchObject({ method: 'notifications/events/active', params: { truncated: false } })
  expect(await live.frame()).toMatchObject({ method: 'notifications/events/event', params: { thread: 10, cursor: hub.cursor(1) } })
  const next = live.frame()
  hub.publish('pr.watch_wake', 11, {})
  expect(await next).toMatchObject({ params: { thread: 11 } })
  for (let index = 0; index < 1100; index++) hub.publish('pr.watch_wake', 12, {})
  const seen: any[] = []
  while (!seen.some(item => item.method.endsWith('/active'))) seen.push(await live.frame())
  expect(seen.at(-1)).toMatchObject({ params: { truncated: true, cursor: hub.cursor(102) } })
  expect(seen.length).toBeLessThan(4)
  await live.reader!.cancel()
})

test('streams are limited, freed when a reader leaves, and ended with the host', async () => {
  const hub = newHub()
  const open = Array.from({ length: 8 }, () => streaming(hub))
  expect(streaming(hub).stream).toBeNull()
  expect(streaming(hub, { agentId: 2 }).stream).not.toBeNull()
  await open[0]!.reader!.cancel()
  const last = streaming(hub)
  await last.frame()
  const ending = last.frame()
  hub.close()
  expect(await ending).toMatchObject({ id: 's', result: { resultType: 'complete' } })
  expect(await last.frame()).toBeNull()
})

test('a quiet stream sends a heartbeat with its position', async () => {
  const hub = newHub()
  const quiet = streaming(hub, { heartbeatMs: 1, wanted: () => false })
  expect((await quiet.frame()).params.heartbeatMs).toBe(5000)
  hub.publish('pr.watch_wake', 10, {})
  expect(await quiet.frame()).toMatchObject({ method: 'notifications/events/heartbeat', params: { cursor: hub.cursor(1) } })
  await quiet.reader!.cancel()
}, 10_000)
