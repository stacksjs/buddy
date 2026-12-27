/** Adds an agent by its command in Settings, runs a thread with it, and removes it again. */
import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { chromium, webkit } from 'playwright-core'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'
import { launchBrowser } from './support/browser'

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'harness-custom-agent-')))
const databasePath = join(dir, 'fixture.sqlite')
const project = join(dir, 'Agent project')
mkdirSync(project)
{
  using db = new Database(databasePath)
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE profiles (id INTEGER PRIMARY KEY, name TEXT)')
  db.exec('CREATE TABLE provider_instances (id INTEGER PRIMARY KEY AUTOINCREMENT, profile_id INTEGER NOT NULL REFERENCES profiles(id), driver_kind TEXT, config TEXT, status TEXT, binary_path TEXT, resolved_home TEXT, version TEXT)')
}

// A small ACP agent. It refuses `--version`, as an agent may, and says how it was started.
const agent = join(dir, 'house agent')
writeFileSync(agent, `#!${process.execPath}
const args = process.argv.slice(2)
if (args.includes('--version')) process.exit(1)
await Bun.write(${JSON.stringify(join(dir, 'args.json'))}, JSON.stringify(args))
const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n')
for await (const line of console) {
  if (!line.trim()) continue
  const { id, method } = JSON.parse(line)
  if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: {} } })
  else if (method === 'session/new') send({ id, result: { sessionId: 'house' } })
  else if (method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: 'house', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello from the house agent.' } } } })
    send({ id, result: { stopReason: 'end_turn' } })
  }
  else if (id !== undefined) send({ id, error: { code: -32601, message: 'Unknown method' } })
}
`, { mode: 0o755 })

const host = await serve({ port: 0, databasePath, scratchDirectory: join(dir, 'scratch') })
const colorScheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
const output = process.env.HARNESS_SCREENSHOT_DIR
if (output) mkdirSync(output, { recursive: true })
const engine = process.env.HARNESS_BROWSER_ENGINE === 'webkit' ? webkit : chromium
const browser = await launchBrowser(engine)
try {
  await host.engine.dispatch({ id: 'project', at: Date.now(), command: { type: 'workspace.register', path: project, trusted: true } })
  const page = await browser.newPage({ colorScheme, viewport: { width: 1200, height: 900 } })
  page.setDefaultTimeout(15_000)
  const projectUrl = `${host.server.url}?project=${derivedId('project')}`
  const settingsUrl = `${host.server.url}settings/providers?from=${encodeURIComponent('/?project=' + derivedId('project'))}`
  await page.goto(settingsUrl)
  const agents = page.locator('[data-custom-agents]')
  await agents.getByRole('button', { name: 'Add agent' }).click()
  await agents.getByLabel('Name').fill('House agent')
  await agents.getByLabel('Command').fill(`"${agent} acp`)
  await agents.getByRole('button', { name: 'Save agent' }).click()
  await agents.getByText('Close the quote in the command.').waitFor()
  await agents.getByLabel('Command').fill(`"${agent}" acp --team "Web platform"`)
  await agents.getByText('Close the quote in the command.').waitFor({ state: 'detached' })
  if (output) {
    await agents.scrollIntoViewIfNeeded()
    await page.screenshot({ path: join(output, 'custom-agent-form.png') })
  }
  await agents.getByRole('button', { name: 'Save agent' }).click()
  const row = page.getByRole('list', { name: 'Project provider accounts' }).getByRole('listitem').filter({ hasText: 'House agent' })
  await row.getByText('ready', { exact: true }).waitFor()

  await page.goto(projectUrl)
  const trigger = page.getByRole('button', { name: 'Choose agent and model' })
  await trigger.click()
  await page.locator('[data-draft-model-account]').filter({ hasText: 'House agent' }).click()
  await page.locator('[data-draft-model-option]').first().click()
  await page.waitForFunction(() => document.querySelector('[aria-label="Choose agent and model"]')?.textContent?.includes('House agent'))
  if (output) await page.screenshot({ path: join(output, 'custom-agent-picker.png') })
  await page.keyboard.press('Escape')
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill('Say hello')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await page.getByText('Hello from the house agent.', { exact: true }).first().waitFor()
  await page.waitForFunction(() => document.querySelector('[data-model-picker-label]')?.textContent?.includes('House agent'))
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'args.json'), 'utf8')), ['acp', '--team', 'Web platform'])
  if (output) await page.screenshot({ path: join(output, 'custom-agent-thread.png') })

  await page.goto(settingsUrl)
  await row.getByRole('button', { name: 'Remove House agent' }).click()
  await page.getByRole('button', { name: 'Remove agent', exact: true }).last().click()
  await row.waitFor({ state: 'detached' })
  {
    using db = new Database(databasePath, { readonly: true })
    assert.deepEqual(db.query('SELECT id FROM provider_instances').all(), [])
  }
  console.log(`CUSTOM AGENT PASS ${engine.name()} ${colorScheme}`)
}
finally {
  await browser.close()
  await host.stop()
  rmSync(dir, { recursive: true, force: true })
}
