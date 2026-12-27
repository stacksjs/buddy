import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, webkit } from 'playwright-core'
import type { Page } from 'playwright-core'
import type { Command } from '../packages/contract/src/index'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'

// Open a thread in its own window, work in both, and bring it back.
const root = mkdtempSync(join(tmpdir(), 'harness-thread-windows-'))
const projects = ['api'].map(name => join(root, name))
for (const path of projects) mkdirSync(path)
const databasePath = join(root, 'fixture.sqlite')
{
  using db = new Database(databasePath)
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
}
const host = await serve({ port: 0, databasePath, resolveDriver: () => ({
  kind: 'claude',
  async probe() { return { status: 'ready' } },
  async create() {
    return {
      async *startTurn() {
        yield { type: 'turn-complete', finalResponse: 'Understood.', tokensIn: 1, tokensOut: 1, costMicros: 0 }
      },
      async respondApproval() {},
      async interrupt() {},
      async stop() {},
    }
  },
}) })
const output = process.env.HARNESS_SCREENSHOT_DIR
if (output) mkdirSync(output, { recursive: true })
const engine = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const browser = await engine.launch(process.env.HARNESS_BROWSER_PATH ? { executablePath: process.env.HARNESS_BROWSER_PATH } : {})

try {
  let next = 0
  const send = async (command: Command) => {
    const id = `threads-${++next}`
    await host.engine.dispatch({ id, at: Date.now(), command })
    return derivedId(id)
  }
  const [path] = projects
  await send({ type: 'workspace.register', path: path!, trusted: true })
  const workspaceId = [...host.engine.current.workspaces.keys()][0]!
  const ids: number[] = []
  for (const title of ['Fix sign-in', 'Update the landing page']) {
    const sessionId = await send({ type: 'session.create', workspaceId, driverKind: 'claude' })
    await send({ type: 'session.organize', sessionId, action: 'rename', title })
    ids.push(sessionId)
  }
  const [first, second] = ids as [number, number]

  const base = 'http://127.0.0.1:' + host.server.port
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light', reducedMotion: 'reduce' })
  context.setDefaultTimeout(8000)
  context.setDefaultNavigationTimeout(30_000)
  const errors: string[] = []
  const page = await context.newPage()
  const ready = async (target: Page) => {
    await target.waitForFunction(() => document.documentElement.dataset.harnessKeyboard === 'ready')
    await target.locator('[data-composer][data-session-online="true"]').waitFor()
  }
  const watch = (target: Page) => {
    target.on('pageerror', error => errors.push(error.message))
    target.on('console', message => { if (message.type() === 'error' && message.text().includes('will not hydrate')) errors.push(message.text()) })
  }
  watch(page)
  await page.goto(`${base}/s/${first}`)
  await ready(page)
  const message = (target: Page) => target.getByRole('textbox', { name: 'Message' })
  await message(page).fill('A draft from the main window')

  const popOut = async (open: () => Promise<unknown>) => {
    const [child] = await Promise.all([context.waitForEvent('page'), open()])
    watch(child)
    await child.waitForURL(`${base}/s/${first}?window=thread`)
    await ready(child)
    return child
  }
  let child = await popOut(async () => {
    await page.locator('[data-thread-actions-trigger]').click()
    await page.getByRole('button', { name: 'Open in its own window' }).click()
  })
  const out = page.getByRole('heading', { name: 'This thread is in its own window' })
  await out.waitFor()
  assert.equal(await child.locator('[data-harness-sidebar]').count(), 0, 'The thread window has a sidebar')
  assert.equal(await message(child).inputValue(), 'A draft from the main window')
  if (output) {
    await page.screenshot({ path: join(output, 'thread-windows-main.png') })
    await child.screenshot({ path: join(output, 'thread-windows-child.png') })
  }

  // Both windows stay usable: one thread each, and one editor per thread.
  assert.equal(await page.locator('[data-workspace-lane]').evaluate(lane => (lane as HTMLElement).inert), true)
  await message(child).fill('Sent from the thread window')
  await message(child).press('Control+Enter')
  await child.getByText('Understood.').waitFor()
  assert.equal(child.url(), `${base}/s/${first}?window=thread`, 'The thread window left its thread')
  await page.locator(`a[data-sidebar-item][href="/s/${second}"]`).click()
  await page.waitForURL(`${base}/s/${second}`)
  await ready(page)
  assert.equal(await out.isVisible(), false)

  // Anything else opens in the main window.
  await child.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('dialog', { name: 'Settings' }).waitFor()
  assert.equal(child.url(), `${base}/s/${first}?window=thread`)
  await page.keyboard.press('Escape')
  await page.getByRole('dialog', { name: 'Settings' }).waitFor({ state: 'hidden' })
  await message(child).fill('Then start another')
  await message(child).press('Control+Alt+Enter')
  await page.waitForURL(url => url.pathname === '/' && url.searchParams.has('draft'))
  assert.equal(child.url(), `${base}/s/${first}?window=thread`)

  // Closing the window, or either way back, returns the thread with its draft.
  await child.locator('[data-session-state][data-state="idle"]').waitFor({ state: 'attached' })
  await message(child).fill('Keep this draft')
  await page.goto(`${base}/s/${first}`)
  await out.waitFor()
  await Promise.all([child.waitForEvent('close'), page.getByRole('button', { name: 'Bring back here' }).click()])
  await out.waitFor({ state: 'hidden' })
  await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')?.value === 'Keep this draft')
  await ready(page)

  child = await popOut(() => page.keyboard.press('Control+Alt+o'))
  await out.waitFor()
  await page.locator(`a[data-sidebar-item][href="/s/${second}"]`).click()
  await page.waitForURL(`${base}/s/${second}`)
  await Promise.all([child.waitForEvent('close'), child.getByRole('button', { name: 'Return to the main window' }).first().click()])
  await page.waitForURL(`${base}/s/${first}`)
  await ready(page)
  assert.equal(await out.isVisible(), false)

  child = await popOut(() => page.keyboard.press('Control+Alt+o'))
  await out.waitFor()
  await child.close()
  await out.waitFor({ state: 'hidden' })

  // With no main window left, the thread window takes its place.
  child = await popOut(async () => { await ready(page); await page.keyboard.press('Control+Alt+o') })
  await page.close()
  await child.getByRole('button', { name: 'Return to the main window' }).first().click()
  await child.waitForURL(`${base}/s/${first}`)
  await child.locator('[data-harness-sidebar]').waitFor()

  assert.deepEqual(errors, [])
  console.log('THREAD WINDOWS PASS', engine.name(), process.env.HARNESS_COLOR_SCHEME ?? 'light')
}
finally {
  await browser.close()
  host.stop()
  rmSync(root, { recursive: true, force: true })
}
process.exit(0)
