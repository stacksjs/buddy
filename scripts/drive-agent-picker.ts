/** Checks that every agent reaches the composer picker and Settings with its real state, in a real browser. */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { chromium, webkit } from 'playwright-core'
import { MuseDriver } from '../packages/drivers/src/index'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-agent-picker-')))
const databasePath = join(root, 'fixture.sqlite')
const workspacePath = join(root, 'Picker project')
mkdirSync(workspacePath)
{
  using database = new Database(databasePath)
  database.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  database.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  database.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  database.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
}
const server = await serve({ port: 0, databasePath, resolveDriver: kind => ({
  kind,
  // Every executable here answers `--version`, so Muse reports its own reason.
  probe: async config => kind === 'muse'
    ? MuseDriver.probe({ ...config, binaryPath: process.execPath })
    : kind === 'antigravity' ? { status: 'unauthenticated', message: 'Run `agy login`.' } : { status: 'ready', version: '1.0.0' },
  create: async () => { throw new Error('This drive starts no turns.') },
}) })
const engine = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const output = process.env.HARNESS_SCREENSHOT_DIR
if (output) mkdirSync(output, { recursive: true })
// HARNESS_BROWSER_PATH runs an installed Chromium instead of Playwright's download.
const browser = await engine.launch({ executablePath: process.env.HARNESS_BROWSER_PATH })
try {
  await server.engine.dispatch({ id: 'picker-project', at: Date.now(), command: { type: 'workspace.register', path: workspacePath, trusted: true } })
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light', reducedMotion: 'reduce' })
  page.setDefaultTimeout(15_000)
  page.setDefaultNavigationTimeout(60_000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  const base = 'http://127.0.0.1:' + server.server.port
  await page.goto(`${base}/?project=${derivedId('picker-project')}`)

  const trigger = page.getByRole('button', { name: 'Choose agent and model' })
  await trigger.click()
  const account = (name: string) => page.locator('[data-draft-model-account]').filter({ hasText: name })
  await account('Muse Code').waitFor()
  assert.equal(await account('Antigravity').isDisabled(), true)
  assert.equal(await account('Muse Code').isDisabled(), true)
  const fx = page.locator('[data-draft-model-account]').filter({ hasText: /^\s*fx\b/u })
  assert.equal(await fx.isDisabled(), false)
  if (output) await page.screenshot({ path: join(output, 'agent-picker.png'), animations: 'disabled' })
  await fx.click()
  await page.locator('[data-draft-model-option]').first().click()
  await page.waitForFunction(() => /\bfx\b/u.test(document.querySelector('[aria-label="Choose agent and model"]')?.textContent ?? ''))

  await page.goto(`${base}/settings/providers`)
  const row = (kind: string) => page.locator(`[data-agent-row="${kind}"]`)
  await row('muse').getByText('cannot run Muse Code yet').waitFor()
  assert.equal(await row('muse').getByRole('button', { name: 'Log in' }).isVisible(), false)
  assert.equal(await row('antigravity').getByRole('button', { name: 'Log in' }).isVisible(), true)
  assert.match(await row('fx').locator('[data-agent-state]').innerText(), /ready/u)
  if (output) {
    await row('fx').scrollIntoViewIfNeeded()
    await page.screenshot({ path: join(output, 'agent-settings.png'), animations: 'disabled' })
  }
  assert.deepEqual(errors, [])
  console.log('Agent picker drive passed.')
}
finally {
  await browser.close()
  server.stop()
  rmSync(root, { recursive: true, force: true })
}
process.exit(0)
