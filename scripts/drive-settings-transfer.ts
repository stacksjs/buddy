/** Storage and settings files in Settings, Maintenance: free space, export, and import on another host. */
import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { chromium, webkit } from 'playwright-core'
import { serve } from '../packages/server/src/server'
import { launchBrowser } from './support/browser'

const dir = mkdtempSync(join(tmpdir(), 'harness-settings-transfer-'))
async function openHost(name: string) {
  const databasePath = join(dir, `${name}.sqlite`)
  {
    using db = new Database(databasePath)
    db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
    db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
    db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
    db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
    // Space a deleted row leaves behind, for the button to give back.
    db.exec('CREATE TABLE leftovers (body BLOB)')
    db.query('INSERT INTO leftovers VALUES (zeroblob(3000000))').run()
    db.exec('DELETE FROM leftovers')
  }
  const host = await serve({ port: 0, databasePath, scratchDirectory: join(dir, `${name}-scratch`) })
  const project = join(dir, name)
  mkdirSync(project)
  await host.engine.dispatch({ at: Date.now(), id: crypto.randomUUID(), command: { type: 'profile.create', name: 'Main' } })
  const profileId = [...host.engine.current.profiles.keys()][0]!
  await host.engine.dispatch({ at: Date.now(), id: crypto.randomUUID(), command: { type: 'workspace.register', profileId, path: project, trusted: true } })
  return host
}

const first = await openHost('first')
const second = await openHost('second')
const colorScheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
try {
  for (const engine of process.env.HARNESS_BROWSER_ENGINE === 'webkit' ? [webkit] : [chromium]) {
    const browser = await launchBrowser(engine)
    try {
      const open = async (host: typeof first) => {
        const page = await (await browser.newContext({ colorScheme, viewport: { width: 1200, height: 900 } })).newPage()
        page.setDefaultTimeout(10_000)
        page.on('pageerror', error => console.error(`page: ${error.message}`))
        await page.goto(`${host.server.url}settings/maintenance`)
        await page.waitForLoadState('load')
        await page.getByText(/^Harness uses .+ on this host/u).waitFor().catch(async (error) => {
          throw new Error(`Storage was not read: ${await page.locator('[data-settings-storage]').innerText()}`, { cause: error })
        })
        return page
      }
      const page = await open(first)
      await page.getByRole('button', { name: 'Free up space' }).click()
      await page.getByText(/^Freed [23]\.\d MB\. Harness uses/u).waitFor()

      await page.evaluate(() => {
        localStorage.setItem('harness.diffLayout', '"split"')
        localStorage.setItem('harness.prompt-stash.v1', '"private draft"')
      })
      await page.getByRole('checkbox', { name: 'Check provider versions' }).uncheck()
      while (first.engine.current.settings.enableProviderUpdateChecks) await Bun.sleep(20)
      const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: 'Export' }).click()])
      assert.equal(download.suggestedFilename(), 'harness-settings.json')
      const file = join(dir, 'harness-settings.json')
      await download.saveAs(file)
      assert(!readFileSync(file, 'utf8').includes('private draft'), 'an export never holds a draft')
      if (process.env.HARNESS_SCREENSHOT_DIR) {
        mkdirSync(process.env.HARNESS_SCREENSHOT_DIR, { recursive: true })
        await page.locator('[data-settings-transfer]').scrollIntoViewIfNeeded()
        await page.screenshot({ path: join(process.env.HARNESS_SCREENSHOT_DIR, 'settings-transfer.png') })
      }

      const other = await open(second)
      const input = other.getByLabel('Settings file to import')
      const wrong = join(dir, 'wrong.json')
      writeFileSync(wrong, '{"theme":"dark"}')
      await input.setInputFiles(wrong)
      await other.getByText('This is not a Harness settings file.').waitFor()
      assert.equal(second.engine.current.settings.enableProviderUpdateChecks, true)
      await Promise.all([other.waitForEvent('load'), input.setInputFiles(file)])
      assert.equal(second.engine.current.settings.enableProviderUpdateChecks, false)
      assert.equal(await other.evaluate(() => localStorage.getItem('harness.diffLayout')), '"split"')
      assert.equal(await other.getByRole('checkbox', { name: 'Check provider versions' }).isChecked(), false)
      console.log(`SETTINGS TRANSFER PASS ${engine.name()} ${colorScheme}`)
    }
    finally { await browser.close() }
  }
}
finally {
  await Promise.all([first.stop(), second.stop()])
  rmSync(dir, { recursive: true, force: true })
}
