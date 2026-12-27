/** Update the installed app from Settings, with a stand-in for the updater itself. */
import type { AppUpdater, AppUpdateStatus } from '../packages/server/src/app-update'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, webkit } from 'playwright-core'
import { serve } from '../packages/server/src/server'
import { prepareDatabase } from '../packages/server/test/fixtures/host'
import { launchBrowser } from './support/browser'

const directory = mkdtempSync(join(tmpdir(), 'harness-app-update-'))
const databasePath = join(directory, 'host.sqlite')
prepareDatabase(databasePath)
const output = process.env.HARNESS_SCREENSHOT_DIR
if (output) mkdirSync(output, { recursive: true })

let status: AppUpdateStatus = { currentVersion: '1.0.0', state: 'idle', selfUpdating: true }
let relaunched = 0
let offline = true
const appUpdater: AppUpdater = {
  getStatus: async () => status,
  check: async () => {
    // The real one keeps a failure in its status too.
    if (offline) {
      status = { ...status, state: 'error', error: 'GitHub could not be reached.' }
      throw new Error(status.error)
    }
    return status = { ...status, state: 'available', version: '1.1.0' }
  },
  downloadAndInstall: async () => {
    status = { ...status, state: 'downloading', progress: 0.4 }
    return await new Promise(() => {})
  },
  relaunch: async () => { relaunched++; return status },
}

const engine = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const colorScheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
const host = await serve({ port: 0, databasePath, appUpdater })
const browser = await launchBrowser(engine)
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, colorScheme, reducedMotion: 'reduce' })
  page.setDefaultTimeout(20_000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(`http://127.0.0.1:${host.server.port}/settings/about`)
  const row = page.locator('[data-app-update]')
  const says = (sentence: string) => row.getByText(sentence, { exact: true }).waitFor()
  const press = (name: string) => row.getByRole('button', { name, exact: true }).click()
  await row.getByText('Harness 1.0.0', { exact: true }).waitFor()

  await press('Check for updates')
  await says('GitHub could not be reached.')
  offline = false
  await press('Check for updates')
  await says('Version 1.1.0 is available.')
  if (output) await page.screenshot({ path: join(output, 'app-update-available.png'), animations: 'disabled' })

  await row.getByRole('button').click()
  await says('Downloading 40%…')
  assert.equal(await row.getByRole('button').isDisabled(), true)
  // The page keeps asking until the download ends.
  status = { ...status, progress: 0.9 }
  await says('Downloading 90%…')
  if (output) await page.screenshot({ path: join(output, 'app-update-downloading.png'), animations: 'disabled' })
  status = { currentVersion: '1.0.0', state: 'installed', version: '1.1.0', selfUpdating: true }
  await page.waitForFunction(() => document.querySelector<HTMLButtonElement>('[data-app-update] button')?.disabled === false)
  await row.getByRole('button').click()
  await says('Restarting Harness…')
  assert.equal(relaunched, 1)
  assert.deepEqual(errors, [])
  console.log(`APP UPDATE DRIVE: PASS (${engine.name()}, ${colorScheme})`)
}
finally {
  await browser.close()
  host.stop()
  rmSync(directory, { recursive: true, force: true })
}
process.exit(0)
