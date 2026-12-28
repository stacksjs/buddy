/**
 * News about threads for agents in other apps: a turn ended, an agent needs an
 * answer, a watched pull request woke its thread.
 *
 * Served as MCP events (SEP-3415) by polling, an open stream, or, where the user
 * allowed it, a message to a web address. It is kept in
 * memory only, so a reader that needs the full state uses the thread tools.
 * Each profile has its own feed, so one profile's cursors and gaps say nothing
 * about how busy another is.
 *
 * Adapted from T3 Code pull request #40774 (MIT, T3 Tools Inc.),
 * apps/server/src/milestones.
 */

import type { HarnessEvent } from '@harness/contract'
import type { EventWebhooks } from './event-webhooks'

/** Enough for a reader that was away for a while to catch up. */
const keptPerProfile = 1000
const streamsPerAgent = 8
const heartbeat = { least: 5000, most: 30_000, usual: 15_000 }
const pollEvery = 5000

export const eventsExtension = 'io.modelcontextprotocol/events'

const waiting = { type: 'string', enum: ['question', 'approval'] }
const milestoneTypes = {
  'thread.run_settled': {
    description: 'A thread\'s turn ended: completed, failed, or interrupted.',
    fields: { turn_id: { type: 'integer' }, outcome: { type: 'string', enum: ['completed', 'failed', 'interrupted'] } },
  },
  'thread.needs_input': {
    description: 'An agent waits for the user to answer a question or approve an action.',
    fields: { kind: waiting },
  },
  'thread.input_resolved': {
    description: 'A question or approval an agent waited on was answered, or ended with its turn.',
    fields: { kind: waiting, resolution: { type: 'string', enum: ['resolved', 'expired'] } },
  },
  'pr.watch_wake': {
    description: 'A watched pull request changed, and its thread was told.',
    fields: { repository: { type: 'string' }, number: { type: 'integer' }, watch_ended: { type: 'boolean' } },
  },
} as const
export type MilestoneType = keyof typeof milestoneTypes

export interface Milestone {
  id: string
  type: MilestoneType
  at: number
  threadId: number
  data: Record<string, string | number | boolean>
}
interface Feed { seq: number, kept: { seq: number, milestone: Milestone }[], wake: Set<() => void> }
export type Wanted = (milestone: Milestone) => boolean

export class MilestoneHub {
  private readonly feeds = new Map<number, Feed>()
  private readonly pending = new Map<number, Map<string, 'question' | 'approval'>>()
  private readonly streams = new Map<number, number>()
  private closed = false
  /** Positions start over with the server, and this tells an old cursor from a new one. */
  private readonly epoch = crypto.randomUUID().slice(0, 8)

  constructor(private readonly profileOf: (threadId: number) => number | undefined) {}

  private feed(profileId: number): Feed {
    let feed = this.feeds.get(profileId)
    if (!feed) this.feeds.set(profileId, feed = { seq: 0, kept: [], wake: new Set() })
    return feed
  }

  publish(type: MilestoneType, threadId: number, data: Milestone['data'], at = Date.now()): void {
    const profileId = this.profileOf(threadId)
    if (profileId === undefined || this.closed) return
    const feed = this.feed(profileId)
    feed.kept.push({ seq: ++feed.seq, milestone: { id: 'evt_' + crypto.randomUUID(), type, at, threadId, data } })
    if (feed.kept.length > keptPerProfile) feed.kept.shift()
    for (const wake of [...feed.wake]) wake()
  }

  /** Reads the news out of what just happened. Runs for every event, so most return at once. */
  handle(event: HarnessEvent): void {
    const { payload, sessionId, at } = event
    const settle = (key: string, resolution: 'resolved' | 'expired') => {
      const waits = this.pending.get(sessionId)
      const kind = waits?.get(key)
      if (!waits || !kind) return
      waits.delete(key)
      if (!waits.size) this.pending.delete(sessionId)
      this.publish('thread.input_resolved', sessionId, { kind, resolution }, at)
    }
    const wait = (key: string, kind: 'question' | 'approval') => {
      const waits = this.pending.get(sessionId) ?? new Map<string, 'question' | 'approval'>()
      if (waits.has(key)) return
      this.pending.set(sessionId, waits.set(key, kind))
      this.publish('thread.needs_input', sessionId, { kind }, at)
    }
    switch (payload.type) {
      case 'approval.requested': return wait('approval ' + payload.approvalId, 'approval')
      case 'approval.resolved': return settle('approval ' + payload.approvalId, 'resolved')
      case 'input.requested': return wait('question ' + payload.requestId, 'question')
      case 'input.resolved': return settle('question ' + payload.requestId, payload.outcome === 'interrupted' ? 'expired' : 'resolved')
      case 'turn.completed':
      case 'turn.failed':
      case 'turn.interrupted':
        // What the turn still waited on ends with it, without an event of its own.
        for (const key of [...this.pending.get(sessionId)?.keys() ?? []]) settle(key, 'expired')
        this.publish('thread.run_settled', sessionId, { turn_id: payload.turnId, outcome: payload.type.slice(5) }, at)
    }
  }

  cursor(position: number): string {
    return `${this.epoch}.${position}`
  }

  /** Where reading starts. No cursor means now, and one no longer kept means the oldest news there is. */
  start(profileId: number, cursor: string | null, maxAgeMs?: number, now = Date.now()): { position: number, truncated: boolean } {
    const { seq, kept } = this.feed(profileId)
    if (cursor === null) return { position: seq, truncated: false }
    const [epoch, at] = cursor.split('.')
    const known = epoch === this.epoch && /^\d{1,15}$/u.test(at ?? '') && Number(at) <= seq
    const oldest = seq - kept.length
    let position = known ? Math.max(Number(at), oldest) : oldest
    let truncated = !known || Number(at) < oldest
    if (maxAgeMs !== undefined) {
      const old = kept.filter(entry => entry.seq > position && entry.milestone.at < now - maxAgeMs).at(-1)
      if (old) [position, truncated] = [old.seq, true]
    }
    return { position, truncated }
  }

  read(profileId: number, position: number, wanted: Wanted, limit: number) {
    const { seq, kept } = this.feed(profileId)
    const matching = kept.filter(entry => entry.seq > position && wanted(entry.milestone))
    const entries = matching.slice(0, limit)
    const hasMore = entries.length < matching.length
    return { entries, position: hasMore ? entries.at(-1)!.seq : seq, truncated: position < seq - kept.length, hasMore }
  }

  /** Resolves on the next news in a profile, after a time, or when the reader leaves. */
  next(profileId: number, ms: number, signal: AbortSignal): Promise<void> {
    const { wake } = this.feed(profileId)
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        wake.delete(done)
        signal.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      wake.add(done)
      signal.addEventListener('abort', done)
      if (signal.aborted || this.closed) done()
    })
  }

  /** Ends every open stream, so they do not hold up the host as it stops. */
  close(): void {
    this.closed = true
    for (const { wake } of this.feeds.values()) for (const done of [...wake]) done()
  }

  /**
   * One open request that carries news as it happens. It reads from the feed
   * only when the connection has room, so a slow reader costs no memory and is
   * told if it missed something.
   */
  stream(options: {
    agentId: number
    profileId: number
    requestId: unknown
    cursor: string | null
    maxAgeMs?: number
    heartbeatMs?: number
    wanted: Wanted
    occurrence: (milestone: Milestone) => object
    /** Checked before anything is sent, since access can end while the stream is open. */
    active: () => boolean
  }): ReadableStream<Uint8Array> | null {
    const { agentId, profileId, requestId, wanted, occurrence, active } = options
    const open = this.streams.get(agentId) ?? 0
    if (open >= streamsPerAgent) return null
    this.streams.set(agentId, open + 1)
    const every = Math.min(Math.max(options.heartbeatMs ?? heartbeat.usual, heartbeat.least), heartbeat.most)
    const left = new AbortController()
    const release = () => {
      if (left.signal.aborted) return
      left.abort()
      const count = (this.streams.get(agentId) ?? 1) - 1
      if (count) this.streams.set(agentId, count)
      else this.streams.delete(agentId)
    }
    const _meta = { 'io.modelcontextprotocol/subscriptionId': requestId }
    const text = new TextEncoder()
    const frame = (message: object) => text.encode(`data: ${JSON.stringify({ jsonrpc: '2.0', ...message })}\n\n`)
    const note = (kind: string, params: object) => frame({ method: 'notifications/events/' + kind, params: { ...params, _meta } })
    let { position, truncated } = this.start(profileId, options.cursor, options.maxAgeMs)
    const confirm = () => note('active', { cursor: this.cursor(position), truncated, heartbeatMs: every })
    return new ReadableStream<Uint8Array>({
      start: controller => controller.enqueue(confirm()),
      pull: async (controller) => {
        const beat = Date.now() + every
        while (!left.signal.aborted) {
          // The stores behind this check close with the host.
          const allowed = this.closed || active()
          if (!allowed || this.closed) {
            if (!allowed) controller.enqueue(note('terminated', { error: { code: -32024, message: 'Forbidden', data: { reason: 'Access revoked' } } }))
            controller.enqueue(frame({ id: requestId, result: { resultType: 'complete', _meta } }))
            controller.close()
            return release()
          }
          const page = this.read(profileId, position, wanted, 1)
          if (page.truncated) {
            position = this.start(profileId, this.cursor(position)).position
            truncated = true
            return controller.enqueue(confirm())
          }
          position = page.position
          const entry = page.entries[0]
          if (entry) {
            position = entry.seq
            return controller.enqueue(note('event', { ...occurrence(entry.milestone), cursor: this.cursor(entry.seq) }))
          }
          if (Date.now() >= beat) return controller.enqueue(note('heartbeat', { cursor: this.cursor(position) }))
          await this.next(profileId, Math.max(1, beat - Date.now()), left.signal)
        }
      },
      cancel: release,
    })
  }
}

const threadFields = {
  thread_id: { type: 'integer' }, title: { type: 'string' }, project: { type: 'string' }, agent: { type: 'string' }, link: { type: 'string' },
}
const inputSchema = {
  type: 'object',
  properties: { thread_ids: { type: 'array', items: { type: 'integer' }, maxItems: 100, description: 'Only these threads. Leave out for every thread in the profile.' } },
  additionalProperties: false,
}

/** What the approved agent may see, as the thread tools would show it. */
export interface MilestoneReader {
  agentId: number
  profileId: number
  active: () => boolean
  /** Set when the user let this agent have its news sent to a web address. */
  webhooks?: EventWebhooks
  /** A thread this agent can read, or nothing. */
  thread: (id: number) => { thread_id: number, title: string, project: string, agent: string, link: string } | undefined
}

/** Answers the `events/` requests of an outside agent. */
export async function respondEvents(hub: MilestoneHub, reader: MilestoneReader, request: Request, message: { id: unknown, method: string, params: Record<string, any> }): Promise<Response> {
  const headers = { 'cache-control': 'no-store' }
  const reply = (body: object, status = 200) => Response.json({ jsonrpc: '2.0', id: message.id, ...body }, { status, headers })
  const refuse = (code: number, text: string, data?: object) => reply({ error: { code, message: text, ...(data ? { data } : {}) } })
  const { method, params } = message
  if (method === 'events/list') {
    return reply({ result: { resultType: 'complete', events: Object.entries(milestoneTypes).map(([name, { description, fields }]) => ({
      name, description, delivery: ['poll', 'push', ...(reader.webhooks ? ['webhook'] : [])], inputSchema,
      payloadSchema: { type: 'object', properties: { ...threadFields, ...fields }, required: [...Object.keys(threadFields), ...Object.keys(fields)] },
    })) } })
  }
  const hooked = method === 'events/subscribe' || method === 'events/unsubscribe'
  if (hooked && !reader.webhooks)
    return refuse(-32026, 'The user did not allow this agent to have events sent to a web address. Poll for them, or open a stream.', { feature: 'deliveryMode', value: 'webhook' })
  if (!hooked && method !== 'events/poll' && method !== 'events/stream') return refuse(-32601, 'Unknown method.')

  const { name, cursor = null, maxAgeMs, maxEvents = 100, heartbeatMs, ttlMs } = params
  if (request.headers.get('mcp-name') !== name)
    return reply({ error: { code: -32020, message: 'The Mcp-Name header must match the event name.' } }, 400)
  if (typeof name !== 'string' || !Object.hasOwn(milestoneTypes, name)) return refuse(-32023, 'Harness has no such event.', { kind: 'event' })
  const args = params.arguments ?? {}
  const ids = args?.thread_ids
  const whole = (value: unknown, least: number) => value === undefined || (Number.isSafeInteger(value) && Number(value) >= least)
  if (typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(key => key !== 'thread_ids')
    || (ids !== undefined && !(Array.isArray(ids) && ids.length <= 100 && ids.every(Number.isSafeInteger)))
    || (cursor !== null && typeof cursor !== 'string') || !whole(maxAgeMs, 0) || !whole(maxEvents, 1) || !whole(heartbeatMs, 1) || (ttlMs !== null && !whole(ttlMs, 1)))
    return refuse(-32602, 'Check the arguments against this event\'s inputSchema.')
  if (method === 'events/unsubscribe') {
    return reader.webhooks!.unsubscribe(reader.agentId, name, ids, params.delivery?.url)
      ? reply({ result: { resultType: 'complete' } }) : refuse(-32023, 'There is no such subscription.', { kind: 'subscription' })
  }
  const unknown = ids?.find((id: number) => !reader.thread(id))
  if (unknown !== undefined) return refuse(-32024, `This profile has no thread #${unknown}.`)

  // Asked again for each event, because a project can lose its trust after it.
  const wanted = (milestone: Milestone) => milestone.type === name && (!ids || ids.includes(milestone.threadId)) && reader.thread(milestone.threadId) !== undefined
  const occurrence = (milestone: Milestone) => ({
    eventId: milestone.id, name: milestone.type, timestamp: new Date(milestone.at).toISOString(), data: { ...reader.thread(milestone.threadId), ...milestone.data },
  })
  if (method === 'events/subscribe') {
    const { agentId, profileId, active } = reader
    const answer = await reader.webhooks!.subscribe({
      agentId, profileId, active, name, threadIds: ids, url: params.delivery?.url, secret: params.delivery?.secret, cursor, maxAgeMs, ttlMs, wanted, occurrence,
    })
    return 'result' in answer ? reply({ result: answer.result }) : reply({ error: answer.refusal })
  }
  if (method === 'events/poll') {
    const from = hub.start(reader.profileId, cursor, maxAgeMs)
    const page = hub.read(reader.profileId, from.position, wanted, Math.min(maxEvents, 200))
    return reply({ result: {
      resultType: 'complete', events: page.entries.map(entry => occurrence(entry.milestone)),
      cursor: hub.cursor(page.position), truncated: from.truncated, hasMore: page.hasMore, nextPollMs: pollEvery,
    } })
  }
  const stream = hub.stream({ ...reader, requestId: message.id, cursor, maxAgeMs, heartbeatMs, wanted, occurrence })
  return stream
    ? new Response(stream, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' } })
    : refuse(-32025, 'Close another event stream first.', { limit: 'subscriptions', max: streamsPerAgent })
}
