import type { ProviderEvent } from '../packages/drivers/src/types'
import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { release, tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { chromium, webkit } from 'playwright-core'
import { launchBrowser } from './support/browser'
import { until } from './support/until'
import { decode } from '../packages/contract/src/index'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'

const dir = mkdtempSync(join(tmpdir(), 'harness-chat-settings-'))
const databasePath = join(dir, 'fixture.sqlite')
const projectPath = join(dir, 'Activity fixture')
mkdirSync(projectPath)
{
  using db = new Database(databasePath)
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
}
const tools = Promise.withResolvers<void>()
const approval = Promise.withResolvers<void>()
const question = Promise.withResolvers<void>()
const run = Promise.withResolvers<void>()
const steered: string[] = []
let usageProbes = 0
const usageReset = '2026-02-02T08:45:00.000Z'
const host = await serve({
  port: 0,
  databasePath,
  scratchDirectory: join(dir, 'scratch'),
  resolveDriver: () => ({
    kind: 'codex',
    async probe(_config, options) {
      if (!options?.includeUsage) return { status: 'ready' }
      usageProbes++
      if (usageProbes === 1) return { status: 'ready', usage: { status: 'failed' } }
      return { status: 'ready', usage: { status: 'ready', windows: [
        { id: 'primary', label: 'Session', durationMinutes: 300, usedPercent: 42, resetsAt: usageReset },
        { id: 'secondary', label: 'Weekly', durationMinutes: 10080, usedPercent: 16, resetsAt: '2026-02-07T04:00:00.000Z' },
      ] } }
    },
    async create() {
      return {
        async *startTurn({ text }): AsyncIterable<ProviderEvent> {
          if (text === 'Review fixture changes') {
            yield { type: 'tool-call-begin', callId: 'scan', toolName: 'Scan project', args: {} }
            yield { type: 'tool-call-begin', callId: 'check', toolName: 'Check workspace', args: {} }
            yield { type: 'tool-call-end', callId: 'check', ok: false }
            yield { type: 'assistant-delta', text: 'Reviewing the fixture.\n\n' }
            await tools.promise
            yield { type: 'tool-call-end', callId: 'scan', ok: true }
            yield { type: 'approval-request', requestId: 'approve-review', toolName: 'Read', args: { path: 'notes.txt' } }
            await approval.promise
            yield { type: 'input-request', requestId: 'review-question', questions: [{
              id: 'review', question: 'Which fixture should I review?', kind: 'text', options: [],
            }] }
            await question.promise
            yield { type: 'assistant-delta', text: 'Fixture review complete.' }
            yield { type: 'turn-complete', finalResponse: 'Fixture review complete.', tokensIn: 1, tokensOut: 1, costMicros: 0 }
            return
          }
          if (text === 'Answer without deltas') {
            yield { type: 'turn-complete', finalResponse: 'Completed without a stream.', tokensIn: 1, tokensOut: 1, costMicros: 0 }
            return
          }
          if (text === 'Hold for follow-ups') {
            yield { type: 'steering-ready' }
            await run.promise
          }
          if (text === 'Fail the review') {
            yield { type: 'error', message: 'The fixture could not complete the review.' }
            return
          }
          yield { type: 'assistant-delta', text: 'Fixture review complete.' }
          yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
        },
        async respondApproval() { approval.resolve() },
        async respondInput() { question.resolve() },
        async steer(text) { steered.push(text); return 'delivered' },
        async interrupt() {},
        async stop() {
          tools.resolve()
          approval.resolve()
          question.resolve()
          run.resolve()
        },
      }
    },
  }),
})
const engine = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const scheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
const destination = process.env.HARNESS_SCREENSHOT_DIR
if (destination) mkdirSync(destination, { recursive: true })
const browser = await launchBrowser(engine)
try {
  const workspaceId = derivedId('activity-project')
  const sessionId = derivedId('activity-session')
  const at = 1770000000000
  await host.engine.dispatch({ id: 'activity-project', at, command: { type: 'workspace.register', path: projectPath, trusted: true } })
  await host.engine.dispatch({ id: 'activity-session', at, command: { type: 'session.create', workspaceId, driverKind: 'codex' } })
  const base = `http://127.0.0.1:${host.server.port}`
  const thread = `${base}/s/${sessionId}`
  const settings = `${base}/settings/chat?from=${encodeURIComponent(`/s/${sessionId}`)}`
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: scheme, reducedMotion: 'reduce', locale: 'en-US', timezoneId: 'UTC' })
  const page = await context.newPage()
  await page.clock.setFixedTime(at)
  page.setDefaultTimeout(15000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error' && message.text().includes('hydration invariant failed')) errors.push(message.text())
  })
  const visibility = page.getByRole('combobox', { name: 'Tool calls in chat', exact: true })
  const sendKey = page.getByRole('combobox', { name: 'Send shortcut', exact: true })
  const followUp = page.getByRole('combobox', { name: 'Follow-up behavior', exact: true })
  const conversation = page.getByRole('region', { name: 'Conversation' })
  const prompt = page.getByRole('textbox', { name: 'Message', exact: true })
  const tool = (name: string) => conversation.locator('[data-tool-call]').filter({ hasText: name })
  const ready = () => page.waitForFunction(() => document.documentElement.dataset.harnessKeyboard === 'ready')
  const capture = async (name: string) => {
    if (!destination) return
    // A click in one state can leave the pointer over a different control after rendering.
    await page.mouse.move(0, 0)
    await page.screenshot({ path: join(destination, `${name}.png`), animations: 'disabled' })
  }
  async function closeSettings() {
    await page.getByRole('button', { name: 'Close settings', exact: true }).click()
    await page.waitForURL(thread)
    await ready()
  }
  async function chooseVisibility(value: string) {
    await page.goto(settings)
    await visibility.selectOption(value)
    await closeSettings()
  }
  async function send(text: string) {
    await prompt.fill(text)
    await page.getByRole('button', { name: 'Send', exact: true }).click()
  }

  // Someone quick can search as Settings opens, before the workspace's own code loads.
  const early = await page.context().newPage()
  await early.addInitScript(() => {
    const showModal = HTMLDialogElement.prototype.showModal
    HTMLDialogElement.prototype.showModal = function () {
      showModal.call(this)
      this.querySelector<HTMLElement>('[data-settings-search]')?.focus()
    }
  })
  await early.route(/\/codec\.[0-9a-f]+\.js/u, route => route.abort())
  await early.goto(settings.replace('/settings/chat', '/settings/general'))
  await early.getByRole('searchbox', { name: 'Search settings' }).waitFor()
  await early.waitForTimeout(300)
  await early.keyboard.type('tool calls')
  await early.getByRole('button', { name: 'General', exact: true }).waitFor({ state: 'hidden' })
  await early.keyboard.press('Enter')
  await early.waitForURL(settings)
  await early.close()

  await page.goto(settings.replace('/settings/chat', '/settings/general'))
  const settingsSearch = page.getByRole('searchbox', { name: 'Search settings' })
  await settingsSearch.fill('tool calls')
  await page.getByRole('button', { name: 'General', exact: true }).waitFor({ state: 'hidden' })
  await settingsSearch.press('Enter')
  await page.waitForURL(settings)
  await visibility.waitFor()
  assert.deepEqual(await visibility.locator('option').allTextContents(), ['Show all', 'Hide successful', 'Hide all', 'Zen'])
  const viewports = [[1440, 900], [1280, 800], [1024, 768], [820, 1180], [390, 844], [360, 800]] as const
  for (const [width, height] of viewports) {
    await page.setViewportSize({ width, height })
    for (const select of [sendKey, followUp, visibility]) {
      await select.scrollIntoViewIfNeeded()
      const rect = await select.boundingBox()
      assert.ok(rect && rect.x >= -1 && rect.x + rect.width <= width + 1 && rect.height >= 32, `Preference fits ${width}×${height}: ${JSON.stringify(rect)}`)
    }
    await capture(`chat-activity-settings-${width}x${height}`)
  }
  await page.setViewportSize({ width: 1280, height: 800 })
  await visibility.selectOption('hideSuccessful')
  await closeSettings()
  await send('Review fixture changes')
  const running = tool('Scan project')
  const failure = tool('Check workspace')
  await running.waitFor()
  await failure.getByText('Failed', { exact: true }).waitFor()
  await conversation.getByText('Reviewing the fixture.', { exact: true }).waitFor()
  await capture('chat-activity-hide-successful')
  await chooseVisibility('hideAll')
  await running.waitFor({ state: 'hidden' })
  await failure.waitFor({ state: 'hidden' })
  await conversation.getByText('Reviewing the fixture.', { exact: true }).waitFor()
  await chooseVisibility('zen')
  await conversation.getByText('Reviewing the fixture.', { exact: true }).waitFor({ state: 'hidden' })
  await conversation.getByText('Working…', { exact: true }).waitFor()
  await capture('chat-activity-zen-working')
  await page.reload()
  await conversation.getByText('Working…', { exact: true }).waitFor()
  const find = page.getByRole('search', { name: 'Find in thread' })
  const query = find.getByRole('searchbox')
  const commentary = conversation.getByText('Reviewing the fixture.', { exact: true })
  await ready()
  await prompt.press('Control+f')
  await query.fill('Reviewing the fixture.')
  await find.getByText('1/1', { exact: true }).waitFor()
  await commentary.waitFor()
  await running.waitFor({ state: 'hidden' })
  await query.press('Escape')
  await find.waitFor({ state: 'hidden' })
  await commentary.waitFor({ state: 'hidden' })
  await conversation.getByText('Working…', { exact: true }).waitFor()
  tools.resolve()
  const allow = page.getByRole('button', { name: 'Allow', exact: true })
  await allow.waitFor()
  await capture('chat-activity-zen-approval')
  await allow.click()
  await page.locator('[data-question-card]').getByText('Which fixture should I review?', { exact: true }).waitFor()
  const input = page.getByRole('textbox', { name: 'Answer', exact: true })
  await input.fill('Use the test fixture')
  await capture('chat-activity-zen-question')
  await page.getByRole('button', { name: 'Submit answer', exact: true }).click()
  const finalAnswer = conversation.locator('[data-response-variant="answer"]').getByText('Fixture review complete.', { exact: true })
  await finalAnswer.waitFor()
  assert.equal(await commentary.isVisible(), false)
  if (destination) {
    for (const [width, height] of viewports) {
      await page.setViewportSize({ width, height })
      await finalAnswer.scrollIntoViewIfNeeded()
      await capture(`chat-activity-zen-reply-${width}x${height}`)
    }
    await page.setViewportSize({ width: 1280, height: 800 })
  }
  await page.reload()
  await finalAnswer.waitFor()
  assert.equal(await commentary.isVisible(), false)
  await ready()
  await prompt.press('Control+f')
  await query.fill('Fixture review complete.')
  await find.getByText('1/1', { exact: true }).waitFor()
  await query.fill('fixture')
  await find.getByText('1/3', { exact: true }).waitFor()
  await query.press('Shift+Enter')
  await find.getByText('3/3', { exact: true }).waitFor()
  await query.press('Enter')
  await find.getByText('1/3', { exact: true }).waitFor()
  await query.fill('Reviewing the fixture.')
  await find.getByText('1/1', { exact: true }).waitFor()
  await commentary.waitFor()
  await running.waitFor({ state: 'hidden' })
  await failure.waitFor({ state: 'hidden' })
  const workspaceActions = page.locator('[data-workspace-actions]')
  for (const [width, height] of viewports) {
    await page.setViewportSize({ width, height })
    const bounds = await find.boundingBox()
    assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width, `Find fits ${width}×${height}: ${JSON.stringify(bounds)}`)
    if (width >= 1200) {
      const rail = await workspaceActions.boundingBox()
      assert.ok(rail && Math.abs(bounds.x - rail.x) <= 1 && Math.abs(bounds.width - rail.width) <= 1, 'Find aligns with the context pane.')
      assert.ok(rail.y >= bounds.y + bounds.height + 6, 'Find leaves the context actions unobstructed.')
    }
    await capture(`chat-activity-zen-find-${width}x${height}`)
  }
  await page.setViewportSize({ width: 1280, height: 800 })
  const details = page.getByRole('button', { name: 'Workspace actions', exact: true })
  await details.click()
  await workspaceActions.waitFor({ state: 'hidden' })
  await query.waitFor()
  assert.ok(await conversation.evaluate(element => Number.parseFloat(getComputedStyle(element).paddingBlockStart) >= 56))
  await details.click()
  await workspaceActions.waitFor()
  await find.getByRole('button', { name: 'Close find' }).click()
  await commentary.waitFor({ state: 'hidden' })
  await finalAnswer.waitFor()
  assert.ok(await prompt.evaluate(element => element === element.ownerDocument.activeElement))
  await send('Answer without deltas')
  await conversation.getByText('Completed without a stream.', { exact: true }).waitFor()
  await page.reload()
  await conversation.getByText('Completed without a stream.', { exact: true }).waitFor()
  await chooseVisibility('hideSuccessful')
  await commentary.waitFor()
  assert.equal(await finalAnswer.isVisible(), false)
  await failure.waitFor()
  await running.waitFor({ state: 'hidden' })
  await page.reload()
  await failure.waitFor()
  assert.equal(await running.isVisible(), false)
  await capture('chat-activity-hide-successful-settled')
  await page.goto(settings)
  await page.getByRole('button', { name: 'Reset tool calls in chat', exact: true }).click()
  assert.equal(await visibility.inputValue(), 'showAll')
  assert.ok(await visibility.evaluate(select => select === select.ownerDocument.activeElement))
  await closeSettings()
  await running.waitFor()
  await chooseVisibility('zen')
  await send('Fail the review')
  await page.getByRole('alert').filter({ hasText: 'The fixture could not complete the review.' }).waitFor()

  await page.goto(settings)
  await sendKey.selectOption('mod-enter-multiline')
  await followUp.selectOption('steer')
  await until(async () => /followUpBehavior\\?["']\s*:\s*\\?["']steer/.test(await page.evaluate(() => fetch('/').then(response => response.text()))))
  const touch = await browser.newContext({ viewport: { width: 360, height: 800 }, colorScheme: scheme, isMobile: true, hasTouch: true })
  try {
    const phone = await touch.newPage()
    await phone.clock.setFixedTime(at)
    await phone.goto(settings)
    const phoneVisibility = phone.getByRole('combobox', { name: 'Tool calls in chat', exact: true })
    await phoneVisibility.waitFor()
    assert.equal(await phoneVisibility.inputValue(), 'showAll')
    assert.equal(await phone.getByRole('combobox', { name: 'Follow-up behavior', exact: true }).inputValue(), 'steer')
    const rect = await phoneVisibility.boundingBox()
    assert.ok(rect && rect.height >= 44, 'Phone settings have a full-size touch target.')
    assert.ok(await phone.locator('[data-settings-panel]').evaluate(panel => panel.scrollWidth <= panel.clientWidth))
    if (destination) await phone.screenshot({ path: join(destination, 'chat-activity-touch-360x800.png'), animations: 'disabled' })
    await phoneVisibility.selectOption('zen')
    await phone.getByRole('button', { name: 'Close settings', exact: true }).tap()
    await phone.waitForURL(thread)
    await phone.waitForFunction(() => document.documentElement.dataset.harnessKeyboard === 'ready')
    const title = phone.locator('[data-thread-actions-trigger]')
    const phoneCommentary = phone.getByText('Reviewing the fixture.', { exact: true })
    await phoneCommentary.waitFor({ state: 'hidden' })
    await title.tap()
    await phone.getByRole('dialog', { name: 'Thread actions' }).getByRole('button', { name: 'Find in thread', exact: true }).tap()
    const phoneFind = phone.getByRole('search', { name: 'Find in thread' })
    await phoneFind.getByRole('searchbox').fill('Reviewing the fixture.')
    await phoneFind.getByText('1/1', { exact: true }).waitFor()
    await phoneCommentary.waitFor()
    for (const button of await phoneFind.getByRole('button').all()) {
      const target = await button.boundingBox()
      assert.ok(target && target.width >= 44 && target.height >= 44, 'Phone Find actions have full-size touch targets.')
    }
    if (destination) await phone.screenshot({ path: join(destination, 'chat-activity-zen-find-touch-360x800.png'), animations: 'disabled' })
    await phoneFind.getByRole('button', { name: 'Close find' }).tap()
    await phoneCommentary.waitFor({ state: 'hidden' })
    assert.ok(await title.evaluate(element => element === element.ownerDocument.activeElement))
  }
  finally {
    await touch.close()
  }
  await closeSettings()
  await send('Hold for follow-ups')
  await page.locator('[data-composer][data-steer-ready="true"]').waitFor()
  await prompt.fill('Queue one line')
  await prompt.press('Control+Enter')
  await page.getByText('Queue one line', { exact: true }).waitFor()
  await prompt.fill('Steer this\nmultiline text')
  await prompt.press('Control+Enter')
  await conversation.locator('[data-steered-message]').filter({ hasText: 'Steer this' }).waitFor()
  await prompt.fill('Queue this\nmultiline text')
  await prompt.press('Control+Shift+Enter')
  await page.locator('[data-follow-up-id]').filter({ hasText: 'Queue this' }).waitFor()
  assert.deepEqual(steered, ['Steer this\nmultiline text'])
  run.resolve()

  await page.goto(`${base}/?workspace=${workspaceId}&draft=activity-background`)
  await ready()
  await prompt.fill('Start in the\nbackground')
  assert.match(await prompt.getAttribute('aria-keyshortcuts') ?? '', /Shift\+Enter/)
  await prompt.press('Control+Shift+Enter')
  await page.getByRole('status').filter({ hasText: 'Started in background.' }).waitFor()
  assert.equal(new URL(page.url()).pathname, '/')
  await prompt.fill('Start in the\nforeground')
  await prompt.press('Control+Enter')
  await page.waitForURL(url => /^\/s\/\d+$/u.test(url.pathname))
  await ready()
  await page.locator('[data-nav-settings]').click()
  const preferences = page.getByRole('dialog', { name: 'Settings' })
  await preferences.getByRole('button', { name: 'Providers', exact: true }).click()
  const usageButton = preferences.getByRole('button', { name: 'Check usage' })
  await usageButton.waitFor()
  assert.equal(usageProbes, 0, 'Opening provider settings does not probe account usage.')
  await usageButton.click()
  const usage = preferences.getByRole('list', { name: 'Codex usage by account' })
  await usage.getByText('Couldn’t check usage. Try again.').waitFor()
  assert.equal(usageProbes, 1)
  await usageButton.click()
  await usage.waitFor()
  assert.equal(usageProbes, 2)
  assert.equal(await usage.getByRole('meter', { name: 'Codex (default) Session remaining' }).getAttribute('value'), '58')
  assert.equal(await usage.locator('time').first().getAttribute('datetime'), usageReset)
  await usage.getByText('84% left', { exact: true }).waitFor()
  for (const [width, height] of viewports) {
    await page.setViewportSize({ width, height })
    await usageButton.scrollIntoViewIfNeeded()
    assert.ok(await page.locator('[data-settings-panel]').evaluate(panel => panel.scrollWidth <= panel.clientWidth))
    await capture(`codex-usage-${width}x${height}`)
  }
  await page.setViewportSize({ width: 1440, height: 900 })
  await preferences.getByRole('button', { name: 'General', exact: true }).click()
  await preferences.getByRole('button', { name: 'Providers', exact: true }).click()
  await usage.waitFor({ state: 'hidden' })
  await preferences.getByText('Advanced', { exact: true }).click()
  const threshold = preferences.getByRole('spinbutton', { name: 'Auto-compact after' })
  await threshold.fill('99999')
  await threshold.press('Tab')
  const invalid = preferences.getByRole('alert').filter({ hasText: /Enter a whole number/ })
  await invalid.waitFor()
  assert.equal(await invalid.count(), 1)
  assert.equal(await threshold.getAttribute('aria-invalid'), 'true')
  assert.equal(host.engine.current.settings.claudeAutoCompactAfter, null)
  await threshold.fill('300000')
  await threshold.press('Tab')
  await invalid.waitFor({ state: 'hidden' })
  await until(async () => /claudeAutoCompactAfter\\?["']\s*:\s*300000/.test(await page.evaluate(() => fetch('/').then(response => response.text()))))
  assert.equal(await threshold.getAttribute('aria-invalid'), null)

  if (engine === webkit) {
    // Hold a replacement document while the old composer asks for models.
    // WebKit can refuse a same-origin read before pagehide in this window.
    const initialCatalog = page.waitForResponse(response =>
      new URL(response.url()).pathname === '/drivers' && response.ok())
    await page.goto(thread)
    assert.equal(await (await initialCatalog).finished(), null)
    const picker = await page.locator('[data-model-picker-trigger]').elementHandle()
    assert.ok(picker)
    const replacement = thread + '?catalog-navigation=1'
    const started = Promise.withResolvers<void>()
    const releaseNavigation = Promise.withResolvers<void>()
    await page.route(replacement, async (route) => {
      started.resolve()
      await releaseNavigation.promise
      await route.continue()
    })
    const navigation = page.goto(replacement, { waitUntil: 'commit' })
    try {
      await Promise.race([started.promise, navigation])
      const [models] = await Promise.all([
        page.waitForResponse((response) => {
          const url = new URL(response.url())
          return url.pathname === '/drivers' && url.searchParams.get('models') === '1' && response.ok()
        }),
        picker.evaluate(button => (button as HTMLButtonElement).click()),
      ])
      assert.equal(await models.finished(), null)
    }
    finally {
      releaseNavigation.resolve()
      await navigation
      await page.unroute(replacement)
    }
  }

  // Keep the existing thread visible while its shared setup factory is in
  // flight. A draft typed into server-rendered HTML must survive attachment.
  // The page's own setup, which follows the composer. Component setups come first.
  const beforeSetup = (await fetch(thread).then(response => response.text())).split(' data-stx-page-setup')[0]!
  const factoryPath = [...beforeSetup.matchAll(/data-stx-page-factory src="([^"]+)"/gu)].at(-1)?.[1]
  assert.ok(factoryPath)
  const earlyContext = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: scheme })
  const factoryRequested = Promise.withResolvers<void>()
  const releaseFactory = Promise.withResolvers<void>()
  const receivedSubscription = Promise.withResolvers<void>()
  const releaseSubscription = Promise.withResolvers<void>()
  const factoryUrl = new URL(factoryPath, base).href
  const startupTimeout = AbortSignal.timeout(15000)
  const startupDeadline = new Promise<never>((_, reject) => {
    startupTimeout.addEventListener('abort', () => reject(new Error('The delayed workspace did not finish starting.')), { once: true })
  })
  try {
    const early = await earlyContext.newPage()
    early.on('pageerror', error => errors.push(error.message))
    await early.route(factoryUrl, async (route) => {
      factoryRequested.resolve()
      await releaseFactory.promise
      await route.continue()
    })
    await early.routeWebSocket('**/ws', (client) => {
      const hostSocket = client.connectToServer()
      hostSocket.onMessage((message) => {
        const frame = typeof message === 'string' ? null : decode(message) as { t?: string, sessionId?: number }
        if (frame?.t === 'subscribed' && frame.sessionId === sessionId) {
          receivedSubscription.resolve()
          void releaseSubscription.promise.then(() => client.send(message))
        }
        else client.send(message)
      })
    })
    await early.goto(thread, { waitUntil: 'commit' })
    await Promise.race([factoryRequested.promise, startupDeadline])
    const earlyPrompt = early.getByRole('textbox', { name: 'Message', exact: true })
    const earlySend = early.locator('[data-send]')
    const draft = 'Keep this draft typed while the thread is loading.'
    const earlyComposer = early.locator('[data-composer][data-session-online="true"]')
    await earlyPrompt.fill(draft, { timeout: 10000 })
    assert.ok(await earlySend.isDisabled(), 'The unhydrated document cannot submit the composer form.')
    releaseFactory.resolve()
    await Promise.race([receivedSubscription.promise, startupDeadline])
    assert.ok(await earlySend.isDisabled(), 'The composer stays disabled while the conversation is catching up.')
    await earlyPrompt.press('Enter')
    assert.equal(await earlyPrompt.inputValue(), draft)
    assert.ok(!host.engine.current.sessions.get(sessionId)?.turns.some(turn => turn.prompt === draft))
    releaseSubscription.resolve()
    await earlyComposer.waitFor()
    await earlyComposer.locator('[data-send]:enabled').waitFor({ timeout: 10000 })
    assert.equal(await earlyPrompt.inputValue(), draft)
    await early.reload()
    await earlyComposer.locator('[data-send]:enabled').waitFor({ timeout: 10000 })
    assert.equal(await earlyPrompt.inputValue(), draft)
    await earlyPrompt.press('Enter')
    const saved = early.locator('[data-turn]').filter({ has: early.getByText(draft, { exact: true }) })
    await saved.getByText('Fixture review complete.', { exact: true }).waitFor()
    assert.equal(host.engine.current.sessions.get(sessionId)?.turns.filter(turn => turn.prompt === draft).length, 1)
    if (destination) await early.screenshot({ path: join(destination, 'chat-activity-early-draft-sent-390x844.png'), animations: 'disabled' })
  }
  finally {
    releaseFactory.resolve()
    releaseSubscription.resolve()
    await earlyContext.close()
  }

  assert.deepEqual(errors, [])
  if (destination) writeFileSync(join(destination, 'chat-settings-manifest.json'), JSON.stringify({
    fixture: 'chat settings', fixedClock: at, platform: process.platform, os: release(), browser: engine.name(), version: browser.version(), scheme,
  }, null, 2))
  console.log(`CHAT SETTINGS DRIVE: PASS (${engine.name()}, ${scheme})`)
}
finally {
  await browser.close()
  host.stop()
  rmSync(dir, { recursive: true, force: true })
}
