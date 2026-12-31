import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, webkit } from 'playwright-core'
import type { Command } from '../packages/contract/src/index'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'
import { fakeForges } from '../packages/server/test/support/fake-forges'

// Review, retry, and merge a GitLab merge request and a Forgejo pull request.
const root = mkdtempSync(join(tmpdir(), 'harness-requests-'))
const projectPath = join(root, 'Tool project')
mkdirSync(projectPath)
for (const args of [['init', '-q'], ['remote', 'add', 'origin', 'git@gitlab.com:acme/app.git'], ['remote', 'add', 'mirror', 'https://forge.example.test/acme/app.git']])
  assert.ok(Bun.spawnSync(['git', '-C', projectPath, ...args]).success)
const databasePath = join(root, 'fixture.sqlite')
{
  using db = new Database(databasePath)
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
}
const forges = fakeForges(join(root, 'bin'))
process.env.PATH = join(root, 'bin') + ':' + process.env.PATH
forges.add('gitlab', 1, { title: 'Speed up the build', author: 'sam', reviewers: ['riley'], labels: ['ci'], jobs: [{ id: 1, name: 'unit', status: 'failed' }, { id: 2, name: 'build', status: 'success' }] })
forges.add('forgejo', 2, { title: 'Add a dark theme', author: 'riley', labels: ['ui'] })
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
  const base = 'http://127.0.0.1:' + host.server.port
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, colorScheme: process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light', reducedMotion: 'reduce' })
  page.setDefaultTimeout(15_000)
  page.setDefaultNavigationTimeout(60_000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => { if (message.type() === 'error' && message.text().includes('will not hydrate')) errors.push(message.text()) })
  const shot = async (name: string) => { if (output) await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled' }) }
  const noGitHub = async () => assert.equal(await page.getByText('GitHub', { exact: false }).filter({ visible: true }).count(), 0)
  await page.goto(base + '/pull-requests')
  const rows = page.locator('[data-pr-row]')
  await rows.filter({ hasText: 'Add a dark theme' }).waitFor()
  assert.equal(await rows.count(), 2)
  await rows.filter({ hasText: 'Speed up the build' }).click()
  await page.getByRole('heading', { name: 'Speed up the build' }).waitFor()
  await page.getByRole('link', { name: 'Open on GitLab' }).waitFor()
  await page.locator('[data-check-status="failed"]', { hasText: 'Failed' }).waitFor()
  await noGitHub()
  await page.getByRole('button', { name: 'Pull request actions' }).click()
  await shot('gitlab-request')
  await page.getByRole('button', { name: 'Retry failed jobs' }).click()
  await page.getByText('The failed jobs are running again.').waitFor()
  assert.equal(forges.requests.gitlab.get(1)!.jobs.at(-1)!.status, 'running')

  // The pipeline is running, so GitLab merges once it passes.
  await page.getByRole('button', { name: 'Enable auto-merge' }).click()
  await page.getByRole('radio', { name: 'Squash and merge' }).check()
  await page.getByRole('button', { name: 'Confirm', exact: true }).click()
  await page.getByText('Auto-merge enabled.', { exact: true }).waitFor()
  await page.locator('[data-pr-merge-status]', { hasText: 'Auto-merge enabled' }).waitFor()

  await page.getByRole('link', { name: 'Code', exact: true }).click()
  await page.locator('[data-pr-files] summary', { hasText: 'a.txt' }).click()
  await page.locator('[data-pr-files]').getByText('three').first().waitFor()
  await noGitHub()
  await shot('gitlab-code')
  await page.getByRole('link', { name: 'Timeline', exact: true }).click()
  await page.locator('[data-pr-activity] em', { hasText: 'fine' }).waitFor()

  await page.goto(base + '/pull-requests')
  await rows.filter({ hasText: 'Add a dark theme' }).click()
  await page.getByRole('link', { name: 'Open on Forgejo' }).waitFor()
  await page.locator('[data-pr-workspace-detail]').getByText('Changes requested').first().waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(300)
  await shot('forgejo-request-phone')
  await noGitHub()
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.setViewportSize({ width: 1280, height: 860 })
  await page.getByRole('button', { name: 'Merge pull request' }).click()
  await page.getByRole('button', { name: 'Confirm', exact: true }).click()
  await page.getByText('Pull request merged.').waitFor()
  assert.equal(forges.requests.forgejo.get(2)!.method, 'merge')

  // A thread starts from the request's address, in its own project.
  await page.getByRole('link', { name: 'Open as thread' }).click()
  await page.getByRole('button', { name: 'Open project draft' }).click()
  await page.waitForFunction(() => [...document.querySelectorAll('textarea')].some(field => field.value.includes('https://forge.example.test/acme/app/pulls/2')))
  assert.deepEqual(errors, [])
  console.log('HOSTED PULL REQUESTS PASS', engine.name(), process.env.HARNESS_COLOR_SCHEME ?? 'light')
}
finally {
  await browser.close()
  forges.close()
  host.stop()
  rmSync(root, { recursive: true, force: true })
}
process.exit(0)
