/** Shares a thread, reads it as a guest who never signed in, and turns the link off again. */
import type { ProviderEvent } from '../packages/drivers/src/types'
import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { chromium, webkit } from 'playwright-core'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'
import { launchBrowser } from './support/browser'

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'harness-shared-thread-')))
const databasePath = join(dir, 'fixture.sqlite')
const project = join(dir, 'Private project')
mkdirSync(project)
{
  using db = new Database(databasePath)
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
}

const host = await serve({
  port: 0, databasePath, remote: true, localTokenPath: join(dir, 'token'), scratchDirectory: join(dir, 'scratch'),
  resolveDriver: () => ({
    kind: 'claude',
    async probe() { return { status: 'ready' } },
    async create() {
      return {
        async *startTurn(): AsyncIterable<ProviderEvent> {
          const answer = 'The **total** is `{{ 6 * 7 }}`.\n\n<script>document.title = "changed"</script>\n\n```sh\nbun install\n```'
          yield { type: 'assistant-delta', text: answer }
          yield { type: 'turn-complete', finalResponse: answer, tokensIn: 1, tokensOut: 1, costMicros: 0 }
        },
        async respondApproval() {}, async interrupt() {}, async stop() {},
      }
    },
  }),
})
const colorScheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
const output = process.env.HARNESS_SCREENSHOT_DIR
if (output) mkdirSync(output, { recursive: true })
const engine = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const browser = await launchBrowser(engine)
try {
  const run = (id: string, command: Parameters<typeof host.engine.dispatch>[0]['command']) => host.engine.dispatch({ id, at: Date.now(), command })
  await run('project', { type: 'workspace.register', path: project, trusted: true })
  await run('thread', { type: 'session.create', workspaceId: derivedId('project'), driverKind: 'claude' })
  const thread = derivedId('thread')

  const base = `http://127.0.0.1:${host.server.port}`
  // Without the clipboard the link is offered in a dialog to copy by hand.
  const owner = await browser.newContext({ colorScheme, viewport: { width: 1200, height: 900 },
    ...(engine === chromium ? { permissions: ['clipboard-read', 'clipboard-write'] } : {}) })
  const page = await owner.newPage()
  page.setDefaultTimeout(15_000)
  await owner.addCookies([{ name: 'harness_token', value: host.access!.localToken, url: base, httpOnly: true, sameSite: 'Strict' }])
  await page.goto(`${base}/s/${thread}`)
  await page.locator('[data-composer][data-session-online="true"]').waitFor()
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill('What is {{ 6 * 7 }} <b>exactly</b>?')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await page.getByRole('button', { name: 'Fork' }).first().waitFor()
  assert.equal(await page.locator('[data-composer-suggestions] button').count(), 0, 'nothing is suggested after a turn that changed no files')
  await page.locator('[data-thread-actions-trigger]').first().click()
  await page.getByRole('button', { name: 'Share a read-only link' }).click()
  const share = page.locator('[data-thread-share]')
  const created = page.waitForResponse(response => response.url().endsWith('/shared-links') && response.request().method() === 'POST')
  await share.getByRole('button', { name: 'Create link' }).click()
  const { address } = await (await created).json() as { address: string }
  await share.getByText('It only opens on this computer').waitFor()
  await share.getByText('Not opened yet.').waitFor()
  if (output) await page.screenshot({ path: join(output, 'shared-thread-menu.png') })

  const guest = await browser.newContext({ colorScheme, viewport: { width: 390, height: 844 } })
  const reader = await guest.newPage()
  reader.setDefaultTimeout(15_000)
  const requests: string[] = []
  reader.on('request', request => requests.push(new URL(request.url()).pathname))
  await reader.goto(address)
  const text = (await reader.locator('[data-shared-thread]').innerText()).replaceAll('\u2060', '')
  assert.ok(text.includes('What is {{ 6 * 7 }} <b>exactly</b>?'), text)
  assert.ok(text.includes('The total is {{ 6 * 7 }}.'), text)
  assert.ok(!(await reader.content()).includes('Private project'), 'the project path is not shown')
  assert.notEqual(await reader.title(), 'changed')
  assert.ok(!requests.some(path => path === '/ws' || path.startsWith('/s/')), requests.join(' '))
  assert.equal(await reader.getByRole('heading', { level: 1 }).evaluate(heading => getComputedStyle(heading).fontSize), '20px', 'the guest page has its styles')
  assert.equal(await reader.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  await reader.getByText('bun install').waitFor()
  assert.equal(await reader.getByRole('button').count(), 0, 'nothing on the page looks clickable')
  if (output) await reader.screenshot({ path: join(output, 'shared-thread-guest.png') })

  // The link is good for its page and nothing else.
  const token = address.split('/').at(-1)!
  for (const path of [`/s/${thread}`, `/s/${thread}/export`, `/s/${thread}/shared-links`, '/api/storage']) {
    const response = await fetch(base + path, { headers: { authorization: `Bearer ${token}`, cookie: `harness_token=${token}` }, redirect: 'manual' })
    assert.notEqual(response.status, 200, path)
  }
  assert.equal((await fetch(address, { method: 'POST' })).status, 405)

  await share.getByRole('button', { name: /^Turn off link/ }).click()
  await share.getByRole('button', { name: /^Turn off link/ }).waitFor({ state: 'detached' })
  assert.equal((await reader.reload())?.status(), 404)
  await reader.getByRole('heading', { name: 'This link does not open anything' }).waitFor()
  if (output) await reader.screenshot({ path: join(output, 'shared-thread-ended.png') })
  console.log(`SHARED THREAD PASS ${engine.name()} ${colorScheme}`)
}
finally {
  await browser.close()
  await host.stop()
  rmSync(dir, { recursive: true, force: true })
}
