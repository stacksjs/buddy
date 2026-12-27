import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { chromium, webkit } from 'playwright-core'
import { launchBrowser } from './support/browser'
import { environmentDescriptorPath } from '@harness/contract'
import { environmentProbePath } from '../packages/server/src/direct-environment'
import { serve } from '../packages/server/src/server'

const output = process.env.HARNESS_SCREENSHOT_DIR
if (output) mkdirSync(output, { recursive: true })
const engine = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const colorScheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
const directory = mkdtempSync(join(tmpdir(), 'harness-environments-'))

function fixtures(name: string): string {
  const path = join(directory, name + '.sqlite')
  using db = new Database(path)
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT NOT NULL)')
  return path
}

const local = await serve({ port: 0, databasePath: fixtures('local') })
const remote = await serve({ port: 0, remote: true, databasePath: fixtures('remote'), localTokenPath: join(directory, 'token') })
const origin = 'http://127.0.0.1:' + local.server.port
const target = 'http://127.0.0.1:' + remote.server.port
const alternate = 'http://localhost:' + remote.server.port
// Give one address its own listener so it can go offline while the
// environment itself and its other addresses stay available.
const edge = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => remote.server.fetch(request) })
const stoppable = 'http://localhost:' + edge.port
const settings = origin + '/settings/environments'
const browser = await launchBrowser(engine)
try {
  const warmup = await local.server.fetch(new Request(settings))
  assert.ok(warmup.ok)
  await warmup.arrayBuffer()
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme, reducedMotion: 'reduce' })
  page.setDefaultTimeout(60_000)
  const newLink = async (address: string) => {
    const response = await fetch(target + '/pair/new', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + remote.access!.localToken, 'content-type': 'application/json' },
      body: JSON.stringify({ address }),
    })
    assert.equal(response.status, 200)
    return (await response.json()).link as string
  }
  await page.goto(settings + '#environmentState=' + crypto.randomUUID() + '&environment=' + crypto.randomUUID())
  await page.getByRole('alert').filter({ hasText: 'no matching request' }).waitFor()
  assert.equal(await page.locator('[data-saved-environment]').count(), 0)
  // One name, shown to every page of this host as soon as it is saved.
  const machine = await page.locator('[data-host-name]').innerText()
  const other = await browser.newPage({ colorScheme })
  await other.goto(settings)
  await other.locator('[data-host-name]').filter({ hasText: machine }).waitFor()
  await page.getByRole('textbox', { name: 'Host name' }).fill('Big Box')
  await page.getByRole('button', { name: 'Rename', exact: true }).click()
  for (const view of [page, other]) await view.locator('[data-host-name]').filter({ hasText: /^Big Box$/u }).waitFor()
  assert.equal((await (await page.request.get(origin + environmentDescriptorPath)).json()).label, 'Big Box')
  if (output) await page.screenshot({ path: join(output, 'host-name.png') })
  await other.reload()
  await other.locator('[data-host-name]').filter({ hasText: /^Big Box$/u }).waitFor()
  await page.getByRole('textbox', { name: 'Host name' }).fill('')
  await page.getByRole('button', { name: 'Rename', exact: true }).click()
  await other.locator('[data-host-name]').filter({ hasText: machine }).waitFor()
  await other.close()
  const input = page.getByRole('textbox', { name: 'Pairing link' })
  const review = page.getByRole('button', { name: 'Review pairing link' })
  await input.fill('https://example.invalid/pair#code=wrong')
  await review.click()
  await page.getByRole('alert').filter({ hasText: 'complete Harness pairing link' }).waitFor()
  for (const address of [target, alternate]) {
    const invitation = await newLink(address)
    await input.fill(invitation).catch(() => { throw new Error('Could not enter the fixture invitation.') })
    await review.click({ noWaitAfter: true })
    await page.getByText('After confirmation, return to ' + new URL(origin).host + ' to save this environment.').waitFor()
    assert.equal((await page.request.get(address + environmentDescriptorPath)).status(), 401)
    if (output && address === target)
      await page.screenshot({ path: join(output, 'consent.png'), mask: [page.getByLabel('Pairing code')], maskColor: '#72777f' })
    await page.getByRole('button', { name: 'Pair this device', exact: true }).click({ noWaitAfter: true })
    await page.waitForURL(settings)
    await page.getByRole('link', { name: address, exact: true }).waitFor()
    assert.equal((await page.request.get(address + environmentDescriptorPath)).status(), 200)
    assert.equal(await page.locator('[data-saved-environment]').count(), 1)
    const stored = await page.evaluate(() => JSON.stringify({ localStorage, sessionStorage }))
    assert.ok(!stored.includes(new URLSearchParams(new URL(invitation).hash.slice(1)).get('code')!), 'Pairing code stays out of the directory')
  }
  await page.getByRole('button', { name: 'Move route up ' + alternate, exact: true }).click()
  await page.getByRole('status').filter({ hasText: 'Route priority updated.' }).waitFor()
  await page.reload()
  const rows = page.locator('[data-saved-route]')
  await rows.first().getByRole('link', { name: alternate, exact: true }).waitFor()
  await rows.nth(1).getByRole('link', { name: target, exact: true }).waitFor()
  const preferred = page.getByRole('link', { name: /Open environment / })
  assert.equal(new URL((await preferred.getAttribute('href'))!).origin, alternate)
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    if (output) await page.screenshot({ path: join(output, 'priority-' + viewport.width + 'x' + viewport.height + '.png') })
  }

  await page.goto(alternate + '/environment/open?environment=' + crypto.randomUUID())
  await page.getByText('This address now points to a different Harness environment.').waitFor()
  assert.equal(await page.locator('[data-harness-shell]').count(), 0)
  if (output) await page.screenshot({ path: join(output, 'different-environment.png') })
  await page.getByRole('button', { name: 'Go back' }).click()
  await preferred.waitFor()
  await preferred.click()
  await page.waitForURL(alternate + '/')
  await page.locator('[data-harness-shell]').waitFor()

  await page.goto(settings)
  await page.context().clearCookies({ name: 'harness_token', domain: 'localhost' })
  assert.equal((await page.request.get(alternate + environmentDescriptorPath)).status(), 401)
  await preferred.click()
  await page.getByText('This route no longer accepts your sign-in.', { exact: false }).waitFor()
  const retry = page.getByRole('link', { name: 'Try other routes', exact: true })
  await retry.waitFor()
  assert.equal(new URL(page.url()).origin, alternate)
  assert.equal(new URL(page.url()).hash, '')
  assert.equal(await page.locator('[data-harness-shell]').count(), 0)
  if (output) await page.screenshot({ path: join(output, 'sign-in-refused.png') })
  await retry.click()
  await page.waitForURL(target + '/')
  await page.locator('[data-harness-shell]').waitFor()

  await page.goto(settings)
  await input.fill(await newLink(alternate)).catch(() => { throw new Error('Could not enter the replacement invitation.') })
  await review.click({ noWaitAfter: true })
  await page.getByText('After confirmation, return to ' + new URL(origin).host + ' to save this environment.').waitFor()
  await page.getByRole('button', { name: 'Pair this device', exact: true }).click({ noWaitAfter: true })
  await page.waitForURL(settings)
  await page.getByRole('link', { name: alternate, exact: true }).waitFor()
  assert.equal((await page.request.get(alternate + environmentDescriptorPath)).status(), 200)
  await page.getByRole('button', { name: 'Remove route ' + target, exact: true }).click()
  await page.getByRole('status').filter({ hasText: 'Route removed' }).waitFor()
  assert.equal(await page.getByRole('link', { name: target, exact: true }).count(), 0)
  assert.equal((await page.request.get(target + environmentDescriptorPath)).status(), 200)
  await page.getByRole('link', { name: alternate, exact: true }).click()
  await page.waitForURL(alternate + '/')
  await page.locator('[data-harness-shell]').waitFor()
  await page.goto(settings)
  await input.fill(await newLink(stoppable)).catch(() => { throw new Error('Could not enter the stoppable route invitation.') })
  await review.click({ noWaitAfter: true })
  await page.getByText('After confirmation, return to ' + new URL(origin).host + ' to save this environment.').waitFor()
  await page.getByRole('button', { name: /^(Pair|Renew) this device$/ }).click({ noWaitAfter: true })
  await page.waitForURL(settings)
  await page.getByRole('link', { name: stoppable, exact: true }).waitFor()
  await page.getByRole('button', { name: 'Move route up ' + stoppable, exact: true }).click()
  await rows.first().getByRole('link', { name: stoppable, exact: true }).waitFor()
  assert.equal(await (await fetch(stoppable + environmentProbePath)).status, 204)
  edge.stop(true)
  await preferred.click()
  await page.waitForURL(alternate + '/')
  await page.locator('[data-harness-shell]').waitFor()
  assert.equal((await page.request.get(alternate + environmentDescriptorPath)).status(), 200)

  await page.goto(settings)
  remote.stop()
  await preferred.click()
  await page.getByRole('alert').filter({ hasText: 'No saved route answered.' }).waitFor()
  assert.equal(page.url(), settings)
  assert.equal(await page.getByRole('link', { name: stoppable, exact: true }).count(), 1)
  assert.equal(await page.getByRole('link', { name: alternate, exact: true }).count(), 1)
  if (output) await page.screenshot({ path: join(output, 'routes-unavailable.png') })
  console.log('PASS', engine.name(), colorScheme, 'enrollment, route grouping and priority, identity validation, refused sign-in recovery, removal, navigation and failover')
}
finally {
  await browser.close()
  edge.stop(true)
  local.stop()
  remote.stop()
  rmSync(directory, { recursive: true, force: true })
}
