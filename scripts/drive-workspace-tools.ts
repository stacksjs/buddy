/** Drives workspace tools and recent-thread switching in a real browser against a scratch project. */
import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, webkit } from 'playwright-core'
import { snoozeUntilWoken } from '../packages/contract/src/index'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'
import { renderTranscriptMarkdown } from '../packages/server/src/transcript-markdown'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-workspace-tools-')))
const databasePath = join(root, 'fixture.sqlite')
const workspacePath = join(root, 'Tools project')
mkdirSync(join(workspacePath, 'src'), { recursive: true })
const source = Array.from({ length: 40 }, (_, index) => `const row${index + 1} = ${index + 1}`).join('\n')
writeFileSync(join(workspacePath, 'src', 'rows.ts'), source)
// "你好,世界。" and a second sentence, saved as GBK.
writeFileSync(join(workspacePath, 'novel.txt'), Buffer.from('xOO6wyzKwL3noaPV4srH0ru49tbQzsTOxLz+oaMK', 'base64'))
{
  using database = new Database(databasePath)
  database.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  database.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  database.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  database.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
}
process.env.HARNESS_TERMINAL_SHELL = '/bin/bash'
process.env.HISTFILE = join(root, 'bash-history')
const server = await serve({ port: 0, databasePath, resolveDriver: kind => ({
  kind,
  probe: async () => ({ status: 'ready', models: kind !== 'codex' ? [] : [{
    id: 'fixture', name: 'Fixture', isDefault: true, reasoningEfforts: ['low', 'medium', 'high'], defaultReasoningEffort: 'medium', speedTiers: [],
  }] }),
  create: async () => { throw new Error('This drive starts no turns.') },
}) })
const engine = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const colorScheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
const output = process.env.HARNESS_SCREENSHOT_DIR
if (output) mkdirSync(output, { recursive: true })
// HARNESS_BROWSER_PATH runs an installed Chromium instead of Playwright's download.
const browser = await engine.launch({ executablePath: process.env.HARNESS_BROWSER_PATH })
try {
  const at = Date.now()
  const dispatch = (id: string, command: Parameters<typeof server.engine.dispatch>[0]['command']) => server.engine.dispatch({ id, at, command })
  await dispatch('tools-project', { type: 'workspace.register', path: workspacePath, trusted: true })
  await dispatch('tools-session', { type: 'session.create', workspaceId: derivedId('tools-project'), driverKind: 'codex' })
  await dispatch('tools-second', { type: 'session.create', workspaceId: derivedId('tools-project'), driverKind: 'codex' })
  await dispatch('tools-third', { type: 'session.create', workspaceId: derivedId('tools-project'), driverKind: 'codex' })
  for (const [id, title] of [['tools-session', 'First thread'], ['tools-second', 'Second thread'], ['tools-third', 'Third thread']] as const)
    await dispatch('rename-' + id, { type: 'session.organize', sessionId: derivedId(id), action: 'rename', title })
  const base = 'http://127.0.0.1:' + server.server.port
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme, reducedMotion: 'reduce' })
  page.setDefaultTimeout(15_000)
  page.setDefaultNavigationTimeout(60_000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true, value: { writeText: async (text: string) => { sessionStorage.setItem('copied', text) } },
    })
  })
  const copied = () => page.evaluate(() => sessionStorage.getItem('copied'))
  async function capture(name: string) {
    if (output) await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled' })
  }
  await page.goto(base + '/s/' + derivedId('tools-session'))
  const composer = page.locator('[data-prompt]')
  await composer.waitFor()

  // Files
  const files = page.locator('#harness-workspace-files')
  await page.locator('[data-header-files]').click()
  await files.locator('[data-file-path="src"]').hover()
  await files.getByRole('button', { name: 'Copy path of src', exact: true }).click()
  await files.getByText('Path copied.').waitFor()
  assert.equal(await copied(), join(workspacePath, 'src'))
  await files.locator('[data-file-path="src"]').click()
  await files.locator('[data-file-path="src/rows.ts"]').click()
  await files.locator('[data-workspace-source-text]').filter({ hasText: 'row40' }).waitFor()
  await files.getByRole('button', { name: 'Copy file path', exact: true }).click()
  assert.equal(await copied(), join(workspacePath, 'src', 'rows.ts'))

  const quote = files.locator('[data-workspace-file-quote]')
  assert.equal(await quote.isVisible(), false)
  await files.getByRole('spinbutton', { name: 'Line number' }).fill('12')
  await files.getByRole('button', { name: 'Go', exact: true }).click()
  assert.equal(await quote.textContent(), 'Quote line 12')
  await page.evaluate((text) => {
    const node = document.querySelector('[data-workspace-source-text]')!.firstChild!
    const range = document.createRange()
    range.setStart(node, text.indexOf('row3 '))
    range.setEnd(node, text.indexOf('const row6 '))
    getSelection()!.removeAllRanges()
    getSelection()!.addRange(range)
  }, source)
  await quote.filter({ hasText: 'Quote lines 3-5' }).waitFor()
  await capture('files-quote')
  await quote.click()
  assert.equal(await composer.inputValue(), '[rows.ts](src/rows.ts), lines 3-5:\n```ts\nconst row3 = 3\nconst row4 = 4\nconst row5 = 5\n```\n')
  assert.ok(await composer.evaluate(element => element === document.activeElement))
  await page.reload()
  await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('[data-prompt]')?.value.includes('row5 = 5'))

  await page.locator('[data-header-files]').click()
  await files.locator('[data-file-path="novel.txt"]').click()
  await files.locator('[data-workspace-source-text]').filter({ hasText: '你好,世界。' }).waitFor()
  await capture('files-gbk')
  await page.setViewportSize({ width: 390, height: 844 })
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await capture('files-phone')
  await page.setViewportSize({ width: 1440, height: 900 })
  await files.getByRole('button', { name: 'Close workspace files' }).click()

  // Terminal
  await page.locator('[data-header-terminal]').click()
  const terminal = page.locator('[data-terminal-host]').first()
  const screen = terminal.locator('[data-terminal-screen]')
  await screen.filter({ hasText: /\S/ }).waitFor()
  await terminal.focus()
  await page.keyboard.type('for i in $(seq 1 200); do echo "line $i needle"; done; echo finished')
  await page.keyboard.press('Enter')
  await screen.filter({ hasText: 'line 200 needle' }).waitFor()
  await terminal.focus()
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+f' : 'Alt+Shift+F')
  const find = page.getByRole('search', { name: 'Find in terminal' })
  const field = find.getByRole('searchbox')
  await field.fill('NEEDLE')
  await find.getByRole('status').filter({ hasText: /^(20[1-9])\/\1$/ }).waitFor()
  const current = () => page.evaluate(() => {
    const [range] = [...CSS.highlights.get('harness-terminal-find-current')!] as Range[]
    return range?.startContainer.parentElement?.closest('[data-terminal-screen]') ? range.toString() : ''
  })
  assert.equal(await current(), 'needle')
  const scrolled = () => terminal.evaluate(element => element.scrollTop)
  const bottom = await scrolled()
  for (let step = 0; step < 60; step++) await field.press('Enter')
  assert.ok(await scrolled() < bottom, 'stepping back scrolls into history')
  await capture('terminal-find')
  await field.press('Shift+Enter')
  await field.fill('no such output')
  await find.getByRole('status').filter({ hasText: '0/0' }).waitFor()
  assert.ok(await find.getByRole('button', { name: 'Next match' }).isDisabled())
  // A word the terminal's edge cuts in two is still one word.
  await terminal.focus()
  await page.keyboard.type('printf "%$((COLUMNS - 4))s%s\\n" cut inhalf')
  await page.keyboard.press('Enter')
  await field.fill('cutinhalf')
  await find.getByRole('status').filter({ hasText: '1/1' }).waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await capture('terminal-find-phone')
  await page.setViewportSize({ width: 1440, height: 900 })
  await field.press('Escape')
  assert.equal(await find.isVisible(), false)
  // Focus goes back once the search has left the page.
  await page.waitForFunction(() => document.activeElement?.matches('[data-terminal-host]'))
  assert.equal(await page.evaluate(() => CSS.highlights.has('harness-terminal-find-result')), false)

  // Recent threads. Browsers keep Control+Tab, so this one is a saved shortcut.
  await page.evaluate(() => localStorage.setItem('harness.keybindings.v1', JSON.stringify({ 'thread.recentNext': 'Ctrl+Tab', 'thread.recentPrevious': 'Ctrl+Shift+Tab' })))
  const visit = async (id: string) => {
    await page.goto(base + '/s/' + derivedId(id))
    await page.locator('html[data-harness-keyboard="ready"]').waitFor()
  }
  const arrived = (id: string) => page.waitForURL(base + '/s/' + derivedId(id))
  await visit('tools-second')
  await visit('tools-third')
  const recent = page.locator('[data-recent-threads]')
  const selected = recent.locator('[aria-selected="true"]')
  await composer.focus()
  await page.keyboard.down('Control')
  await page.keyboard.press('Tab')
  await selected.filter({ hasText: 'Second thread' }).waitFor()
  await capture('recent-threads')
  await page.keyboard.press('Tab')
  await selected.filter({ hasText: 'First thread' }).waitFor()
  await page.keyboard.press('Escape')
  await recent.waitFor({ state: 'hidden' })
  await page.keyboard.up('Control')
  assert.equal(page.url(), base + '/s/' + derivedId('tools-third'))
  await page.keyboard.press('Control+Tab')
  await arrived('tools-second')
  await page.locator('html[data-harness-keyboard="ready"]').waitFor()
  await page.keyboard.press('Control+Tab')
  await arrived('tools-third')
  await page.locator('html[data-harness-keyboard="ready"]').waitFor()

  // Copy a table for chat apps: aligned text, and a code block where rich text is accepted.
  const chatTable = await page.evaluate(async (html) => {
    const codec = performance.getEntriesByType('resource').find(entry => /\/codec\.[0-9a-f]+\.js/u.test(entry.name))!.name
    const { useTranscriptControl } = await import(codec)
    const written: Record<string, string> = {}
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { async write([item]: ClipboardItem[]) {
      for (const type of item!.types) written[type] = await (await item!.getType(type)).text()
    } } })
    const holder = document.createElement('div')
    holder.innerHTML = html
    document.body.append(holder)
    await useTranscriptControl(holder.querySelector('[data-copy-table="chat"]'))
    holder.remove()
    return written
  }, renderTranscriptMarkdown('| Name | Count |\n| --- | ---: |\n| `a<b` | 7 |\n| **城市** | 12 |'))
  const aligned = 'Name  Count\n----  -----\na<b       7\n城市     12'
  assert.equal(chatTable['text/plain'], '```\n' + aligned + '\n```')
  assert.ok(chatTable['text/html']?.endsWith('<pre>' + aligned.replace('<', '&lt;') + '</pre>'))

  // Snooze without a wake time
  await page.locator('[data-thread-actions-trigger]').click()
  await page.getByRole('button', { name: 'Snooze', exact: true }).click()
  await capture('snooze')
  await page.getByRole('button', { name: 'Until I wake it' }).click()
  await page.locator(`[data-section-id^="snoozed-"] a[href="/s/${derivedId('tools-third')}"]`).waitFor({ state: 'attached' })
  assert.equal(server.engine.current.sessions.get(derivedId('tools-third'))?.navigation?.snoozedUntil, snoozeUntilWoken)

  // Search archived threads
  await dispatch('archive-first', { type: 'session.organize', sessionId: derivedId('tools-session'), action: 'archive' })
  await dispatch('archive-second', { type: 'session.organize', sessionId: derivedId('tools-second'), action: 'archive' })
  await page.goto(base + '/settings/archived')
  const archived = page.locator('[data-archived-thread]')
  const archiveSearch = page.getByRole('searchbox', { name: 'Search archived threads' })
  await archiveSearch.fill('THREAD sec')
  await archived.filter({ hasText: 'First thread' }).waitFor({ state: 'hidden' })
  assert.ok(await archived.filter({ hasText: 'Second thread' }).isVisible())
  await capture('archived-search')
  await archiveSearch.fill('nothing like this')
  await page.getByText('No archived threads match.').waitFor()

  // Reasoning effort
  await dispatch('tools-model', { type: 'session.create', workspaceId: derivedId('tools-project'), driverKind: 'codex', model: 'fixture' })
  await visit('tools-model')
  const model = page.locator('[data-model-picker-trigger]')
  await model.filter({ hasText: 'Fixture' }).waitFor()
  await composer.focus()
  await page.keyboard.press('Control+Shift+Period')
  await model.filter({ hasText: 'High' }).waitFor()
  for (const label of ['Medium', 'Low', 'Low']) {
    await page.keyboard.press('Control+Shift+Comma')
    await model.filter({ hasText: label }).waitFor()
  }
  assert.equal(await composer.inputValue(), '')

  assert.deepEqual(errors, [])
  console.log(`workspace tools passed in ${engine.name()} ${colorScheme}`)
}
finally {
  await browser.close()
  server.stop()
  rmSync(root, { recursive: true, force: true })
}
