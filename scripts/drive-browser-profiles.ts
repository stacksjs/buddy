import type { Command } from '../packages/contract/src/index'
import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, webkit } from 'playwright-core'
import { PREVIEW_THREAD_ENV } from '../packages/drivers/src/preview-owner'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'
import { launchBrowser } from './support/browser'
import { cutOffByNavigation } from './support/page-errors'

// Stay signed in to a development site in one browser profile and not another.
// The host renders the site in an installed Chrome, which has its own sandbox.
const root = mkdtempSync(join(tmpdir(), 'harness-browser-profiles-'))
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
// Each visit reports who the site sees, before `?as=` signs somebody in.
writeFileSync(join(project, 'site.js'), `
const visits = []
const site = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
  const url = new URL(request.url)
  if (url.pathname === '/visits') return Response.json(visits)
  if (url.pathname === '/visit') { visits.push(await request.text()); return new Response(null, { status: 204 }) }
  return new Response(\`<!doctype html><title>Harbor</title><h1></h1><script>
    let user = 'blocked'
    try {
      const stored = localStorage.user || ''
      user = stored === document.cookie.replace('user=', '') ? stored : 'mixed'
    }
    catch {}
    document.querySelector('h1').textContent = user ? 'Signed in as ' + user : 'Signed out'
    const as = new URLSearchParams(location.search).get('as')
    if (as) { localStorage.user = as; document.cookie = 'user=' + as + '; path=/' }
    void fetch('/visit', { method: 'POST', body: user || 'nobody' })
  </script>\`, { headers: { 'content-type': 'text/html' } })
} })
console.log(site.url.href)
`)
let site: { url: string, process: ReturnType<typeof Bun.spawn> } | undefined
const host = await serve({
  port: Number(process.env.HARNESS_HOLD_PORT ?? 0), databasePath,
  previewBrowserExecutable: process.env.HARNESS_PREVIEW_CHROMIUM ?? '/usr/bin/google-chrome',
  resolveDriver: () => ({
    kind: 'codex',
    async probe() { return { status: 'ready' } },
    async create({ previewOwner }) {
      return {
        async *startTurn({ providerSessionId }) {
          if (!providerSessionId) yield { type: 'session-bound', providerSessionId: 'native' }
          // An agent's shell starts the site, so it is not one of the host's own processes.
          const child = Bun.spawn(['/bin/sh', '-c', '"$0" site.js & wait', process.execPath], {
            cwd: project, stdout: 'pipe', detached: true, env: { ...process.env, [PREVIEW_THREAD_ENV]: previewOwner },
          })
          for await (const chunk of child.stdout) {
            site = { url: new TextDecoder().decode(chunk).trim(), process: child }
            break
          }
          yield { type: 'turn-complete', finalResponse: 'The site is running.', tokensIn: 1, tokensOut: 1, costMicros: 0 }
        },
        async respondApproval() {}, async interrupt() {}, async stop() {},
      }
    },
  }),
})
const send = async (id: string, command: Command) => {
  await host.engine.dispatch({ id, at: Date.now(), command })
  return derivedId(id)
}
await send('workspace', { type: 'workspace.register', path: project, trusted: true })
const sessionId = await send('thread', { type: 'session.create', workspaceId: [...host.engine.current.workspaces.keys()][0]!, driverKind: 'codex' })
const base = `http://127.0.0.1:${host.server.port}`
if (process.env.HARNESS_HOLD_PORT) await new Promise(() => { console.log('Open /s/' + sessionId) })

const output = process.env.HARNESS_SCREENSHOT_DIR
if (output) mkdirSync(output, { recursive: true })
const scheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
const browser = await launchBrowser(process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium)
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 850 }, colorScheme: scheme, reducedMotion: 'reduce' })
  page.setDefaultTimeout(15_000)
  page.setDefaultNavigationTimeout(60_000)
  const errors: string[] = []
  page.on('pageerror', (error) => { if (!cutOffByNavigation(error.message)) errors.push(error.message) })
  const shoot = async (name: string) => { if (output) await page.screenshot({ path: join(output, `${name}-${scheme}.png`) }) }

  await page.goto(`${base}/settings/browser`)
  const listed = page.getByRole('list', { name: /^Browser profiles in/u })
  await listed.getByText('Default', { exact: true }).waitFor()
  await page.getByLabel('Add a browser profile').fill('Adnim')
  await page.getByRole('button', { name: 'Add profile' }).click()
  await page.getByRole('button', { name: 'Rename Adnim' }).click()
  await page.getByLabel('New name for Adnim').fill('Admin')
  await page.getByRole('button', { name: 'Save name' }).click()
  await listed.getByText('Admin', { exact: true }).waitFor()
  await shoot('browser-profiles-settings')
  await page.setViewportSize({ width: 390, height: 844 })
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  await shoot('browser-profiles-settings-phone')
  await page.setViewportSize({ width: 1280, height: 850 })

  await page.goto(`${base}/s/${sessionId}`)
  await page.locator('[data-composer][data-session-online="true"]').waitFor()
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill('Start the site')
  await page.getByRole('textbox', { name: 'Message', exact: true }).press('Enter')
  await page.getByText('The site is running.').waitFor()
  const visits = async (): Promise<string[]> => await (await fetch(new URL('/visits', site!.url))).json()
  let seen = 0
  const nextVisit = async () => {
    const deadline = Date.now() + 45_000
    while ((await visits()).length <= seen && Date.now() < deadline) await Bun.sleep(100)
    return (await visits())[seen++]
  }

  await page.getByRole('button', { name: 'Open workspace browser' }).click()
  const pane = page.getByRole('region', { name: 'Browser', exact: true })
  await pane.locator('[data-preview-server]').click()
  // The page beside the thread belongs to this browser, not to the host's, so who it sees does not matter.
  assert.ok(await nextVisit())
  // The host gives Chrome 25 seconds to start, the page 10 to load, and its first picture 8.
  const live = async () => {
    const shown = pane.getByRole('status').filter({ hasText: 'Host preview · read-only' })
    const failed = pane.getByRole('button', { name: 'Retry host preview' })
    await shown.or(failed).first().waitFor({ timeout: 45_000 })
    if (!await shown.isVisible()) throw new Error(`The host preview did not open: ${await pane.innerText()}`)
  }
  await pane.getByRole('button', { name: 'Render on host' }).click()
  await live()
  assert.equal(await nextVisit(), 'nobody')

  const profile = pane.getByRole('combobox', { name: 'Browser profile' })
  await profile.selectOption({ label: 'Admin' })
  assert.equal(await nextVisit(), 'nobody')
  await live()
  const address = pane.getByRole('textbox', { name: 'Preview address' })
  await address.fill(site!.url + '?as=ada')
  await address.press('Enter')
  assert.equal(await nextVisit(), 'nobody')
  await pane.getByRole('button', { name: 'Reload preview' }).click()
  assert.equal(await nextVisit(), 'ada')
  await live()
  await shoot('browser-profiles-pane')

  await profile.selectOption({ label: 'Private' })
  assert.equal(await nextVisit(), 'nobody')
  await profile.selectOption({ label: 'Default' })
  assert.equal(await nextVisit(), 'nobody')
  await profile.selectOption({ label: 'Admin' })
  assert.equal(await nextVisit(), 'ada')
  await live()

  // Clearing closes the open preview, and nothing it held comes back.
  await page.goto(`${base}/settings/browser`)
  await page.getByRole('button', { name: 'Clear data of Admin' }).click()
  await page.getByRole('button', { name: 'Clear data', exact: true }).click()
  await page.getByText('Cleared what Admin kept.').waitFor()
  await page.getByRole('button', { name: 'Use Admin for new previews' }).click()
  await listed.getByText('Used for new previews').filter({ visible: true }).waitFor()
  await page.goto(`${base}/s/${sessionId}`)
  await page.locator('[data-composer][data-session-online="true"]').waitFor()
  if (!await pane.isVisible()) await page.getByRole('button', { name: 'Open workspace browser' }).click()
  await pane.getByRole('button', { name: 'Render on host' }).click()
  await live()
  assert.equal(await profile.evaluate(select => (select as HTMLSelectElement).selectedOptions[0]?.textContent), 'Admin')
  const after = await visits()
  assert.equal(after.slice(seen).includes('ada'), false)

  await page.goto(`${base}/settings/browser`)
  await page.getByRole('button', { name: 'Remove Admin' }).click()
  await page.getByRole('button', { name: 'Remove profile', exact: true }).click()
  await page.getByText('Admin removed.').waitFor()
  assert.equal(await listed.getByRole('listitem').count(), 1)
  assert.deepEqual(errors, [])
  console.log('A development site stays signed in only in the browser profile that signed in')
}
finally {
  await browser.close()
  if (site) process.kill(-site.process.pid)
  await host.stop()
  rmSync(root, { recursive: true, force: true })
}
