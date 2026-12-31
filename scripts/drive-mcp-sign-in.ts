import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, webkit } from 'playwright-core'
import type { Command } from '../packages/contract/src/index'
import { McpSignInError } from '../packages/drivers/src/index'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'

// Sign in to an agent's MCP server from the thread that needs it, with a stand-in agent.
const root = mkdtempSync(join(tmpdir(), 'harness-mcp-sign-in-'))
const project = join(root, 'api')
mkdirSync(project)
const databasePath = join(root, 'fixture.sqlite')
{
  using db = new Database(databasePath)
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
}
let signedIn = false
let opened = 0
let closed = 0
const signInPage = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() {
  signedIn = true
  return new Response('Approved')
} })
const host = await serve({ port: 0, databasePath, resolveDriver: () => ({
  kind: 'codex',
  async probe() { return { status: 'ready' } },
  async signInToMcpServer(_config, server) {
    opened++
    const address = signInPage.url.href
    return {
      authorizationUrl: address,
      signedIn: async () => signedIn,
      async complete(pasted) {
        if (!pasted.includes('code=good')) throw new McpSignInError('That address is not from this sign-in.')
        assert.equal(server, 'docs')
        signedIn = true
      },
      async close() { closed++ },
    }
  },
  async create() {
    return {
      async *startTurn() {
        if (!signedIn) yield { type: 'mcp-sign-in', server: 'docs' }
        yield { type: 'turn-complete', finalResponse: signedIn ? 'Docs are ready.' : 'I cannot read the docs.', tokensIn: 1, tokensOut: 1, costMicros: 0 }
      },
      async respondApproval() {},
      async interrupt() {},
      async stop() {},
    }
  },
}) })
const output = process.env.HARNESS_SCREENSHOT_DIR
if (output) mkdirSync(output, { recursive: true })
const scheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
const engine = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const browser = await engine.launch(process.env.HARNESS_BROWSER_PATH ? { executablePath: process.env.HARNESS_BROWSER_PATH } : {})

try {
  const send = async (id: string, command: Command) => {
    await host.engine.dispatch({ id, at: Date.now(), command })
    return derivedId(id)
  }
  await send('workspace', { type: 'workspace.register', path: project, trusted: true })
  const workspaceId = [...host.engine.current.workspaces.keys()][0]!
  const sessionId = await send('thread', { type: 'session.create', workspaceId, driverKind: 'codex' })
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 }, colorScheme: scheme, reducedMotion: 'reduce' })
  page.setDefaultTimeout(8000)
  page.setDefaultNavigationTimeout(60_000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(`http://127.0.0.1:${host.server.port}/s/${sessionId}`)
  await page.waitForFunction(() => document.documentElement.dataset.harnessKeyboard === 'ready')
  await page.locator('[data-composer][data-session-online="true"]').waitFor()

  const message = page.getByRole('textbox', { name: 'Message' })
  const signIn = page.getByRole('button', { name: 'Sign in to docs' })
  const dialog = page.locator('[data-mcp-sign-in-dialog]')
  const ask = async (text: string, reply: string) => {
    await message.fill(text)
    await message.press('Enter')
    await page.getByText(reply).last().waitFor()
  }
  await ask('Read the docs', 'I cannot read the docs.')
  await signIn.waitFor()
  await page.reload()
  await page.waitForFunction(() => document.documentElement.dataset.harnessKeyboard === 'ready')
  if (output) await page.screenshot({ path: join(output, 'mcp-sign-in-needed.png') })

  // Pasted from a browser on another computer.
  // The dialog asks every two seconds whether another browser finished. Hold one
  // answer until the pasted address has been accepted, so both arrive.
  let checking: () => void = () => {}
  const checked = new Promise<void>(resolve => { checking = resolve })
  let release: () => void = () => {}
  const accepted = new Promise<void>(resolve => { release = resolve })
  await page.route('**/threads/mcp-sign-in?id=*', async (route) => {
    if (route.request().method() === 'PUT' && route.request().postData()?.includes('code=good')) {
      const response = await route.fetch()
      release()
      await new Promise(resolve => setTimeout(resolve, 300))
      return route.fulfill({ response })
    }
    if (route.request().method() !== 'GET') return route.fallback()
    checking()
    await accepted
    await route.fulfill({ json: { signedIn: true } })
  })
  await signIn.click()
  const link = dialog.getByRole('link', { name: 'Open sign-in page' })
  await link.waitFor()
  assert.equal(await link.getAttribute('href'), signInPage.url.href)
  assert.equal(await link.getAttribute('rel'), 'noopener noreferrer')
  await dialog.getByRole('textbox').fill('http://127.0.0.1/callback?code=wrong')
  await dialog.getByRole('button', { name: 'Finish' }).click()
  await dialog.getByRole('alert').getByText('not from this sign-in').waitFor()
  if (output) await page.screenshot({ path: join(output, 'mcp-sign-in.png') })
  await checked
  await dialog.getByRole('textbox').fill('http://127.0.0.1/callback?code=good')
  await dialog.getByRole('button', { name: 'Finish' }).click()
  await dialog.waitFor({ state: 'hidden' })
  await page.getByText('Signed in to docs. Your next message can use it.').waitFor()
  await page.waitForTimeout(600)
  await page.getByText('Signed in to docs. Your next message can use it.').waitFor()
  await page.unrouteAll()
  await signIn.waitFor({ state: 'hidden' })
  await ask('Try again', 'Docs are ready.')
  await page.reload()
  await page.waitForFunction(() => document.documentElement.dataset.harnessKeyboard === 'ready')
  assert.equal(await signIn.isVisible(), false)

  // Cancelled, then approved in a browser on this computer.
  signedIn = false
  await ask('And now', 'I cannot read the docs.')
  await signIn.click()
  await link.waitFor()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await signIn.click()
  await link.waitFor()
  await fetch(signInPage.url)
  await dialog.waitFor({ state: 'hidden' })
  await signIn.waitFor({ state: 'hidden' })
  assert.deepEqual([opened, closed], [3, 3])

  const address = new URL('/threads/mcp-sign-in', page.url()).href
  const foreign = await page.request.post(address, { data: { session: sessionId, server: 'docs' }, headers: { origin: 'https://example.com' } })
  assert.equal(foreign.status(), 403)
  const unasked = await page.request.post(address, { data: { session: sessionId, server: 'other' } })
  assert.equal(unasked.status(), 409)
  assert.deepEqual(errors, [])
  console.log('MCP SIGN-IN PASS', engine.name(), scheme)
}
finally {
  await browser.close()
  host.stop()
  signInPage.stop(true)
  rmSync(root, { recursive: true, force: true })
}
process.exit(0)
