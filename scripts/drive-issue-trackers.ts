import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, webkit } from 'playwright-core'
import type { Command } from '../packages/contract/src/index'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'

// Connect two Linear workspaces that both have an ENG team, show both in one
// project, and check that each issue is read with its own key.
const root = mkdtempSync(join(tmpdir(), 'harness-issue-trackers-'))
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
const viewers = { atlas: 'a7c8d3e3-3bbc-41dc-96e4-210ec153fd94', harbor: 'a7c8d3e3-3bbc-41dc-96e4-210ec153fd95' }
const realFetch = globalThis.fetch
globalThis.fetch = Object.assign(async (url: string | URL | Request, init?: RequestInit) => {
  if (String(url) !== 'https://api.linear.app/graphql') return realFetch(url, init)
  const key = (init!.headers as Record<string, string>).Authorization
  const organization = key === 'lin_api_atlasfixture' ? 'atlas' : key === 'lin_api_harborfixture' ? 'harbor' : null
  if (!organization) return new Response(null, { status: 401 })
  const { query } = JSON.parse(String(init!.body)) as { query: string }
  const issue = { id: viewers[organization], identifier: 'ENG-7', number: 7, title: 'Fix the ' + organization + ' login',
    url: 'https://linear.app/' + organization + '/issue/ENG-7/fix', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-02T00:00:00Z',
    state: { name: 'Ready', type: 'unstarted' }, team: { key: 'ENG' }, labels: { nodes: [] }, description: 'Read with the ' + organization + ' key.',
    comments: { nodes: [], pageInfo: {} }, attachments: { nodes: [], pageInfo: {} }, reactions: [], assignee: null }
  return Response.json({ data: { organization: { urlKey: organization }, viewer: { id: viewers[organization], displayName: 'Riley' }, issue,
    teams: { nodes: [{ key: 'ENG', name: 'Engineering' }], pageInfo: { hasNextPage: false } },
    ...(query.includes('HarnessLinearIssues') ? { issues: { nodes: [issue], pageInfo: { hasNextPage: false } } } : {}) } })
}, { preconnect: realFetch.preconnect })
const host = await serve({ port: 0, databasePath })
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
  const base = 'http://127.0.0.1:' + host.server.port
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, colorScheme: process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light', reducedMotion: 'reduce' })
  page.setDefaultTimeout(15_000)
  page.setDefaultNavigationTimeout(60_000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => { if (message.type() === 'error' && message.text().includes('will not hydrate')) errors.push(message.text()) })
  await page.goto(base + '/settings/trackers')
  const connect = page.locator('[data-tracker-connect]')
  const key = connect.getByLabel('Linear API key')
  const accounts = page.locator('[data-tracker-accounts]')
  const teams = page.locator('[data-tracker-teams]')
  await key.fill('lin_api_wrongfixture')
  await connect.getByRole('button', { name: 'Connect' }).click()
  await page.getByRole('alert').getByText('Linear did not accept this key.').waitFor()
  for (const name of ['atlas', 'harbor']) {
    await key.fill('lin_api_' + name + 'fixture')
    await connect.getByRole('button', { name: 'Connect' }).click()
    await accounts.getByText('Linear · ' + name).waitFor()
    assert.equal(await key.inputValue(), '')
  }
  const add = page.locator('[data-tracker-add-team]')
  for (const name of ['atlas', 'harbor']) {
    await add.locator('#tracker-project').selectOption({ label: 'Tool project' })
    await add.locator('#tracker-team').selectOption({ label: 'Linear · ' + name + ' · Engineering (ENG)' })
    await add.getByRole('button', { name: 'Show issues' }).click()
    await teams.getByText('ENG from Linear · ' + name).waitFor()
  }
  await teams.scrollIntoViewIfNeeded()
  if (output) await page.screenshot({ path: join(output, 'issue-trackers.png'), animations: 'disabled' })
  await page.setViewportSize({ width: 390, height: 844 })
  if (output) await page.screenshot({ path: join(output, 'issue-trackers-phone.png'), animations: 'disabled' })
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.setViewportSize({ width: 1280, height: 860 })
  await page.reload()
  await teams.getByText('ENG from Linear · harbor').waitFor()
  assert.equal((await page.content()).includes('fixture'), false)

  await page.goto(base + '/issues')
  const rows = page.locator('[data-issue-row]')
  for (const name of ['atlas', 'harbor']) {
    await rows.filter({ hasText: 'Fix the ' + name + ' login' }).click()
    await page.getByText('Read with the ' + name + ' key.').waitFor()
  }

  // No key in the event log, and no way in for another site.
  using db = new Database(databasePath)
  assert.equal(JSON.stringify(db.query('SELECT * FROM events').all()).includes('lin_api_'), false)
  assert.equal(workspace.issueProjects?.length, 2)
  const foreign = await page.request.post(base + '/issue-trackers?profile=' + workspace.profileId, {
    data: { tracker: 'linear', token: 'lin_api_atlasfixture' }, headers: { origin: 'https://example.com', 'sec-fetch-site': 'cross-site' } })
  assert.equal(foreign.status(), 403)

  await page.goto(base + '/settings/trackers')
  await teams.getByRole('button', { name: 'Stop showing ENG in Tool project' }).first().click()
  await waitUntil('one team is left', () => workspace.issueProjects?.length === 1)
  await accounts.getByRole('button', { name: 'Remove Linear · harbor' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Remove account' }).click()
  await accounts.getByText('Linear · harbor').waitFor({ state: 'detached' })
  await waitUntil('its team went with it', () => !workspace.issueProjects?.length)
  assert.deepEqual(errors, [])
  console.log('ISSUE TRACKERS PASS', engine.name(), process.env.HARNESS_COLOR_SCHEME ?? 'light')
}
finally {
  await browser.close()
  host.stop()
  globalThis.fetch = realFetch
  rmSync(root, { recursive: true, force: true })
}
process.exit(0)
