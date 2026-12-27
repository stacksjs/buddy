import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { derivedId } from '@harness/engine'
import { serve } from '../src/server'
import { SharedThreadStore } from '../src/shared-threads'

test('a link opens its own thread until it ends or is turned off', () => {
  using db = new Database(':memory:')
  const store = new SharedThreadStore(db)
  const { link, token } = store.create(7, 1, 1000)
  expect(store.open(token, 2000)).toBe(7)
  expect(store.list(7, 3000)).toEqual([{ ...link, lastOpenedAt: 2000 }])
  expect(store.list(8, 3000)).toEqual([])
  expect(JSON.stringify(db.query('SELECT * FROM harness_shared_threads').all())).not.toContain(token)

  expect(store.open(token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A'), 2000)).toBeNull()
  expect(store.end(8, link.id)).toBe(false)
  expect(store.open(token, link.expiresAt)).toBeNull()

  const second = store.create(7, 24, 4000)
  expect(store.end(7, second.link.id)).toBe(true)
  expect(store.open(second.token, 5000)).toBeNull()
  expect(store.list(7, link.expiresAt)).toEqual([])
  expect(() => store.create(7, 9000)).toThrow('how long')
})

test('a guest reads one thread on a remote host and reaches nothing else', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'harness-shared-')))
  const databasePath = join(dir, 'fixture.sqlite')
  mkdirSync(join(dir, 'secret-project'))
  {
    using db = new Database(databasePath)
    db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
    db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  }
  const host = await serve({ port: 0, remote: true, databasePath, localTokenPath: join(dir, 'token'), scratchDirectory: join(dir, 'scratch') })
  try {
    const base = `http://127.0.0.1:${host.server.port}`
    for (const [id, command] of [
      ['project', { type: 'workspace.register', path: join(dir, 'secret-project'), trusted: true }],
      ['thread', { type: 'session.create', workspaceId: derivedId('project'), driverKind: 'claude' }],
    ] as const) await host.engine.dispatch({ id, at: Date.now(), command })
    const links = `${base}/s/${derivedId('thread')}/shared-links`
    const create = (headers: Record<string, string> = {}) => fetch(links, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ hours: 1 }), redirect: 'manual',
    })
    expect((await create()).status).not.toBe(201)
    // A paired device may use the thread, but only this computer may hand it to others.
    const paired = await fetch(base + '/pair', { method: 'POST', body: new URLSearchParams({ code: host.access!.openPairing().code }), redirect: 'manual' })
    expect((await create({ cookie: paired.headers.get('set-cookie')!.split(';')[0]! })).status).toBe(403)
    const cookie = 'harness_token=' + host.access!.localToken
    expect((await create({ cookie, 'sec-fetch-site': 'cross-site' })).status).toBe(403)
    const created = await create({ cookie })
    expect(created.status).toBe(201)
    const { address } = await created.json() as { address: string }

    const page = await fetch(address)
    const html = await page.text()
    expect(page.status).toBe(200)
    expect(page.headers.get('referrer-policy')).toBe('no-referrer')
    expect(html).toContain('for reading only')
    expect(html).not.toContain('secret-project')
    const stylesheet = await fetch(new URL(/href="(\/_stx\/css\.[^"]+)"/u.exec(html)![1]!, base))
    expect(stylesheet.status).toBe(200)
    expect(await stylesheet.text()).toContain('.max-w-3xl')
    const token = address.split('/').at(-1)!
    for (const path of ['/', `/s/${derivedId('thread')}`, `/s/${derivedId('thread')}/export`, `/s/${derivedId('thread')}/shared-links`, '/api/storage']) {
      const response = await fetch(base + path, { headers: { authorization: `Bearer ${token}`, cookie: `harness_token=${token}` }, redirect: 'manual' })
      expect(response.status, path).not.toBe(200)
    }
    expect((await fetch(address, { method: 'POST' })).status).toBe(405)
    expect((await fetch(links + '?link=1', { method: 'DELETE', headers: { cookie } })).status).toBe(200)
    expect((await fetch(address)).status).toBe(404)
  }
  finally {
    await host.stop()
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)
