import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, webkit } from 'playwright-core'
import type { Command } from '../packages/contract/src/index'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'

// The Changes pane says how every repository of a project stands, so nobody
// has to open each one to find the uncommitted work.
const root = mkdtempSync(join(tmpdir(), 'harness-project-repositories-'))
const projectPath = join(root, 'Shop')
const git = (cwd: string, ...args: string[]) => {
  const run = Bun.spawnSync(['git', '-C', cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', ...args])
  assert.ok(run.success, run.stderr.toString())
}
for (const name of ['api', 'docs', 'web']) {
  const path = join(projectPath, name)
  mkdirSync(path, { recursive: true })
  git(path, 'init', '-q', '-b', 'main')
  writeFileSync(join(path, 'shared.txt'), 'one\n')
  git(path, 'add', '.')
  git(path, 'commit', '-qm', 'Start')
}
writeFileSync(join(projectPath, 'api', 'shared.txt'), 'api change\n')
git(join(projectPath, 'web'), 'switch', '-qc', 'redesign')
git(join(projectPath, 'web'), 'commit', '-qm', 'Redesign', '--allow-empty')
git(join(projectPath, 'web'), 'branch', '--set-upstream-to=main', 'redesign')

const databasePath = join(root, 'fixture.sqlite')
{
  using db = new Database(databasePath)
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
}
const host = await serve({ port: 0, databasePath })
const output = process.env.HARNESS_SCREENSHOT_DIR
if (output) mkdirSync(output, { recursive: true })
const engine = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const browser = await engine.launch(process.env.HARNESS_BROWSER_PATH ? { executablePath: process.env.HARNESS_BROWSER_PATH } : {})

try {
  let next = 0
  const send = async (command: Command) => {
    const id = `repositories-drive-${++next}`
    await host.engine.dispatch({ id, at: Date.now(), command })
    return derivedId(id)
  }
  await send({ type: 'workspace.register', path: projectPath, trusted: true })
  const workspace = [...host.engine.current.workspaces.values()].find(row => row.path.endsWith('Shop'))!
  const sessionId = await send({ type: 'session.create', workspaceId: workspace.id, driverKind: 'claude' })
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, colorScheme: process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light', reducedMotion: 'reduce' })
  page.setDefaultTimeout(15_000)
  page.setDefaultNavigationTimeout(60_000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(`http://127.0.0.1:${host.server.port}/s/${sessionId}`)
  await page.locator('[data-header-pane][aria-controls="harness-changes"]').click()

  const changes = page.locator('[data-diff]')
  const summary = changes.getByText('3 repositories · 1 with changes · 1 ahead', { exact: true })
  await summary.waitFor()
  await summary.click()
  const list = changes.getByRole('list', { name: 'Project repositories' })
  const rows = async () => (await list.getByRole('button').allInnerTexts()).map(text => text.replace(/\s+/gu, ' ').trim())
  assert.deepEqual(await rows(), [
    'api main 1 unstaged · No upstream',
    'docs main Clean working tree · No upstream',
    'web redesign Clean working tree · 1 ahead',
  ])
  assert.equal(await list.locator('[aria-current="true"]').innerText().then(text => text.startsWith('api')), true)
  if (output) await page.screenshot({ path: join(output, 'project-repositories.png'), animations: 'disabled' })

  // Work that appears in another repository shows up without opening it.
  writeFileSync(join(projectPath, 'docs', 'guide.md'), 'new\n')
  await changes.getByRole('button', { name: 'Refresh changes' }).click()
  await changes.getByText('3 repositories · 2 with changes · 1 ahead', { exact: true }).waitFor()
  await list.getByRole('button', { name: /^docs/u }).click()
  assert.equal(await changes.getByRole('combobox', { name: 'Git repository' }).inputValue(), 'docs')
  await changes.getByText('guide.md').first().waitFor()
  await page.setViewportSize({ width: 390, height: 780 })
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  assert.ok(await list.getByRole('button').evaluateAll(buttons => buttons.every(button => button.getBoundingClientRect().height >= 44)))
  if (output) await page.screenshot({ path: join(output, 'project-repositories-phone.png'), animations: 'disabled' })
  assert.deepEqual(errors, [])
  console.log('PROJECT REPOSITORIES PASS', engine.name(), process.env.HARNESS_COLOR_SCHEME ?? 'light')
}
finally {
  await browser.close()
  await host.stop()
  rmSync(root, { recursive: true, force: true })
}
process.exit(0)
