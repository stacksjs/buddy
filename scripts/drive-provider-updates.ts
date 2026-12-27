import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { chromium, webkit } from 'playwright-core'
import { launchBrowser } from './support/browser'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'

const dir = mkdtempSync(join(tmpdir(), 'harness-provider-updates-'))
const databasePath = join(dir, 'fixture.sqlite')
const projectPath = join(dir, 'Provider versions fixture')
mkdirSync(projectPath)
{
  using db = new Database(databasePath)
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
}
const lookups: string[] = []
const host = await serve({
  port: 0, databasePath,
  resolveDriver: kind => kind === 'codex' ? {
    kind, async probe() { return { status: 'ready', version: 'codex-cli 1.2.3' } },
    async create() { throw new Error('Version discovery must never create an agent') },
  } : null,
  async fetchProviderRelease(url) {
    lookups.push(url)
    return Response.json({ name: '@openai/codex', version: '1.2.4' })
  },
})
const output = process.env.HARNESS_SCREENSHOT_DIR
if (output) mkdirSync(output, { recursive: true })
const name = process.env.HARNESS_BROWSER === 'webkit' ? 'webkit' : 'chromium'
const engine = name === 'webkit' ? webkit : chromium
const scheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
let browser: Awaited<ReturnType<typeof engine.launch>> | undefined
const base = `http://127.0.0.1:${host.server.port}`
const workspaceId = derivedId('version-project')
const sessionId = derivedId('version-session')
const at = 1770000000000
const maintenance = base + '/settings/maintenance?from=/s/' + sessionId
const providers = base + '/settings/providers?from=/s/' + sessionId
try {
  browser = await launchBrowser(engine, { timeout: 30_000 })
  await host.engine.dispatch({ id: 'version-project', at, command: { type: 'workspace.register', path: projectPath, trusted: true } })
  await host.engine.dispatch({ id: 'version-session', at, command: { type: 'session.create', workspaceId, driverKind: 'codex' } })
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: scheme, reducedMotion: 'reduce' })
  await page.clock.setFixedTime(at)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  const ready = () => page.waitForFunction(() => document.documentElement.dataset.harnessKeyboard === 'ready')
  const preference = page.getByRole('checkbox', { name: 'Check provider versions', exact: true })
  const releases = page.getByRole('region', { name: 'Provider updates', exact: true })
  const widths = [[1440, 900], [1280, 800], [1024, 768], [820, 1180], [390, 844], [360, 800]]
  await page.goto(maintenance, { waitUntil: 'domcontentloaded' })
  await ready()
  assert.equal(await preference.isChecked(), true)
  assert.deepEqual(lookups, [])
  for (const [width, height] of widths) {
    await page.setViewportSize({ width, height })
    await preference.scrollIntoViewIfNeeded()
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth), true)
    if (output) await page.screenshot({ path: join(output, `${name}-maintenance-${width}x${height}.png`), animations: 'disabled' })
  }
  async function setPreference(button: () => Promise<void>, value: boolean) {
    await button()
    const end = Date.now() + 8000
    while (host.engine.current.settings.enableProviderUpdateChecks !== value && Date.now() < end) await Bun.sleep(30)
    assert.equal(host.engine.current.settings.enableProviderUpdateChecks, value)
  }
  await setPreference(() => preference.uncheck(), false)
  await page.reload({ waitUntil: 'domcontentloaded' })
  await ready()
  assert.equal(await preference.isChecked(), false)
  await page.goto(providers, { waitUntil: 'domcontentloaded' })
  await page.locator('[data-agent-row="codex"]').getByText('ready · codex-cli 1.2.3').waitFor()
  assert.equal(await releases.isVisible(), false)
  assert.deepEqual(lookups, [])
  await page.goto(maintenance, { waitUntil: 'domcontentloaded' })
  await ready()
  await setPreference(() => page.getByRole('button', { name: 'Reset provider update checks' }).click(), true)
  await page.goto(providers, { waitUntil: 'domcontentloaded' })
  await releases.getByText('1.2.3 → 1.2.4', { exact: true }).waitFor()
  assert.deepEqual(lookups, ['https://registry.npmjs.org/@openai/codex/latest'])
  for (const [width, height] of widths) {
    await page.setViewportSize({ width, height })
    await releases.scrollIntoViewIfNeeded()
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth), true)
    if (output) await page.screenshot({ path: join(output, `${name}-updates-${width}x${height}.png`), animations: 'disabled' })
  }
  await page.reload({ waitUntil: 'domcontentloaded' })
  await releases.getByText('1.2.3 → 1.2.4', { exact: true }).waitFor()
  assert.equal(lookups.length, 1)
  assert.deepEqual(errors, [])
  console.log(name + ' passed preference persistence, version discovery, six viewport sizes, and cached reload')
}
finally {
  await browser?.close()
  host.stop()
  rmSync(dir, { recursive: true, force: true })
}
