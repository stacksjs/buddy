import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, webkit } from 'playwright-core'
import type { Command } from '../packages/contract/src/index'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'

// Comment on one changed line and on a range, by mouse and keyboard, and check
// the message those comments are sent in.
const root = mkdtempSync(join(tmpdir(), 'harness-diff-comments-'))
const projectPath = join(root, 'Changed project')
mkdirSync(projectPath)
const git = (...args: string[]) => execFileSync('git', ['-C', projectPath, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', '-c', 'commit.gpgsign=false', ...args])
git('init', '-q', '-b', 'main')
writeFileSync(join(projectPath, 'a.ts'), 'const a = 1\nconst b = 2\nexport { a, b }\n')
git('add', '.')
git('commit', '-qm', 'Start')
writeFileSync(join(projectPath, 'a.ts'), 'const a = 1\nconst b = 3\nconst c = 4\nexport { a, b }\n')
const databasePath = join(root, 'fixture.sqlite')
{
  using db = new Database(databasePath)
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
}
const prompts: string[] = []
const host = await serve({ port: 0, databasePath, resolveDriver: () => ({
  kind: 'claude',
  async probe() { return { status: 'ready' } },
  async create() {
    return {
      async *startTurn(input) {
        prompts.push(input.text)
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
const waitUntil = async (what: string, ready: () => boolean) => {
  for (let attempt = 0; attempt < 100 && !ready(); attempt++) await Bun.sleep(50)
  assert.ok(ready(), what)
}

try {
  let next = 0
  const send = async (command: Command) => {
    const id = `diff-comments-${++next}`
    await host.engine.dispatch({ id, at: Date.now(), command })
    return derivedId(id)
  }
  await send({ type: 'workspace.register', path: projectPath, trusted: true })
  const workspace = [...host.engine.current.workspaces.values()].find(row => row.path.endsWith('Changed project'))!
  const sessionId = await send({ type: 'session.create', workspaceId: workspace.id, driverKind: 'claude' })

  const base = 'http://127.0.0.1:' + host.server.port
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, colorScheme: process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light', reducedMotion: 'reduce' })
  page.setDefaultTimeout(15_000)
  page.setDefaultNavigationTimeout(60_000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => { if (message.type() === 'error' && message.text().includes('will not hydrate')) errors.push(message.text()) })
  await page.goto(`${base}/s/${sessionId}`)
  await page.waitForLoadState('load')
  await page.getByRole('button', { name: 'Show changes' }).click()
  const changes = page.getByRole('region', { name: 'Changes', exact: true })
  const message = page.locator('textarea[data-prompt]')
  const comment = changes.getByRole('textbox', { name: 'Comment on the selected lines' })
  const line = (side: string, number: number) => changes.getByRole('button', { name: `${side} line ${number}`, exact: true })
  const pressed = () => changes.locator('[data-diff-line-number][aria-pressed="true"]:visible').count()

  // One line, then Shift for a range. The other side starts a new selection.
  await line('After', 2).click()
  await changes.getByText('After line 2 · a.ts').waitFor()
  await line('After', 4).click({ modifiers: ['Shift'] })
  await changes.getByText('After lines 2-4 · a.ts').waitFor()
  assert.equal(await pressed(), 3)
  await line('Before', 2).click({ modifiers: ['Shift'] })
  await changes.getByText('Before line 2 · a.ts').waitFor()

  const add = changes.getByRole('button', { name: 'Add to message' })
  assert.equal(await add.isDisabled(), true)
  await comment.fill('Why was this removed?')
  await add.click()
  await changes.getByText('Added to your message.').waitFor()
  assert.equal(await comment.inputValue(), '')

  // The keyboard reaches the same range and sends the comment.
  assert.equal(await line('Before', 2).evaluate(element => element === document.activeElement), true)
  await line('After', 2).click()
  await page.keyboard.press('Shift+ArrowDown')
  await changes.getByText('After lines 2-3 · a.ts').waitFor()
  await comment.fill('Group these constants.')
  if (output) await page.screenshot({ path: join(output, 'diff-comments.png'), animations: 'disabled' })
  await comment.press('Control+Enter')
  const expected = '[a.ts](a.ts), old line 2:\n```diff\n-const b = 2\n```\nWhy was this removed?\n\n[a.ts](a.ts), lines 2-3:\n```diff\n+const b = 3\n+const c = 4\n```\nGroup these constants.\n'
  assert.equal(await message.inputValue(), expected)

  // A phone keeps the field and button usable without sideways scrolling.
  await page.setViewportSize({ width: 390, height: 844 })
  await comment.scrollIntoViewIfNeeded()
  const box = (await add.boundingBox())!
  assert.ok(box.height >= 44 && box.x >= 0 && box.x + box.width <= 390, 'the button fits the phone')
  if (output) await page.screenshot({ path: join(output, 'diff-comments-phone.png'), animations: 'disabled' })
  await page.setViewportSize({ width: 1280, height: 860 })

  await page.locator('[data-send]').click()
  await waitUntil('the agent gets the comments', () => prompts.length === 1)
  assert.equal(prompts[0]!.trim(), expected.trim())
  assert.deepEqual(errors, [])
  console.log('DIFF COMMENTS PASS', engine.name(), process.env.HARNESS_COLOR_SCHEME ?? 'light')
}
finally {
  await browser.close()
  host.stop()
  rmSync(root, { recursive: true, force: true })
}
process.exit(0)
