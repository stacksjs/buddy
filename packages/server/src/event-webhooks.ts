/**
 * Sends an outside agent's news to a web address it names, when the user allowed
 * that for the agent.
 *
 * An address must first answer a challenge, so nobody can point Harness at
 * someone else's server. Each message is signed with the agent's secret. A
 * subscription lives in memory for at most an hour unless the agent renews it,
 * and ends when the agent's access does.
 *
 * Follows the MCP events standard (SEP-3415). Adapted from T3 Code pull request
 * #41141 (MIT, T3 Tools Inc.).
 */

import type { Milestone, MilestoneHub, Wanted } from './milestones'
import type { DeliveryFailure, PostPublic } from './public-address'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { DeliveryError, postPublic } from './public-address'

const minute = 60_000
const lifetime = { least: minute, most: 60 * minute, usual: 15 * minute }
/** An old secret still signs for this long after a new one arrives. */
const oldSecretMs = 5 * minute
const subscriptionsPerAgent = 50
const challengesPerHost = 10
const challengesPerAgent = 20

interface Subscription {
  id: string
  agentId: number
  profileId: number
  url: URL
  keys: { key: Buffer, until: number }[]
  /** Everything up to here was accepted or given up on. */
  position: number
  expiresAt: number
  wanted: Wanted
  occurrence: (milestone: Milestone) => object
  active: () => boolean
  ended: AbortController
  lastDeliveryAt?: number
  lastError?: DeliveryFailure
  failedSince?: number
}

export interface SubscribeRequest extends Pick<Subscription, 'agentId' | 'profileId' | 'wanted' | 'occurrence' | 'active'> {
  name: string
  threadIds?: number[]
  url: unknown
  secret: unknown
  cursor: string | null
  maxAgeMs?: number
  ttlMs?: number | null
}
/** A refusal in the standard's own terms. */
export interface EventRefusal { code: number, message: string, data?: object }

export class EventWebhooks {
  private readonly subscriptions = new Map<string, Subscription>()
  private readonly verified = new Map<string, number>()
  private readonly verifying = new Map<string, Promise<DeliveryFailure | null>>()
  private readonly challenges = new Map<string, number[]>()
  private readonly stopped = new AbortController()

  constructor(private readonly hub: MilestoneHub, private readonly post: PostPublic = postPublic, private readonly waits = [0, 5000, 30_000, 2 * minute, 5 * minute]) {}

  async subscribe(request: SubscribeRequest, now = Date.now()): Promise<{ result: object } | { refusal: EventRefusal }> {
    const refuse = (code: number, message: string, data?: object) => ({ refusal: { code, message, ...(data ? { data } : {}) } })
    const url = webhookAddress(request.url)
    if (!url) return refuse(-32602, 'Use a public https address without a user name or password as delivery.url.')
    const key = webhookKey(request.secret)
    if (!key) return refuse(-32602, 'Use whsec_ and the base64 of 24 to 64 random bytes as delivery.secret.')
    const { agentId, profileId } = request
    const id = subscriptionId(agentId, url, request.name, request.threadIds)
    const room = () => this.subscriptions.has(id) || this.of(agentId).length < subscriptionsPerAgent
    const full = () => refuse(-32025, 'End another subscription first.', { limit: 'subscriptions', max: subscriptionsPerAgent })
    this.expire(now)
    if (!room()) return full()

    const from = this.hub.start(profileId, request.cursor, request.maxAgeMs)
    const failure = await this.verify(agentId, url, id, key)
    if (failure === 'limit') return refuse(-32025, 'Too many new addresses at once. Try again in a minute.', { limit: 'verifications' })
    if (failure) return refuse(-32027, 'The address did not confirm that it wants these events.', { reason: failure })
    // Any of this can change while the address answers.
    if (this.stopped.signal.aborted || !request.active()) return refuse(-32024, 'Forbidden', { reason: 'Access revoked' })
    if (!room()) return full()

    const at = Date.now()
    const expiresAt = at + Math.min(Math.max(request.ttlMs ?? lifetime.usual, lifetime.least), lifetime.most)
    const existing = this.subscriptions.get(id)
    if (existing) {
      const current = existing.keys[0]!
      if (!current.key.equals(key)) existing.keys = [{ key, until: Infinity }, { key: current.key, until: at + oldSecretMs }]
      existing.expiresAt = expiresAt
      return { result: { ...this.granted(existing, false), deliveryStatus: {
        active: true, lastDeliveryAt: existing.lastDeliveryAt ? new Date(existing.lastDeliveryAt).toISOString() : null, lastError: existing.lastError ?? null,
        ...(existing.failedSince ? { failedSince: new Date(existing.failedSince).toISOString() } : {}),
      } } }
    }
    const { wanted, occurrence, active } = request
    const subscription: Subscription = { id, agentId, profileId, url, keys: [{ key, until: Infinity }], position: from.position, expiresAt, wanted, occurrence, active, ended: new AbortController() }
    this.subscriptions.set(id, subscription)
    void this.run(subscription).catch(() => this.drop(subscription))
    return { result: this.granted(subscription, from.truncated) }
  }

  unsubscribe(agentId: number, name: string, threadIds: number[] | undefined, address: unknown): boolean {
    const url = webhookAddress(address)
    const subscription = url && this.subscriptions.get(subscriptionId(agentId, url, name, threadIds))
    if (!subscription) return false
    this.drop(subscription)
    return true
  }

  /** The sites an agent's news goes to now, for Settings. */
  sites(agentId: number): string[] {
    this.expire(Date.now())
    return [...new Set(this.of(agentId).map(({ url }) => url.host))].sort()
  }

  /** Stops everything an agent was sent, even a message on its way, and tells the address that it is over. */
  endAgent(agentId: number): void {
    for (const key of this.verified.keys()) if (key.startsWith(agentId + ' ')) this.verified.delete(key)
    for (const subscription of this.of(agentId)) {
      this.drop(subscription)
      const body = { type: 'terminated', error: { code: -32024, message: 'Forbidden', data: { reason: 'Access revoked' } } }
      void this.send(subscription.url, subscription.id, subscription.keys, 'msg_terminated_' + randomId(), body, this.stopped.signal).catch(() => {})
    }
  }

  close(): void {
    this.stopped.abort()
    for (const subscription of this.subscriptions.values()) this.drop(subscription)
  }

  private of(agentId: number): Subscription[] {
    return [...this.subscriptions.values()].filter(subscription => subscription.agentId === agentId)
  }

  private drop(subscription: Subscription): void {
    if (this.subscriptions.get(subscription.id) === subscription) this.subscriptions.delete(subscription.id)
    subscription.ended.abort()
  }

  private expire(now: number): void {
    for (const subscription of this.subscriptions.values()) if (now >= subscription.expiresAt) this.drop(subscription)
  }

  private granted(subscription: Subscription, truncated: boolean) {
    return { resultType: 'complete', id: subscription.id, refreshBefore: new Date(subscription.expiresAt).toISOString(), cursor: this.hub.cursor(subscription.position), truncated }
  }

  /** Delivers one message at a time, so the position only moves past news that is settled. */
  private async run(subscription: Subscription): Promise<void> {
    const { profileId, ended: { signal } } = subscription
    while (!signal.aborted) {
      const left = subscription.expiresAt - Date.now()
      if (left <= 0) return this.drop(subscription)
      if (!subscription.active()) return this.endAgent(subscription.agentId)
      const page = this.hub.read(profileId, subscription.position, subscription.wanted, 1)
      if (page.truncated) {
        const { position } = this.hub.start(profileId, this.hub.cursor(subscription.position))
        await this.deliver(subscription, 'msg_gap_' + randomId(), () => ({ type: 'gap', cursor: this.hub.cursor(position) }))
        subscription.position = Math.max(subscription.position, position)
        continue
      }
      const entry = page.entries[0]
      if (!entry) {
        subscription.position = page.position
        await this.hub.next(profileId, left, signal)
        continue
      }
      await this.deliver(subscription, 'msg_' + randomId(), () => subscription.wanted(entry.milestone)
        ? { ...subscription.occurrence(entry.milestone), cursor: this.hub.cursor(entry.seq) } : null)
      subscription.position = entry.seq
    }
  }

  /** Tries a message a few times. The access and the content are checked again before each one. */
  private async deliver(subscription: Subscription, messageId: string, content: () => object | null): Promise<void> {
    const { signal } = subscription.ended
    for (const wait of this.waits) {
      if (wait) await pause(wait, signal)
      if (signal.aborted || Date.now() >= subscription.expiresAt || !subscription.active()) return
      const body = content()
      if (!body) return
      let failure: DeliveryFailure
      try {
        const { status } = await this.send(subscription.url, subscription.id, subscription.keys, messageId, body, signal)
        if (status >= 200 && status < 300) {
          subscription.lastDeliveryAt = Date.now()
          delete subscription.lastError
          delete subscription.failedSince
          return
        }
        failure = status >= 500 ? 'http_5xx' : 'http_4xx'
        // The receiver does not want this one, or cannot take it.
        if (status === 410 || status === 413) return
      }
      catch (error) {
        if (signal.aborted) return
        failure = error instanceof DeliveryError ? error.reason : 'connection_refused'
      }
      subscription.lastError = failure
      subscription.failedSince ??= Date.now()
    }
  }

  private send(url: URL, id: string, keys: Subscription['keys'], messageId: string, content: object, signal: AbortSignal, read = false) {
    const body = JSON.stringify(content)
    const now = Date.now()
    const timestamp = String(Math.floor(now / 1000))
    const signature = keys.filter(({ until }) => until > now).map(({ key }) => 'v1,' + createHmac('sha256', key).update(`${messageId}.${timestamp}.${body}`).digest('base64')).join(' ')
    return this.post(url, { body, signal, read, headers: {
      'content-type': 'application/json', 'webhook-id': messageId, 'webhook-timestamp': timestamp, 'webhook-signature': signature, 'x-mcp-subscription-id': id,
    } })
  }

  /** Asks an address to repeat a one-time word. An address that agreed is not asked again while it is in use. */
  private async verify(agentId: number, url: URL, id: string, key: Buffer): Promise<DeliveryFailure | 'limit' | null> {
    const about = `${agentId} ${url.href}`
    const now = Date.now()
    for (const [known, until] of this.verified) if (until <= now) this.verified.delete(known)
    if (this.verified.has(about)) {
      this.verified.set(about, now + lifetime.most)
      return null
    }
    let asking = this.verifying.get(about)
    if (!asking) {
      if (!this.mayAsk('host ' + url.host, challengesPerHost, now) || !this.mayAsk('agent ' + agentId, challengesPerAgent, now)) return 'limit'
      asking = this.challenge(url, id, key).finally(() => this.verifying.delete(about))
      this.verifying.set(about, asking)
    }
    const failure = await asking
    if (!failure) this.verified.set(about, Date.now() + lifetime.most)
    return failure
  }

  private async challenge(url: URL, id: string, key: Buffer): Promise<DeliveryFailure | null> {
    const challenge = randomId()
    try {
      const { status, body } = await this.send(url, id, [{ key, until: Infinity }], 'msg_verification_' + randomId(), { type: 'verification', challenge }, this.stopped.signal, true)
      if (status < 200 || status >= 300) return status >= 500 ? 'http_5xx' : 'http_4xx'
      const answer = Buffer.from(String((JSON.parse(body) as { challenge?: unknown } | null)?.challenge))
      const expected = Buffer.from(challenge)
      return answer.length === expected.length && timingSafeEqual(answer, expected) ? null : 'challenge_failed'
    }
    catch (error) { return error instanceof DeliveryError ? error.reason : 'challenge_failed' }
  }

  private mayAsk(about: string, limit: number, now: number): boolean {
    for (const [known, times] of this.challenges) if (times.at(-1)! <= now - minute) this.challenges.delete(known)
    const recent = (this.challenges.get(about) ?? []).filter(at => at > now - minute)
    if (recent.length >= limit) return false
    this.challenges.set(about, [...recent, now])
    return true
  }
}

const randomId = () => randomBytes(18).toString('base64url')

function webhookAddress(value: unknown): URL | null {
  if (typeof value !== 'string' || value.length > 2048) return null
  const url = URL.parse(value)
  if (url?.protocol !== 'https:' || url.username || url.password) return null
  url.hash = ''
  return url
}

function webhookKey(value: unknown): Buffer | null {
  const encoded = typeof value === 'string' ? /^whsec_([A-Za-z0-9+/]+={0,2})$/u.exec(value)?.[1] : undefined
  const key = encoded ? Buffer.from(encoded, 'base64') : null
  return key && key.length >= 24 && key.length <= 64 ? key : null
}

function subscriptionId(agentId: number, url: URL, name: string, threadIds?: number[]): string {
  const key = JSON.stringify([agentId, url.href, name, threadIds ? [...new Set(threadIds)].sort((left, right) => left - right) : null])
  return 'sub_' + createHash('sha256').update(key).digest('base64url').slice(0, 22)
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done)
    if (signal.aborted) done()
  })
}
