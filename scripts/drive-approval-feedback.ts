import type { ProviderEvent } from '../packages/drivers/src/types'
import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { release, tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { chromium, webkit } from 'playwright-core'
import { launchBrowser } from './support/browser'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'

const dir = mkdtempSync(join(tmpdir(), 'harness-approval-feedback-'))
const workspace = join(dir, 'Review fixture')
mkdirSync(workspace)
const databasePath = join(dir, 'fixture.sqlite')
{
  using db = new Database(databasePath)
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
}
const gate = Promise.withResolvers<void>()
const calls: Array<[string, boolean, string | undefined]> = []
const host = await serve({
  port: 0,
  databasePath,
  resolveDriver: () => ({
    kind: 'claude',
    async probe() { return { status: 'ready' } },
    async create() {
      return {
        async *startTurn(): AsyncIterable<ProviderEvent> {
          yield { type: 'approval-request', requestId: 'first', toolName: 'Read draft notes', args: { file_path: 'draft-notes.txt' }, supportsFeedback: true }
          yield { type: 'approval-request', requestId: 'second', toolName: 'Read public notes', args: { file_path: 'public-notes.txt' } }
          await gate.promise
          yield { type: 'assistant-delta', text: 'I can work with the public notes.' }
          yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
        },
        async respondApproval(requestId, allow, reason) {
          calls.push([requestId, allow, reason])
          if (requestId === 'second') gate.resolve()
        },
        async interrupt() { gate.resolve() },
        async stop() { gate.resolve() },
      }
    },
  }),
})
const engine = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const colorScheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
const destination = process.env.HARNESS_SCREENSHOT_DIR
if (destination) mkdirSync(destination, { recursive: true })
const viewports = [[1440, 900], [1280, 800], [1024, 768], [820, 1180], [390, 844], [360, 800]] as const
let browser: Awaited<ReturnType<typeof engine.launch>> | undefined
try {
  browser = await launchBrowser(engine)
  const at = 1770000000000
  const workspaceId = derivedId('feedback-workspace')
  const sessionId = derivedId('feedback-session')
  await host.engine.dispatch({ id: 'feedback-workspace', at, command: { type: 'workspace.register', path: workspace, trusted: true } })
  await host.engine.dispatch({ id: 'feedback-session', at, command: { type: 'session.create', workspaceId, driverKind: 'claude' } })
  const base = 'http://127.0.0.1:' + host.server.port
  const url = base + '/s/' + sessionId
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 }, hasTouch: true,
    colorScheme, reducedMotion: 'reduce', locale: 'en-US', timezoneId: 'UTC',
  })
  const page = await context.newPage()
  page.setDefaultTimeout(30000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.clock.setFixedTime(at)
  await page.goto(url)
  const prompt = page.getByRole('textbox', { name: 'Message', exact: true })
  await page.waitForFunction(() => document.querySelector('textarea[aria-label="Message"]')?.hasAttribute('aria-keyshortcuts'))
  await prompt.fill('Review the sample notes.')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  const first = page.locator('[data-approval]').filter({ hasText: 'draft-notes.txt' })
  const second = page.locator('[data-approval]').filter({ hasText: 'public-notes.txt' })
  await first.waitFor()
  await second.waitFor()
  await page.reload()
  await page.getByPlaceholder('Reply to decline this request').waitFor()
  await prompt.fill('Use only the public notes.')
  const feedback = page.getByRole('button', { name: 'Send feedback', exact: true })
  await feedback.waitFor()
  await page.locator('[data-approval-feedback-target]:visible').filter({ hasText: 'Read draft notes' }).waitFor()
  for (const [width, height] of viewports) {
    await page.setViewportSize({ width, height })
    const bounds = await feedback.boundingBox()
    assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width, 'Feedback action fits the viewport.')
    assert.ok(await page.locator('html').evaluate(root => root.scrollWidth <= root.clientWidth), 'The page fits horizontally.')
    const discard = await page.getByRole('button', { name: 'Discard draft', exact: true }).boundingBox()
    const stop = await page.getByRole('button', { name: 'Stop', exact: true }).boundingBox()
    assert.ok(discard && stop && discard.x + discard.width <= bounds.x && bounds.x + bounds.width <= stop.x,
      'Feedback, discard and stop occupy distinct positions.')
    assert.equal(await page.locator('[data-composer-provider-controls]').isVisible(), false)
    if (destination) await page.screenshot({ path: join(destination, `before-${width}x${height}.png`), animations: 'disabled' })
  }
  await page.setViewportSize({ width: 360, height: 800 })
  await feedback.tap()
  await page.locator('[data-approval-outcome]:visible').filter({ hasText: 'Read draft notes' }).getByText('Feedback sent', { exact: true }).waitFor()
  await second.getByRole('button', { name: 'Allow', exact: true }).waitFor()
  assert.deepEqual(calls, [['first', false, 'Use only the public notes.']])
  assert.equal(host.engine.current.sessions.get(sessionId)?.turns.length, 1)
  assert.equal(await prompt.inputValue(), '')
  if (destination) {
    for (const [width, height] of viewports) {
      await page.setViewportSize({ width, height })
      await page.screenshot({ path: join(destination, `after-${width}x${height}.png`), animations: 'disabled' })
    }
  }
  await second.getByRole('button', { name: 'Allow', exact: true }).click()
  await page.getByText('I can work with the public notes.', { exact: true }).waitFor()
  await page.reload()
  await page.locator('[data-approval-outcome]:visible').filter({ hasText: 'Read draft notes' }).getByText('Feedback sent', { exact: true }).waitFor()
  assert.deepEqual(calls, [['first', false, 'Use only the public notes.'], ['second', true, undefined]])
  assert.deepEqual(errors, [])
  if (destination) writeFileSync(join(destination, 'manifest.json'), JSON.stringify({
    fixture: 'Claude approval feedback', fixedClock: at, platform: process.platform, os: release(),
    browser: engine.name(), version: browser.version(), colorScheme, viewports,
  }, null, 2))
  console.log('APPROVAL FEEDBACK DRIVE: PASS', engine.name(), colorScheme)
}
finally {
  gate.resolve()
  await browser?.close()
  await host.stop()
  rmSync(dir, { recursive: true, force: true })
}
