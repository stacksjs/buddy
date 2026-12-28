import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, webkit } from 'playwright-core'
import type { Command } from '../packages/contract/src/index'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'
import { launchBrowser } from './support/browser'

// An agent from another app signs in: approved on the host, approved elsewhere
// with a code, declined, and finally revoked in Settings.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-outside-agents-')))
const databasePath = join(root, 'harness.sqlite')
{
  using db = new Database(databasePath)
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
}
const host = await serve({ port: 0, databasePath, scratchDirectory: join(root, 'scratch'), remote: true, localTokenPath: join(root, 'token') })
const origin = 'http://127.0.0.1:' + host.server.port
async function send(id: string, command: Command) {
  await host.engine.dispatch({ id, at: Date.now(), command })
  return derivedId(id)
}
const profileId = await send('profile', { type: 'profile.create', name: 'Field work' })
mkdirSync(join(root, 'notes'))
const workspaceId = await send('project', { type: 'workspace.register', path: join(root, 'notes'), trusted: true, profileId })
const sessionId = await send('thread', { type: 'session.create', workspaceId, driverKind: 'claude' })
await send('title', { type: 'session.organize', sessionId, action: 'rename', title: 'Repair the tide gauge' })

// The agent's side: where the browser returns to, and what it does with the answer.
const returned: URL[] = []
const app = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
  const url = new URL(request.url)
  if (url.pathname === '/callback') returned.push(url)
  return new Response('<!doctype html><title>Agent</title><p>Return to the agent.</p>', { headers: { 'content-type': 'text/html' } })
} })
const redirect = `http://127.0.0.1:${app.port}/callback`
const verifier = 'tide-gauge-'.repeat(5)
async function startSignIn(name: string) {
  const registered = await (await fetch(origin + '/oauth/agent/register', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: name, redirect_uris: [redirect] }),
  })).json() as { client_id: string }
  const page = origin + '/connect-agent?' + new URLSearchParams({
    response_type: 'code', client_id: registered.client_id, redirect_uri: redirect, state: name,
    code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  })
  return { page, async finish() {
    const back = returned.at(-1)!
    assert.equal(back.searchParams.get('state'), name)
    const answer = await fetch(origin + '/oauth/agent/token', { method: 'POST', body: new URLSearchParams({
      grant_type: 'authorization_code', code: back.searchParams.get('code') ?? '', client_id: registered.client_id, redirect_uri: redirect, code_verifier: verifier,
    }) })
    return (await answer.json() as { access_token: string }).access_token
  } }
}
const tools = async (token: string) => {
  const answer = await fetch(origin + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', 'authorization': 'Bearer ' + token }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' })
  return answer.ok ? (await answer.json() as { result: { tools: { name: string }[] } }).result.tools.map(tool => tool.name) : answer.status
}

const output = process.env.HARNESS_SCREENSHOT_DIR
if (output) mkdirSync(output, { recursive: true })
const browser = await launchBrowser(process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium)
try {
  const colorScheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' as const : 'light' as const
  const errors: string[] = []
  const open = async (path: string, token?: string) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme, reducedMotion: 'reduce' })
    if (token) await context.addCookies([{ name: 'harness_token', value: token, url: origin }])
    const page = await context.newPage()
    page.setDefaultTimeout(20_000)
    page.setDefaultNavigationTimeout(60_000)
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(path)
    return page
  }

  // On the host, the person chooses the profile and what the agent may do.
  const here = await startSignIn('Terminal agent')
  const approving = await open(here.page, host.access!.localToken)
  await approving.getByRole('heading', { name: 'Connect Terminal agent to Harness?' }).waitFor()
  assert.equal(await approving.evaluate(() => document.documentElement.classList.contains('dark')), colorScheme === 'dark')
  assert.ok(await approving.getByRole('radio', { name: 'Read only' }).isChecked())
  const sending = approving.getByRole('checkbox', { name: 'Also send news to a web address' })
  assert.equal(await sending.isChecked(), false)
  for (const width of [390, 1280]) {
    await approving.setViewportSize({ width, height: 860 })
    assert.ok(await approving.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    if (output) await approving.screenshot({ path: join(output, `approve-${width}.png`), fullPage: true })
  }
  await approving.getByLabel('Profile').selectOption({ label: 'Field work' })
  await approving.getByRole('radio', { name: 'up to Supervised' }).check()
  await sending.check()
  await approving.getByRole('button', { name: 'Approve' }).click()
  await approving.getByText('Return to the agent.').waitFor()
  const messaging = await here.finish()
  assert.deepEqual(await tools(messaging), ['thread_list', 'thread_read', 'thread_wait', 'thread_rename', 'thread_send', 'thread_create'])

  // Settings makes a code for a browser that is not signed in.
  const settings = await open(`${origin}/settings/access?profile=${profileId}`, host.access!.localToken)
  const section = settings.locator('[data-outside-agents]')
  await section.getByText('Terminal agent', { exact: true }).waitFor()
  assert.equal(await section.getByLabel('Add this MCP server to the agent').inputValue(), origin + '/mcp')
  assert.equal(await section.getByLabel('Approve from another computer').inputValue(), 'read')
  assert.equal(await section.getByRole('checkbox', { name: 'Also let it send news' }).isChecked(), false)
  await section.getByRole('button', { name: 'Create code' }).click()
  const code = section.locator('[data-agent-code]')
  await code.filter({ hasText: /\w{4}/u }).waitFor()

  const there = await startSignIn('Laptop agent')
  const remote = await open(there.page)
  await remote.getByRole('heading', { name: 'Connect Laptop agent to Harness?' }).waitFor()
  assert.equal(await remote.getByText('Field work').count(), 0)
  await remote.getByLabel('One-time code').fill('1111-1111')
  await remote.getByRole('button', { name: 'Approve' }).click()
  await remote.getByRole('alert').filter({ hasText: 'That code is wrong' }).waitFor()
  if (output) await remote.screenshot({ path: join(output, 'code.png') })
  await remote.getByLabel('One-time code').fill(await code.innerText())
  await remote.getByRole('button', { name: 'Approve' }).click()
  await remote.getByText('Return to the agent.').waitFor()
  const reading = await there.finish()
  assert.deepEqual(await tools(reading), ['thread_list', 'thread_read', 'thread_wait'])

  const refused = await startSignIn('Unwanted agent')
  await remote.goto(refused.page)
  await remote.getByRole('button', { name: 'Do not allow' }).click()
  await remote.getByText('Return to the agent.').waitFor()
  assert.equal(returned.at(-1)!.searchParams.get('error'), 'access_denied')

  await settings.reload()
  await section.getByText('Laptop agent', { exact: true }).waitFor()
  await section.getByText('Last used', { exact: false }).first().waitFor()
  // Only the agent approved for it may send news away from this computer.
  assert.equal(await section.getByText('May send news to a web address', { exact: false }).count(), 1)
  assert.equal(await section.getByText('Unwanted agent').count(), 0)
  for (const width of [390, 1280]) {
    await settings.setViewportSize({ width, height: 860 })
    assert.ok(await settings.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await section.scrollIntoViewIfNeeded()
    if (output) await settings.screenshot({ path: join(output, `settings-${width}.png`) })
  }
  await section.getByRole('button', { name: 'Revoke access for Terminal agent' }).click()
  await settings.getByRole('button', { name: 'Revoke access', exact: true }).click()
  await section.getByText('Terminal agent can no longer use this profile.').waitFor()
  assert.equal(await tools(messaging), 401)
  assert.equal((await tools(reading) as string[]).length, 3)
  assert.deepEqual(errors, [])
  console.log('outside agents: approved here, approved with a code, declined, and revoked')
}
finally {
  await browser.close()
  await host.stop()
  await app.stop(true)
  rmSync(root, { recursive: true, force: true })
}
