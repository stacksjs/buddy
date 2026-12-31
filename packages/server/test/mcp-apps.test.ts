import type { Command, McpAppCapture } from '@harness/contract'
import type { StartTurnInput } from '@harness/drivers'
import { mcpAppPolicy, readMcpAppPage, readMcpAppResult, readMcpAppSites } from '@harness/contract'
import { derivedId } from '@harness/engine'
import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { McpAppStore } from '../src/mcp-apps'
import { serve } from '../src/server'
import { prepareDatabase, TestClient } from './fixtures/host'

const capture = (changes: Partial<McpAppCapture> = {}): McpAppCapture => ({
  server: 'tides', tool: 'show', html: '<!doctype html><p>Tides</p>', sites: { connect: ['https://tides.example.com'] }, input: { port: 'Den Helder' },
  result: { content: [{ type: 'text', text: 'High at 9' }] }, ...changes,
})

test('an app may only reach public sites its server names', () => {
  expect(readMcpAppSites({ connectDomains: ['https://a.example.com', 'wss://*.example.com:8443', 'http://a.example.com', 'https://127.0.0.1', 'https://localhost:3789', 'https://10.0.0.1:443',
    'https://host.local', 'https://a.example.com/path', '*', '\'self\'', 'https://a.example.com; script-src *', 7], frameDomains: 'https://a.example.com' }))
    .toEqual({ connect: ['https://a.example.com', 'wss://*.example.com:8443'] })
  const policy = mcpAppPolicy({})
  expect(policy).toStartWith('sandbox allow-scripts allow-forms; default-src \'none\'')
  expect(policy).toContain('connect-src \'none\'')
  expect(policy).not.toContain('allow-same-origin')
  expect(mcpAppPolicy({ connect: ['https://a.example.com'] })).toContain('connect-src https://a.example.com;')
})

test('only an app page of a sensible size is shown', () => {
  const page = (item: object) => readMcpAppPage([{ uri: 'ui://a', mimeType: 'text/html;profile=mcp-app', ...item }], 'ui://a')
  expect(page({ text: '<p>Hi</p>' })).toEqual({ html: '<p>Hi</p>', sites: {} })
  expect(page({ blob: Buffer.from('<p>Caf\u00E9</p>').toString('base64'), mimeType: 'text/html; profile=mcp-app' })?.html).toBe('<p>Caf\u00E9</p>')
  for (const item of [{ text: '<p>Hi</p>', mimeType: 'text/html' }, { text: '<p>Hi</p>', uri: 'ui://b' }, { text: ' ' }, { blob: '%%%' }, { text: 'a'.repeat(5 * 1024 * 1024 + 1) }]) expect(page(item)).toBeNull()
  expect(readMcpAppResult({ content: [{ type: 'image' }, { type: 'text', text: 'Hi' }, null, { type: 'toString' }], structuredContent: null, isError: false, _meta: null }))
    .toEqual({ content: [{ type: 'text', text: 'Hi' }] })
})

test('the same page is kept once, and goes with the last thread that shows it', () => {
  using db = new Database(':memory:')
  const store = new McpAppStore(db)
  const pages = () => db.query<{ n: number }, []>('SELECT count(*) AS n FROM harness_mcp_app_pages').get()!.n
  const first = store.save(1, 'a', capture())!
  store.save(2, 'b', capture())
  expect(first).toEqual({ id: first.id, callId: 'a', server: 'tides', tool: 'show' })
  expect(pages()).toBe(1)
  store.forget(1)
  expect(store.get(first.id)).toBeNull()
  expect(pages()).toBe(1)
  store.forget(2)
  expect(pages()).toBe(0)
  expect(store.save(1, 'c', capture({ input: { text: 'a'.repeat(1024 * 1024) } }))).toBeNull()
})

test('a note reaches the agent once, and again only when it changes', () => {
  using db = new Database(':memory:')
  const store = new McpAppStore(db)
  const { id } = store.save(1, 'a', capture())!
  expect(store.notes(1)).toBeNull()
  store.setNote(id, 'Picked "9:00"')
  const notes = store.notes(1)!
  expect(notes.text).toContain('- {"app":"tides/show","note":"Picked \\"9:00\\""}')
  expect(store.notes(2)).toBeNull()
  store.setNote(id, 'Picked 10:00')
  notes.sent()
  const later = store.notes(1)!
  expect(later.text).toContain('Picked 10:00')
  later.sent()
  expect(store.notes(1)).toBeNull()
  store.setNote(id, 'Picked 11:00')
  store.setNote(id, ' ')
  expect(store.notes(1)).toBeNull()
})

test('a thread shows an app, serves it locked down, and asks before it acts', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'harness-apps-'))
  const databasePath = join(folder, 'state.sqlite')
  prepareDatabase(databasePath)
  mkdirSync(join(folder, 'work'))
  const sent: StartTurnInput[] = []
  const called: unknown[] = []
  const host = await serve({ port: 0, databasePath, scratchDirectory: join(folder, 'scratch'), resolveDriver: () => ({
    kind: 'codex', async probe() { return { status: 'ready' } },
    async create() {
      return {
        async *startTurn(input) {
          sent.push(input)
          yield { type: 'tool-call-begin', callId: 'one', toolName: 'tides/show', args: {} }
          yield { type: 'tool-call-end', callId: 'one', ok: true }
          if (sent.length === 1) yield { type: 'tool-app', callId: 'one', app: capture() }
          yield { type: 'turn-complete', finalResponse: 'Done.', tokensIn: 1, tokensOut: 1, costMicros: 0 }
        },
        mcpApps: {
          async tool(server, name) { return server === 'tides' && name !== 'none' ? { name, callable: name !== 'hidden', readOnly: name === 'look', title: 'Save tide' } : null },
          async call(server, name, args) {
            called.push([server, name, args])
            return { content: [{ type: 'text', text: 'ok' }] }
          },
          async read(_server, uri) {
            if (uri === 'ui://fails') throw new Error('token=private')
            return [{ uri, text: 'more' }]
          },
        },
        async respondApproval() {}, async interrupt() {}, async stop() {},
      }
    },
  }) })
  try {
    const base = `http://127.0.0.1:${host.server.port}`
    const send = async (id: string, command: Command) => {
      await host.engine.dispatch({ id, at: Date.now(), command })
      return derivedId(id)
    }
    await send('workspace', { type: 'workspace.register', path: join(folder, 'work'), trusted: true })
    const session = await send('thread', { type: 'session.create', workspaceId: [...host.engine.current.workspaces.keys()][0]!, driverKind: 'codex' })
    const ask = async (id: string, text: string) => {
      const count = host.engine.current.sessions.get(session)!.turns.length
      const page = await TestClient.connect(base.replace('http', 'ws') + '/ws')
      page.send({ t: 'dispatch', envelope: { id, at: Date.now(), command: { type: 'session.turn.start', sessionId: session, text } } })
      for (let index = 0; index < 200; index++) {
        const turns = host.engine.current.sessions.get(session)!.turns
        if (turns.length > count && turns.at(-1)!.status === 'complete') break
        await Bun.sleep(20)
      }
      page.close()
      return host.engine.current.sessions.get(session)!.turns.at(-1)!
    }
    const turn = await ask('first', 'Show the tides')
    expect(turn.apps).toEqual([{ id: expect.any(String), callId: 'one', server: 'tides', tool: 'show' }])
    // The event log holds a pointer. The page and what was said to it stay out.
    using db = new Database(databasePath, { readonly: true })
    expect(JSON.stringify(db.query('SELECT payload FROM events').all())).not.toContain('doctype')

    const address = base + '/threads/apps/' + turn.apps![0]!.id
    const proof = crypto.randomUUID()
    const page = await fetch(`${address}/page?proof=${proof}&scheme=dark`)
    const html = await page.text()
    expect(page.headers.get('content-security-policy')).toBe(mcpAppPolicy({ connect: ['https://tides.example.com'] }))
    expect(html).toStartWith('<!doctype html><script>')
    expect(html).toContain(proof)
    expect(html).toEndWith('</script><p>Tides</p>')
    expect((await fetch(`${address}/page?proof="</script>`)).status).toBe(400)
    expect(await (await fetch(address)).json()).toEqual({ arguments: { port: 'Den Helder' }, result: { content: [{ type: 'text', text: 'High at 9' }] } })
    expect((await fetch(base + '/threads/apps/' + crypto.randomUUID())).status).toBe(404)

    const post = (body: object, origin = base) => fetch(address, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body) })
    // The page's own origin is "null", so it cannot skip the thread.
    for (const origin of ['null', 'https://example.com']) expect((await post({ action: 'call', name: 'look', arguments: {} }, origin)).status).toBe(403)
    expect(called).toEqual([])
    expect((await post({ action: 'call', name: 'look', arguments: { a: 1 } })).status).toBe(200)
    const asked = await post({ action: 'call', name: 'save', arguments: {} })
    expect([asked.status, await asked.json()]).toEqual([409, { error: 'Ask the user first.', confirm: 'Save tide' }])
    expect(called).toEqual([['tides', 'look', { a: 1 }]])
    expect((await post({ action: 'call', name: 'save', arguments: {}, confirmed: true })).status).toBe(200)
    for (const name of ['hidden', 'none']) expect((await post({ action: 'call', name, arguments: {}, confirmed: true })).status).toBe(403)
    expect(called).toHaveLength(2)
    expect(await (await post({ action: 'read', uri: 'ui://more' })).json()).toEqual({ contents: [{ uri: 'ui://more', text: 'more' }] })
    const failed = await post({ action: 'read', uri: 'ui://fails' })
    expect([failed.status, (await failed.text()).includes('private')]).toEqual([502, false])
    for (const body of [{ action: 'other' }, { action: 'read' }, { action: 'call', name: 'look', arguments: [] }, { action: 'note', text: 'a'.repeat(17_000) }]) expect((await post(body)).status).toBe(400)

    expect((await post({ action: 'note', text: 'Picked 9:00' })).status).toBe(204)
    await ask('second', 'Which one?')
    expect(sent[1]!.text).toStartWith('Which one?\n\nNotes from MCP apps')
    expect(sent[1]!.text).toContain('Picked 9:00')
    await ask('third', 'Thanks')
    expect(sent[2]!.text).toBe('Thanks')
  }
  finally {
    await host.stop()
    rmSync(folder, { recursive: true, force: true })
  }
}, 20_000)
