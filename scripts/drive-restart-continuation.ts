import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { chromium, webkit } from 'playwright-core'
import { launchBrowser } from './support/browser'
import type { Browser, Locator } from 'playwright-core'
import type { Command } from '../packages/contract/src/index'
import type { Driver, StartTurnInput } from '../packages/drivers/src/index'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'

const dir = mkdtempSync(join(tmpdir(), 'harness-restart-continuation-'))
const databasePath = join(dir, 'fixture.sqlite')
const projectPath = join(dir, 'Recovery fixture')
mkdirSync(projectPath)
{
  using db = new Database(databasePath)
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
}
const requests: StartTurnInput[] = []
const driver: Driver = {
  kind: 'claude',
  async probe() { return { status: 'ready' } },
  async create() {
    return {
      async *startTurn(input) {
        requests.push(input)
        yield { type: 'session-bound', providerSessionId: 'fixture-native-thread' }
        yield { type: 'assistant-delta', text: 'I verified the previous operation before continuing.' }
        yield { type: 'turn-complete', tokensIn: 2, tokensOut: 3, costMicros: 0 }
      },
      async respondApproval() {},
      async interrupt() {},
      async stop() {},
    }
  },
}
const options = { port: 0, databasePath, resolveDriver: () => driver }
let host = await serve(options)
let browser: Browser | undefined
const output = process.env.HARNESS_SCREENSHOT_DIR
if (output) mkdirSync(output, { recursive: true })
const engine = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const browserName = engine.name()
const colorScheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
const workspaceId = derivedId('recovery-project')
const sessionId = derivedId('recovery-thread')
const at = 1770000000000
const dispatch = (id: string, command: Command) => host.engine.dispatchInternal({ id, at, command })
const preferenceValue = () => host.engine.current.settings.continueThreadsAfterRestart
const projectValue = () => host.engine.current.workspaces.get(workspaceId)?.settings?.continueThreadsAfterRestart

async function waitFor(check: () => boolean, message: string) {
  const deadline = Date.now() + 8000
  while (!check() && Date.now() < deadline) await Bun.sleep(20)
  assert.ok(check(), message)
}

try {
  await dispatch('recovery-project', { type: 'workspace.register', path: projectPath, trusted: true })
  await dispatch('recovery-thread', { type: 'session.create', workspaceId, driverKind: 'claude' })
  browser = await launchBrowser(engine, { timeout: 30_000 })
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme, reducedMotion: 'reduce' })
  page.setDefaultNavigationTimeout(60_000)
  await page.clock.setFixedTime(at)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))

  const base = () => 'http://127.0.0.1:' + host.server.port
  const home = () => base() + '/s/' + sessionId
  const settings = (section: string) => base() + '/settings/' + section + '?from=/s/' + sessionId
  const ready = () => page.waitForFunction(() => document.documentElement.dataset.harnessKeyboard === 'ready')
  const widths = [[1440, 900], [1280, 800], [1024, 768], [820, 1180], [390, 844], [360, 800]] as const
  async function capture(state: string, target: Locator) {
    for (const [width, height] of widths) {
      await page.setViewportSize({ width, height })
      await target.scrollIntoViewIfNeeded()
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth), true)
      if (output) await page.screenshot({ path: join(output, `${browserName}-restart-${state}-${width}x${height}.png`), animations: 'disabled' })
    }
  }

  const ordinaryId = derivedId('ordinary-thread')
  await dispatch('ordinary-thread', { type: 'session.create', workspaceId, driverKind: 'claude' })
  await page.goto(base() + '/s/' + ordinaryId, { waitUntil: 'domcontentloaded' })
  await page.locator('[data-composer][data-session-online="true"]').waitFor()
  await page.locator('[data-prompt]').fill('An ordinary prompt stays in one place.')
  await page.locator('[data-send]').click()
  const ordinaryTurn = page.locator('[data-turn]')
  await ordinaryTurn.getByText('An ordinary prompt stays in one place.', { exact: true }).waitFor()
  assert.equal(await ordinaryTurn.locator('[data-restart-continuation]').count(), 0)
  await waitFor(() => host.engine.current.sessions.get(ordinaryId)?.turns.at(-1)?.status === 'complete', 'ordinary turn completed')
  requests.length = 0

  const preference = page.getByRole('checkbox', { name: 'Continue threads after restarts', exact: true })
  const projectPreference = page.getByLabel('Continue threads after restarts', { exact: true }).and(page.locator('select'))
  await page.goto(settings('maintenance'), { waitUntil: 'domcontentloaded' })
  await ready()
  assert.equal(await preference.isChecked(), true)
  await capture('host', preference)
  await preference.uncheck()
  await waitFor(() => !preferenceValue(), 'host preference persisted')
  await page.reload({ waitUntil: 'domcontentloaded' })
  await ready()
  assert.equal(await preference.isChecked(), false)
  await page.getByRole('button', { name: 'Reset restart continuation' }).click()
  await waitFor(preferenceValue, 'host preference reset')
  assert.equal(await preference.evaluate(element => element === document.activeElement), true)

  await page.goto(settings('projects'), { waitUntil: 'domcontentloaded' })
  await ready()
  assert.equal(await projectPreference.inputValue(), '')
  await projectPreference.selectOption('false')
  await waitFor(() => projectValue() === false, 'project opt-out persisted')
  await page.reload({ waitUntil: 'domcontentloaded' })
  await ready()
  assert.equal(await projectPreference.inputValue(), 'false')
  await capture('project', projectPreference)
  await projectPreference.selectOption('')
  await waitFor(() => projectValue() === undefined, 'project inherited host preference again')

  await dispatch('original-message', { type: 'session.turn.start', sessionId, text: 'Check the workspace.' })
  const turnId = host.engine.current.sessions.get(sessionId)!.turns.at(-1)!.id
  await dispatch('original-binding', { type: 'thread.session.set', sessionId, turnId, providerSessionId: 'fixture-native-thread' })
  await dispatch('original-reply', { type: 'thread.message.assistant.delta', sessionId, turnId, text: 'I have started checking.' })
  await dispatch('later-message', { type: 'session.queue.add', sessionId, text: 'Review the results.' })
  await page.goto('about:blank')
  host.stop()
  host = await serve(options)
  await page.goto(home(), { waitUntil: 'domcontentloaded' })
  await ready()
  await page.getByText('I verified the previous operation before continuing.', { exact: true }).waitFor()
  assert.equal(await page.locator('[data-turn-interrupted]:visible').count(), 1)
  assert.equal(requests.length, 1)
  assert.equal(requests[0]?.providerSessionId, 'fixture-native-thread')
  assert.equal(requests[0]?.requireResume, true)
  assert.equal(host.engine.current.sessions.get(sessionId)?.followUps.held, true)
  const continuation = page.locator('[data-restart-continuation]:visible')
  await continuation.locator('summary').click()
  const recoveryPrompt = page.locator('[data-turn]').getByText('The Harness host restarted', { exact: false })
  await recoveryPrompt.waitFor()
  assert.equal(await recoveryPrompt.count(), 1)
  await continuation.locator('summary').click()
  assert.equal(await continuation.getAttribute('open'), null)
  await capture('transcript', continuation)
  assert.deepEqual(errors, [])
  console.log(`${browserName} ${colorScheme} verified host and project preferences, native continuation trace, and held follow-ups`)
}
finally {
  await browser?.close()
  host.stop()
  rmSync(dir, { recursive: true, force: true })
}
