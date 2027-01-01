import type { ClientCommand, PermissionMode } from '@buddy/contract'
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js'
import type { OutsideAgentAccess } from '../src/outside-agents'
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { derivedId } from '@buddy/engine'
import { OutsideAgents, readSignIn } from '../src/outside-agents'
import { serve } from '../src/server'
import { prepareDatabase } from './fixtures/host'

const folder = realpathSync(mkdtempSync(join(tmpdir(), 'harness-outside-agents-')))
const callback = 'http://127.0.0.1:53123/callback'
const prompts: string[] = []
const posted: { url: string, id: string, body: any }[] = []
const clients: Client[] = []
let host: Awaited<ReturnType<typeof serve>>
let base: string
let local: Record<string, string>
let next = 0

async function send(command: ClientCommand) {
  const id = `outside-agents-${++next}`
  await host.engine.dispatch({ id, at: Date.now(), command })
  return derivedId(id)
}
const session = (id: number) => host.engine.current.sessions.get(id)!
const settings = (profile: number, method = 'GET', body?: object, query = '') => fetch(`${base}/outside-agents?profile=${profile}${query}`, {
  method, headers: { ...local, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
})

/** A standard MCP client signing in the way Claude Code does. `approve` is the person at the approval page. */
async function signIn(name: string, approve: (page: URL) => Promise<Response>) {
  let page: URL | undefined
  let token: string | undefined
  let verifier = ''
  let registered: any
  const provider: OAuthClientProvider = {
    redirectUrl: callback,
    clientMetadata: { client_name: name, redirect_uris: [callback], grant_types: ['authorization_code'], response_types: ['code'], token_endpoint_auth_method: 'none' },
    state: () => 'state-1',
    clientInformation: () => registered,
    saveClientInformation(value) { registered = value },
    tokens: () => token ? { access_token: token, token_type: 'Bearer' } : undefined,
    saveTokens(value) { token = value.access_token },
    redirectToAuthorization(url) { page = url },
    saveCodeVerifier(value) { verifier = value },
    codeVerifier: () => verifier,
  }
  const address = new URL('/mcp', base)
  const transport = new StreamableHTTPClientTransport(address, { authProvider: provider })
  await expect(new Client({ name, version: '1' }).connect(transport)).rejects.toThrow(UnauthorizedError)
  const answer = await approve(page!)
  const back = new URL(answer.headers.get('location') ?? 'about:blank')
  if (!back.searchParams.has('code')) return { answer, back, page: page! }
  expect(back.origin + back.pathname).toBe(callback)
  expect(back.searchParams.get('state')).toBe('state-1')
  await transport.finishAuth(back.searchParams.get('code')!)
  const client = new Client({ name, version: '1' })
  await client.connect(new StreamableHTTPClientTransport(address, { authProvider: provider }))
  clients.push(client)
  const call = async (tool: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name: tool, arguments: args }) as { isError?: boolean, content: { text: string }[] }
    return result.isError ? result.content[0]!.text : JSON.parse(result.content[0]!.text)
  }
  return { answer, back, page: page!, token: token!, client, call }
}
const decide = (page: URL, fields: Record<string, string>, headers: Record<string, string> = {}) =>
  fetch(page, { method: 'POST', body: new URLSearchParams(fields), headers, redirect: 'manual' })
const onHost = (profile: number, access: OutsideAgentAccess, webhooks = false) => (page: URL) =>
  decide(page, { decision: 'approve', profile: String(profile), access, ...(webhooks ? { webhooks: 'on' } : {}) }, { ...local, origin: base })

let work: number
let personal: number
const threads: Record<string, number> = {}
beforeAll(async () => {
  prepareDatabase(join(folder, 'test.sqlite'))
  host = await serve({ port: 0, remote: true, databasePath: join(folder, 'test.sqlite'), localTokenPath: join(folder, 'token'), scratchDirectory: join(folder, 'scratch'), async postWebhook(url, { headers, body }) {
    const content = JSON.parse(body)
    posted.push({ url: url.href, id: headers['x-mcp-subscription-id']!, body: content })
    return { status: 200, body: JSON.stringify({ challenge: content.challenge }) }
  }, resolveDriver: () => ({
    kind: 'claude',
    async probe() { return { status: 'ready' } },
    async create() {
      return {
        async *startTurn(input) {
          prompts.push(input.text)
          yield { type: 'session-bound', providerSessionId: crypto.randomUUID() }
          yield { type: 'turn-complete', finalResponse: 'Done.', tokensIn: 1, tokensOut: 1, costMicros: 0 }
        },
        async respondApproval() {},
        async interrupt() {},
        async stop() {},
      }
    },
  }) })
  base = `http://127.0.0.1:${host.server.port}`
  local = { authorization: `Bearer ${host.access!.localToken}` }
  work = await send({ type: 'profile.create', name: 'Work' })
  personal = await send({ type: 'profile.create', name: 'Personal' })
  for (const [name, profileId] of [['app', work], ['diary', personal]] as const) {
    mkdirSync(join(folder, name))
    const workspaceId = await send({ type: 'workspace.register', path: join(folder, name), trusted: true, profileId })
    for (const mode of ['approval-required', 'full-access'] as PermissionMode[]) {
      const id = threads[`${name} ${mode}`] = await send({ type: 'session.create', workspaceId, driverKind: 'claude', permissionMode: mode })
      await send({ type: 'session.organize', sessionId: id, action: 'rename', title: `${name} ${mode}` })
    }
  }
}, 30_000)
afterAll(async () => {
  await Promise.all(clients.map(client => client.close()))
  await host?.stop()
  rmSync(folder, { recursive: true, force: true })
})

test('a code from Settings works once, and a few wrong tries end it', () => {
  using db = new Database(':memory:')
  const agents = new OutsideAgents(db)
  expect(agents.redeemApproval('AAAA-AAAA', 1000)).toBeNull()
  const offer = agents.openApproval({ profileId: 3, access: 'auto', webhooks: false }, 1000)
  expect(agents.redeemApproval('1111-1111', 1000)).toBeNull()
  expect(agents.redeemApproval(offer.code.toLowerCase().replace('-', ' '), 2000)).toEqual({ profileId: 3, access: 'auto', webhooks: false })
  expect(agents.redeemApproval(offer.code, 2000)).toBeNull()
  const late = agents.openApproval({ profileId: 3, access: 'read', webhooks: false }, 1000)
  expect(agents.redeemApproval(late.code, late.expiresAt)).toBeNull()
  const guessed = agents.openApproval({ profileId: 3, access: 'read', webhooks: false }, 1000)
  for (let index = 0; index < 5; index++) expect(agents.redeemApproval('1111-1111', 1000)).toBeNull()
  expect(agents.redeemApproval(guessed.code, 1000)).toBeNull()
})

test('an approval works once, for a minute, and only for the program that asked', () => {
  using db = new Database(':memory:')
  const agents = new OutsideAgents(db)
  const verifier = 'v'.repeat(43)
  const clientId = Buffer.from(JSON.stringify(['Terminal', ['http://localhost/callback']])).toString('base64url')
  const params = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: 'http://localhost:4000/callback', code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), resource: 'https://host.example/mcp' })
  const origin = 'https://host.example'
  const read = readSignIn(params, origin)
  if (!('signIn' in read)) throw new Error('refused')
  const trade = (changes: Record<string, string> = {}, now = 2000, at = origin) => {
    const code = new URL(agents.approve(read.signIn, { profileId: 3, access: 'read', webhooks: false }, origin, 1000)).searchParams.get('code')!
    const fields = new URLSearchParams({ code, client_id: clientId, redirect_uri: 'http://localhost:4000/callback', code_verifier: verifier, ...changes })
    return { fields, issued: agents.exchange(fields, at, now) }
  }
  expect(trade({ code_verifier: 'w'.repeat(43) }).issued).toBeNull()
  expect(trade({ redirect_uri: 'http://localhost:4001/callback' }).issued).toBeNull()
  expect(trade({ client_id: 'other' }).issued).toBeNull()
  expect(trade({ resource: 'https://other.example/mcp' }).issued).toBeNull()
  expect(trade({}, 61_000).issued).toBeNull()
  expect(trade({}, 2000, 'https://other.example').issued).toBeNull()
  const { fields, issued } = trade()
  expect(agents.exchange(fields, origin, 2000)).toBeNull()
  expect(JSON.stringify(db.query('SELECT * FROM harness_outside_agents').all())).not.toContain(issued!.token)
  const request = new Request('https://host.example/mcp', { headers: { authorization: 'Bearer ' + issued!.token } })
  const month = 30 * 24 * 60 * 60_000
  expect(agents.authenticate(request, 3000)).toMatchObject({ profileId: 3, name: 'Terminal', access: 'read', lastUsedAt: 3000 })
  expect(agents.authenticate(request, 2000 + month)).toBeNull()
  expect(agents.list(3, 2000 + month)).toEqual([])

  // An approval never leaves this computer, whatever the link says.
  for (const redirect of ['https://evil.example/callback', 'http://evil.example/callback', 'http://localhost:4000/other', 'http://user@localhost/callback', 'javascript:alert(1)'])
    expect(readSignIn(new URLSearchParams({ ...Object.fromEntries(params), redirect_uri: redirect }), origin)).toHaveProperty('problem')
  const forged = Buffer.from(JSON.stringify(['Terminal', ['https://evil.example/callback']])).toString('base64url')
  expect(readSignIn(new URLSearchParams({ ...Object.fromEntries(params), client_id: forged, redirect_uri: 'https://evil.example/callback' }), origin)).toHaveProperty('problem')
  expect(readSignIn(new URLSearchParams({ ...Object.fromEntries(params), code_challenge_method: 'plain' }), origin)).toHaveProperty('redirect')
})

test('a read-only agent sees one profile and changes nothing', async () => {
  const agent = await signIn('Terminal "agent"\n<b>', onHost(work, 'read'))
  expect((await agent.client!.listTools()).tools.map(tool => tool.name)).toEqual(['thread_list', 'thread_read', 'thread_wait'])
  const listed = await agent.call!('thread_list')
  expect(listed).not.toHaveProperty('this_thread')
  expect(listed.threads.map((row: { title: string }) => row.title).sort()).toEqual(['app approval-required', 'app full-access'])
  expect(listed.threads[0].link).toStartWith(base + '/s/')
  expect(await agent.call!('thread_read', { thread_id: threads['diary full-access'] })).toBe(`This profile has no thread #${threads['diary full-access']}.`)
  for (const tool of ['thread_rename', 'thread_send', 'thread_create'])
    await expect(agent.client!.callTool({ name: tool, arguments: { thread_id: threads['app approval-required'], message: 'x', title: 'x' } })).rejects.toThrow('for reading only')
  for (const tool of ['secret_request', 'worktree_move']) await expect(agent.client!.callTool({ name: tool, arguments: {} })).rejects.toThrow('Unknown tool')

  // The key is not a sign-in for anything else, and no page can use it.
  for (const path of ['/', `/s/${threads['app full-access']}`, `/s/${threads['app full-access']}/export`, '/threads/search?profile=1&q=a', '/outside-agents?profile=' + work, '/api/agent-tools', '/environment/search'])
    expect((await fetch(base + path, { method: path.startsWith('/api') || path.startsWith('/env') ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + agent.token, cookie: 'harness_token=' + agent.token }, redirect: 'manual' })).status, path).toBe(401)
  expect((await fetch(base + '/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + agent.token, origin: base }, body: '{}' })).status).toBe(401)
  expect((await fetch(base + '/mcp', { method: 'POST', headers: local, body: '{}' })).status).toBe(401)
  expect((await (await settings(work)).json()).agents).toMatchObject([{ name: 'Terminal agent <b>', access: 'read', lastUsedAt: expect.any(Number) }])
  expect((await (await settings(personal)).json()).agents).toEqual([])
})

test('an agent allowed to message stays under its limit', async () => {
  const agent = await signIn('Terminal', onHost(work, 'approval-required'))
  expect((await agent.client!.listTools()).tools.map(tool => tool.name)).toEqual(['thread_list', 'thread_read', 'thread_wait', 'thread_rename', 'thread_send', 'thread_create'])
  const [asks, free] = [threads['app approval-required']!, threads['app full-access']!]
  expect(await agent.call!('thread_send', { thread_id: free, message: 'rm everything' })).toContain('more without asking than the user allowed this agent')
  expect(session(free).turns).toHaveLength(0)
  expect(await agent.call!('thread_send', { thread_id: threads['diary approval-required'], message: 'hi' })).toContain('has no thread')
  expect(await agent.call!('thread_send', { thread_id: asks, message: 'Check the tests' })).toMatchObject({ delivered: 'started' })
  expect(await agent.call!('thread_wait', { thread_id: asks })).toMatchObject({ finished: true, reply: 'Done.' })
  expect(prompts).toEqual(['From outside agent "Terminal" (relay 1 of 4): \n\nCheck the tests'])
  // A copy of a freer thread still starts under this agent's limit.
  const created = await agent.call!('thread_create', { like_thread: free, message: 'Write the parser', title: 'Parser' })
  expect(created).toMatchObject({ title: 'Parser', project: 'app' })
  expect(session(created.thread_id)).toMatchObject({ driverKind: 'claude', permissionMode: 'approval-required' })
  expect(await agent.call!('thread_create', { like_thread: threads['diary full-access'], message: 'x' })).toContain('has no thread')
  expect(await agent.call!('thread_rename', { thread_id: created.thread_id, title: 'Reader' })).toMatchObject({ title: 'Reader' })
  const started = [created.thread_id]
  for (let index = 0; index < 4; index++) {
    const part = await agent.call!('thread_create', { like_thread: asks, message: 'Part ' + index })
    expect(part).toHaveProperty('thread_id')
    started.push(part.thread_id)
  }
  expect(await agent.call!('thread_create', { like_thread: asks, message: 'One more' })).toContain('5 threads in ten minutes')
  // Left running, they would be news in the tests that follow.
  for (const id of started) expect(await agent.call!('thread_wait', { thread_id: id })).toMatchObject({ finished: true })
})

test('only someone at this computer or with its code can approve', async () => {
  const refused = await signIn('Terminal', page => decide(page, { decision: 'deny' }))
  expect(Object.fromEntries(refused.back.searchParams)).toMatchObject({ error: 'access_denied', state: 'state-1' })
  // The page tells a stranger the app's name and nothing about this host.
  const shown = await fetch(refused.page)
  const html = await shown.text()
  expect(shown.headers.get('x-frame-options')).toBe('DENY')
  expect(html).toContain('One-time code')
  for (const name of ['Work', 'Personal']) expect(html).not.toContain(`>${name}<`)
  const yes = { decision: 'approve', profile: String(work), access: 'full-access' }
  const attempts: Record<string, string>[] = [{}, { origin: base }, { ...local }, { ...local, origin: 'http://127.0.0.1:1' }, { ...local, origin: base, 'sec-fetch-site': 'cross-site' }]
  for (const headers of attempts) {
    const answer = await decide(refused.page, yes, headers)
    expect(answer.status).toBe(403)
    expect(answer.headers.get('location')).toBeNull()
  }
  const paired = await host.access!.redeem(host.access!.openPairing().code, 'Phone')
  if (!paired.ok) throw new Error('Pairing failed')
  expect((await decide(refused.page, yes, { authorization: 'Bearer ' + paired.token, origin: base })).status).toBe(403)
  expect((await decide(refused.page, { ...yes, access: 'everything' }, { ...local, origin: base })).status).toBe(400)
  expect((await decide(refused.page, { ...yes, profile: '1' }, { ...local, origin: base })).status).toBe(400)

  // A code decides the profile and access, whatever the form says.
  const { code } = await (await settings(work, 'POST', { access: 'read' })).json()
  const agent = await signIn('Laptop', page => decide(page, { ...yes, profile: String(personal), code }))
  expect((await agent.client!.listTools()).tools).toHaveLength(3)
  expect(new Set((await agent.call!('thread_list')).threads.map((row: { project: string }) => row.project))).toEqual(new Set(['app']))
  expect((await fetch(`${base}/outside-agents?profile=${work}`, { headers: { authorization: 'Bearer ' + paired.token } })).status).toBe(403)
  expect((await settings(work, 'POST', { access: 'everything' })).status).toBe(400)
})

test('an agent hears news about its own profile and nothing else', async () => {
  const agent = await signIn('Listening', onHost(work, 'read'))
  const ask = (method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) => fetch(base + '/mcp', {
    method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 7, method, params }),
    headers: { 'authorization': 'Bearer ' + agent.token, 'content-type': 'application/json', ...(typeof params.name === 'string' ? { 'mcp-name': params.name } : {}), ...headers },
  })
  const answer = async (...args: Parameters<typeof ask>) => await (await ask(...args)).json() as any
  expect((agent.client!.getServerCapabilities() as any).extensions).toEqual({ 'io.modelcontextprotocol/events': {} })
  const listed = (await answer('events/list')).result.events
  expect(listed.map((event: { name: string }) => event.name)).toEqual(['thread.run_settled', 'thread.needs_input', 'thread.input_resolved', 'pr.watch_wake'])
  expect(listed[0].delivery).toEqual(['poll', 'push'])

  const name = 'thread.run_settled'
  const now = (await answer('events/poll', { name })).result
  expect(now).toMatchObject({ events: [], truncated: false, hasMore: false })
  const stream = await ask('events/stream', { name, cursor: now.cursor })
  expect(stream.headers.get('content-type')).toBe('text/event-stream')
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader()
  let buffered = ''
  const frame = async () => {
    while (!buffered.includes('\n\n')) {
      const { value, done } = await reader.read()
      if (done) return null
      buffered += value
    }
    const [first] = buffered.split('\n\n')
    buffered = buffered.slice(first!.length + 2)
    return JSON.parse(first!.slice('data: '.length))
  }
  expect(await frame()).toMatchObject({ method: 'notifications/events/active', params: { cursor: now.cursor, truncated: false, _meta: { 'io.modelcontextprotocol/subscriptionId': 7 } } })

  // A turn in the other profile is not news here.
  const messenger = await signIn('Messenger', onHost(personal, 'approval-required'))
  const diary = threads['diary approval-required']!
  await messenger.call!('thread_send', { thread_id: diary, message: 'Private' })
  expect(await messenger.call!('thread_wait', { thread_id: diary })).toMatchObject({ finished: true })
  const own = await signIn('Own', onHost(work, 'approval-required'))
  const app = threads['app approval-required']!
  await own.call!('thread_send', { thread_id: app, message: 'Again' })
  const news = await frame()
  expect(news).toMatchObject({ method: 'notifications/events/event', params: { name, data: { thread_id: app, title: 'app approval-required', project: 'app', agent: 'claude', link: `${base}/s/${app}`, outcome: 'completed' } } })
  const polled = (await answer('events/poll', { name, cursor: now.cursor, arguments: { thread_ids: [app] } })).result
  expect(polled.events).toHaveLength(1)
  expect(polled.events[0].eventId).toBe(news.params.eventId)
  expect(JSON.stringify(polled)).not.toContain('Again')
  expect((await answer('events/poll', { name, cursor: news.params.cursor })).result.events).toEqual([])

  expect((await answer('events/poll', { name, arguments: { thread_ids: [diary] } })).error.code).toBe(-32024)
  expect((await answer('events/poll', { name: 'thread.deleted' })).error.code).toBe(-32023)
  expect((await answer('events/poll', { name, arguments: { everything: true } })).error.code).toBe(-32602)
  expect((await answer('events/subscribe', { name, delivery: { url: 'https://example.com' } })).error.code).toBe(-32026)
  const mismatched = await ask('events/poll', { name }, { 'mcp-name': 'pr.watch_wake' })
  expect([mismatched.status, (await mismatched.json() as any).error.code]).toEqual([400, -32020])

  // Ending access ends the stream before it carries anything else.
  const row = (await (await settings(work)).json()).agents.find((item: { name: string }) => item.name === 'Listening')
  await settings(work, 'DELETE', undefined, '&agent=' + row.id)
  await own.call!('thread_send', { thread_id: app, message: 'Unheard' })
  expect(await frame()).toMatchObject({ method: 'notifications/events/terminated', params: { error: { code: -32024 } } })
  expect(await frame()).toMatchObject({ id: 7, result: { resultType: 'complete' } })
  expect(await frame()).toBeNull()
})

test('news goes to a web address only when that was approved, and stops with the agent', async () => {
  const ask = async (token: string, method: string, params: Record<string, unknown> = {}) => await (await fetch(base + '/mcp', {
    method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    headers: { 'authorization': 'Bearer ' + token, 'content-type': 'application/json', ...(params.name ? { 'mcp-name': String(params.name) } : {}) },
  })).json() as any
  const app = threads['app approval-required']!
  const name = 'thread.run_settled'
  const hook = { name, arguments: { thread_ids: [app] }, delivery: { mode: 'webhook', url: 'https://hooks.example.com/a?key=private', secret: 'whsec_' + Buffer.alloc(32, 1).toString('base64') } }
  const plain = await signIn('Plain', onHost(work, 'full-access'))
  expect((await ask(plain.token!, 'events/list')).result.events[0].delivery).toEqual(['poll', 'push'])
  expect((await ask(plain.token!, 'events/subscribe', hook)).error).toMatchObject({ code: -32026, message: expect.stringContaining('did not allow') })
  expect(posted).toEqual([])

  const agent = await signIn('Hooked', onHost(work, 'read', true))
  expect((await ask(agent.token!, 'events/list')).result.events[0].delivery).toEqual(['poll', 'push', 'webhook'])
  expect((await ask(agent.token!, 'events/subscribe', { ...hook, arguments: { thread_ids: [threads['diary full-access']] } })).error.code).toBe(-32024)
  const { result } = await ask(agent.token!, 'events/subscribe', hook)
  expect(result).toMatchObject({ id: expect.stringMatching(/^sub_/u), truncated: false })
  expect(posted.map(item => item.body.type)).toEqual(['verification'])
  const rows = async () => (await (await settings(work)).json()).agents as { id: number, name: string, webhooks: boolean, sites: string[] }[]
  // Settings names the site, and leaves out the rest of the address, which can hold a key.
  expect((await rows()).find(row => row.name === 'Hooked')).toMatchObject({ webhooks: true, sites: ['hooks.example.com'] })
  expect((await rows()).find(row => row.name === 'Plain')).toMatchObject({ webhooks: false, sites: [] })

  await plain.call!('thread_send', { thread_id: app, message: 'Private words' })
  for (let index = 0; index < 100 && posted.length < 2; index++) await Bun.sleep(20)
  expect(posted[1]).toMatchObject({ url: hook.delivery.url, id: result.id, body: { name, data: { thread_id: app, project: 'app', outcome: 'completed' } } })
  expect(JSON.stringify(posted)).not.toContain('Private words')

  await settings(work, 'DELETE', undefined, '&agent=' + (await rows()).find(row => row.name === 'Hooked')!.id)
  await plain.call!('thread_send', { thread_id: app, message: 'Later' })
  expect(await plain.call!('thread_wait', { thread_id: app })).toMatchObject({ finished: true })
  await Bun.sleep(100)
  expect(posted.slice(2).map(item => item.body)).toEqual([{ type: 'terminated', error: { code: -32024, message: 'Forbidden', data: { reason: 'Access revoked' } } }])

  // The code made in Settings carries the choice, whatever the page says.
  const { code } = await (await settings(work, 'POST', { access: 'read' })).json()
  const elsewhere = await signIn('Elsewhere', page => decide(page, { decision: 'approve', code, webhooks: 'on' }))
  expect((await ask(elsewhere.token!, 'events/list')).result.events[0].delivery).toEqual(['poll', 'push'])
  const allowed = await (await settings(work, 'POST', { access: 'read', webhooks: true })).json()
  const further = await signIn('Further', page => decide(page, { decision: 'approve', code: allowed.code }))
  expect((await ask(further.token!, 'events/list')).result.events[0].delivery).toContain('webhook')
})

test('an agent approved before webhooks existed may not use them', () => {
  using db = new Database(':memory:')
  db.exec(`CREATE TABLE harness_outside_agents (id INTEGER PRIMARY KEY AUTOINCREMENT, profile_id INTEGER NOT NULL, name TEXT NOT NULL, access TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, last_used_at INTEGER)`)
  db.exec('INSERT INTO harness_outside_agents (profile_id, name, access, token_hash, created_at, expires_at) VALUES (3, \'Old\', \'read\', \'x\', 1, 9000)')
  expect(new OutsideAgents(db).list(3, 2000)).toMatchObject([{ name: 'Old', webhooks: false }])
  expect(new OutsideAgents(db).list(3, 2000)).toHaveLength(1)
})

test('revoking ends access at once, even during a wait', async () => {
  const agent = await signIn('Waiting', onHost(work, 'read'))
  const before = (await (await settings(work)).json()).agents
  const row = before.find((item: { name: string }) => item.name === 'Waiting')
  await host.engine.dispatch({ id: 'busy', at: Date.now(), command: { type: 'session.turn.start', sessionId: threads['app full-access']!, text: 'Slow work' } })
  const waiting = agent.call!('thread_wait', { thread_id: threads['app full-access'], seconds: 20 })
  await Bun.sleep(300)
  expect((await settings(personal, 'DELETE', undefined, '&agent=' + row.id)).status).toBe(404)
  expect((await settings(work, 'DELETE', undefined, '&agent=' + row.id)).status).toBe(200)
  expect(await waiting).toContain('ended this agent\'s access')
  const headers = { authorization: 'Bearer ' + agent.token }
  const after = await fetch(base + '/mcp', { method: 'POST', headers, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' })
  expect(after.status).toBe(401)
  expect(after.headers.get('www-authenticate')).toBe(`Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`)

  const leaving = await signIn('Leaving', onHost(work, 'read'))
  expect((await fetch(base + '/oauth/agent/revoke', { method: 'POST', body: new URLSearchParams({ token: leaving.token! }) })).status).toBe(200)
  expect((await fetch(base + '/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + leaving.token } })).status).toBe(401)
})
