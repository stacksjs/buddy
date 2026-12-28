import type { ClientCommand } from '@harness/contract'
import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { derivedId } from '@harness/engine'
import { acceptedHostResults, SearchGrants, SearchHosts } from '../src/host-search'
import { serve } from '../src/server'
import { prepareDatabase } from './fixtures/host'

const folder = realpathSync(mkdtempSync(join(tmpdir(), 'harness-host-search-')))
type Host = Awaited<ReturnType<typeof serve>>
let laptop: Host
let studio: Host
const base = (host: Host) => `http://127.0.0.1:${host.server.port}`
const local = (host: Host) => ({ authorization: `Bearer ${host.access!.localToken}` })

async function start(name: string, remote: boolean): Promise<Host> {
  prepareDatabase(join(folder, name + '.sqlite'))
  return serve({ port: 0, databasePath: join(folder, name + '.sqlite'), scratchDirectory: join(folder, name + '-scratch'),
    ...(remote ? { remote, localTokenPath: join(folder, name + '-token') } : {}) })
}

const settings = (host: Host, profile: string, method = 'GET', body?: object, query = '') =>
  fetch(`${base(host)}/search-hosts?profile=${derivedId(profile)}${query}`, {
    method, headers: { ...(host.access ? local(host) : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
const invite = async () => (await (await settings(studio, 'work', 'POST', { address: base(studio) })).json()).link as string
const searchFromLaptop = async (query: string) =>
  (await (await fetch(`${base(laptop)}/threads/search/hosts?profile=${derivedId('mine')}&q=${encodeURIComponent(query)}`)).json()).hosts
const savedKey = () => {
  const directory = join(folder, 'laptop.sqlite.harness-secrets', 'search-hosts')
  const path = join(directory, readdirSync(directory)[0]!)
  return { path, key: JSON.parse(readFileSync(path, 'utf8')).key as string }
}

beforeAll(async () => {
  laptop = await start('laptop', false)
  studio = await start('studio', true)
  const run = (host: Host, id: string, command: ClientCommand) => host.engine.dispatch({ id, at: Date.now(), command })
  await run(laptop, 'mine', { type: 'profile.create', name: 'Mine' })
  await run(studio, 'studio-name', { type: 'settings.update', changes: { hostName: 'Studio' } })
  for (const [profile, text] of [['work', 'Repair the tide gauge'], ['private', 'Repair the diary']] as const) {
    mkdirSync(join(folder, profile))
    await run(studio, profile, { type: 'profile.create', name: profile })
    await run(studio, profile + '-project', { type: 'workspace.register', path: join(folder, profile), trusted: true, profileId: derivedId(profile) })
    await run(studio, profile + '-thread', { type: 'session.create', workspaceId: derivedId(profile + '-project'), driverKind: 'claude' })
    await run(studio, profile + '-turn', { type: 'session.turn.start', sessionId: derivedId(profile + '-thread'), text })
  }
}, 30_000)

afterAll(async () => {
  await laptop?.stop()
  await studio?.stop()
  rmSync(folder, { recursive: true, force: true })
})

test('a link works once, for a few minutes, and only its hash is kept', () => {
  using db = new Database(':memory:')
  const grants = new SearchGrants(db)
  expect(grants.redeem('a'.repeat(43), crypto.randomUUID(), 'Laptop', 1000)).toBeNull()
  const replaced = grants.invite(4, 1000)
  const invitation = grants.invite(4, 1000)
  const environment = crypto.randomUUID()
  expect(grants.redeem(replaced.code, environment, 'Laptop', 2000)).toBeNull()
  expect(grants.redeem(invitation.code, environment, 'Laptop', invitation.expiresAt)).toBeNull()
  const key = grants.redeem(invitation.code, environment, 'Laptop', 2000)!
  expect(grants.redeem(invitation.code, environment, 'Laptop', 2000)).toBeNull()
  expect(JSON.stringify(db.query('SELECT * FROM harness_search_grants').all())).not.toContain(key)
  expect(grants.use(key, 3000)).toMatchObject({ profileId: 4 })
  expect(grants.list(4)).toEqual([{ id: 1, profileId: 4, label: 'Laptop', createdAt: 2000, lastUsedAt: 3000 }])
  // Connecting the same host again replaces its key.
  const next = grants.redeem(grants.invite(4, 4000).code, environment, 'Laptop', 4000)!
  expect(grants.use(key, 5000)).toBeNull()
  expect(grants.list(4)).toHaveLength(1)
  expect(grants.revoke(grants.use(next, 5000)!.id)).toBe(true)
  expect(grants.use(next, 5000)).toBeNull()
})

test('only what the search dialog shows is kept from another host', () => {
  expect(acceptedHostResults({ results: [] })).toEqual([])
  expect(acceptedHostResults([null, { id: 0, title: 'x' }, { id: 1.5 }, {
    id: 3, title: 'Tide\u0000 gauge', project: 7, href: 'javascript:alert(1)', turnId: -1, titleParts: [{ text: 'Tide', matched: 'yes' }, { text: 4 }],
    detail: { label: 'System', parts: [{ text: 'no' }] },
  }])).toEqual([{ id: 3, title: 'Tide gauge', project: '', titleParts: [{ text: 'Tide' }] }])
  expect(acceptedHostResults(Array.from({ length: 200 }, (_, id) => ({ id: id + 1, title: 'x'.repeat(5000) })))).toHaveLength(30)
})

test('nothing searches a host until someone on it allows it', async () => {
  expect(await (await settings(studio, 'work')).json()).toEqual({ reachable: true, grants: [], hosts: [] })
  expect(await searchFromLaptop('tide')).toEqual([])
  const search = (headers: Record<string, string>) => fetch(base(studio) + '/environment/search', {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ query: 'tide' }),
  })
  expect((await search({})).status).toBe(401)
  // Not even this host's own key opens the route meant for other hosts.
  expect((await search(local(studio))).status).toBe(401)
  // A host nobody else can reach has nothing to offer.
  expect((await settings(laptop, 'mine', 'POST', { address: base(laptop) })).status).toBe(409)
  expect((await settings(studio, 'work', 'POST', { address: 'https://studio.example/path' })).status).toBe(400)
  expect((await settings(studio, 'nobody')).status).toBe(404)
  // A paired device uses this host, but only the computer itself decides who searches it.
  const paired = await studio.access!.redeem(studio.access!.openPairing().code, 'Phone')
  if (!paired.ok) throw new Error('Pairing failed')
  const phone = { authorization: `Bearer ${paired.token}` }
  expect((await fetch(`${base(studio)}/search-hosts?profile=${derivedId('work')}`, { headers: phone })).status).toBe(403)
  expect((await fetch(`${base(studio)}/search-hosts?profile=${derivedId('work')}`, { headers: { ...local(studio), 'sec-fetch-site': 'cross-site' } })).status).toBe(403)
  expect((await fetch(`${base(studio)}/search-hosts?profile=${derivedId('work')}`)).status).toBe(401)
})

test('an allowed host searches one profile and reaches nothing else', async () => {
  const link = await invite()
  expect(new URL(link).search).toBe('')
  const connected = await settings(laptop, 'mine', 'POST', { link })
  expect(connected.status).toBe(201)
  const view = await connected.text()
  const { path, key } = savedKey()
  expect(view).not.toContain(key)
  expect(JSON.parse(view).hosts).toMatchObject([{ label: 'Studio', origin: base(studio) }])
  if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)

  const thread = derivedId('work-thread')
  const [found] = await searchFromLaptop('repair')
  expect(found).toMatchObject({ label: 'Studio', results: [{ id: thread, project: 'work' }] })
  expect(JSON.stringify(found)).not.toContain('diary')
  expect(JSON.stringify(found)).not.toContain(key)
  expect((await (await settings(studio, 'work')).json()).grants).toMatchObject([{ lastUsedAt: expect.any(Number) }])
  expect((await (await settings(studio, 'private')).json()).grants).toEqual([])

  // The key is not a sign-in, as a header, a cookie, or an address.
  for (const route of ['/', `/s/${thread}`, `/s/${thread}/export`, '/threads/search?profile=1&q=repair', '/search-hosts?profile=1', '/pair/new', '/environment/open/verified?environment=' + found.environmentId]) {
    const response = await fetch(base(studio) + route, { headers: { authorization: `Bearer ${key}`, cookie: `harness_token=${key}` }, redirect: 'manual' })
    expect(response.status, route).toBe(401)
    expect(response.headers.get('set-cookie')).toBeNull()
  }
  expect((await fetch(`${base(studio)}/?token=${key}`, { redirect: 'manual' })).status).toBe(401)
  // No page can use it, whatever site it is on.
  for (const headers of [{ origin: base(laptop) }, { origin: base(studio) }, { 'sec-fetch-site': 'cross-site' }] as Record<string, string>[]) {
    const response = await fetch(base(studio) + '/environment/search', {
      method: 'POST', headers: { 'authorization': `Bearer ${key}`, 'content-type': 'application/json', ...headers }, body: JSON.stringify({ query: 'repair' }),
    })
    expect(response.status).toBe(403)
    expect(response.headers.get('access-control-allow-origin')).toBeNull()
  }
  // The link cannot be used twice, or on the host that made it.
  expect((await settings(laptop, 'mine', 'POST', { link })).status).toBe(422)
  expect((await settings(studio, 'work', 'POST', { link: await invite() })).status).toBe(422)

  // A saved host survives a restart unless its file can be read by others.
  const directory = join(folder, 'laptop.sqlite.harness-secrets', 'search-hosts')
  expect(new SearchHosts(directory).list(derivedId('mine'))).toHaveLength(1)
  if (process.platform !== 'win32') {
    chmodSync(path, 0o644)
    expect(new SearchHosts(directory).list(derivedId('mine'))).toEqual([])
    chmodSync(path, 0o600)
  }
})

test('revoking takes effect at the next search, and removing a host ends its access', async () => {
  const [grant] = (await (await settings(studio, 'work')).json()).grants
  expect((await settings(studio, 'private', 'DELETE', undefined, '&grant=' + grant.id)).status).toBe(404)
  const unused = await invite()
  expect((await settings(studio, 'work', 'DELETE', undefined, '&grant=' + grant.id)).status).toBe(200)
  expect((await settings(laptop, 'mine', 'POST', { link: unused })).status).toBe(422)
  expect(await searchFromLaptop('repair')).toMatchObject([{ results: [], error: 'Studio no longer lets this host search.' }])

  await settings(laptop, 'mine', 'POST', { link: await invite() })
  const { hosts } = await (await settings(laptop, 'mine')).json()
  expect(hosts).toHaveLength(1)
  expect(await searchFromLaptop('repair')).toMatchObject([{ results: [{ id: derivedId('work-thread') }] }])
  expect((await settings(laptop, 'mine', 'DELETE', undefined, '&host=' + hosts[0].id)).status).toBe(200)
  expect((await (await settings(studio, 'work')).json()).grants).toEqual([])
  expect(await searchFromLaptop('repair')).toEqual([])
})

test('a found thread opens at its message after the host is checked', async () => {
  const environment = new URLSearchParams(new URL(await invite()).hash.slice(1)).get('environment')!
  const open = (query: string) => fetch(`${base(studio)}/environment/open/verified?environment=${environment}${query}`, { headers: local(studio), redirect: 'manual' })
  expect((await open('&thread=12&turn=34')).headers.get('location')).toBe('/s/12#turn-34')
  expect((await open('&thread=12')).headers.get('location')).toBe('/s/12')
  for (const thread of ['../x', '0', '1/export', '%2F%2Fevil.example']) expect((await open('&thread=' + thread)).headers.get('location')).toBe('/')
  const entry = await (await fetch(`${base(studio)}/environment/open?environment=${environment}&thread=12&turn=';alert(1)//`)).text()
  expect(entry).toContain(`environment=${environment}&thread=12'`)
  expect(entry).not.toContain('alert')
})
