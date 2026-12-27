import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { chromium, webkit } from 'playwright-core'
import { decode, encode } from '../packages/contract/src/index'
import type { ClientCommand } from '../packages/contract/src/index'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'harness-notification-drive-')))
const databasePath = join(dir, 'fixture.sqlite')
const projectDirectory = join(dir, 'Notification comparison')
const workflowDirectory = join(dir, 'workflows')
mkdirSync(projectDirectory)
mkdirSync(workflowDirectory)
{
  using db = new Database(databasePath)
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
}
const approval = Promise.withResolvers<void>()
const input = Promise.withResolvers<void>()
const host = await serve({ port: 0, databasePath, workflowDirectory, resolveDriver: () => ({
  kind: 'codex',
  async probe() {
    await Bun.sleep(200)
    return { status: 'ready' }
  },
  async create() {
    return {
      async *startTurn({ text }) {
        if (text === 'Fail fixture') {
          yield { type: 'error', message: 'Private failure detail' }
          return
        }
        if (text === 'Ask for approval') {
          yield { type: 'approval-request', requestId: 'fixture-approval', toolName: 'Read', args: {}, detail: 'Private approval detail' }
          await approval.promise
        }
        if (text === 'Ask for input') {
          yield { type: 'input-request', requestId: 'fixture-input', questions: [{
            id: 'write-something', question: 'Private fixture question', kind: 'text', options: [],
          }] }
          await input.promise
        }
        yield { type: 'assistant-delta', text: 'Fixture reply' }
        yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
      },
      async respondApproval() { approval.resolve() },
      async respondInput() { input.resolve() },
      async interrupt() {
        approval.resolve()
        input.resolve()
      },
      async stop() {
        approval.resolve()
        input.resolve()
      },
    }
  },
}) })

const base = 'http://127.0.0.1:' + host.server.port
const address = 'ws://127.0.0.1:' + host.server.port + '/ws'
const browserKind = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const scheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
const destination = process.env.HARNESS_SCREENSHOT_DIR
if (destination) mkdirSync(destination, { recursive: true })
const viewports = [[1440, 900], [1280, 800], [1024, 768], [820, 1180], [390, 844], [360, 800]] as const
const actor = new WebSocket(address)
actor.binaryType = 'arraybuffer'
const browser = await browserKind.launch({ executablePath: process.env.HARNESS_BROWSER_PATH })
try {
  if (actor.readyState !== WebSocket.OPEN) {
    await new Promise<void>((resolve, reject) => {
      actor.addEventListener('open', () => resolve(), { once: true })
      actor.addEventListener('error', reject, { once: true })
      AbortSignal.timeout(8000).addEventListener('abort', () => reject(new Error('Fixture socket did not open')), { once: true })
    })
  }
  let serial = 0
  function dispatch(command: ClientCommand): Promise<void> {
    const id = 'notification-drive-' + (++serial)
    const timer = AbortSignal.timeout(8000)
    return new Promise<void>((resolve, reject) => {
      timer.addEventListener('abort', () => reject(new Error('Command timed out: ' + command.type)), { once: true })
      actor.addEventListener('message', (event) => {
        const frame = decode(new Uint8Array(event.data)) as { t: string, id?: string, message?: string }
        if (frame.id !== id) return
        if (frame.t === 'dispatched') resolve()
        else reject(new Error(frame.message || frame.t))
      }, { signal: timer })
      actor.send(encode({ t: 'dispatch', envelope: { id, at: Date.now(), command } }))
    })
  }

  await host.engine.dispatch({ id: 'fixture-project', at: Date.now(), command: { type: 'workspace.register', path: projectDirectory, trusted: true } })
  const workspaceId = derivedId('fixture-project')
  for (const id of ['observed-thread', 'background-thread']) {
    await host.engine.dispatch({ id, at: Date.now(), command: { type: 'session.create', workspaceId, driverKind: 'codex' } })
  }
  const foreground = derivedId('observed-thread')
  const background = derivedId('background-thread')
  await dispatch({ type: 'session.organize', sessionId: background, action: 'rename', title: 'Review the fixture before sending the next change' })
  const settingsAddress = (sessionId: number) => base + '/settings/notifications?from=' + encodeURIComponent('/s/' + sessionId)
  // Compile the workspace fixture before measuring browser interactions.
  const warmup = await host.server.fetch(new Request(settingsAddress(foreground)))
  assert.equal(warmup.status, 200)
  await warmup.body?.cancel()

  const page = await browser.newPage({ colorScheme: scheme, reducedMotion: 'reduce', viewport: { width: 1440, height: 900 } })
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
  page.setDefaultTimeout(20_000)
  page.setDefaultNavigationTimeout(45_000)
  const isCatalog = (url: string) => new URL(url).pathname === '/drivers'
  let catalogRequests = 0
  page.on('request', (request) => {
    if (isCatalog(request.url())) catalogRequests++
  })
  const errors: string[] = []
  page.on('pageerror', (error) => {
    console.error('Page error', error.message)
    errors.push(error.message)
  })
  const ready = Promise.withResolvers<void>()
  let watching = Promise.withResolvers<void>()
  const heardSound = Promise.withResolvers<void>()
  const messages: Array<{ body: string, title: string, tag: string }> = []
  await page.exposeFunction('recordThreadNotification', (notification: any) => { messages.push(notification) })
  await page.exposeFunction('recordThreadSound', () => heardSound.resolve())
  await page.addInitScript(() => {
    Object.defineProperty(Document.prototype, 'hasFocus', {
      configurable: true, value: () => !sessionStorage.getItem('simulate-background'),
    })
    class FixtureNotification extends EventTarget {
      static permission = 'default'
      static async requestPermission() { return this.permission = 'granted' }
      constructor(title: string, options: NotificationOptions) {
        super()
        void (globalThis as any).recordThreadNotification({ title, body: options.body, tag: options.tag })
        ;(globalThis as any).fixtureNotification = this
      }
      close() { this.dispatchEvent(new Event('close')) }
    }
    Object.defineProperty(globalThis, 'Notification', { configurable: true, value: FixtureNotification })
    class FixtureAudioContext {
      state = 'running'
      currentTime = 0
      destination = {}
      async resume() {}
      async close() {}
      createOscillator() {
        return { frequency: { setValueAtTime() {} }, connect() {}, start() { void (globalThis as any).recordThreadSound() }, stop() {} }
      }

      createGain() {
        return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }
      }
    }
    Object.defineProperty(globalThis, 'AudioContext', { configurable: true, value: FixtureAudioContext })
  })
  page.on('websocket', socket => {
    socket.on('framereceived', event => {
      if (typeof event.payload === 'string') return
      const frame = decode(event.payload) as { t: string, enabled?: boolean }
      if (frame.t === 'subscribed' || frame.t === 'ready') ready.resolve()
      if (frame.t === 'watching-thread-attention' && frame.enabled) watching.resolve()
    })
  })
  async function wait(promise: Promise<void>, label: string) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([promise, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Timed out waiting for ' + label)), 18000)
      })])
    }
    finally { clearTimeout(timer) }
  }
  await page.clock.setFixedTime(new Date('2026-11-28T20:00:00Z'))
  const firstCatalog = page.waitForResponse(response => isCatalog(response.url()) && response.ok())
  const settings = await page.goto(settingsAddress(foreground), { waitUntil: 'domcontentloaded' })
  assert.equal(settings?.status(), 200)
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  const preference = dialog.getByLabel('Thread notifications', { exact: true })
  try { await preference.waitFor() }
  catch (error) {
    if (destination) await page.screenshot({ path: join(destination, 'settings-failure.png') })
    console.error('Settings state', await dialog.count(), await preference.count(), page.url())
    throw error
  }
  assert.equal(await preference.inputValue(), 'off')
  await wait(ready.promise, 'a settings socket')
  await firstCatalog
  assert.equal(catalogRequests, 1, 'Settings and the workspace share one pending provider catalog request')
  const capture = (state: string, width: number, height: number) => destination && page.screenshot({
    path: join(destination, `${browserKind.name()}-${scheme}-${state}-${width}x${height}.png`), animations: 'disabled', caret: 'hide',
  })
  await dialog.getByLabel('Show in-app notifications for other threads').check()
  await wait(watching.promise, 'the notification feed')
  for (const [width, height] of viewports) {
    await page.setViewportSize({ width, height })
    assert.ok(await preference.isVisible())
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await capture('settings', width, height)
  }
  await dialog.getByRole('button', { name: 'Close settings' }).click()
  await page.waitForURL(base + '/s/' + foreground)
  await dispatch({ type: 'session.turn.start', sessionId: background, text: 'Ask for approval' })
  const card = page.getByRole('complementary', { name: 'Thread notification' })
  await card.getByText('Approval needed', { exact: true }).waitFor()
  assert.ok(!(await card.textContent())?.includes('Private approval detail'))
  for (const [width, height] of viewports) {
    await page.setViewportSize({ width, height })
    const action = await card.getByRole('link', { name: 'Open thread' }).boundingBox()
    assert.ok(action && action.x >= 0 && action.x + action.width <= width && action.y + action.height <= height)
    await capture('approval', width, height)
  }
  const request = host.engine.current.sessions.get(background)?.pendingApprovals[0]
  assert.ok(request)
  await dispatch({ type: 'session.approval.respond', sessionId: background, approvalId: request.approvalId, decision: 'allowed', scope: 'once' })
  await card.getByText('Thread completed', { exact: true }).waitFor()
  const destinationCatalog = page.waitForResponse(response => isCatalog(response.url()) && response.ok())
  await card.getByRole('link', { name: 'Open thread' }).click()
  await page.waitForURL(base + '/s/' + background)
  await page.getByText('Fixture reply', { exact: true }).waitFor()
  assert.equal(await card.isVisible(), false)

  await destinationCatalog
  watching = Promise.withResolvers<void>()
  await page.goto(settingsAddress(background), { waitUntil: 'domcontentloaded' })
  await preference.waitFor()
  await wait(watching.promise, 'the notification feed after reload')
  assert.equal(await card.isVisible(), false)
  assert.equal(await dialog.getByLabel('Show in-app notifications for other threads').isChecked(), true)
  await preference.selectOption('notifications')
  await dialog.getByRole('button', { name: 'Allow notifications' }).click()
  await dialog.getByText('Notifications are allowed.', { exact: true }).waitFor()
  await dialog.getByLabel('Skip system notifications for finished turns').check()
  await dialog.getByRole('button', { name: 'Close settings' }).click()
  await page.evaluate(() => sessionStorage.setItem('simulate-background', 'true'))
  // A finished turn stays quiet, and the failure after it still alerts.
  await dispatch({ type: 'session.turn.start', sessionId: foreground, text: 'Finish quietly' })
  while (host.engine.current.sessions.get(foreground)?.turns.at(-1)?.status !== 'complete') await Bun.sleep(25)
  await dispatch({ type: 'session.turn.start', sessionId: foreground, text: 'Fail fixture' })
  await page.waitForFunction(() => Boolean((globalThis as any).fixtureNotification))
  assert.deepEqual(messages, [{ title: 'Thread failed', body: 'Finish quietly', tag: 'harness-thread-' + foreground }])
  await page.evaluate(() => (globalThis as any).fixtureNotification.dispatchEvent(new Event('click')))
  await page.waitForURL(base + '/s/' + foreground)
  watching = Promise.withResolvers<void>()
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.locator('[data-nav-settings]').click()
  await dialog.getByRole('button', { name: 'Notifications', exact: true }).click()
  await preference.selectOption('sound')
  await wait(watching.promise, 'the sound-only feed')
  await dialog.getByRole('button', { name: 'Close settings' }).click()
  await page.waitForURL(base + '/s/' + foreground)
  await dispatch({ type: 'session.turn.start', sessionId: background, text: 'Complete sound fixture' })
  await wait(heardSound.promise, 'a sound cue')
  assert.equal(messages.length, 1)
  await page.evaluate(() => sessionStorage.removeItem('simulate-background'))
  await dispatch({ type: 'session.turn.start', sessionId: background, text: 'Ask for input' })
  await card.getByText('Input needed', { exact: true }).waitFor()
  assert.ok(!(await card.textContent())?.includes('Private fixture question'))
  const inputThreadCatalog = page.waitForResponse(response => isCatalog(response.url()) && response.ok())
  await card.getByRole('link', { name: 'Open thread' }).click()
  await page.waitForURL(base + '/s/' + background)
  await page.getByText('Private fixture question', { exact: true }).first().waitFor()
  assert.equal(await card.isVisible(), false)

  await inputThreadCatalog
  const navigationTitle = 'Review release checks and follow up on workspace changes'
  await dispatch({ type: 'session.organize', sessionId: foreground, action: 'rename', title: navigationTitle })
  for (const [route, heading, controls] of [
    ['issues', 'Issues', '[data-issue-filters]'],
    ['pull-requests', 'Pull requests', '[data-pr-filters]'],
    ['workflows', 'Workflows', '[data-workflow-tabs]'],
  ]) {
    watching = Promise.withResolvers<void>()
    const workspace = await page.goto(base + '/' + route + '?profile=' + workspaceId, { waitUntil: 'domcontentloaded' })
    assert.equal(workspace?.status(), 200)
    const header = page.getByRole('heading', { name: heading, exact: true, level: 1 })
    await header.waitFor()
    await wait(watching.promise, 'thread alerts on ' + heading)
    assert.equal(await card.isVisible(), false)
    await dispatch({ type: 'session.turn.start', sessionId: foreground, text: 'Complete while browsing ' + heading })
    await card.getByText('Thread completed', { exact: true }).waitFor()
    assert.equal(await card.getByText(navigationTitle, { exact: true }).count(), 1)
    const action = card.getByRole('link', { name: 'Open thread' })
    assert.equal(await action.getAttribute('href'), '/s/' + foreground)
    for (const [width, height] of viewports) {
      await page.setViewportSize({ width, height })
      const [link, title, notice, toolbar] = await Promise.all([
        action.boundingBox(), header.boundingBox(), card.boundingBox(), page.locator(controls).boundingBox(),
      ])
      assert.ok(link && title && link.x >= 0 && link.x + link.width <= width && link.y >= title.y + title.height && link.y + link.height <= height)
      assert.ok(notice && toolbar && notice.y + notice.height <= toolbar.y, 'The alert leaves page controls accessible')
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      await capture(route, width, height)
    }
    if (route === 'workflows') {
      const openedCatalog = page.waitForResponse(response => isCatalog(response.url()) && response.ok())
      await action.click()
      await page.waitForURL(base + '/s/' + foreground)
      await page.getByText('Complete while browsing Workflows', { exact: true }).waitFor()
      await openedCatalog
    }
    else {
      const dismiss = card.getByRole('button', { name: 'Dismiss thread notification' })
      await dismiss.focus()
      await dismiss.press('Enter')
      assert.equal(await card.isVisible(), false)
      assert.equal(await page.getByRole('link', { name: 'Workspace', exact: true }).evaluate(element => element === document.activeElement), true)
    }
  }

  const recoverTitle = 'Recover a completion across an offline page change'
  await dispatch({ type: 'session.organize', sessionId: foreground, action: 'rename', title: recoverTitle })
  const observedCompletion = Promise.withResolvers<void>()
  const receipt = (event: MessageEvent) => {
    const frame = decode(new Uint8Array(event.data as ArrayBuffer)) as { t: string, sessionId?: number, event?: { sessionId: number, payload: { type: string } } }
    if (frame.t === 'event' && frame.event?.sessionId === foreground && frame.event.payload.type === 'turn.completed')
      observedCompletion.resolve()
  }
  actor.addEventListener('message', receipt)
  actor.send(encode({ t: 'subscribe', sessionId: foreground, sinceSeq: host.engine.current.sessions.get(foreground)?.lastSeq ?? 0 }))
  offline = true
  await disconnect()
  await dispatch({ type: 'session.turn.start', sessionId: foreground, text: recoverTitle })
  await wait(observedCompletion.promise, 'a completed turn while the browser is offline')
  actor.removeEventListener('message', receipt)
  const issues = base + '/issues?profile=' + workspaceId
  await page.goto(issues, { waitUntil: 'domcontentloaded' })
  assert.equal(await card.isVisible(), false)
  watching = Promise.withResolvers<void>()
  offline = false
  await wait(watching.promise, 'the resumed feed after navigating offline')
  await card.getByText(recoverTitle, { exact: true }).waitFor()
  assert.equal(await card.getByRole('link', { name: 'Open thread' }).getAttribute('href'), '/s/' + foreground)
  await capture('recovered-on-issues', 360, 800)
  watching = Promise.withResolvers<void>()
  await page.reload({ waitUntil: 'domcontentloaded' })
  await wait(watching.promise, 'the feed after opening the same page again')
  assert.equal(await card.isVisible(), false)
  assert.deepEqual(errors, [])

  const mobileTarget = derivedId('mobile-notification-thread')
  await host.engine.dispatch({ id: 'mobile-notification-thread', at: Date.now(), command: { type: 'session.create', workspaceId, driverKind: 'codex' } })
  const mobile = await browser.newPage({ colorScheme: scheme, reducedMotion: 'reduce', viewport: { width: 390, height: 844 } })
  const mobileErrors: string[] = []
  mobile.on('pageerror', error => mobileErrors.push(error.message))
  await mobile.addInitScript(() => {
    const fixture = window as unknown as { craft?: unknown, installFixtureCraft?: () => void }
    fixture.installFixtureCraft = () => {
      fixture.craft = {
        platform: 'ios',
        capabilities: { localNotifications: true },
        permissions: {
          async check() { return sessionStorage.getItem('fixture-notification-permission') ?? 'undetermined' },
          async request() {
            sessionStorage.setItem('fixture-notification-permission', 'granted')
            return 'granted'
          },
        },
        notifications: {
          supportsSilent: true,
          async schedule(notice: unknown) { sessionStorage.setItem('fixture-mobile-notice', JSON.stringify(notice)) },
          onTap(callback: (data: unknown) => void) {
            const listener = (event: Event) => callback((event as CustomEvent).detail)
            window.addEventListener('craftNotificationResponse', listener)
            setTimeout(() => {
              const pending = sessionStorage.getItem('fixture-launch-tap')
              if (!pending) return
              sessionStorage.removeItem('fixture-launch-tap')
              callback(JSON.parse(pending))
            }, 0)
            return () => window.removeEventListener('craftNotificationResponse', listener)
          },
        },
      }
      window.dispatchEvent(new CustomEvent('craftReady'))
    }
    if (sessionStorage.getItem('fixture-launch-tap')) fixture.installFixtureCraft()
  })
  await mobile.goto(settingsAddress(foreground), { waitUntil: 'domcontentloaded' })
  const mobileSettings = mobile.getByRole('dialog', { name: 'Settings' })
  await mobileSettings.getByLabel('Thread notifications', { exact: true }).selectOption('notifications')
  await mobile.evaluate(() => (window as Window & { installFixtureCraft?: () => void }).installFixtureCraft?.())
  await mobileSettings.getByRole('button', { name: 'Allow notifications' }).click()
  await mobileSettings.getByText('Notifications are allowed.', { exact: true }).waitFor()
  await mobileSettings.getByRole('button', { name: 'Close settings' }).click()
  await mobile.waitForURL(base + '/s/' + foreground)
  await mobile.evaluate(() => { Object.defineProperty(document, 'hasFocus', { value: () => false }) })
  const mobilePrompt = 'Open the mobile notification thread'
  await dispatch({ type: 'session.turn.start', sessionId: mobileTarget, text: mobilePrompt })
  await mobile.waitForFunction(id => JSON.parse(sessionStorage.getItem('fixture-mobile-notice') ?? 'null')?.id === id, 'harness-thread-' + mobileTarget)
  const posted = await mobile.evaluate(() => JSON.parse(sessionStorage.getItem('fixture-mobile-notice') ?? 'null'))
  assert.equal(posted.silent, true)
  assert.deepEqual(posted.data, { kind: 'harness-thread', origin: base, notificationId: 'harness-thread-' + mobileTarget })
  await mobile.evaluate(data => window.dispatchEvent(new CustomEvent('craftNotificationResponse', { detail: { ...data, origin: 'https://outside.example.test' } })), posted.data)
  assert.equal(mobile.url(), base + '/s/' + foreground)
  await mobile.evaluate(data => sessionStorage.setItem('fixture-launch-tap', JSON.stringify(data)), posted.data)
  await mobile.reload({ waitUntil: 'domcontentloaded' })
  await mobile.waitForURL(base + '/s/' + mobileTarget)
  await mobile.locator('[data-user-prompt]').getByText(mobilePrompt, { exact: true }).waitFor()
  if (destination) await mobile.screenshot({ path: join(destination, `${browserKind.name()}-${scheme}-mobile-notification-thread-390x844.png`), animations: 'disabled' })
  assert.deepEqual(mobileErrors, [])
  await mobile.close()
  console.log('PASS thread notifications', browserKind.name(), scheme)
}
finally {
  actor.close()
  await browser.close()
  host.stop()
  rmSync(dir, { recursive: true, force: true })
}
