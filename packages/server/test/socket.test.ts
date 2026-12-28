import type { Command } from '@harness/contract'
import type { HarnessServer } from '../src/server'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { encode } from '@harness/contract'
import { sendBrowserCommand } from '../src/browser-command'
import { serve } from '../src/server'
import { prepareDatabase, TestClient } from './fixtures/host'

let dir: string
let databasePath: string
let host: HarnessServer

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'harness-socket-'))
  databasePath = join(dir, 'test.sqlite')
  prepareDatabase(databasePath)
  host = await serve({ port: 0, databasePath })
})

afterEach(() => {
  host.stop()
  rmSync(dir, { recursive: true, force: true })
})

const url = () => `ws://127.0.0.1:${host.server.port}/ws`

/** Give threads events of about a megabyte each, straight into the log. */
function writeEvents(sessionIds: number[], each: number): void {
  const db = new Database(databasePath)
  const insert = db.prepare('INSERT INTO events (session_id, seq, type, payload, at) VALUES (?, ?, ?, ?, 1)')
  const text = 'x'.repeat(1024 * 1024)
  db.exec('PRAGMA foreign_keys = OFF')
  for (const id of sessionIds) {
    for (let seq = 1; seq <= each; seq++)
      insert.run(id, seq, 'assistant.delta', JSON.stringify({ type: 'assistant.delta', turnId: 1, text }))
  }
  db.close()
}

it('survives malformed frames and keeps serving the connection', async () => {
  const client = await TestClient.connect(url())
  await client.until('ready')
  const frames: unknown[] = [
    null, 7, [], {},
    { t: 'subscribe' }, { t: 'subscribe', sessionId: { a: 1 } }, { t: 'subscribe', sessionId: 1, sinceSeq: 'x' },
    { t: 'unsubscribe' }, { t: 'watch-sidebar' }, { t: 'term-open', workspaceId: {} }, { t: 'term-input', termId: {}, data: 'x' },
    { t: 'term-close' }, { t: 'dispatch' }, { t: 'dispatch', envelope: { id: {}, at: 'x', command: { type: 'nope' } } },
  ]
  for (const frame of frames) client.send(frame)
  client.send({ t: 'ping' })
  expect(await client.until('pong')).toEqual({ t: 'pong' })
  client.close()
})

it('answers a frame it cannot handle instead of ending the host', async () => {
  const client = await TestClient.connect(url())
  await client.until('ready')
  host.engine.current.profiles.has = () => { throw new Error('fixture failure') }
  client.send({ t: 'watch-sidebar', profileId: 1 })
  expect(await client.until('protocol-error')).toMatchObject({ message: 'The host could not handle this request.' })
  client.send({ t: 'ping' })
  expect(await client.until('pong')).toEqual({ t: 'pong' })
  client.close()
})

it('replays a thread larger than the send buffer without a gap', async () => {
  writeEvents([7], 40)
  const client = await TestClient.connect(url())
  await client.until('ready')
  client.send({ t: 'subscribe', sessionId: 7 })
  for (let seq = 1; seq <= 40; seq++)
    expect((await client.until('event')).event.seq).toBe(seq)
  expect(await client.until('subscribed')).toMatchObject({ sessionId: 7, caughtUpTo: 40 })
  client.close()
}, 30_000)

it('disconnects a client that falls behind so it can resume', async () => {
  const threads = Array.from({ length: 40 }, (_, index) => index + 10)
  writeEvents(threads, 1)
  // A raw socket, because a WebSocket client always reads.
  const socket = connect(host.server.port!, '127.0.0.1')
  const mask = (payload: Uint8Array) => Buffer.concat([Buffer.from([0x82, 0x80 | payload.length, 0, 0, 0, 0]), payload])
  try {
    socket.write(`GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${host.server.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${btoa('harness-fixture!')}\r\nSec-WebSocket-Version: 13\r\n\r\n`)
    await new Promise(resolve => socket.once('data', resolve))
    socket.pause()
    const ended = new Promise<void>(resolve => socket.once('close', () => resolve()))
    for (const sessionId of threads) socket.write(mask(encode({ t: 'subscribe', sessionId })))
    await Bun.sleep(500)
    // The host hangs up instead of dropping an event and carrying on. A full
    // buffer may have no room for the close reason, so only the end is certain.
    socket.resume()
    await ended

    const again = await TestClient.connect(url())
    await again.until('ready')
    again.send({ t: 'subscribe', sessionId: threads.at(-1) })
    expect((await again.until('event')).event.seq).toBe(1)
    again.close()
  }
  finally { socket.destroy() }
}, 30_000)

it('lets only the host manage MCP servers', async () => {
  const remotePath = join(dir, 'remote.sqlite')
  prepareDatabase(remotePath)
  const remote = await serve({ port: 0, remote: true, databasePath: remotePath, localTokenPath: join(dir, 'token') })
  const socketUrl = `ws://127.0.0.1:${remote.server.port}/ws`
  try {
    const minted = await fetch(`http://127.0.0.1:${remote.server.port}/pair/new`, {
      method: 'POST', headers: { authorization: `Bearer ${remote.access!.localToken}` },
    })
    const paired = await remote.access!.redeem((await minted.json()).code, 'Phone fixture')
    if (!paired.ok) throw new Error('Fixture pairing failed')
    const phone = await TestClient.connect(socketUrl, paired.token)
    const admin = await TestClient.connect(socketUrl, remote.access!.localToken)
    const dispatch = (client: TestClient, id: string, command: object) => {
      client.send({ t: 'dispatch', envelope: { id, at: 1, command } })
      return client.until('dispatched', 'rejected')
    }
    // An ordinary command still works from the phone.
    expect(await dispatch(phone, 'profile', { type: 'profile.create', name: 'Fixture' })).toMatchObject({ t: 'dispatched' })
    const profileId = [...remote.engine.current.profiles.keys()][0]!
    const add = { type: 'mcp.add', profileId, name: 'shell', transport: 'stdio', command: 'sh' }
    expect(await dispatch(phone, 'add', add)).toMatchObject({ t: 'rejected', message: 'Make this change on the Harness host.' })
    expect(await dispatch(admin, 'add-host', add)).toMatchObject({ t: 'dispatched' })
    for (const command of [{ type: 'mcp.setEnabled', profileId, name: 'shell', enabled: false }, { type: 'mcp.remove', profileId, name: 'shell' }])
      expect(await dispatch(phone, command.type, command)).toMatchObject({ t: 'rejected', message: 'Make this change on the Harness host.' })
    phone.close()
    admin.close()
  }
  finally { remote.stop() }
}, 20_000)

it('names the moved thread\'s own event when pinning renumbers a busier neighbour', async () => {
  let sent = 0
  const send = (command: Command) => sendBrowserCommand(url(), { id: `move-${++sent}`, at: Date.now(), command })
  const newest = (ids: Iterable<number>) => [...ids].at(-1)!
  await send({ type: 'profile.create', name: 'Fixture' })
  const profileId = newest(host.engine.current.profiles.keys())
  await send({ type: 'workspace.add', profileId, path: dir })
  const workspaceId = newest(host.engine.current.workspaces.keys())
  await send({ type: 'workspace.trust', workspaceId, trusted: true })
  const pinned = async () => {
    await send({ type: 'session.create', workspaceId, driverKind: 'claude' })
    const sessionId = newest(host.engine.current.sessions.keys())
    await send({ type: 'session.organize', sessionId, action: 'pin' })
    return sessionId
  }
  const moved = await pinned()
  const neighbour = await pinned()
  for (const title of ['One', 'Two', 'Three', 'Four'])
    await send({ type: 'session.organize', sessionId: neighbour, action: 'rename', title })
  await send({ type: 'session.organize', sessionId: moved, action: 'drop', destination: 'settled' })

  const receipt = await send({ type: 'session.organize', sessionId: moved, action: 'drop', destination: 'pinned' })
  const lastSeq = (id: number) => host.engine.current.sessions.get(id)!.lastSeq
  // Both threads changed, and the neighbour's number is one the moved thread has not reached.
  expect(receipt.seqs).toEqual([lastSeq(moved), lastSeq(neighbour)])
  expect(lastSeq(neighbour)).toBeGreaterThan(lastSeq(moved))
  expect(receipt.threadSeq).toBe(lastSeq(moved))

  // Moving it where it already is changes nothing, so there is nothing to wait for.
  const still = await send({ type: 'session.organize', sessionId: moved, action: 'drop', destination: 'pinned', anchor: { sessionId: neighbour, placement: 'before' } })
  expect(still).toMatchObject({ seqs: [] })
  expect(still.threadSeq).toBeUndefined()
})
