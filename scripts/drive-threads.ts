import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, webkit } from 'playwright-core'
import type { Command } from '../packages/contract/src/index'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'

// Filter, group, tag, and archive threads together, and save the view.
const root = mkdtempSync(join(tmpdir(), 'harness-threads-'))
const projects = ['api', 'web'].map(name => join(root, name))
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
  const titles = ['Fix sign-in', 'Add {{ braces }} & <tags>', 'Update the landing page']
  for (const [index, path] of [projects[0]!, projects[0]!, projects[1]!].entries()) {
    const existing = () => [...host.engine.current.workspaces.values()].find(row => row.path.endsWith(path.slice(-4)))
    if (!existing()) await send({ type: 'workspace.register', path, trusted: true })
    const workspace = existing()!
    const sessionId = await send({ type: 'session.create', workspaceId: workspace.id, driverKind: index ? 'codex' : 'claude' })
    await send({ type: 'session.organize', sessionId, action: 'rename', title: titles[index]! })
  }

  const base = 'http://127.0.0.1:' + host.server.port
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, colorScheme: process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light', reducedMotion: 'reduce' })
  page.setDefaultTimeout(8000)
  page.setDefaultNavigationTimeout(60_000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => { if (message.type() === 'error' && message.text().includes('will not hydrate')) errors.push(message.text()) })
  await page.goto(base)
  await page.waitForLoadState('load')
  await page.getByRole('link', { name: 'Threads', exact: true }).click()
  await page.getByRole('heading', { name: 'Threads', level: 1 }).waitFor()
  await page.waitForLoadState('load')

  const row = (title: string) => page.getByRole('listitem').filter({ hasText: title })
  const rows = page.locator('[data-threads-row]')
  const status = page.locator('[data-threads-result]')
  assert.equal(await rows.count(), 3)
  // stx keeps user braces inert with an invisible word joiner between them.
  const shown = (await page.locator('[data-threads-link] strong').allTextContents()).map(text => text.replaceAll('\u2060', ''))
  assert.deepEqual(shown.sort(), [...titles].sort())

  const addTag = page.getByRole('button', { name: 'Add tag' })
  assert.equal(await addTag.count(), 0, 'actions wait for a selection')
  await page.getByRole('checkbox', { name: 'Select Fix sign-in' }).check()
  await page.getByRole('checkbox', { name: 'Select Update the landing page' }).check()
  await page.getByText('2 selected').waitFor()
  await page.getByPlaceholder('Tag', { exact: true }).fill('release')
  await page.keyboard.press('Enter')
  await status.getByText('2 threads tagged.').waitFor()
  await page.waitForLoadState('load')
  if (output) await page.screenshot({ path: join(output, 'threads.png') })

  await page.getByRole('combobox', { name: 'Group by' }).selectOption('tag')
  await page.getByRole('region', { name: 'No tags' }).waitFor()
  assert.equal(await page.getByRole('region', { name: 'release' }).getByRole('listitem').count(), 2)
  assert.equal(await status.count(), 0)
  await row('Fix sign-in').getByRole('link', { name: 'Show threads tagged release' }).click()
  await page.waitForURL(/tag=release/u)
  await page.waitForLoadState('load')
  assert.equal(await rows.count(), 2)

  await page.getByLabel('Saved thread views').click()
  await page.getByRole('button', { name: 'Save current view' }).click()
  await page.getByRole('textbox', { name: 'Name' }).fill('Release work')
  await page.getByRole('button', { name: 'Save view', exact: true }).click()
  await page.getByText('View saved.').waitFor()

  await page.getByRole('checkbox', { name: 'Select all' }).check()
  await page.getByText('2 selected').waitFor()
  await page.getByRole('button', { name: 'Archive' }).click()
  await status.getByText('2 threads archived.').waitFor()
  await page.getByText('No threads match.').waitFor()
  assert.equal([...host.engine.current.sessions.values()].filter(session => session.navigation?.archivedAt).length, 2)

  await page.goto(base + '/threads?state=archived')
  await page.waitForLoadState('load')
  await page.getByRole('checkbox', { name: 'Select all' }).check()
  await page.getByRole('button', { name: 'Restore' }).click()
  await status.getByText('2 threads restored.').waitFor()
  await page.waitForLoadState('load')
  await page.getByLabel('Saved thread views').click()
  await page.getByRole('button', { name: 'Release work' }).click()
  await page.waitForURL(/tag=release/u)
  await page.waitForLoadState('load')
  assert.equal(await rows.count(), 2)

  await page.setViewportSize({ width: 375, height: 812 })
  await page.goto(base + '/threads')
  await page.waitForLoadState('load')
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'The phone page scrolls sideways')
  if (output) await page.screenshot({ path: join(output, 'threads-phone.png') })
  await row('Fix sign-in').getByRole('link', { name: /Fix sign-in/u }).click()
  await page.waitForURL(/\/s\/\d+/u)

  // Send and go to the next thread, down the sidebar and into a new draft after the last.
  // The inbox sorts by what happened last, so this walks a project, where the order holds still.
  await page.context().addCookies([{ name: 'buddy_sidebar', value: 'projects', url: base }])
  await page.setViewportSize({ width: 1280, height: 860 })
  const listed = () => page.locator('a[data-sidebar-item][href^="/s/"]').evaluateAll(links => links.map(link => link.getAttribute('href')!))
  const message = page.getByRole('textbox', { name: 'Message' })
  const ready = async () => {
    await page.waitForFunction(() => document.documentElement.dataset.harnessKeyboard === 'ready')
    await page.locator('[data-composer][data-session-online="true"]').waitFor()
  }
  await page.goto(base + (await listed())[0])
  await ready()
  const order = await listed()
  assert.equal(order.length, 3)
  const parked = Number(order[1]!.split('/').at(-1))
  await send({ type: 'session.organize', sessionId: parked, action: 'settle' })
  await page.reload()
  await ready()
  assert.equal(await page.locator(`[data-section-id^="project-"] a[href="/s/${parked}"]`).count(), 0, 'The settled thread is still active')
  const prompts = (href: string) => host.engine.current.sessions.get(Number(href.split('/').at(-1)))!.turns.map(turn => turn.prompt)

  await message.fill('Reply and move on')
  await message.press('Control+Enter')
  await page.waitForURL(base + order[2], { timeout: 8000 })
  assert.deepEqual(prompts(order[0]!), ['Reply and move on'], 'The message did not reach the thread it was written in')
  await ready()
  assert.equal(await message.inputValue(), '')
  if (output) await page.screenshot({ path: join(output, 'threads-next.png') })
  await message.fill('Stay here')
  await message.press('Enter')
  await page.getByText('Understood.').waitFor()
  assert.equal(page.url(), base + order[2], 'Plain Enter left the thread')
  await page.locator('[data-session-state][data-state="idle"]').waitFor({ state: 'attached' })
  await message.fill('Last one')
  await message.press('Control+Enter')
  await page.waitForURL(url => url.pathname === '/' && Boolean(url.searchParams.get('draft')), { timeout: 8000 })
  assert.deepEqual(prompts(order[2]!), ['Stay here', 'Last one'])
  assert.deepEqual(prompts(order[1]!), [], 'A settled thread was not skipped')

  const blocked = await page.request.post(base + '/threads?profile=1', { form: { action: 'archive', thread: '1' }, headers: { origin: 'https://example.com' } })
  assert.equal(blocked.status(), 403)
  assert.deepEqual(errors, [])
  console.log('THREADS PASS', engine.name(), process.env.HARNESS_COLOR_SCHEME ?? 'light')
}
finally {
  await browser.close()
  host.stop()
  rmSync(root, { recursive: true, force: true })
}
process.exit(0)
