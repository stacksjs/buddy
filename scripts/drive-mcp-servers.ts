import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, webkit } from 'playwright-core'
import type { Command } from '../packages/contract/src/index'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'

// Add, switch, and remove MCP servers in Settings, then change one thread and
// check what its agent is really started with.
const root = mkdtempSync(join(tmpdir(), 'harness-mcp-servers-'))
const projectPath = join(root, 'Tool project')
mkdirSync(projectPath)
const databasePath = join(root, 'fixture.sqlite')
{
  using db = new Database(databasePath)
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
}
process.env.DRIVE_MCP_TOKEN = 'fixture-value'
const launches: string[][] = []
const host = await serve({ port: 0, databasePath, resolveDriver: () => ({
  kind: 'claude',
  async probe() { return { status: 'ready' } },
  async create(config) {
    launches.push((config.mcpServers ?? []).map(server => server.name))
    return {
      async *startTurn() {
        yield { type: 'assistant-delta', text: 'Checked the tracker.' }
        yield { type: 'turn-complete', finalResponse: 'Checked the tracker.', tokensIn: 1, tokensOut: 1, costMicros: 0 }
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
    const id = `mcp-drive-${++next}`
    await host.engine.dispatch({ id, at: Date.now(), command })
    return derivedId(id)
  }
  await send({ type: 'workspace.register', path: projectPath, trusted: true })
  const workspace = [...host.engine.current.workspaces.values()].find(row => row.path.endsWith('Tool project'))!
  const servers = () => host.engine.current.profiles.get(workspace.profileId)!.mcpServers
  const sessionId = await send({ type: 'session.create', workspaceId: workspace.id, driverKind: 'claude' })
  const turn = async () => {
    await send({ type: 'session.turn.start', sessionId, text: 'Check the tracker' })
    await host.runtime.runTurn(sessionId, host.engine.current.sessions.get(sessionId)!.turns.at(-1)!.id, 'Check the tracker')
  }

  const base = 'http://127.0.0.1:' + host.server.port
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, colorScheme: process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light', reducedMotion: 'reduce' })
  page.setDefaultTimeout(15_000)
  page.setDefaultNavigationTimeout(60_000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => { if (message.type() === 'error' && message.text().includes('will not hydrate')) errors.push(message.text()) })
  const from = encodeURIComponent('/s/' + sessionId)
  await page.goto(`${base}/settings/mcp?from=${from}`)
  await page.getByText('This profile has no MCP servers yet.').waitFor()

  // Harness hosts the thread tools itself, so adding them needs no address.
  await page.getByRole('button', { name: 'Add thread tools' }).click()
  await page.locator('[data-mcp-servers]').getByText('Built into Harness').waitFor()
  await page.locator('[data-agent-tools]').waitFor({ state: 'hidden' })
  assert.deepEqual(servers().map(server => [server.name, server.url]), [['harness', 'harness:threads']])
  if (output) await page.screenshot({ path: join(output, 'mcp-thread-tools.png'), animations: 'disabled' })
  await page.getByRole('button', { name: 'Remove harness' }).click()
  await page.getByRole('button', { name: 'Remove server' }).click()
  await page.locator('[data-agent-tools]').waitFor()
  if (output) await page.screenshot({ path: join(output, 'mcp-thread-tools-offer.png'), animations: 'disabled' })

  const form = page.locator('[data-mcp-add]')
  await form.locator('#mcp-name').fill('my tracker')
  await form.locator('#mcp-target').fill('npx -y tracker-mcp')
  await form.getByRole('button', { name: 'Add server' }).click()
  await form.getByRole('alert').getByText('Use letters, numbers, dashes, or underscores for the name.').waitFor()
  await form.locator('#mcp-name').fill('tracker')
  await form.getByLabel(/Environment variables/u).fill('TRACKER_TOKEN=${DRIVE_MCP_TOKEN}')
  await form.getByRole('button', { name: 'Add server' }).click()
  const list = page.locator('[data-mcp-servers]')
  await list.getByText('npx -y tracker-mcp').waitFor()
  assert.equal(await form.locator('#mcp-name').inputValue(), '')

  await form.locator('#mcp-name').fill('docs')
  await form.locator('#mcp-transport').selectOption('http')
  await form.locator('#mcp-target').fill('https://mcp.example.test/mcp')
  await form.getByLabel(/Headers/u).fill('Authorization: Bearer ${DRIVE_MCP_UNSET}')
  await form.getByRole('button', { name: 'Add server' }).click()
  await list.getByText('https://mcp.example.test/mcp').waitFor()
  await page.getByRole('button', { name: 'Check secrets' }).click()
  await page.getByText('The host could not read ${DRIVE_MCP_UNSET} for docs.').waitFor()
  if (output) await page.screenshot({ path: join(output, 'mcp-settings.png'), animations: 'disabled' })
  await page.setViewportSize({ width: 390, height: 844 })
  if (output) await page.screenshot({ path: join(output, 'mcp-settings-phone.png'), animations: 'disabled' })
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.setViewportSize({ width: 1280, height: 860 })
  await list.getByRole('checkbox', { name: 'Use docs' }).uncheck()
  await waitUntil('the server is off for the profile', () => servers().find(server => server.name === 'docs')?.enabled === false)
  await turn()
  assert.deepEqual(launches, [['tracker']])

  // One thread can differ without changing its profile.
  await page.goto(`${base}/s/${sessionId}`)
  const reading = page.getByRole('button', { name: 'Read aloud' })
  await reading.waitFor()
  await page.locator('[data-thread-actions-trigger]').click()
  await page.getByRole('button', { name: 'MCP servers', exact: true }).click()
  const menu = page.getByRole('group', { name: 'MCP servers for this thread' })
  await menu.getByRole('checkbox', { name: 'tracker' }).uncheck()
  await menu.getByText('The agent gets this with your next message.').waitFor()
  if (output) await page.screenshot({ path: join(output, 'mcp-thread-menu.png'), animations: 'disabled' })
  assert.equal(servers().find(server => server.name === 'tracker')?.enabled, true)
  await turn()
  assert.deepEqual(launches, [['tracker'], []])

  await page.goto(`${base}/settings/mcp?from=${from}`)
  await list.getByRole('button', { name: 'Remove docs' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Remove server' }).click()
  await waitUntil('the server is gone', () => servers().length === 1)
  await list.getByText('https://mcp.example.test/mcp').waitFor({ state: 'detached' })
  assert.deepEqual(errors, [])
  console.log('MCP SERVERS PASS', engine.name(), process.env.HARNESS_COLOR_SCHEME ?? 'light')
}
finally {
  await browser.close()
  host.stop()
  rmSync(root, { recursive: true, force: true })
}
process.exit(0)
