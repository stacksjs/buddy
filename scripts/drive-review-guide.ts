import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, webkit } from 'playwright-core'
import { resolveDriver } from '../packages/drivers/src/registry'
import { serve } from '../packages/server/src/server'
import { fakeForges } from '../packages/server/test/support/fake-forges'

// Have an agent write a guide to a merge request, read it, and see when it is out of date.
const root = mkdtempSync(join(tmpdir(), 'harness-guide-'))
const git = (cwd: string, ...args: string[]) => {
  const run = Bun.spawnSync(['git', '-C', cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', ...args])
  assert.ok(run.success, run.stderr.toString())
  return run.stdout.toString().trim()
}
const origin = join(root, 'origin')
const projectPath = join(root, 'Tool project')
const address = 'git@gitlab.com:acme/app.git'
mkdirSync(origin)
git(origin, 'init', '-q', '-b', 'main')
writeFileSync(join(origin, 'cache.ts'), 'export const size = 10\nexport const ttl = 60\n')
git(origin, 'add', '.')
git(origin, 'commit', '-qm', 'Start')
git(root, 'clone', '-q', origin, projectPath)
git(origin, 'checkout', '-qb', 'change-1')
writeFileSync(join(origin, 'cache.ts'), 'export const size = 500\nexport const ttl = 60\nexport const shared = true\n')
writeFileSync(join(origin, 'README.md'), 'Read me\n')
git(origin, 'add', '.')
git(origin, 'commit', '-qm', 'Share the cache')
const head = git(origin, 'rev-parse', 'HEAD')
git(origin, 'update-ref', 'refs/merge-requests/1/head', head)
git(projectPath, 'remote', 'set-url', 'origin', address)
git(projectPath, 'config', 'url.' + origin + '.insteadOf', address)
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
const request = forges.add('gitlab', 1, { title: 'Share the cache', head })
let answer = Promise.withResolvers<unknown>()
const asked: { cwd: string, prompt: string }[] = []
const host = await serve({ port: 0, databasePath, resolveDriver: (kind) => {
  const driver = resolveDriver(kind)
  return driver && kind === 'claude' ? { ...driver, async generateReviewGuide(_config, input) {
    asked.push({ cwd: input.cwd, prompt: input.prompt })
    return answer.promise
  } } : driver
} })
const output = process.env.HARNESS_SCREENSHOT_DIR
if (output) mkdirSync(output, { recursive: true })
const engine = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const browser = await engine.launch(process.env.HARNESS_BROWSER_PATH ? { executablePath: process.env.HARNESS_BROWSER_PATH } : {})

try {
  await host.engine.dispatch({ id: 'guide-drive-1', at: Date.now(), command: { type: 'workspace.register', path: projectPath, trusted: true } })
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, colorScheme: process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light', reducedMotion: 'reduce' })
  page.setDefaultTimeout(15_000)
  page.setDefaultNavigationTimeout(60_000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => { if (message.type() === 'error' && !message.location().url.endsWith('/favicon.ico')) errors.push(message.text() + ' ' + message.location().url) })
  const shot = async (name: string) => { if (output) await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled' }) }
  await page.goto('http://127.0.0.1:' + host.server.port + '/pull-requests?selectedUrl=' + encodeURIComponent('https://gitlab.com/acme/app/-/merge_requests/1'))
  await page.getByRole('navigation', { name: 'Pull request views' }).getByRole('link', { name: 'Guide' }).click()
  await page.getByLabel('What should it focus on? (optional)').fill('The cache size')
  assert.deepEqual((await page.getByLabel('Agent').locator('option').allTextContents()).map(label => label.trim()), ['Claude Code', 'Codex'])
  await shot('review-guide-empty')

  // A run that fails says what to do, and can be tried again.
  await page.getByRole('button', { name: 'Write guide' }).click()
  await page.getByRole('status').filter({ hasText: 'Writing the guide' }).waitFor()
  await shot('review-guide-running')
  // The checkout may still be on its way, and the agent is only asked once it is there.
  answer.promise.catch(() => {})
  answer.reject(new Error('not signed in'))
  await page.getByRole('alert').filter({ hasText: 'Check that it is installed and signed in' }).waitFor()
  assert.equal(await page.getByRole('button', { name: 'Write guide' }).isVisible(), true)

  // The page shows the guide by itself once it is ready.
  answer = Promise.withResolvers()
  await page.getByLabel('What should it focus on? (optional)').fill('The cache size')
  await page.getByRole('button', { name: 'Write guide' }).click()
  await page.getByRole('status').filter({ hasText: 'Writing the guide' }).waitFor()
  answer.resolve({ stops: [{ title: 'One cache for everyone', summary: 'Each worker had its **own** cache. Now they share one.', attention: { kind: 'risk', note: 'Workers can now see each other\'s entries.' },
    excerpts: [{ path: 'cache.ts', side: 'new', start: 1, end: 3, caption: 'Bigger, and shared' }], files: [], questions: ['Why 500 entries?'],
    notes: [{ path: 'cache.ts', line: 3, title: 'Read at startup', body: 'Changing `shared` needs a restart.' }] }] })
  await page.getByRole('heading', { name: '1. One cache for everyone' }).waitFor()
  assert.equal(asked.length, 2)
  assert.ok(asked[1]!.prompt.includes('The cache size') && !asked[1]!.cwd.startsWith(projectPath))
  assert.equal(await page.getByRole('status').filter({ hasText: 'Writing the guide' }).count(), 0)
  assert.equal(await page.locator('[data-pr-guide-stop] strong', { hasText: 'own' }).count(), 1)
  assert.equal((await page.locator('[data-pr-guide-attention]').textContent())!.replace(/\s+/gu, ' ').trim(), 'Risk: Workers can now see each other\'s entries.')
  assert.equal(await page.locator('[data-pr-guide-kind]').allTextContents().then(labels => labels.map(label => label.trim()).join()), 'Risk')
  await page.getByText('Written by Claude Code for commit ' + head.slice(0, 7)).waitFor()
  const rows = page.getByRole('group', { name: 'Changed lines in cache.ts' })
  assert.deepEqual((await rows.first().locator('[data-pr-line-text]').allTextContents()).map(text => text.trim()), ['export const size = 10', 'export const size = 500'])
  await page.getByLabel('Note A').waitFor()
  await page.getByText('Why 500 entries?').waitFor()
  const rest = page.locator('#guide-stop-2')
  await rest.getByText('1 more file').click()
  await rest.getByText('README.md').waitFor()
  await shot('review-guide')
  await page.setViewportSize({ width: 390, height: 780 })
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  await shot('review-guide-phone')

  // A new commit leaves the old guide readable, and says that it is old.
  request.head = 'f'.repeat(40)
  await page.reload()
  await page.getByRole('status').filter({ hasText: 'written for commit ' + head.slice(0, 7) }).waitFor()
  await page.getByRole('heading', { name: '1. One cache for everyone' }).waitFor()
  assert.equal(git(projectPath, 'worktree', 'list').split('\n').length, 1)
  assert.deepEqual(errors, [])
  console.log('Review guide verified.')
}
finally {
  await browser.close()
  await host.stop()
  forges.close()
  rmSync(root, { recursive: true, force: true })
}
