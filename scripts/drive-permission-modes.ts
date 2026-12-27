import type { PermissionMode } from '../packages/contract/src/index'
import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { chromium, webkit } from 'playwright-core'
import { launchBrowser } from './support/browser'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'
import { renderHarnessView, viewProps } from '../packages/server/src/views'

const fixture = mkdtempSync(join(tmpdir(), 'harness-permission-modes-'))
const databasePath = join(fixture, 'fixture.sqlite')
const projectPath = join(fixture, 'Field notes and restoration benchmarks')
mkdirSync(projectPath)
{
  using db = new Database(databasePath)
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
}
const seen: Array<PermissionMode | undefined> = []
const host = await serve({
  port: 0,
  databasePath,
  permissionCeiling: 'auto',
  resolveDriver: kind => ({
    kind,
    async probe() { return { status: 'ready' } },
    async create(config) {
      seen.push(config.permissionMode)
      return {
        async *startTurn() {
          if (config.permissionMode === 'auto') {
            yield { type: 'permission-fallback' as const, fallback: { requested: 'auto' as const, effective: 'approval-required' as const, reason: 'settings' as const } }
          }
          yield { type: 'turn-complete' as const, finalResponse: 'Checked the fixture.', tokensIn: 1, tokensOut: 1, costMicros: 0 }
        },
        async respondApproval() {},
        async interrupt() {},
        async stop() {},
      }
    },
  }),
})
const at = 1770000000000
const workspaceId = derivedId('permission-project')
const previousId = derivedId('permission-existing-thread')
const browserEngine = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const appearance = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
const output = process.env.HARNESS_SCREENSHOT_DIR
if (output) mkdirSync(output, { recursive: true })

const browser = await launchBrowser(browserEngine)
try {
  await host.engine.dispatch({ id: 'permission-project', at, command: { type: 'workspace.register', path: projectPath, trusted: true } })
  await host.engine.dispatch({ id: 'permission-existing-thread', at, command: { type: 'session.create', workspaceId, driverKind: 'claude' } })
  const base = `http://127.0.0.1:${host.server.port}`
  // Prime the template compiler outside the HTTP request so busy CI runners
  // test the controls independently of the cold-render budget.
  assert.ok(await renderHarnessView(viewProps(host.engine.current, {
    workspaceId, serverUrl: base.replace('http:', 'ws:') + '/ws', canChangePermissions: true,
  })))
  const project = `/?workspace=${workspaceId}`
  const context = await browser.newContext({ colorScheme: appearance, reducedMotion: 'reduce', locale: 'en-US', timezoneId: 'UTC' })
  const page = await context.newPage()
  const observer = await context.newPage()
  const errors: string[] = []
  for (const tab of [page, observer]) {
    tab.on('pageerror', error => errors.push(error.message))
    tab.on('console', (message) => {
      if (message.type() === 'error' && message.text().includes('hydration invariant failed')) errors.push(message.text())
    })
    tab.on('dialog', async dialog => {
      errors.push(dialog.message())
      await dialog.dismiss()
    })
    await tab.clock.setFixedTime(at)
    tab.setDefaultTimeout(30_000)
  }
  const shown = () => page.locator('[data-permission-dialog]')
  const prompt = () => page.getByRole('textbox', { name: 'Message', exact: true })
  const trigger = () => page.locator('[data-permission-trigger]')
  const goto = async (path: string) => {
    await page.goto(base + path, { waitUntil: 'domcontentloaded', timeout: 65_000 })
    await page.waitForFunction(() => document.documentElement.dataset.harnessKeyboard === 'ready')
  }
  const checkMode = async (mode: string) => page.locator(`[data-permission-trigger][aria-label="Permissions: ${mode}"]`).waitFor()
  const capture = async (name: string) => {
    if (output) await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled' })
  }
  await page.setViewportSize({ width: 1440, height: 900 })
  async function waitForHost(predicate: () => boolean) {
    for (let attempt = 0; attempt < 300; attempt++) {
      if (predicate()) return
      await Bun.sleep(50)
    }
    assert.ok(predicate(), 'Host did not persist the expected setting.')
  }

  const back = encodeURIComponent(project)
  await goto(`/settings/threads?from=${back}`)
  console.log('Checking host and project defaults')
  const defaults = page.getByRole('combobox', { name: 'Permissions', exact: true })
  await defaults.selectOption('auto')
  await waitForHost(() => host.engine.current.settings.defaultPermissionMode === 'auto')
  await capture('host-default')
  await goto(`/settings/projects?from=${back}`)
  await page.getByRole('combobox', { name: 'Permissions for new threads' }).selectOption('auto-accept-edits')
  await waitForHost(() => host.engine.current.workspaces.get(workspaceId)?.settings?.defaultPermissionMode === 'auto-accept-edits')
  await capture('project-default')
  await goto(project)
  await checkMode('Auto-accept edits')
  console.log('Checking mode layouts and focus')
  for (const [width, height] of [[1440, 900], [1280, 800], [1024, 768], [820, 1180], [390, 844], [360, 800]]) {
    await page.setViewportSize({ width, height })
    await trigger().click()
    await shown().waitFor()
    assert.equal(await page.locator('[data-permission-option="full-access"]').isDisabled(), true)
    assert.equal(await page.locator('[data-permission-option="auto"]').isEnabled(), true)
    assert.equal(await page.getByText('Restricted by the Harness host', { exact: true }).isVisible(), true)
    const viewport = await page.evaluate(() => ({ visible: innerWidth, content: document.documentElement.scrollWidth }))
    assert.ok(viewport.content <= viewport.visible)
    const before = await shown().boundingBox()
    assert.ok(before && before.x >= 0 && before.x + before.width <= width + 1)
    await capture(`permissions-${width}x${height}`)
    await page.keyboard.press('Escape')
    await shown().waitFor({ state: 'hidden' })
    assert.equal(await trigger().evaluate(element => element === document.activeElement), true)
  }
  await trigger().click()
  await page.locator('[data-permission-option="auto"]').click()
  await checkMode('Auto')
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 65_000 })
  await checkMode('Auto')
  await trigger().click()
  await page.getByRole('button', { name: 'Use the default for this draft', exact: true }).click()
  await checkMode('Auto-accept edits')
  await trigger().click()
  await page.locator('[data-permission-option="auto"]').click()
  await checkMode('Auto')
  await prompt().fill('Check the fixture permissions')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await waitForHost(() => host.engine.current.sessions.size === 2)
  const created = [...host.engine.current.sessions.values()].find(session => session.id !== previousId)
  assert.equal(created?.permissionMode, 'auto')
  await page.waitForURL(url => /^\/s\/\d+$/.test(url.pathname), { waitUntil: 'domcontentloaded', timeout: 65_000 })
  const thread = new URL(page.url()).pathname
  const threadId = Number(thread.split('/').at(-1))
  await page.getByText('Checked the fixture.').waitFor()
  assert.equal(host.engine.current.sessions.get(threadId)?.permissionMode, 'auto')
  assert.equal(host.engine.current.sessions.get(previousId)?.permissionMode, undefined)
  assert.deepEqual(seen, ['auto'])
  const fallbackNotice = page.locator('[data-permission-fallback]')
  await fallbackNotice.waitFor()
  assert.match(await fallbackNotice.innerText(), /Claude Code applied Supervised/u)
  await capture('provider-permission-fallback')
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 65_000 })
  await fallbackNotice.waitFor()
  console.log('Checking thread persistence and synchronization')
  await observer.goto(base + thread, { waitUntil: 'domcontentloaded', timeout: 65_000 })
  await observer.locator('[data-permission-trigger][aria-label="Permissions: Auto"]').waitFor()
  await observer.locator('[data-permission-fallback]').waitFor()
  await trigger().click()
  await page.locator('[data-permission-option="approval-required"]').click()
  await checkMode('Supervised')
  await observer.locator('[data-permission-trigger][aria-label="Permissions: Supervised"]').waitFor()
  await fallbackNotice.waitFor({ state: 'hidden' })
  await observer.locator('[data-permission-fallback]').waitFor({ state: 'hidden' })
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 65_000 })
  await checkMode('Supervised')
  await prompt().focus()
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Shift+A' : 'Control+Shift+A')
  await shown().waitFor()
  await page.keyboard.press('Escape')
  await shown().waitFor({ state: 'hidden' })
  await page.locator('[data-model-picker-trigger]').click()
  await page.locator('[data-model-permissions]').click()
  await shown().waitFor()
  assert.deepEqual(errors, [])
  console.log(`${browserEngine.name()} ${appearance}: six layouts, defaults, draft and thread persistence, capability ceiling, multi-client updates and keyboard access`)
}
catch (error) {
  console.error(error)
  process.exitCode = 1
}
finally {
  await browser.close()
  host.stop()
  rmSync(fixture, { recursive: true, force: true })
}
