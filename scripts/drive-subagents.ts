import type { Command } from '../packages/contract/src/index'
import type { Driver, StartTurnInput } from '../packages/drivers/src/types'
import type { Browser, Locator, Page } from 'playwright-core'
import { launchBrowser } from './support/browser'
import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { chromium, webkit } from 'playwright-core'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'
import { renderHarnessView, viewProps } from '../packages/server/src/views'

const dir = mkdtempSync(join(tmpdir(), 'harness-subagents-'))
const databasePath = join(dir, 'fixture.sqlite')
const output = process.env.HARNESS_SCREENSHOT_DIR
if (output) mkdirSync(output, { recursive: true })
{
  using db = new Database(databasePath)
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
}
const releaseWorker = Promise.withResolvers<void>()
const acknowledgeStop = Promise.withResolvers<void>()
let stopRequested = false
let stopDelivery: Promise<boolean> | undefined
let workerDelivery: Promise<void> | undefined
let workerRunning = false
const providerSessionId = 'native-subagent-fixture'
const task = { taskId: 'check-notes', providerSessionId, parentCallId: 'launch-notes' }
const sibling = { taskId: 'check-links', providerSessionId, parentCallId: 'launch-links' }
const driver: Driver = {
  kind: 'claude',
  async probe() { return { status: 'ready' } },
  async create() {
    let deliver: StartTurnInput['onBackgroundSubagent']
    return {
      async *startTurn({ text, onBackgroundSubagent, onNativeSubagentContinuation }) {
        yield { type: 'session-bound', providerSessionId }
        if (text === 'Have a worker check the notes.') {
          deliver = onBackgroundSubagent
          yield { type: 'subagent-update', update: { ...task, kind: 'started', title: 'Check the workspace notes' } }
          yield { type: 'subagent-update', update: { ...sibling, kind: 'started', title: 'Check links' } }
          yield { type: 'tool-call-begin', parentCallId: task.parentCallId, callId: 'read-notes', toolName: 'Read', args: {} }
          yield { type: 'subagent-delta', parentCallId: task.parentCallId, text: 'Worker found two headings.\n\n```txt\n# Notes\n```' }
          workerRunning = true
          workerDelivery = releaseWorker.promise.then(async () => {
            assert.ok(await onBackgroundSubagent?.(providerSessionId, { type: 'tool-call-end', callId: 'read-notes', ok: true }, true))
            await onBackgroundSubagent?.(providerSessionId, {
              type: 'subagent-delta', parentCallId: task.parentCallId, text: '\nThe second heading was confirmed after the parent finished.',
            }, true)
            await onBackgroundSubagent?.(providerSessionId, {
              type: 'subagent-update', update: { ...task, kind: 'changed', status: 'completed', summary: 'Checked both headings.' },
            }, true)
            const response = (async function* () {
              yield { type: 'assistant-delta', text: 'The parent received the notes.' } as const
              yield { type: 'turn-complete', tokensIn: 3, tokensOut: 2, costMicros: 9, providerTurnId: 'wake-message' } as const
            })()
            assert.ok(await onNativeSubagentContinuation?.(providerSessionId, task.taskId, response, true))
          }).finally(() => { workerRunning = false })
        }
        yield { type: 'assistant-delta', text: text === 'Send a follow-up while the worker runs.'
          ? 'The follow-up reached the parent.' : 'The parent has finished.' }
        yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
      },
      hasBackgroundSubagents: () => workerRunning,
      subagentStopState: launch => launch.taskId === sibling.taskId ? stopRequested ? 'requested' : 'available' : undefined,
      async stopSubagent(launch) {
        assert.deepEqual(launch, sibling)
        if (!deliver) return false
        const send = deliver
        stopRequested = true
        stopDelivery ??= acknowledgeStop.promise.then(() => send(providerSessionId, {
          type: 'subagent-update', update: { ...sibling, kind: 'changed', status: 'stopped' },
        }))
        return true
      },
      async respondApproval() {},
      async interrupt() { releaseWorker.resolve() },
      async stop() { releaseWorker.resolve() },
    }
  },
}
const host = await serve({ port: 0, databasePath, resolveDriver: () => driver })
const engine = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const colorScheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
const at = 1770000000000
const dispatch = (id: string, command: Command) => host.engine.dispatchInternal({ id, at, command })
const sessionId = derivedId('subagent-thread')
const url = `http://127.0.0.1:${host.server.port}/s/${sessionId}`
let browser: Browser | undefined
try {
  await dispatch('subagent-project', { type: 'workspace.register', path: dir, trusted: true })
  await dispatch('subagent-thread', { type: 'session.create', workspaceId: derivedId('subagent-project'), driverKind: 'claude' })

  // Warm renderer imports before the first browser request starts its timer.
  const warm = await renderHarnessView(viewProps(host.engine.current, { sessionId, serverUrl: `ws://127.0.0.1:${host.server.port}/ws` }))
  assert.ok(warm?.includes('data-composer'))
  browser = await launchBrowser(engine, { timeout: 120_000 })
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme, reducedMotion: 'reduce' })
  const page = await context.newPage()
  page.setDefaultTimeout(90_000)
  await page.clock.setFixedTime(at)
  let offline = false
  let disconnect = async () => {}
  await page.routeWebSocket('**/ws', async (route) => {
    if (offline) {
      await route.close({ code: 1001 })
      return
    }
    route.connectToServer()
    disconnect = () => route.close({ code: 1001 })
  })
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(url, { waitUntil: 'commit', timeout: 90_000 })
  await page.locator('[data-composer][data-session-online="true"]').waitFor()

  const agent = page.locator('[data-subagent-task="check-notes"]')
  const reply = agent.locator('[data-subagent-reply]')
  const childTool = page.locator('[data-tool-call="read-notes"][data-parent-tool-call="launch-notes"]')
  async function capture(state: string, target: Locator, current: Page = page) {
    for (const [width, height] of [[1440, 900], [1280, 800], [1024, 768], [820, 1180], [390, 844], [360, 800]]) {
      await current.setViewportSize({ width, height })
      await target.scrollIntoViewIfNeeded()
      assert.ok(await current.evaluate(() => document.documentElement.scrollWidth === innerWidth))
      const childPage = current.locator('[data-subagent-transcript]')
      if (await childPage.count()) {
        const bounds = await childPage.boundingBox()
        assert.ok(bounds && bounds.height >= height, 'The transcript background fills the viewport')
      }
      if (output) await current.screenshot({
        path: join(output, `${engine.name()}-${colorScheme}-subagent-${state}-${width}x${height}.png`),
        animations: 'disabled',
      })
    }
  }

  await page.locator('[data-prompt]').fill('Have a worker check the notes.')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await childTool.waitFor()
  await page.locator('[data-response]').getByText('The parent has finished.').waitFor()
  await agent.getByText('Last reported running', { exact: true }).waitFor()
  // The side panel lists every subagent in the thread, wherever it is in the transcript.
  const overview = page.getByRole('region', { name: 'Subagents' })
  await overview.getByText('2 running', { exact: true }).waitFor()
  assert.equal(await overview.getByRole('link').count(), 2)
  const listed = overview.locator('[data-thread-subagent="check-notes"]')
  assert.match(await listed.getByRole('link').getAttribute('href') ?? '', /\/subagents\/\d+\/check-notes$/)
  await agent.locator('summary').click()
  await reply.waitFor()
  assert.match(await reply.textContent() ?? '', /Worker found two headings/)
  assert.equal(await page.locator('[data-response]').getByText('Worker found two headings.').count(), 0)
  await capture('running', agent)

  await agent.getByRole('link', { name: 'Open subagent transcript' }).click()
  const childHeading = page.getByRole('heading', { name: 'Check the workspace notes', exact: true })
  await childHeading.waitFor()
  const liveChild = page.locator('[data-subagent-transcript][data-subagent-online="true"]')
  await liveChild.waitFor()
  const originTurn = host.engine.current.sessions.get(sessionId)?.turns[0]?.id
  assert.ok(originTurn)
  assert.match(page.url(), /\/subagents\/\d+\/check-notes$/)
  await page.getByText('Last reported running', { exact: true }).waitFor()
  const activity = page.getByRole('list', { name: 'Tool activity' })
  await activity.getByText('Running', { exact: true }).waitFor()
  await page.locator('[data-subagent-answer]').getByText('Worker found two headings.').waitFor()
  const wrap = page.getByRole('button', { name: 'Wrap lines' })
  await wrap.click()
  await wrap.and(page.locator('[aria-pressed="false"]')).waitFor()
  if (engine.name() === 'chromium') {
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(url).origin })
    await page.getByRole('button', { name: 'Copy code', exact: true }).click()
    await page.getByRole('status').getByText('Code copied to clipboard.', { exact: true }).waitFor()
    assert.equal((await page.evaluate(() => navigator.clipboard.readText())).trim(), '# Notes')
  }
  assert.equal(await page.locator('[data-composer]').count(), 0)
  await capture('child-running', childHeading)

  const siblingPage = await page.context().newPage()
  siblingPage.setDefaultTimeout(90_000)
  siblingPage.on('pageerror', error => errors.push(error.message))
  await siblingPage.goto(`${url}/subagents/${originTurn}/${sibling.taskId}`)
  const siblingHeading = siblingPage.getByRole('heading', { name: 'Check links', exact: true })
  await siblingHeading.waitFor()
  const stop = siblingPage.getByRole('button', { name: 'Stop subagent', exact: true })
  await stop.waitFor()
  await capture('stop-available', stop, siblingPage)
  await stop.click()
  await siblingPage.getByRole('status').getByText('Stop requested. Waiting for Claude.').waitFor()
  await siblingPage.locator('[data-subagent-online="true"]').waitFor()
  await capture('stop-requested', siblingHeading, siblingPage)
  acknowledgeStop.resolve()
  assert.ok(await stopDelivery)
  await siblingPage.locator('[data-subagent-status]').getByText('Stopped', { exact: true }).waitFor()
  assert.equal(await stop.count(), 0)
  await capture('stopped', siblingHeading, siblingPage)
  await siblingPage.close()
  await page.locator('[data-subagent-status]').getByText('Last reported running', { exact: true }).waitFor()

  const parentObserver = await context.newPage()
  parentObserver.setDefaultTimeout(90_000)
  parentObserver.on('pageerror', error => errors.push(error.message))
  await parentObserver.goto(url)
  await parentObserver.locator('[data-composer][data-session-online="true"]').waitFor()
  await parentObserver.locator('[data-response]').getByText('The parent has finished.').waitFor()
  await parentObserver.locator('[data-prompt]').fill('Send a follow-up while the worker runs.')
  await parentObserver.getByRole('button', { name: 'Send', exact: true }).click()
  await parentObserver.locator('[data-response]').getByText('The follow-up reached the parent.').waitFor()
  await page.locator('[data-subagent-status]').getByText('Last reported running', { exact: true }).waitFor()
  await activity.getByText('Running', { exact: true }).waitFor()

  await wrap.focus()
  offline = true
  await disconnect()
  const disconnected = page.getByText('Live updates disconnected. Reconnecting…', { exact: true })
  await disconnected.waitFor()
  await capture('disconnected', disconnected)
  releaseWorker.resolve()
  assert.ok(workerDelivery)
  await workerDelivery
  assert.equal(await page.locator('[data-subagent-status]').getByText('Last reported running', { exact: true }).count(), 1)
  offline = false
  await liveChild.waitFor()
  await page.locator('[data-subagent-status]').getByText('Completed', { exact: true }).waitFor()
  await activity.getByText('Completed', { exact: true }).waitFor()
  await page.locator('[data-subagent-answer]').getByText('The second heading was confirmed after the parent finished.', { exact: true }).waitFor()
  await wrap.and(page.locator('[aria-pressed="false"]')).waitFor()
  assert.ok(await wrap.evaluate(button => button === button.ownerDocument.activeElement))
  await capture('child-completed', childHeading)
  await page.getByRole('link', { name: 'Parent thread', exact: true }).click()
  await page.waitForURL(url + '#turn-' + originTurn)
  await page.locator('[data-response]').getByText('The parent has finished.').waitFor()
  await agent.getByText('Completed', { exact: true }).waitFor()
  assert.equal(await agent.count(), 1)
  await page.setViewportSize({ width: 1440, height: 900 })
  await overview.getByText('Completed', { exact: true }).waitFor()
  await overview.getByText('Stopped', { exact: true }).waitFor()
  assert.equal(await overview.locator('[data-thread-subagents-active]').isVisible(), false)
  await agent.locator('summary').click()
  await agent.getByText('Checked both headings.').waitFor()
  await capture('completed', agent)
  const wake = page.locator('[data-native-continuation]')
  await wake.waitFor()
  assert.equal(await wake.getByRole('link', { name: 'subagent finished' }).getAttribute('href'), `/s/${sessionId}/subagents/${originTurn}/${task.taskId}`)
  const continuationResponse = page.locator('[data-response]').getByText('The parent received the notes.')
  await continuationResponse.waitFor()
  const turns = host.engine.current.sessions.get(sessionId)?.turns
  assert.deepEqual(turns?.map(turn => [turn.role, turn.status, turn.prompt]), [
    ['user', 'complete', 'Have a worker check the notes.'],
    ['user', 'complete', 'Send a follow-up while the worker runs.'],
    ['assistant', 'complete', ''],
  ])
  assert.deepEqual(turns?.[2]?.nativeContinuation, { sourceTurnId: originTurn, taskId: task.taskId })
  assert.equal(turns?.[2]?.cost, 9)
  await capture('parent-continuation', continuationResponse)
  await parentObserver.locator('[data-native-continuation]').waitFor()
  await parentObserver.locator('[data-response]').getByText('The parent received the notes.').waitFor()
  await parentObserver.close()
  assert.deepEqual(errors, [])
  console.log(`${engine.name()} ${colorScheme}: subagent activity, child transcript, targeted stop, reconnect, and return to parent verified`)
}
finally {
  releaseWorker.resolve()
  acknowledgeStop.resolve()
  await browser?.close()
  host.stop()
  rmSync(dir, { recursive: true, force: true })
}
