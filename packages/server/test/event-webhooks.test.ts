import type { SubscribeRequest } from '../src/event-webhooks'
import type { PostOptions } from '../src/public-address'
import { expect, test } from 'bun:test'
import { createHmac } from 'node:crypto'
import { EventWebhooks } from '../src/event-webhooks'
import { MilestoneHub } from '../src/milestones'
import { DeliveryError, isPublicAddress, postPublic } from '../src/public-address'

const secretOf = (fill: number, size = 32) => 'whsec_' + Buffer.alloc(size, fill).toString('base64')
type Sent = PostOptions & { url: string, content: any }

/** A hub, its webhooks, and a receiver that agrees to everything unless told otherwise. */
function setup(answer: (sent: Sent) => number | Promise<number> = () => 200, waits = [0, 5, 5]) {
  const hub = new MilestoneHub(() => 1)
  const sent: Sent[] = []
  const allowed = new Set([1, 2])
  const webhooks = new EventWebhooks(hub, async (url, options) => {
    const item = { ...options, url: url.href, content: JSON.parse(options.body) }
    sent.push(item)
    return { status: await answer(item), body: JSON.stringify({ challenge: item.content.challenge }) }
  }, waits)
  const subscribe = async (changes: Partial<SubscribeRequest> = {}) => {
    const agentId = changes.agentId ?? 1
    return await webhooks.subscribe({
      agentId, profileId: 1, name: 'pr.watch_wake', url: 'https://hooks.example.com/a', secret: secretOf(1), cursor: null,
      wanted: () => true, occurrence: item => ({ n: item.data.n }), active: () => allowed.has(agentId), ...changes,
    }) as any
  }
  const publish = (n: number) => hub.publish('pr.watch_wake', 10, { n })
  const events = () => sent.filter(item => item.content.type !== 'verification')
  const until = async (check: () => boolean) => {
    for (let index = 0; index < 200 && !check(); index++) await Bun.sleep(5)
    expect(check()).toBeTrue()
  }
  return { hub, sent, events, allowed, webhooks, subscribe, publish, until }
}

function signedBy(sent: Sent, secret: string): boolean {
  const { headers, body } = sent
  const key = Buffer.from(secret.slice(6), 'base64')
  const expected = 'v1,' + createHmac('sha256', key).update(`${headers['webhook-id']}.${headers['webhook-timestamp']}.${body}`).digest('base64')
  return headers['webhook-signature']!.split(' ').includes(expected)
}

test('only public addresses outside this computer\'s own networks are allowed', () => {
  const none = {}
  for (const address of ['1.1.1.1', '93.184.216.34', '2606:4700:4700::1111']) expect(isPublicAddress(address, none), address).toBeTrue()
  for (const address of ['127.0.0.1', '10.0.0.5', '172.16.1.1', '192.168.1.1', '169.254.169.254', '100.100.1.1', '0.0.0.0', '224.0.0.1', '255.255.255.255',
    '::1', '::', 'fe80::1', 'fd00::1', '::ffff:10.0.0.5', '::ffff:1.1.1.1', '64:ff9b::a00:5', '2002:a00:5::1', '2001:db8::1', 'localhost', ''])
    expect(isPublicAddress(address, none), address).toBeFalse()
  // A home network can use public IPv6 addresses.
  const home = { en0: [{ address: '2600:1700:1:2::10', cidr: '2600:1700:1:2::10/64' }] } as any
  expect(isPublicAddress('2600:1700:1:2::99', home)).toBeFalse()
  expect(isPublicAddress('2600:1700:1:3::99', home)).toBeTrue()
})

test('a private address is refused before anything connects', async () => {
  let connected = 0
  const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { open() { connected++ }, data() {} } })
  const send = (address: string, resolved: string[] = []) => postPublic(new URL(address), { headers: {}, body: '{}', signal: AbortSignal.timeout(3000) },
    async () => resolved.map(item => ({ address: item, family: item.includes(':') ? 6 : 4 })))
  try {
    const { port } = listener
    for (const [address, resolved] of [
      [`https://127.0.0.1:${port}/`, []], [`https://0x7f000001:${port}/`, []], [`https://[::1]:${port}/`, []], [`https://[::ffff:127.0.0.1]:${port}/`, []],
      [`https://hooks.example.com:${port}/`, ['127.0.0.1']], [`https://hooks.example.com:${port}/`, ['1.1.1.1', '127.0.0.1']], ['https://hooks.example.com/', []],
    ] as [string, string[]][]) await expect(send(address, resolved), address).rejects.toMatchObject({ reason: 'connection_refused' })
    await expect(send(`http://hooks.example.com:${port}/`, ['1.1.1.1'])).rejects.toBeInstanceOf(DeliveryError)
    expect(connected).toBe(0)
  }
  finally { listener.stop(true) }
})

test('a subscription needs a proper address, a proper secret, and an address that agrees', async () => {
  const { subscribe, sent, webhooks } = setup(({ url }) => url.includes('refuses') ? 404 : 200)
  for (const url of ['http://hooks.example.com/', 'https://user:pw@hooks.example.com/', 'ftp://hooks.example.com/', 'nonsense', 7, undefined])
    expect((await subscribe({ url })).refusal.code, String(url)).toBe(-32602)
  for (const secret of ['', 'whsec_', secretOf(1, 23), secretOf(1, 65), 'plain', undefined]) expect((await subscribe({ secret })).refusal.code, String(secret)).toBe(-32602)
  expect(sent).toEqual([])
  expect((await subscribe({ url: 'https://refuses.example.com/' })).refusal).toMatchObject({ code: -32027, data: { reason: 'http_4xx' } })
  expect(webhooks.sites(1)).toEqual([])
  const deaf = new EventWebhooks(new MilestoneHub(() => 1), async () => ({ status: 200, body: '{"challenge":"guess"}' }))
  expect((await deaf.subscribe({ agentId: 1, profileId: 1, name: 'pr.watch_wake', url: 'https://hooks.example.com/', secret: secretOf(1), cursor: null, wanted: () => true, occurrence: () => ({}), active: () => true }) as any).refusal)
    .toMatchObject({ code: -32027, data: { reason: 'challenge_failed' } })
  webhooks.close()
})

test('messages are signed, in order, and tried again', async () => {
  let failures = 2
  const { subscribe, events, publish, until, webhooks, hub } = setup(({ content }) => content.n === 1 && failures-- > 0 ? 503 : content.n === 2 ? 410 : 200)
  const { result } = await subscribe()
  for (const n of [1, 2, 3]) publish(n)
  await until(() => events().length === 5)
  expect(events().map(item => item.content.n)).toEqual([1, 1, 1, 2, 3])
  expect(new Set(events().slice(0, 3).map(item => item.headers['webhook-id'])).size).toBe(1)
  expect(events().every(item => signedBy(item, secretOf(1)) && item.headers['x-mcp-subscription-id'] === result.id)).toBeTrue()
  expect(events().at(-1)!.content.cursor).toBe(hub.cursor(3))

  // Renewing keeps the subscription, and both secrets sign for a while.
  await until(() => true)
  const renewed = (await subscribe({ secret: secretOf(2) })).result
  expect(renewed).toMatchObject({ id: result.id, cursor: hub.cursor(3), deliveryStatus: { active: true, lastError: null } })
  publish(4)
  await until(() => events().length === 6)
  expect([secretOf(1), secretOf(2), secretOf(3)].map(secret => signedBy(events().at(-1)!, secret))).toEqual([true, true, false])
  expect(webhooks.unsubscribe(1, 'pr.watch_wake', undefined, 'https://hooks.example.com/a')).toBeTrue()
  expect(webhooks.unsubscribe(1, 'pr.watch_wake', undefined, 'https://hooks.example.com/a')).toBeFalse()
  publish(5)
  await Bun.sleep(50)
  expect(events()).toHaveLength(6)
  webhooks.close()
})

test('ending an agent stops a message that is waiting to be sent again', async () => {
  const { subscribe, events, publish, until, allowed, webhooks } = setup(({ content }) => content.type === 'terminated' ? 200 : content.type ? 200 : 500, [0, 200, 200])
  await subscribe()
  await subscribe({ agentId: 2 })
  publish(1)
  await until(() => events().length === 2)
  allowed.delete(1)
  webhooks.endAgent(1)
  await Bun.sleep(300)
  const mine = events().filter(item => item.content.type === 'terminated')
  expect(mine).toHaveLength(1)
  expect(webhooks.sites(1)).toEqual([])
  expect(webhooks.sites(2)).toEqual(['hooks.example.com'])
  expect(events().filter(item => item.content.n === 1)).toHaveLength(3)
  expect((await subscribe()).refusal.code).toBe(-32024)
  webhooks.close()
})

test('a subscription ends when it is not renewed', async () => {
  const { subscribe, events, publish, webhooks } = setup()
  const { result } = await subscribe({ ttlMs: 1 })
  expect(Date.parse(result.refreshBefore) - Date.now()).toBeWithin(55_000, 60_001)
  const long = await subscribe({ name: 'thread.run_settled', ttlMs: null })
  expect(Date.parse(long.result.refreshBefore) - Date.now()).toBeLessThanOrEqual(60 * 60_000)
  const now = Date.now
  Date.now = () => now() + 61_000
  try {
    expect(webhooks.sites(1)).toEqual(['hooks.example.com'])
    publish(1)
    await Bun.sleep(30)
  }
  finally { Date.now = now }
  expect(events().map(item => item.headers['x-mcp-subscription-id'])).toEqual([long.result.id])
  webhooks.close()
})

test('one agent cannot flood an address or fill the host', async () => {
  const { subscribe, sent, webhooks } = setup(() => 404)
  for (let index = 0; index < 10; index++) expect((await subscribe({ url: 'https://victim.example.com/' + index })).refusal.code).toBe(-32027)
  expect((await subscribe({ url: 'https://victim.example.com/x' })).refusal.code).toBe(-32025)
  expect(sent).toHaveLength(10)
  webhooks.close()
  const open = setup()
  const tries = await Promise.all(Array.from({ length: 52 }, (_, index) => open.subscribe({ threadIds: [index] })))
  expect(open.sent).toHaveLength(1)
  expect(tries.filter(item => item.result)).toHaveLength(50)
  expect(tries.at(-1).refusal.data).toEqual({ limit: 'subscriptions', max: 50 })
  open.webhooks.close()
})
