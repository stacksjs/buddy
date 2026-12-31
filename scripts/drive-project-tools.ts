import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { Database } from 'bun:sqlite'
import { chromium, webkit } from 'playwright-core'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'
import { git, standInBuddy } from '../packages/server/test/support/stand-in-buddy'

const directory = realpathSync(mkdtempSync(join(tmpdir(), 'harness-tools-drive-')))
const databasePath = join(directory, 'fixture.sqlite')
process.env.BUDDY_PROJECTS_FILE = join(directory, 'projects.json')
{
  using db = new Database(databasePath)
  db.exec(`
    CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT);
    CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT);
    CREATE TABLE profiles (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL,
      type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT);
    CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE,
      seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT);
  `)
}
const engine = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const scheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
const destination = process.env.HARNESS_SCREENSHOT_DIR
if (destination) mkdirSync(destination, { recursive: true })
const { path, cli } = standInBuddy(directory)

const host = await serve({
  port: 0, databasePath, scratchDirectory: join(directory, 'scratch'), remote: true,
  localTokenPath: join(directory, 'local-token'),
  projectTools: { cli, registered: () => [], token: async () => 'stand-in' },
  resolveDriver: kind => ({
    kind,
    async probe() { return { status: 'ready' } },
    async create() { throw new Error('The project tools drive must not start a provider turn.') },
  }),
})
const browser = await engine.launch({ executablePath: process.env.HARNESS_BROWSER_PATH })
try {
  const base = 'http://127.0.0.1:' + host.server.port
  const access = host.access!
  const pairing = access.openPairing()
  const device = await access.redeem(pairing.code, 'Tools fixture device')
  assert.ok(device.ok)
  for (const address of ['/tools', '/api/tools/runs', '/api/tools/projects'])
    assert.equal((await fetch(base + address, { headers: { authorization: 'Bearer ' + device.token } })).status, 403, `A paired device cannot open ${address}`)
  assert.equal((await fetch(base + '/tools?repository=acme/sum&pull=no', { headers: { authorization: 'Bearer ' + access.localToken } })).status, 400)

  const at = Date.now()
  await host.engine.dispatch({ id: 'tools-profile', at, command: { type: 'profile.create', name: 'Tools' } })
  await host.engine.dispatch({ id: 'tools-project', at, command: { profileId: derivedId('tools-profile'), type: 'workspace.register', path, trusted: true } })

  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: scheme, locale: 'en-US', timezoneId: 'UTC', reducedMotion: 'reduce' })
  const page = await context.newPage()
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  const root = page.locator('[data-tools-page]')
  const run = root.locator('[data-tools-run]')
  const status = run.locator('[data-tools-status]')
  const tool = (title: string) => root.getByRole('button', { name: `Run: ${title}`, exact: true })

  async function capture(name: string) {
    for (const [width, height] of [[1280, 900], [820, 1180], [390, 844], [360, 800]] as const) {
      await page.setViewportSize({ width, height })
      const wide = await root.evaluate((element) => {
        const { right } = element.getBoundingClientRect()
        return element.scrollWidth <= element.clientWidth ? []
          : [...element.querySelectorAll('*')].filter(child => child.getBoundingClientRect().right > right + 0.5).map(child => child.outerHTML.slice(0, 160))
      })
      assert.deepEqual(wide, [], `The tools page scrolls sideways at ${width}px`)
      const small = await root.locator('button:visible, select:visible, header a:visible').evaluateAll(items =>
        items.filter(item => item.getBoundingClientRect().height < 43.5).map(item => item.outerHTML.slice(0, 160)))
      assert.deepEqual(small, [], `Some controls are too small to touch at ${width}px`)
      if (destination) await page.screenshot({ path: join(destination, `${name}-${width}x${height}.png`), animations: 'disabled', fullPage: true })
    }
    await page.setViewportSize({ width: 1280, height: 900 })
  }

  await page.goto(base + '/?token=' + encodeURIComponent(access.localToken))
  await page.locator('[data-navigation-tools]').click()
  await page.waitForURL(url => url.pathname === '/tools')
  await root.getByText('No runs yet. Start a tool to see its result here.').waitFor()
  await root.getByText(path, { exact: true }).waitFor()
  assert.equal(await root.locator('[data-tool]').count(), 12)

  await tool('Scan dependencies').click()
  await status.getByText('Finished', { exact: true }).waitFor()
  await run.getByText('acme/sum signed in scan', { exact: true }).waitFor()

  // A tool that changes something asks first, and Cancel starts nothing.
  await tool('Create dependency PRs').click()
  const dialog = page.getByRole('dialog', { name: 'Create dependency PRs' })
  await dialog.getByText('acme/sum', { exact: true }).waitFor()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await dialog.waitFor({ state: 'hidden' })
  assert.equal(await root.locator('[data-run]').count(), 1)
  await tool('Create dependency PRs').click()
  await dialog.getByRole('button', { name: 'Run it' }).click()
  await status.getByText('Running', { exact: true }).waitFor()
  await root.getByText('Buddy is working on this repository.').waitFor()
  assert.equal(await tool('Scan dependencies').isDisabled(), true)
  await run.getByRole('button', { name: 'Stop', exact: true }).click()
  await status.getByText('Stopped', { exact: true }).waitFor()
  assert.equal(await tool('Scan dependencies').isDisabled(), false)
  await capture('project')

  await page.goto(base + '/tools?' + new URLSearchParams({ repository: 'acme/sum', pull: '7', from: '/pull-requests?profile=1' }))
  await root.getByRole('heading', { name: 'Pull request acme/sum #7', exact: true }).waitFor()
  assert.equal(await root.getByRole('link', { name: 'Back' }).getAttribute('href'), '/pull-requests?profile=1')
  await root.getByText(path, { exact: true }).waitFor()
  await tool('Preview review & fixes').click()
  await run.getByText('Adds two numbers.', { exact: true }).waitFor()
  await run.locator('[data-tools-finding]').getByText('It subtracts.', { exact: true }).waitFor()
  const fix = run.locator('[data-tools-fix]')
  await fix.getByRole('button', { name: 'Review diff' }).click()
  await fix.locator('[data-added]').getByText('a + b').waitFor()
  await capture('review')
  await fix.getByRole('button', { name: 'Apply in a new worktree' }).click()
  await fix.locator('[data-tools-check]').getByText('Tests not run', { exact: true }).waitFor()
  await fix.getByRole('button', { name: 'Run tests', exact: true }).click()
  await fix.locator('[data-tools-check]').getByText('1 test passed', { exact: true }).waitFor({ timeout: 60_000 })
  await fix.getByRole('button', { name: 'Commit…' }).click()
  const message = fix.getByRole('textbox', { name: 'Commit message' })
  assert.equal(await message.inputValue(), 'fix: apply review suggestion to sum.ts')
  await message.fill('fix: add instead of subtract')
  await capture('commit')
  await fix.getByRole('button', { name: 'Commit on this computer' }).click()
  await fix.getByText(/^Committed on review-fix\//).waitFor()
  await fix.getByRole('button', { name: 'Remove worktree' }).click()
  await fix.locator('[data-tools-worktree]').waitFor({ state: 'detached' })
  const branch = git(path, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/review-fix')
  assert.equal(git(path, 'log', '-1', '--format=%s', branch), 'fix: add instead of subtract')
  assert.match(git(path, 'show', 'HEAD:sum.ts'), /a - b/)

  // The history is still there after a reload, and an earlier run can be opened.
  await page.reload()
  await root.locator('[data-run]').nth(2).click()
  await run.getByText('acme/sum signed in scan', { exact: true }).waitFor()
  assert.deepEqual(errors, [])
  console.log('PASS', engine.name(), scheme)
}
finally {
  await browser.close()
  host.stop()
  rmSync(directory, { recursive: true, force: true })
}
