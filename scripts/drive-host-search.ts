import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, webkit } from 'playwright-core'
import type { Command } from '../packages/contract/src/index'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'
import { launchBrowser } from './support/browser'

// One host lets another search a profile, the results show beside the local
// ones, and revoking ends it.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-host-search-')))
async function start(name: string, options: { port?: number, remote?: boolean, localTokenPath?: string } = {}) {
  const databasePath = join(root, name + '.sqlite')
  {
    using db = new Database(databasePath)
    db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
    db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
    db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
    db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  }
  const host = await serve({ port: 0, databasePath, scratchDirectory: join(root, name + '-scratch'), ...options })
  const send = async (id: string, command: Command) => {
    await host.engine.dispatch({ id, at: Date.now(), command })
    return derivedId(id)
  }
  const profileId = await send(name + '-profile', { type: 'profile.create', name: 'Field work' })
  const path = join(root, name + ' notes')
  mkdirSync(path)
  const workspaceId = await send(name + '-project', { type: 'workspace.register', path, trusted: true, profileId })
  const sessionId = await send(name + '-thread', { type: 'session.create', workspaceId, driverKind: 'claude' })
  await send(name + '-turn', { type: 'session.turn.start', sessionId, text: `Repair the ${name} tide gauge` })
  return { host, profileId, sessionId, origin: 'http://127.0.0.1:' + host.server.port, send }
}
const laptop = await start('laptop')
const studio = await start('studio', { remote: true, localTokenPath: join(root, 'token') })
await studio.send('studio-name', { type: 'settings.update', changes: { hostName: 'Studio' } })

const output = process.env.HARNESS_SCREENSHOT_DIR
if (output) mkdirSync(output, { recursive: true })
const browser = await launchBrowser(process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium)
try {
  const colorScheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' as const : 'light' as const
  // Cookies ignore ports, so each host gets a browser of its own.
  const open = async (path: string, token?: string) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme, reducedMotion: 'reduce' })
    if (token) await context.addCookies([{ name: 'harness_token', value: token, url: studio.origin }])
    const page = await context.newPage()
    page.setDefaultTimeout(20_000)
    page.setDefaultNavigationTimeout(60_000)
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(path)
    return page
  }
  const errors: string[] = []
  const settings = '/settings/environments?profile='
  const studioPage = await open(studio.origin + settings + studio.profileId, studio.host.access!.localToken)
  await studioPage.getByLabel('Let another host search Field work').fill(studio.origin)
  await studioPage.getByRole('button', { name: 'Create search link' }).click()
  const invitation = studioPage.getByRole('textbox', { name: 'One-time search link' })
  await invitation.waitFor()
  const link = await invitation.inputValue()
  assert.ok(link.startsWith(studio.origin + '/environment/search#'))
  if (output) await studioPage.screenshot({ path: join(output, 'allow.png'), mask: [invitation] })

  const page = await open(laptop.origin + settings + laptop.profileId)
  await page.getByText('start Harness with remote access', { exact: false }).waitFor()
  await page.getByLabel('Search another host from Field work').fill(link)
  await page.getByRole('button', { name: 'Search this host' }).click()
  await page.locator('[data-search-hosts]').getByText('Studio', { exact: true }).waitFor()
  assert.equal(await page.getByLabel('Search another host from Field work').inputValue(), '')
  // The key stays on the host.
  const seen = await page.evaluate(async profile => (await (await fetch('/search-hosts?profile=' + profile)).text()) + JSON.stringify({ localStorage, sessionStorage }), laptop.profileId)
  assert.ok(!seen.includes('"key"'))
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 860 })
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    if (output) await page.screenshot({ path: join(output, `search-${width}.png`) })
  }

  await page.setViewportSize({ width: 1280, height: 860 })
  await page.goto(`${laptop.origin}/s/${laptop.sessionId}`)
  const search = page.locator('[data-thread-search-input]')
  const find = async (query: string) => {
    if (!await search.isVisible()) await page.locator('[data-thread-search-toggle], [data-nav-search]').filter({ visible: true }).first().click()
    await search.fill(query)
  }
  await find('tide')
  const elsewhere = page.getByRole('group', { name: 'On Studio' }).getByRole('option')
  await elsewhere.waitFor()
  await page.getByRole('option').filter({ hasText: 'laptop' }).waitFor()
  assert.equal(await elsewhere.count(), 1)
  if (output) await page.screenshot({ path: join(output, 'results.png') })
  // Enter opens the other host in its own tab, where it asks for its own sign-in.
  await search.press('ArrowUp')
  assert.equal(await elsewhere.getAttribute('aria-selected'), 'true')
  const opening = page.context().waitForEvent('page')
  await search.press('Enter')
  const other = await opening
  await other.getByText('This browser is not signed in to this host.', { exact: false }).waitFor()
  assert.equal(page.url(), `${laptop.origin}/s/${laptop.sessionId}`)
  const address = await other.evaluate(() => location.href)
  await other.close()
  // A browser that is signed in lands on the message.
  const signedIn = await open(address, studio.host.access!.localToken)
  await signedIn.waitForURL(new RegExp(`/s/${studio.sessionId}(?:#turn-\\d+)?$`, 'u'))

  await studioPage.reload()
  await studioPage.getByText('Last searched', { exact: false }).waitFor()
  await studioPage.getByRole('button', { name: /^Revoke search for /u }).click()
  if (output) await studioPage.screenshot({ path: join(output, 'revoke.png') })
  await studioPage.getByRole('button', { name: 'Revoke search', exact: true }).click()
  await studioPage.getByText('can no longer search this host.', { exact: false }).waitFor()
  await find('gauge')
  await page.getByText('Studio no longer lets this host search.').waitFor()
  assert.equal(await elsewhere.count(), 0)
  await page.getByRole('option').filter({ hasText: 'laptop' }).waitFor()
  assert.deepEqual(errors, [])
  console.log('host search: allowed, searched, opened, and revoked')
}
finally {
  await browser.close()
  await laptop.host.stop()
  await studio.host.stop()
  rmSync(root, { recursive: true, force: true })
}
