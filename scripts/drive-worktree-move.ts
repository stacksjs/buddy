import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, webkit } from 'playwright-core'
import type { Command } from '../packages/contract/src/index'
import { derivedId } from '../packages/engine/src/index'
import { agentToolsCommand } from '../packages/server/src/browser-mcp-servers'
import { serve } from '../packages/server/src/server'

// An agent moves its thread to a worktree. The user sees it waiting, then sees
// the thread continue there, with nothing in the project folder to undo.
const root = mkdtempSync(join(tmpdir(), 'harness-worktree-move-'))
const projectPath = join(root, 'Tool project')
mkdirSync(projectPath)
const git = (cwd: string, ...args: string[]) => {
  const run = Bun.spawnSync(['git', '-C', cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', ...args])
  assert.ok(run.success, run.stderr.toString())
  return run.stdout.toString().trim()
}
git(projectPath, 'init', '-q', '-b', 'main')
writeFileSync(join(projectPath, 'app.ts'), 'one\n')
git(projectPath, 'add', '.')
git(projectPath, 'commit', '-qm', 'Start')
const databasePath = join(root, 'fixture.sqlite')
{
  using db = new Database(databasePath)
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
}
const folders: string[] = []
const held = Promise.withResolvers<void>()
const host = await serve({ port: 0, databasePath, resolveDriver: () => ({
  kind: 'claude',
  async probe() { return { status: 'ready' } },
  async create(config) {
    const server = config.mcpServers![0] as unknown as { url: string, headers: Record<string, string> }
    return {
      async *startTurn() {
        folders.push(config.workspacePath)
        const first = folders.length === 1
        writeFileSync(join(config.workspacePath, first ? 'app.ts' : 'rewrite.ts'), 'changed\n')
        if (first) {
          await fetch(server.url, { method: 'POST', headers: { ...server.headers, 'content-type': 'application/json' }, body: JSON.stringify({
            jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'worktree_move', arguments: { next: 'Rewrite the parser.' } },
          }) })
          await held.promise
        }
        const text = first ? 'I will carry on in a worktree.' : 'The parser is rewritten.'
        yield { type: 'assistant-delta', text }
        yield { type: 'turn-complete', finalResponse: text, tokensIn: 1, tokensOut: 1, costMicros: 0 }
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
    const id = `move-drive-${++next}`
    await host.engine.dispatch({ id, at: Date.now(), command })
    return derivedId(id)
  }
  await send({ type: 'workspace.register', path: projectPath, trusted: true })
  const workspace = [...host.engine.current.workspaces.values()].find(row => row.path.endsWith('Tool project'))!
  await send(agentToolsCommand(workspace.profileId))
  const sessionId = await send({ type: 'session.create', workspaceId: workspace.id, driverKind: 'claude' })
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, colorScheme: process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light', reducedMotion: 'reduce' })
  page.setDefaultTimeout(15_000)
  page.setDefaultNavigationTimeout(60_000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(`http://127.0.0.1:${host.server.port}/s/${sessionId}`)
  const composer = page.locator('[data-composer] textarea').first()
  await composer.fill('Rewrite the parser')
  await composer.press('Enter')
  const queued = page.locator('[data-follow-up]')
  await queued.getByText('Moves to a new worktree').waitFor()
  await queued.getByText('Rewrite the parser.').waitFor()
  // It waits for the turn, so it cannot be sent into the project folder.
  assert.equal(await queued.getByRole('button', { name: 'Send now' }).isVisible(), false)
  if (output) await page.screenshot({ path: join(output, 'worktree-move-queued.png'), animations: 'disabled' })
  held.resolve()

  await page.getByText('The parser is rewritten.').first().waitFor()
  await page.getByText('Moved to a new worktree', { exact: true }).filter({ visible: true }).waitFor()
  const branch = 'harness/session-' + sessionId
  const check = async () => {
    await page.getByRole('button', { name: 'Revert this turn' }).first().waitFor()
    assert.equal(await page.getByRole('button', { name: 'Revert this turn' }).filter({ visible: true }).count(), 1)
    assert.equal(await page.getByText('Moved to a new worktree', { exact: true }).filter({ visible: true }).count(), 1)
  }
  await check()
  if (output) await page.screenshot({ path: join(output, 'worktree-move.png'), animations: 'disabled' })
  await page.setViewportSize({ width: 390, height: 780 })
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.setViewportSize({ width: 1280, height: 860 })
  await page.reload()
  await page.getByText('The parser is rewritten.').first().waitFor()
  await check()
  assert.equal(folders.length, 2)
  assert.notEqual(folders[1], folders[0])
  assert.equal(git(folders[1]!, 'branch', '--show-current'), branch)
  assert.equal(git(projectPath, 'status', '--porcelain'), 'M app.ts')
  assert.deepEqual(errors, [])
  console.log('WORKTREE MOVE PASS', engine.name(), process.env.HARNESS_COLOR_SCHEME ?? 'light')
}
finally {
  await browser.close()
  await host.stop()
  rmSync(root, { recursive: true, force: true })
}
process.exit(0)
