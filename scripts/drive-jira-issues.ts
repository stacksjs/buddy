import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, webkit } from 'playwright-core'
import type { Command } from '../packages/contract/src/index'
import { derivedId } from '../packages/engine/src/index'
import { jiraDocument } from '../packages/server/src/jira-document'
import { serve } from '../packages/server/src/server'
import { fakeJira } from '../packages/server/test/support/fake-jira'

// Connect a Jira site, then read, edit, move, comment on, and create its issues.
const root = mkdtempSync(join(tmpdir(), 'harness-jira-'))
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
const jira = fakeJira()
jira.add(1, { summary: 'Fix the login page', description: jiraDocument('## Steps\n\n- Open the page\n- Press **Sign in**'), labels: ['bug'] })
jira.add(2, { summary: 'Customer cannot pay', serviceDesk: true, description: { type: 'doc', version: 1, content: [
  { type: 'panel', attrs: { panelType: 'info' }, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Read this first' }] }] }] } })
const realFetch = globalThis.fetch
globalThis.fetch = Object.assign((url: string | URL | Request, init?: RequestInit) =>
  String(url).startsWith('https://acme.atlassian.net/') ? jira.fetch(url, init) : realFetch(url, init), { preconnect: realFetch.preconnect })
const host = await serve({ port: 0, databasePath })
const output = process.env.HARNESS_SCREENSHOT_DIR
if (output) mkdirSync(output, { recursive: true })
const engine = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const browser = await engine.launch(process.env.HARNESS_BROWSER_PATH ? { executablePath: process.env.HARNESS_BROWSER_PATH } : {})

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
  await connect.getByLabel('Tracker').selectOption('jira')
  await connect.getByLabel('Site').fill('jira.example.com')
  await connect.getByLabel('Atlassian account email').fill('riley@example.test')
  await connect.getByLabel('Jira API token').fill('jira-fixture-token')
  await connect.getByRole('button', { name: 'Connect' }).click()
  await page.getByRole('alert').getByText('Enter your Jira site').waitFor()
  assert.equal(jira.calls.length, 0)
  await connect.getByLabel('Site').fill('acme')
  if (output) await page.screenshot({ path: join(output, 'jira-connect.png'), animations: 'disabled' })
  await connect.getByRole('button', { name: 'Connect' }).click()
  await page.locator('[data-tracker-accounts]').getByText('Jira · acme.atlassian.net').waitFor()
  const add = page.locator('[data-tracker-add-team]')
  await add.locator('#tracker-project').selectOption({ label: 'Tool project' })
  await add.locator('#tracker-team').selectOption({ label: 'Jira · acme.atlassian.net · Engineering (ENG)' })
  await add.getByRole('button', { name: 'Show issues' }).click()
  await page.locator('[data-tracker-teams]').getByText('ENG from Jira · acme.atlassian.net').waitFor()

  await page.goto(base + '/issues')
  const rows = page.locator('[data-issue-row]')
  await rows.filter({ hasText: 'Fix the login page' }).click()
  await page.getByRole('heading', { name: 'Fix the login page' }).waitFor()
  await page.locator('strong', { hasText: 'Sign in' }).waitFor()
  await page.getByLabel(/Change issue status, To Do/u).click()
  await page.getByRole('button', { name: 'Done (Cancel)' }).waitFor()
  if (output) await page.screenshot({ path: join(output, 'jira-issue.png'), animations: 'disabled' })
  await page.getByRole('button', { name: 'In Progress' }).click()
  await page.getByLabel(/Change issue status, In Progress/u).waitFor()
  assert.equal(jira.issues.get('ENG-1')!.status, 'doing')
  await page.getByText('changed status to In Progress').waitFor()

  await page.getByRole('link', { name: 'Edit title' }).click()
  await page.locator('#issue-text-input').fill('Fix the sign-in page')
  await page.getByRole('button', { name: 'Save', exact: false }).first().click()
  await page.getByRole('heading', { name: 'Fix the sign-in page' }).waitFor()

  const composer = page.locator('#issue-comment-composer')
  await composer.getByRole('textbox').fill('Looks **good**')
  await composer.getByRole('button', { name: /comment/iu }).last().click()
  await page.getByText('Comment posted to Jira.').waitFor()
  await page.locator('[data-issue-comments] strong', { hasText: 'good' }).waitFor()

  // A support request: notes stay inside, and Jira's own formatting is left alone.
  await page.goto(base + '/issues')
  await rows.filter({ hasText: 'Customer cannot pay' }).click()
  await page.getByText('Customers do not see it.').waitFor()
  await page.getByText('Edit it in Jira.').waitFor()
  assert.equal(await page.getByRole('link', { name: 'Edit description' }).count(), 0)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(400)
  assert.equal(await page.locator('header').filter({ hasText: 'Workspace', visible: true }).count(), 1)
  if (output) await page.screenshot({ path: join(output, 'jira-issue-phone.png'), animations: 'disabled' })
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.setViewportSize({ width: 1280, height: 860 })

  await page.goto(base + '/issues')
  await page.getByRole('link', { name: 'New issue' }).click()
  const form = page.getByRole('form', { name: 'New Jira issue' })
  await form.getByLabel('Title').fill('Write the release notes')
  await form.getByLabel('Description').fill('- [ ] Draft')
  await form.getByRole('checkbox', { name: 'ui' }).check()
  await form.getByLabel('Assignee').selectOption({ label: 'Sam · sam@example.test' })
  if (output) await page.screenshot({ path: join(output, 'jira-new.png'), animations: 'disabled' })
  await form.getByRole('button', { name: 'Create issue' }).click()
  await page.getByRole('heading', { name: 'Write the release notes' }).waitFor()
  const made = jira.issues.get('ENG-3')!
  assert.deepEqual([made.labels, made.assignee], [['ui'], 'sam'])
  using db = new Database(databasePath)
  assert.equal(JSON.stringify(db.query('SELECT * FROM events').all()).includes('jira-fixture-token'), false)
  assert.deepEqual(errors, [])
  console.log('JIRA ISSUES PASS', engine.name(), process.env.HARNESS_COLOR_SCHEME ?? 'light')
}
finally {
  await browser.close()
  host.stop()
  globalThis.fetch = realFetch
  rmSync(root, { recursive: true, force: true })
}
process.exit(0)
