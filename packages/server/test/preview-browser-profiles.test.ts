import type { PreviewSiteState } from '../src/preview-browser-profiles'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PreviewBrowser } from '../src/preview-browser'
import { PreviewBrowserProfiles } from '../src/preview-browser-profiles'
import { respondBrowserProfiles } from '../src/preview-browser-profiles-http'

let directory: string
let profiles: PreviewBrowserProfiles
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'harness-browser-profiles-'))
  profiles = new PreviewBrowserProfiles(join(directory, 'browser-profiles'))
})
afterEach(() => rmSync(directory, { recursive: true, force: true }))

const site = new URL('http://127.0.0.1:4100/')
const cookie = (name: string, value: string, expires = -1) =>
  ({ name, value, domain: '127.0.0.1', path: '/', expires, httpOnly: true, secure: false, sameSite: 'Lax' as const })
const state = (cookies: ReturnType<typeof cookie>[], stored: Record<string, string> = {}, origin = site.origin): PreviewSiteState =>
  ({ cookies, origins: [{ origin, localStorage: Object.entries(stored).map(([name, value]) => ({ name, value })) }] })
const names = async (owner: number) => (await profiles.list(owner)).profiles.map(({ name }) => name)

test('each profile and each Harness profile keeps its own data, and Private keeps none', async () => {
  const admin = await profiles.add(1, '  Admin   user ')
  expect(await names(1)).toEqual(['Default', 'Admin user', 'Private'])
  expect(await names(2)).toEqual(['Default', 'Private'])
  await profiles.save(1, admin.id, site, undefined, state([cookie('session', 'admin')], { theme: 'dark' }))
  await profiles.save(1, 'private', site, undefined, state([cookie('session', 'hidden')]))
  expect(await profiles.read(1, admin.id, site)).toMatchObject(state([cookie('session', 'admin')], { theme: 'dark' }))
  expect((await profiles.read(1, 'default', site))?.cookies).toEqual([])
  expect(await profiles.read(1, 'private', site)).toBeUndefined()
  expect((await profiles.read(2, 'default', site))?.cookies).toEqual([])
  const files = readdirSync(join(directory, 'browser-profiles', '1')).sort()
  expect(files).toEqual([admin.id + '.state.json', 'profiles.json'].sort())
  if (process.platform !== 'win32') for (const file of files) expect(statSync(join(directory, 'browser-profiles', '1', file)).mode & 0o077).toBe(0)
})

test('a site reads only its own data, and expired cookies stay out', async () => {
  const other = new URL('http://127.0.0.1:4200/')
  const now = Date.now()
  await profiles.save(1, 'default', site, undefined, state([cookie('fresh', 'yes', now / 1000 + 60), cookie('old', 'no', now / 1000 - 60)], { a: '1' }))
  await profiles.save(1, 'default', other, undefined, state([], { b: '2' }, other.origin))
  const read = await profiles.read(1, 'default', site)
  expect(read?.cookies.map(({ name }) => name)).toEqual(['fresh'])
  expect(read?.origins.map(({ origin }) => origin)).toEqual([site.origin])
  // Browsers share cookies between the ports of one host, and nothing else.
  expect((await profiles.read(1, 'default', other))?.cookies.map(({ name }) => name)).toEqual(['fresh'])
  expect((await profiles.read(1, 'default', new URL('http://[::1]:4100/')))).toEqual({ cookies: [], origins: [] })
})

test('two previews of one profile save only what each of them changed', async () => {
  const start = state([cookie('session', 'one'), cookie('cart', 'full')], { theme: 'dark', draft: 'text' })
  await profiles.save(1, 'default', site, undefined, start)
  // One signs out while the other changes the theme.
  await profiles.save(1, 'default', site, start, state([cookie('cart', 'full')], { theme: 'dark' }))
  await profiles.save(1, 'default', site, start, state([cookie('session', 'one'), cookie('cart', 'full')], { theme: 'light', draft: 'text' }))
  const read = await profiles.read(1, 'default', site)
  expect(read?.cookies.map(({ name }) => name)).toEqual(['cart'])
  expect(read?.origins[0]?.localStorage).toEqual([{ name: 'theme', value: 'light' }])
})

test('names, limits, and the starting profile are checked', async () => {
  const admin = await profiles.add(1, 'Admin')
  await expect(profiles.add(1, 'admin')).rejects.toMatchObject({ status: 409 })
  await expect(profiles.add(1, 'Private')).rejects.toMatchObject({ status: 409 })
  for (const name of ['', '  ', 'x'.repeat(49), 'a\u0000b', 7]) await expect(profiles.add(1, name)).rejects.toMatchObject({ status: 400 })
  expect(await profiles.resolve(1, undefined)).toBe('default')
  await profiles.update(1, admin.id, { selected: true })
  expect(await profiles.resolve(1, undefined)).toBe(admin.id)
  expect(await profiles.resolve(1, 'private')).toBe('private')
  await expect(profiles.resolve(1, '../2/default')).rejects.toMatchObject({ status: 404 })
  await expect(profiles.resolve(2, admin.id)).rejects.toMatchObject({ status: 404 })
  await expect(profiles.update(1, 'private', { selected: true })).rejects.toMatchObject({ status: 400 })
  await expect(profiles.update(1, 'default', { name: 'Mine' })).rejects.toMatchObject({ status: 400 })
  await expect(profiles.clear(1, 'default', true)).rejects.toMatchObject({ status: 400 })
  for (let index = 1; index < 24; index++) await profiles.add(1, 'Profile ' + index)
  await expect(profiles.add(1, 'One too many')).rejects.toMatchObject({ status: 409 })
})

test('clearing keeps the profile, removing takes both, and a late save brings nothing back', async () => {
  const admin = await profiles.add(1, 'Admin')
  await profiles.update(1, admin.id, { selected: true })
  await profiles.save(1, admin.id, site, undefined, state([cookie('session', 'admin')]))
  await profiles.clear(1, admin.id)
  expect((await profiles.read(1, admin.id, site))?.cookies).toEqual([])
  expect(await names(1)).toContain('Admin')
  await profiles.clear(1, admin.id, true)
  await profiles.save(1, admin.id, site, undefined, state([cookie('session', 'late')]))
  expect(await profiles.list(1)).toMatchObject({ selected: 'default' })
  expect(readdirSync(join(directory, 'browser-profiles', '1'))).toEqual(['profiles.json'])
  await profiles.forget(1)
  expect(readdirSync(join(directory, 'browser-profiles'))).toEqual([])
})

test('a damaged file starts empty instead of stopping previews', async () => {
  await profiles.add(1, 'Admin')
  await profiles.save(1, 'default', site, undefined, state([cookie('session', 'one')]))
  writeFileSync(join(directory, 'browser-profiles', '1', 'profiles.json'), '{"profiles":[')
  writeFileSync(join(directory, 'browser-profiles', '1', 'default.state.json'), 'null')
  expect(await names(1)).toEqual(['Default', 'Private'])
  expect(await profiles.read(1, 'default', site)).toEqual({ cookies: [], origins: [] })
})

test('Settings adds, renames, chooses, and removes profiles', async () => {
  const send = async (method: string, query: string, body?: object) => {
    const url = new URL('http://127.0.0.1/browser-profiles?' + query)
    const response = await respondBrowserProfiles(profiles, null, new Request(url, {
      method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    }), url, id => id === 1)
    return { status: response.status, body: await response.json() }
  }
  expect((await send('GET', 'profile=9')).status).toBe(404)
  const added = await send('POST', 'profile=1', { name: 'Admin' })
  expect(added).toMatchObject({ status: 201, body: { available: false, selected: 'default' } })
  const id = added.body.profiles[1].id
  expect(await send('PUT', `profile=1&id=${id}`, { name: 'Owner' })).toMatchObject({ status: 200, body: { profiles: [{}, { name: 'Owner' }, {}] } })
  expect(await send('PUT', `profile=1&id=${id}`, { selected: true })).toMatchObject({ body: { selected: id } })
  expect((await send('POST', 'profile=1', { name: 'owner' })).body.error).toContain('has that name')
  expect(await send('DELETE', `profile=1&id=${id}&keep=1`)).toMatchObject({ status: 200, body: { selected: id } })
  expect(await send('DELETE', `profile=1&id=${id}`)).toMatchObject({ status: 200, body: { selected: 'default' } })
  expect((await send('DELETE', `profile=1&id=${id}`)).status).toBe(404)
  expect((await send('DELETE', 'profile=1&id=default')).status).toBe(400)
})

const executable = process.env.HARNESS_TEST_PREVIEW_CHROMIUM
test.skipIf(!executable)('a preview stays signed in after it closes, and only in its own profile', async () => {
  let seen: { cookie: string, stored: string, database: string }[] = []
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === '/seen') {
      seen.push(await request.json())
      return new Response(null, { status: 204 })
    }
    return new Response(`<!doctype html><title>Signed in</title><script type="module">
      const database = await new Promise((resolve, reject) => {
        const open = indexedDB.open('auth', 1)
        open.onupgradeneeded = () => open.result.createObjectStore('users', { keyPath: 'id' })
        open.onsuccess = () => resolve(open.result)
        open.onerror = () => reject(open.error)
      })
      const users = mode => database.transaction('users', mode).objectStore('users')
      const user = await new Promise(resolve => { const read = users('readonly').get(1); read.onsuccess = () => resolve(read.result?.name ?? '') })
      const report = { cookie: document.cookie, stored: localStorage.getItem('user') ?? '', database: user }
      const name = new URLSearchParams(location.search).get('as')
      if (name) {
        document.cookie = 'user=' + name + '; path=/'
        localStorage.setItem('user', name)
        await new Promise(resolve => { users('readwrite').put({ id: 1, name }).onsuccess = resolve })
      }
      await fetch('/seen', { method: 'POST', body: JSON.stringify(report) })
    </script>`, { headers: { 'content-type': 'text/html' } })
  } })
  const browser = new PreviewBrowser(executable!, profiles)
  const scope = { sessionId: 1, workspaceId: 2, deviceId: 'viewer' }
  const admin = await profiles.add(1, 'Admin')
  const visit = async (id: string, as = '', close = true) => {
    seen = []
    const opened = await browser.open(scope, new URL(as ? '/?as=' + as : '/', server.url), undefined, { owner: 1, id })
    const deadline = Date.now() + 10_000
    while (!seen.length && Date.now() < deadline) await Bun.sleep(25)
    if (close) await browser.close(opened, scope)
    return seen[0]
  }
  const nothing = { cookie: '', stored: '', database: '' }
  const ada = { cookie: 'user=ada', stored: 'ada', database: 'ada' }
  try {
    expect(await visit(admin.id, 'ada')).toEqual(nothing)
    expect(await visit(admin.id)).toEqual(ada)
    expect(await visit('default')).toEqual(nothing)
    expect(await visit('private', 'grace')).toEqual(nothing)
    expect(await visit('private')).toEqual(nothing)
    // An open preview must not write back what was cleared.
    expect(await visit(admin.id, '', false)).toEqual(ada)
    await browser.discardProfile(1, admin.id)
    await profiles.clear(1, admin.id)
    await browser.discardProfile(1, admin.id)
    expect(await visit(admin.id, 'ada', false)).toEqual(nothing)
    // Closing Harness keeps what is open.
    await browser.stop()
    expect((await profiles.read(1, admin.id, server.url))?.cookies).toMatchObject([{ name: 'user', value: 'ada' }])
  }
  finally {
    await browser.stop()
    server.stop(true)
  }
}, 60_000)
