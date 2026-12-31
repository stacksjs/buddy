import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { Database } from 'bun:sqlite'
import { chromium, webkit } from 'playwright-core'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'
import { checkout } from '../packages/server/test/support/stand-in-buddy'

const directory = realpathSync(mkdtempSync(join(tmpdir(), 'harness-inbox-drive-')))
const databasePath = join(directory, 'fixture.sqlite')
process.env.BUDDY_PROJECTS_FILE = join(directory, 'projects.json')
process.env.GITHUB_TOKEN = 'stand-in'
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

/** GitHub's answers for two repositories. Anything else goes where it was sent. */
const record = (number: number, more: Record<string, unknown> = {}) => ({
  number, title: `Issue number ${number}`, state: 'open', body: `The text of ${number}.`, labels: [],
  updated_at: new Date(Date.UTC(2026, 10, 1) - number * 60_000).toISOString(), user: { login: 'sam', type: 'User' }, ...more,
})
const app = [
  record(1, { title: 'Crash when saving', labels: [{ name: 'bug' }] }),
  record(2, { title: 'My own note', user: { login: 'riley', type: 'User' } }),
  record(3, { title: 'Update packages', user: { login: 'helper[bot]', type: 'Bot' } }),
  record(4, { title: 'Save without crashing', pull_request: {} }),
]
const tools = Array.from({ length: 60 }, (_, index) => record(index + 100))
const requests: string[] = []
const realFetch = globalThis.fetch
globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  if (url.origin !== 'https://api.github.com') return realFetch(input, init)
  requests.push(url.pathname)
  if (url.pathname === '/user') return Response.json({ login: 'riley' })
  const [, name, kind, number, part] = url.pathname.match(/^\/repos\/acme\/(app|tools)\/(issues|pulls)(?:\/(\d+)(?:\/(timeline))?)?$/) ?? []
  const records = name === 'app' ? app : tools
  if (part) {
    return Response.json(number === '1'
      ? [{ event: 'cross-referenced', source: { issue: { ...app[3], html_url: 'https://github.com/acme/app/pull/4' } } }]
      : [])
  }
  const found = records.find(item => item.number === Number(number))
  if (kind && number) return found ? Response.json(found) : new Response(null, { status: 404 })
  return Response.json(url.searchParams.get('state') === 'closed' ? [] : records)
}, { preconnect: realFetch.preconnect })

const engine = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const scheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
const destination = process.env.HARNESS_SCREENSHOT_DIR
if (destination) mkdirSync(destination, { recursive: true })
const appPath = checkout(directory, 'app')
// One project of this app, and one that was added to the first Buddy.
writeFileSync(process.env.BUDDY_PROJECTS_FILE, JSON.stringify([{ id: 'buddy-tools', name: 'tools', path: checkout(directory, 'tools') }]))

const host = await serve({
  port: 0, databasePath, scratchDirectory: join(directory, 'scratch'), remote: true,
  localTokenPath: join(directory, 'local-token'),
  projectTools: { cli: () => undefined, registered: () => [], token: async () => undefined },
  resolveDriver: kind => ({
    kind,
    async probe() { return { status: 'ready' } },
    async create() { throw new Error('The inbox drive must not start a provider turn.') },
  }),
})
const browser = await engine.launch({ executablePath: process.env.HARNESS_BROWSER_PATH })
try {
  const base = 'http://127.0.0.1:' + host.server.port
  const access = host.access!
  const pairing = access.openPairing()
  const device = await access.redeem(pairing.code, 'Inbox fixture device')
  assert.ok(device.ok)
  for (const address of ['/inbox', '/api/inbox'])
    assert.equal((await realFetch(base + address, { headers: { authorization: 'Bearer ' + device.token } })).status, 403, `A paired device cannot open ${address}`)

  const at = Date.now()
  await host.engine.dispatch({ id: 'inbox-profile', at, command: { type: 'profile.create', name: 'Inbox' } })
  await host.engine.dispatch({ id: 'inbox-project', at, command: { profileId: derivedId('inbox-profile'), type: 'workspace.register', path: appPath, trusted: true } })

  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: scheme, locale: 'en-US', timezoneId: 'UTC', reducedMotion: 'reduce' })
  let page = await context.newPage()
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  let root = page.locator('[data-inbox-page]')
  const count = (text: string) => root.locator('[data-inbox-count]').getByText(text, { exact: true }).waitFor()
  const items = () => root.locator('[data-inbox-item]')

  async function capture(name: string) {
    for (const [width, height] of [[1280, 900], [820, 1180], [390, 844], [360, 800]] as const) {
      await page.setViewportSize({ width, height })
      const wide = await root.evaluate((element) => {
        const { right } = element.getBoundingClientRect()
        return element.scrollWidth <= element.clientWidth ? []
          : [...element.querySelectorAll('*')].filter(child => child.getBoundingClientRect().right > right + 0.5).map(child => child.outerHTML.slice(0, 160))
      })
      assert.deepEqual(wide, [], `The inbox scrolls sideways at ${width}px`)
      const small = await root.locator('button:visible, select:visible, a:visible').evaluateAll(controls =>
        controls.filter(control => control.getBoundingClientRect().height < 43.5).map(control => control.outerHTML.slice(0, 160)))
      assert.deepEqual(small, [], `Some controls are too small to touch at ${width}px`)
      if (destination) await page.screenshot({ path: join(destination, `${name}-${width}x${height}.png`), animations: 'disabled' })
    }
    await page.setViewportSize({ width: 1280, height: 900 })
  }

  await page.goto(base + '/?token=' + encodeURIComponent(access.localToken))
  await page.locator('[data-navigation-inbox]').click()
  await page.waitForURL(url => url.pathname === '/inbox')
  await count('1 to 45 of 63')
  await capture('list')
  await root.getByRole('button', { name: 'Next', exact: true }).click()
  await count('46 to 63 of 63')

  await root.getByRole('combobox', { name: 'Project' }).selectOption('acme/app')
  await count('3 issues')
  await root.getByRole('checkbox', { name: 'Other people’s' }).check()
  await count('2 issues')
  await root.getByRole('checkbox', { name: 'Hide bots' }).check()
  await count('1 issue')
  await items().click()
  await root.locator('[data-inbox-body]').getByText('The text of 1.', { exact: true }).waitFor()
  await root.getByRole('list', { name: 'Labels' }).getByText('bug', { exact: true }).waitFor()
  assert.equal(await root.locator('[data-inbox-tools]').getAttribute('href'), '/tools?repository=acme%2Fapp&issue=1&from=%2Finbox')
  await capture('issue')

  // A linked item opens in the list as well as beside it.
  await root.locator('[data-inbox-linked]').click()
  await root.locator('[data-inbox-body]').getByText('The text of 4.', { exact: true }).waitFor()
  await count('1 pull request')
  assert.equal(await root.getByRole('button', { name: 'Pull requests', exact: true }).getAttribute('aria-pressed'), 'true')
  assert.equal(await root.getByRole('searchbox', { name: 'Search' }).inputValue(), '#4')

  // Where somebody was comes back in a new window.
  await root.getByRole('button', { name: 'Issues', exact: true }).click()
  await root.getByRole('searchbox', { name: 'Search' }).fill('')
  await root.getByRole('combobox', { name: 'Project' }).selectOption('acme/tools')
  await count('1 to 45 of 60')
  await root.locator('[data-inbox-list]').evaluate((list) => { list.scrollTop = 300 })
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('harness.inbox') || '{}').scrollTop === 300)
  await page.close()
  page = await context.newPage()
  page.on('pageerror', error => errors.push(error.message))
  root = page.locator('[data-inbox-page]')
  await page.goto(base + '/inbox')
  await count('1 to 45 of 60')
  assert.equal(await root.getByRole('combobox', { name: 'Project' }).inputValue(), 'acme/tools')
  assert.equal(await root.getByRole('checkbox', { name: 'Hide bots' }).isChecked(), true)
  await root.locator('[data-inbox-body]').getByText('The text of 4.', { exact: true }).waitFor()
  await page.waitForFunction(() => document.querySelector('[data-inbox-list]')?.scrollTop === 300)

  // Closed work is asked for on its own, and a sync asks GitHub again.
  await root.getByRole('button', { name: 'Closed', exact: true }).click()
  await count('No matching issues')
  await root.getByRole('button', { name: 'Open', exact: true }).click()
  await count('1 to 45 of 60')
  const asked = requests.length
  await root.getByRole('button', { name: 'Check GitHub again' }).click()
  await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('[aria-label="Check GitHub again"]')?.disabled)
  assert.ok(requests.length > asked)

  await root.getByRole('button', { name: 'Remove project from the inbox' }).click()
  await count('1 issue')
  assert.deepEqual(await Bun.file(process.env.BUDDY_PROJECTS_FILE!).json(), [])
  assert.deepEqual(errors, [])
  console.log('PASS', engine.name(), scheme)
}
finally {
  await browser.close()
  host.stop()
  rmSync(directory, { recursive: true, force: true })
}
