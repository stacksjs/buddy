import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, webkit } from 'playwright-core'
import type { Command } from '../packages/contract/src/index'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'

// Read files as formatted pages, edit one, and check what reaches the disk,
// including when the file changed while it was being edited.
const root = mkdtempSync(join(tmpdir(), 'harness-file-editor-'))
const projectPath = join(root, 'Edited project')
mkdirSync(projectPath)
writeFileSync(join(projectPath, 'README.md'), '# Reading list\n\nTwo **good** books.\n')
writeFileSync(join(projectPath, 'a.ts'), 'const a = 1\r\nconst b = 2\r\n')
writeFileSync(join(projectPath, 'chart.ipynb'), JSON.stringify({ cells: [{ cell_type: 'markdown', source: '## Sales' }, { cell_type: 'code', source: 'total()', execution_count: 2, outputs: [{ output_type: 'stream', text: '42' }] }] }))
const onDisk = (name: string) => readFileSync(join(projectPath, name), 'utf8')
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
const waitUntil = async (what: string, ready: () => boolean) => {
  for (let attempt = 0; attempt < 100 && !ready(); attempt++) await Bun.sleep(50)
  assert.ok(ready(), what)
}

try {
  let next = 0
  const send = async (command: Command) => {
    const id = `file-editor-${++next}`
    await host.engine.dispatch({ id, at: Date.now(), command })
    return derivedId(id)
  }
  await send({ type: 'workspace.register', path: projectPath, trusted: true })
  const workspace = [...host.engine.current.workspaces.values()].find(row => row.path.endsWith('Edited project'))!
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
  await page.getByRole('button', { name: 'Workspace files', exact: true }).click()
  const files = page.getByRole('region', { name: 'Files', exact: true })
  const entry = (name: string) => files.locator(`[data-workspace-file-row][data-file-path="${name}"]`)
  const editor = files.getByRole('textbox', { name: 'File text' })
  const button = (name: string) => files.getByRole('button', { name, exact: true })
  const open = async (name: string) => {
    if (await button('Back to files').isVisible()) await button('Back to files').click()
    await entry(name).click()
    await files.getByRole('heading', { name, exact: true }).waitFor()
  }

  // Markdown and notebooks open formatted, with their source one press away.
  await open('README.md')
  const formatted = files.frameLocator('iframe[title="File preview"]')
  await formatted.getByRole('heading', { name: 'Reading list' }).waitFor()
  if (output) await page.screenshot({ path: join(output, 'file-markdown.png'), animations: 'disabled' })
  await open('chart.ipynb')
  await formatted.getByRole('heading', { name: 'Sales' }).waitFor()
  await formatted.getByText('42').waitFor()

  // A save writes the file, keeps its line endings, and updates the page.
  await open('README.md')
  await button('Edit').click()
  assert.equal(await editor.evaluate(element => element === document.activeElement), true)
  await editor.fill('# Reading list\n\nThree books.\n')
  await files.getByText('Unsaved changes').waitFor()
  await editor.press('Control+s')
  await files.getByText('Saved.', { exact: true }).waitFor()
  assert.equal(onDisk('README.md'), '# Reading list\n\nThree books.\n')
  await button('Preview').click()
  await formatted.getByText('Three books.').waitFor()
  await open('a.ts')
  await button('Edit').click()
  await editor.fill('const a = 1\nconst b = 3\n')
  await button('Save').click()
  await files.getByText('Saved.', { exact: true }).waitFor()
  assert.equal(onDisk('a.ts'), 'const a = 1\r\nconst b = 3\r\n')

  // Unsaved text survives opening another file and reloading the page.
  await button('Edit').click()
  await editor.fill('const mine = 1\n')
  if (output) await page.screenshot({ path: join(output, 'file-editor.png'), animations: 'disabled' })
  await open('README.md')
  await formatted.getByText('Three books.').waitFor()
  await page.reload()
  await page.waitForLoadState('load')
  await page.getByRole('button', { name: 'Workspace files', exact: true }).click()
  await open('a.ts')
  assert.equal(await editor.inputValue(), 'const mine = 1\n')

  // The agent changed the file meanwhile: nothing is replaced until asked.
  writeFileSync(join(projectPath, 'a.ts'), 'const agent = 1\n')
  await button('Save').click()
  await files.getByText('This file changed since you started editing it.').waitFor()
  assert.equal(onDisk('a.ts'), 'const agent = 1\n')
  if (output) await page.screenshot({ path: join(output, 'file-conflict.png'), animations: 'disabled' })
  await button('Save mine anyway').click()
  await files.getByText('Saved.', { exact: true }).waitFor()
  assert.equal(onDisk('a.ts'), 'const mine = 1\n')

  await button('Edit').click()
  await editor.fill('throw away\n')
  await button('Discard').click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Discard changes' }).click()
  await editor.waitFor({ state: 'hidden' })
  assert.equal(onDisk('a.ts'), 'const mine = 1\n')

  // On a phone the editor fills the pane and its buttons are touch sized.
  await page.setViewportSize({ width: 390, height: 844 })
  await button('Edit').click()
  const bounds = (await button('Save').boundingBox())!
  assert.ok(bounds.height >= 44, 'Save is touch sized')
  if (output) await page.screenshot({ path: join(output, 'file-editor-phone.png'), animations: 'disabled' })
  assert.deepEqual(errors, [])
  console.log('FILE EDITOR PASS', engine.name(), process.env.HARNESS_COLOR_SCHEME ?? 'light')
}
finally {
  await browser.close()
  host.stop()
  rmSync(root, { recursive: true, force: true })
}
process.exit(0)
