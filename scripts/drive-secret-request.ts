import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, webkit } from 'playwright-core'
import type { Command } from '../packages/contract/src/index'
import { derivedId } from '../packages/engine/src/index'
import { agentToolsCommand } from '../packages/server/src/browser-mcp-servers'
import { serve } from '../packages/server/src/server'

// An agent asks for a key. The user types it in a private field, and only the
// agent's file ever holds it.
const root = mkdtempSync(join(tmpdir(), 'harness-secret-request-'))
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
const secret = 'sk-drive-private-value'
const answers: { isError?: boolean, text: string }[] = []
const host = await serve({ port: 0, databasePath, resolveDriver: () => ({
  kind: 'claude',
  async probe() { return { status: 'ready' } },
  async create(config) {
    const server = config.mcpServers![0] as unknown as { url: string, headers: Record<string, string> }
    return {
      async *startTurn() {
        const reply = await fetch(server.url, { method: 'POST', headers: { ...server.headers, 'content-type': 'application/json' }, body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: 'secret_request', arguments: { name: 'STRIPE_API_KEY', reason: 'To list your products. Find it under Developers in Stripe.' } },
        }) }).then(response => response.json()) as { result: { isError?: boolean, content: { text: string }[] } }
        answers.push({ isError: reply.result.isError, text: reply.result.content[0]!.text })
        const text = reply.result.isError ? 'I will go on without the key.' : 'The key works.'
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
    const id = `secret-drive-${++next}`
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
  const card = page.locator('[data-question-card]')
  const ask = async (text: string) => {
    const composer = page.locator('[data-composer] textarea').first()
    await composer.fill(text)
    await composer.press('Enter')
    await card.getByText('Enter STRIPE_API_KEY for the agent').waitFor()
  }

  await ask('List my products')
  // The reason is too long for a topic, so the heading names who asks.
  await card.getByRole('heading', { name: 'Question Claude Code needs an answer' }).waitFor()
  const field = card.locator('input[data-question-answer]')
  assert.equal(await field.getAttribute('type'), 'password')
  await card.getByText('The agent\'s reason: "To list your products. Find it under Developers in Stripe."').waitFor()
  await field.fill(secret)
  if (output) await page.screenshot({ path: join(output, 'secret-request.png'), animations: 'disabled' })
  await page.setViewportSize({ width: 390, height: 780 })
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  if (output) await page.screenshot({ path: join(output, 'secret-request-phone.png'), animations: 'disabled' })
  await page.setViewportSize({ width: 1280, height: 860 })
  await card.getByRole('button', { name: 'Submit answer' }).click()
  await page.getByText('The key works.').first().waitFor()
  const saved = JSON.parse(answers[0]!.text) as { status: string, file: string }
  assert.equal(saved.status, 'saved')
  assert.equal(readFileSync(saved.file, 'utf8'), secret)
  assert.ok(!(await page.content()).includes(secret))

  await ask('Try again')
  await card.getByRole('button', { name: 'Decline' }).click()
  await page.getByText('I will go on without the key.').first().waitFor()
  assert.equal(answers[1]!.isError, true)
  await page.reload()
  await page.getByText('I will go on without the key.').first().waitFor()
  assert.ok(!(await page.content()).includes(secret))
  {
    using db = new Database(databasePath, { readonly: true })
    for (const { payload } of db.query<{ payload: string }, []>('SELECT payload FROM events').all()) assert.ok(!payload.includes(secret))
  }
  assert.deepEqual(errors, [])
  console.log('SECRET REQUEST PASS', engine.name(), process.env.HARNESS_COLOR_SCHEME ?? 'light')
}
finally {
  await browser.close()
  await host.stop()
  rmSync(root, { recursive: true, force: true })
}
process.exit(0)
