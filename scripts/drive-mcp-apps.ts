import type { Command } from '../packages/contract/src/index'
import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, webkit } from 'playwright-core'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'
import { launchBrowser } from './support/browser'

// Use a page an MCP server supplied, in a thread, with a stand-in agent.
const root = mkdtempSync(join(tmpdir(), 'harness-mcp-apps-'))
const project = join(root, 'harbor')
mkdirSync(project)
const databasePath = join(root, 'fixture.sqlite')
{
  using db = new Database(databasePath)
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
}
const html = `<!doctype html><html><head><style>
body{margin:0;padding:16px;font:14px system-ui;background:var(--color-background-secondary);color:var(--color-text-primary)}
button{font:inherit;margin:8px 8px 0 0;padding:6px 12px}
</style></head><body><h1 style="font-size:16px;margin:0">Tides at <span id="port">...</span></h1><p id="tide">Waiting</p>
<button data-tool="refresh">Refresh</button><button data-tool="book">Book a slot</button><button data-tool="hidden">Hidden tool</button><button id="ask">Ask the agent</button><button id="note">Remember this</button><button id="leave">Leave</button><p id="out" role="status"></p>
<script>
let next = 0
const waiting = new Map()
const out = text => { document.querySelector('#out').textContent = text }
const send = message => parent.postMessage({ jsonrpc: '2.0', ...message }, '*')
const ask = (method, params) => new Promise((done, fail) => { waiting.set(++next, { done, fail }); send({ id: next, method, params }) })
const dress = context => {
  for (const [name, value] of Object.entries(context.styles?.variables ?? {})) document.documentElement.style.setProperty(name, value)
  if (context.theme) document.body.dataset.theme = context.theme
}
addEventListener('message', ({ source, data }) => {
  if (source !== parent) return
  if (data.id && !data.method) {
    const { done, fail } = waiting.get(data.id)
    return data.error ? fail(new Error(data.error.message)) : done(data.result)
  }
  if (data.method === 'ui/notifications/tool-input') document.querySelector('#port').textContent = data.params.arguments.port
  if (data.method === 'ui/notifications/tool-result') document.querySelector('#tide').textContent = data.params.content[0].text
  if (data.method === 'ui/notifications/host-context-changed') dress(data.params)
})
for (const button of document.querySelectorAll('[data-tool]')) button.onclick = () => {
  out('Working')
  ask('tools/call', { name: button.dataset.tool, arguments: { slot: 9 } }).then(result => out(result.content[0].text), error => out(error.message))
}
document.querySelector('#ask').onclick = () => ask('ui/message', { role: 'user', content: [{ type: 'text', text: 'Which slot is best?' }] }).then(() => out('Asked'), error => out(error.message))
document.querySelector('#note').onclick = () => ask('ui/update-model-context', { content: [{ type: 'text', text: 'Chose the 9:00 slot' }] }).then(() => out('Noted'), error => out(error.message))
document.querySelector('#leave').onclick = () => { location.href = 'about:blank' }
// Nothing here may reach Harness, whatever the page tries.
const reached = []
try { reached.push('cookie ' + JSON.stringify(document.cookie)) } catch (error) { reached.push('cookie refused') }
try { reached.push('parent ' + parent.document.title) } catch { reached.push('parent refused') }
fetch(new URL('/threads/apps/' + location.pathname.split('/')[3], location.href)).then(() => reached.push('host reached'), () => reached.push('host refused')).then(async () => {
  document.body.dataset.reached = reached.join(', ')
  dress((await ask('ui/initialize', { protocolVersion: '2026-01-26', appInfo: { name: 'tides', version: '1' }, appCapabilities: {} })).hostContext)
  send({ method: 'ui/notifications/initialized' })
  send({ method: 'ui/notifications/size-changed', params: { height: 190 } })
})
</script></body></html>`
const calls: string[] = []
const prompts: string[] = []
const host = await serve({ port: Number(process.env.HARNESS_HOLD_PORT ?? 0), databasePath, resolveDriver: () => ({
  kind: 'codex',
  async probe() { return { status: 'ready' } },
  async create() {
    return {
      async *startTurn({ text }) {
        prompts.push(text)
        if (prompts.length === 1) {
          yield { type: 'tool-call-begin', callId: 'tide', toolName: 'tides/show_tides', args: { port: 'Den Helder' } }
          yield { type: 'tool-call-end', callId: 'tide', ok: true }
          yield { type: 'tool-app', callId: 'tide', app: { server: 'tides', tool: 'show_tides', html, sites: {}, border: true, input: { port: 'Den Helder' }, result: { content: [{ type: 'text', text: 'High water at 9:00' }] } } }
        }
        yield { type: 'turn-complete', finalResponse: prompts.length === 1 ? 'Here are the tides.' : 'Nine is best.', tokensIn: 1, tokensOut: 1, costMicros: 0 }
      },
      mcpApps: {
        async tool(_server, name) { return { name, callable: name !== 'hidden', readOnly: name === 'refresh', ...(name === 'book' ? { title: 'Book a slot' } : {}) } },
        async call(_server, name, args) {
          calls.push(name + JSON.stringify(args))
          return { content: [{ type: 'text', text: name === 'book' ? 'Booked' : 'Still 9:00' }] }
        },
        async read() { return [] },
      },
      async respondApproval() {}, async interrupt() {}, async stop() {},
    }
  },
}) })
const send = async (id: string, command: Command) => {
  await host.engine.dispatch({ id, at: Date.now(), command })
  return derivedId(id)
}
await send('workspace', { type: 'workspace.register', path: project, trusted: true })
const sessionId = await send('thread', { type: 'session.create', workspaceId: [...host.engine.current.workspaces.keys()][0]!, driverKind: 'codex' })
if (process.env.HARNESS_HOLD_PORT) await new Promise(() => { console.log('Open /s/' + sessionId) })

const output = process.env.HARNESS_SCREENSHOT_DIR
if (output) mkdirSync(output, { recursive: true })
const scheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
const browser = await launchBrowser(process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium)
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 850 }, colorScheme: scheme, reducedMotion: 'reduce' })
  page.setDefaultTimeout(8000)
  page.setDefaultNavigationTimeout(60_000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(`http://127.0.0.1:${host.server.port}/s/${sessionId}`)
  await page.locator('[data-composer][data-session-online="true"]').waitFor()
  const message = page.getByRole('textbox', { name: 'Message' })
  await message.fill('Show the tides')
  await message.press('Enter')

  // It arrives while the thread is open, with what the tool was asked and answered.
  const app = page.frameLocator('iframe[title="tides app"]')
  await app.getByText('High water at 9:00').waitFor()
  await app.getByRole('heading', { name: 'Tides at Den Helder' }).waitFor()
  await page.waitForFunction(() => document.querySelector<HTMLElement>('iframe[title="tides app"]')?.style.height === '190px')
  assert.equal(await app.locator('body').getAttribute('data-reached'), 'cookie "", parent refused, host refused')
  assert.equal(await app.locator('body').getAttribute('data-theme'), scheme)
  if (output) await page.screenshot({ path: join(output, `app-${scheme}.png`) })

  // A tool that only reads runs. Another waits for an answer, and a hidden one never runs.
  const status = app.getByRole('status')
  await app.getByRole('button', { name: 'Refresh' }).click()
  await status.getByText('Still 9:00').waitFor()
  await app.getByRole('button', { name: 'Book a slot' }).click()
  await page.getByText('The tides app wants to run "Book a slot"', { exact: false }).waitFor()
  if (output) await page.screenshot({ path: join(output, `ask-${scheme}.png`) })
  // The answer starts on Decline, so a stray Enter cannot approve it.
  await page.waitForFunction(() => document.activeElement?.textContent === 'Decline')
  await page.keyboard.press('Enter')
  await status.getByText('The user declined.').waitFor()
  assert.deepEqual(calls, ['refresh{"slot":9}'])
  await app.getByRole('button', { name: 'Book a slot' }).click()
  await page.getByRole('button', { name: 'Run it' }).click()
  await status.getByText('Booked').waitFor()
  await app.getByRole('button', { name: 'Hidden tool' }).click()
  await status.getByText('This app cannot use that tool.').waitFor()
  assert.deepEqual(calls, ['refresh{"slot":9}', 'book{"slot":9}'])

  // Its message waits in the box, and its note goes along when the user sends.
  await app.getByRole('button', { name: 'Remember this' }).click()
  await page.getByText('The agent gets a note from this app').waitFor()
  await app.getByRole('button', { name: 'Ask the agent' }).click()
  await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('[data-composer] textarea')?.value === 'Which slot is best?')
  assert.equal(prompts.length, 1)
  await message.press('Enter')
  await page.getByText('Nine is best.').waitFor()
  assert.match(prompts[1]!, /^Which slot is best\?\n\nNotes from MCP apps/u)
  assert.match(prompts[1]!, /Chose the 9:00 slot/u)

  // It is still there after a reload, and stops when it leaves its own page.
  await page.reload()
  await app.getByText('High water at 9:00').waitFor()
  await app.getByRole('button', { name: 'Leave' }).click()
  await page.getByText('The tides app left its page and was stopped.').waitFor()
  assert.equal(await page.locator('iframe[title="tides app"]').count(), 0)
  await page.getByRole('button', { name: 'Open it again' }).click()
  await app.getByText('High water at 9:00').waitFor()

  // One that keeps asking is stopped.
  for (let index = 0; index < 3; index++) {
    await app.getByRole('button', { name: 'Book a slot' }).click()
    await page.waitForFunction(() => document.activeElement?.textContent === 'Decline')
    await page.keyboard.press('Enter')
  }
  await page.getByText('The tides app kept asking after you declined and was stopped.').waitFor()
  assert.equal(calls.length, 2)
  await page.getByRole('button', { name: 'Open it again' }).click()
  await app.getByText('High water at 9:00').waitFor()

  await page.setViewportSize({ width: 390, height: 844 })
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  assert.deepEqual(errors, [])
  console.log('An MCP app shows its result, asks before it acts, and cannot reach Harness')
}
finally {
  await browser.close()
  await host.stop()
  rmSync(root, { recursive: true, force: true })
}
