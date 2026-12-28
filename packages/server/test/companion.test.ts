import type { ClientCommand, CompanionEvent, InternalCommand } from '@harness/contract'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isClientCommand } from '@harness/contract'
import { derivedId } from '@harness/engine'
import { CompanionStreams, companionThreads, companionTurns } from '../src/companion'
import { serve } from '../src/server'
import { prepareDatabase } from './fixtures/host'

const folder = realpathSync(mkdtempSync(join(tmpdir(), 'harness-companion-')))
let host: Awaited<ReturnType<typeof serve>>
let token = ''
const work = derivedId('work')
const project = derivedId('work-project')
const thread = derivedId('work-thread')

const run = (id: string, command: ClientCommand | InternalCommand) => {
  const envelope = { id, at: Date.now(), command }
  return isClientCommand(command.type) ? host.engine.dispatch(envelope) : host.engine.dispatchInternal(envelope)
}
const call = (path: string, init: RequestInit = {}, key = token) => fetch(`http://127.0.0.1:${host.server.port}/companion${path}`, {
  ...init, headers: { ...(key && { authorization: `Bearer ${key}` }), ...init.headers },
})
const post = (path: string, body: object, key = token) => call(path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }, key)
let sent = 0
const command = (value: object, key = token) => post('/commands', { id: `command-${++sent}`, command: value }, key)

async function code(): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${host.server.port}/pair/new`, { method: 'POST', headers: { authorization: `Bearer ${host.access!.localToken}` } })
  return (await response.json()).code
}

/** Reads a stream until an event passes, or the time is up. */
function listen(response: Response) {
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
  let held = ''
  const events: CompanionEvent[] = []
  return {
    events,
    async until(found: (event: CompanionEvent) => boolean): Promise<CompanionEvent> {
      for (const seen = events.length; ;) {
        const match = events.slice(seen).find(found)
        if (match) return match
        const chunk = await Promise.race([reader.read(), Bun.sleep(5000).then(() => { throw new Error('No such event: ' + JSON.stringify(events).slice(0, 600)) })])
        if (chunk.done) throw new Error('The stream ended.')
        held += chunk.value
        const parts = held.split('\n\n')
        held = parts.pop()!
        for (const part of parts) {
          const data = part.split('\n').find(line => line.startsWith('data: '))
          if (data) events.push(JSON.parse(data.slice(6)))
        }
      }
    },
    ended: () => Promise.race([(async () => {
      while (!(await reader.read()).done);
      return true
    })(), Bun.sleep(5000).then(() => false)]),
    close: () => reader.cancel(),
  }
}

beforeAll(async () => {
  prepareDatabase(join(folder, 'host.sqlite'))
  host = await serve({ port: 0, databasePath: join(folder, 'host.sqlite'), scratchDirectory: join(folder, 'scratch'), remote: true, localTokenPath: join(folder, 'token') })
  await run('host-name', { type: 'settings.update', changes: { hostName: 'Studio' } })
  for (const name of ['work', 'home']) {
    mkdirSync(join(folder, name))
    await run(name, { type: 'profile.create', name })
    await run(name + '-project', { type: 'workspace.register', path: join(folder, name), trusted: true, profileId: derivedId(name) })
    await run(name + '-thread', { type: 'session.create', workspaceId: derivedId(name + '-project'), driverKind: 'claude' })
    await run(name + '-title', { type: 'session.organize', sessionId: derivedId(name + '-thread'), action: 'rename', title: `The ${name} thread` })
  }
}, 30_000)

afterAll(async () => {
  await host?.stop()
  rmSync(folder, { recursive: true, force: true })
})

test('a phone pairs once with the code from the host', async () => {
  expect((await call('')).status).toBe(401)
  expect((await post('/pair', { name: 'Phone' }, '')).status).toBe(400)
  const pairing = await code()
  expect((await call('/pair', { method: 'POST', body: JSON.stringify({ code: pairing, name: 'Page' }), headers: { 'content-type': 'text/plain' } }, '')).status).toBe(400)
  expect(await (await post('/pair', { code: pairing, name: 'Phone', environment: 'another-computer' }, '')).json()).toEqual({ error: 'This link was created by a different computer.' })
  expect((await post('/pair', { code: 'AAAA-AAAA', name: 'Phone' }, '')).status).toBe(401)

  const paired = await post('/pair', { code: pairing, name: 'Phone' }, '')
  expect(paired.status).toBe(200)
  const body = await paired.json()
  expect(body.host.name).toBe('Studio')
  token = body.token
  expect((await post('/pair', { code: pairing, name: 'Again' }, '')).status).toBe(401)
  expect([...host.engine.current.devices.values()].map(device => device.name)).toEqual(['Phone'])
})

test('only the token as a header opens it, not a browser\'s cookie', async () => {
  const cookie = await call('', { headers: { cookie: `harness_token=${token}` } }, '')
  expect(cookie.status).toBe(401)
  const home = await call('')
  expect(home.headers.get('cache-control')).toBe('private, no-store')
  expect(await home.json()).toMatchObject({
    name: 'Studio', profiles: [{ id: work, name: 'work' }, { id: derivedId('home'), name: 'home' }],
    projects: [{ name: 'home', trusted: true }, { id: project, name: 'work', trusted: true }],
  })
})

test('a list holds one profile\'s threads', async () => {
  const { threads } = await (await call(`/threads?profile=${work}`)).json()
  expect(threads).toMatchObject([{ id: thread, title: 'The work thread', project: 'work', agent: 'Claude Code', shelf: 'active', working: false }])
  expect((await call('/threads?profile=999')).status).toBe(404)
  expect((await call(`/events?profile=${work}&thread=${derivedId('home-thread')}`)).status).toBe(404)
})

test('commands outside the app\'s list are refused, and the rest follow a paired device\'s limits', async () => {
  for (const type of ['workspace.trust', 'device.revoke', 'session.permission.set', 'thread.message.assistant.delta', 'toString'])
    expect((await command({ type, sessionId: thread })).status, type).toBe(403)
  const elevated = await command({ type: 'session.create', workspaceId: project, driverKind: 'claude', permissionMode: 'full-access' })
  expect(elevated.status).toBe(422)
  expect((await elevated.json()).error).toBe('Change provider permissions on the Harness host.')

  const created = await command({ type: 'session.create', workspaceId: project, driverKind: 'claude' })
  const { threadId } = await created.json()
  expect(host.engine.current.sessions.get(threadId)?.workspaceId).toBe(project)
  const body = { id: 'same-command', command: { type: 'session.organize', sessionId: threadId, action: 'archive' } }
  expect((await post('/commands', body)).status).toBe(200)
  expect((await post('/commands', body)).status).toBe(200)
  expect((await (await call(`/threads?profile=${work}`)).json()).threads.map((entry: { id: number }) => entry.id)).toEqual([thread])
  expect((await (await call(`/threads/${threadId}`)).json()).thread.readOnly).toBe('Restore this thread to send messages.')
})

test('an open stream hears about changes, and ends when the phone is revoked', async () => {
  const stream = listen(await call(`/events?profile=${work}&thread=${thread}`))
  expect(await stream.until(event => event.type === 'thread')).toMatchObject({ reset: true, turns: [], thread: { title: 'The work thread' } })
  expect((await command({ type: 'session.organize', sessionId: thread, action: 'rename', title: 'Renamed on the phone' })).status).toBe(200)
  expect(await stream.until(event => event.type === 'threads')).toMatchObject({ threads: [{ title: 'Renamed on the phone' }] })

  const device = [...host.engine.current.devices.keys()][0]!
  const socket = new WebSocket(`ws://127.0.0.1:${host.server.port}/ws`, { headers: { authorization: `Bearer ${host.access!.localToken}` } } as never)
  const { encode } = await import('@harness/contract')
  await new Promise(resolve => socket.addEventListener('open', resolve, { once: true }))
  socket.send(encode({ t: 'dispatch', envelope: { id: 'revoke-phone', at: Date.now(), command: { type: 'device.revoke', deviceId: device } } }))
  expect(await stream.ended()).toBe(true)
  socket.close()
  expect((await call('')).status).toBe(401)
})

test('a reply arrives in additions that join up, and a question or approval arrives whole', async () => {
  const streams = new CompanionStreams(() => host.engine.current)
  const act = async (id: string, value: ClientCommand | InternalCommand) => {
    const { events } = await run(id, value)
    for (const event of events) streams.handle(event)
    return events
  }
  const started = await act('stream-turn', { type: 'session.turn.start', sessionId: thread, text: 'Repair the tide gauge' })
  const turnId = (started.find(event => event.payload.type === 'turn.started')!.payload as { turnId: number }).turnId
  await act('delta-0', { type: 'thread.message.assistant.delta', sessionId: thread, turnId, text: 'Before ' })
  const stream = listen(streams.open('phone', work, thread))
  const first = await stream.until(event => event.type === 'thread') as Extract<CompanionEvent, { type: 'thread' }>
  expect(first.turns).toMatchObject([{ id: turnId, prompt: 'Repair the tide gauge', response: 'Before ' }])

  let reply = first.turns[0]!.response
  for (const [index, text] of ['the ', 'gauge ', 'was ', 'wet.'].entries()) {
    await act(`delta-${index + 1}`, { type: 'thread.message.assistant.delta', sessionId: thread, turnId, text })
    if (index === 1) await Bun.sleep(200)
  }
  while (reply !== 'Before the gauge was wet.') {
    const event = await stream.until(event => event.type === 'text') as Extract<CompanionEvent, { type: 'text' }>
    expect(event.from).toBe(reply.length)
    reply += event.text
  }

  await act('tool', { type: 'thread.tool.call.begin', sessionId: thread, turnId, callId: 'one', toolName: 'Bash', args: { command: 'ls' } })
  await act('approval', { type: 'thread.approval.request', sessionId: thread, turnId, requestId: 'ask', toolName: 'Bash', args: {}, detail: 'rm -r gauge' })
  const waiting = await stream.until(event => event.type === 'thread' && event.thread.approvals.length > 0) as Extract<CompanionEvent, { type: 'thread' }>
  expect(waiting.reset).toBe(false)
  expect(waiting.thread).toMatchObject({ needs: 'approval', approvals: [{ tool: 'Bash', detail: 'rm -r gauge', choices: [{ label: 'Allow', decision: 'allowed' }, { label: 'Deny', decision: 'denied' }] }] })
  expect(waiting.turns[0]).toMatchObject({ response: reply, tools: [{ name: 'Bash', ok: null }] })
  expect(companionThreads(host.engine.current, work)[0]).toMatchObject({ id: thread, needs: 'approval', working: true })
  streams.close()
  expect(await stream.ended()).toBe(true)
})

test('older turns come a page at a time', () => {
  const session = structuredClone(host.engine.current.sessions.get(thread)!)
  const turn = session.turns[0]!
  session.turns = Array.from({ length: 45 }, (_, index) => ({ ...turn, id: index + 1 }))
  const last = companionTurns(session)
  expect([last.turns[0]!.id, last.turns.at(-1)!.id, last.earlier]).toEqual([26, 45, true])
  const middle = companionTurns(session, 26)
  expect([middle.turns[0]!.id, middle.turns.at(-1)!.id, middle.earlier]).toEqual([6, 25, true])
  expect(companionTurns(session, 6)).toMatchObject({ turns: { length: 5 }, earlier: false })
  expect(companionTurns(session, 999).turns).toEqual([])
})
