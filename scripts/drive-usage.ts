import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { release, tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { chromium, webkit } from 'playwright-core'
import { derivedId } from '../packages/engine/src/index'
import { addSavedProvider } from '../packages/server/src/provider-instances'
import { serve } from '../packages/server/src/server'

const directory = mkdtempSync(join(tmpdir(), 'harness-usage-drive-'))
const databasePath = join(directory, 'fixture.sqlite')
const workspaces = ['Usage fixture', 'Other project']
for (const name of [...workspaces, 'claude', 'codex']) mkdirSync(join(directory, name))
{
  using db = new Database(databasePath)
  db.exec(`
    CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT);
    CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT);
    CREATE TABLE profiles (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE provider_instances (
      id INTEGER PRIMARY KEY AUTOINCREMENT, profile_id INTEGER NOT NULL REFERENCES profiles(id),
      driver_kind TEXT, binary_path TEXT, resolved_home TEXT, config TEXT, status TEXT
    );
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
const fixtureClock = Math.floor(Date.now() / 86_400_000) * 86_400_000
const viewports = [[1440, 900], [1280, 800], [1024, 768], [820, 1180], [390, 844], [360, 800]] as const
const resetAt = new Date(fixtureClock + 36 * 60 * 60 * 1000).toISOString()

const host = await serve({
  port: 0, databasePath, scratchDirectory: join(directory, 'scratch'), remote: true,
  localTokenPath: join(directory, 'local-token'),
  usageHistoryHomes: { claude: join(directory, 'claude'), codex: join(directory, 'codex') },
  resolveDriver: kind => ({
    kind,
    async probe(_config, options) {
      if (!options?.includeUsage) return { status: 'ready' }
      return { status: 'ready', usage: { status: 'ready', windows: [
        { id: 'primary', label: 'Session', durationMinutes: 300, usedPercent: 42, resetsAt: resetAt },
        { id: 'secondary', label: 'Weekly', durationMinutes: 10080, usedPercent: 16, resetsAt: resetAt },
      ] } }
    },
    async create() { throw new Error('The usage drive must not start a provider turn.') },
  }),
})
// HARNESS_BROWSER_PATH runs an installed Chromium instead of Playwright's download.
const browser = await engine.launch({ executablePath: process.env.HARNESS_BROWSER_PATH })
try {
  const fixtures = [
    { driverKind: 'claude', model: 'fixture-a', tokensIn: 90, tokensOut: 10, cost: 375_000 },
    { driverKind: 'codex', model: 'fixture-b', tokensIn: 180, tokensOut: 20, cost: 0 },
  ] as const

  for (const [index, fixture] of fixtures.entries()) {
    const workspace = 'usage-workspace-' + index
    const session = 'usage-session-' + index
    const profile = 'usage-profile-' + index
    const workspaceId = derivedId(workspace)
    const sessionId = derivedId(session)
    const at = fixtureClock - (index + 1) * 86_400_000
    await host.engine.dispatch({ id: profile, at, command: { type: 'profile.create', name: workspaces[index] } })
    await host.engine.dispatch({ id: workspace, at, command: { profileId: derivedId(profile), type: 'workspace.register', path: join(directory, workspaces[index]), trusted: true } })
    await host.engine.dispatch({ id: session, at, command: { type: 'session.create', workspaceId, driverKind: fixture.driverKind, model: fixture.model } })
    if (fixture.driverKind === 'codex') {
      await host.engine.dispatchInternal({ id: session + '-native', at,
        command: { type: 'thread.session.set', sessionId, providerSessionId: 'bound-codex' } })
    }
    await host.engine.dispatch({ id: session + '-turn', at, command: { type: 'session.turn.start', sessionId, text: 'Recorded usage fixture' } })
    await host.engine.dispatchInternal({
      id: session + '-finish', at, command: { type: 'thread.turn.complete', sessionId, turnId: 1,
        tokensIn: fixture.tokensIn, tokensOut: fixture.tokensOut, cost: fixture.cost,
        ...(fixture.driverKind === 'codex' && { providerTurnId: 'bound-codex-turn' }) },
    })
  }

  const base = 'http://127.0.0.1:' + host.server.port
  const workspace = '/s/' + derivedId('usage-session-0')
  const access = host.access!
  const pending = access.openPairing()
  const device = await access.redeem(pending.code, 'Usage fixture device')
  assert.ok(device.ok)
  assert.equal((await fetch(base + '/usage', { headers: { authorization: 'Bearer ' + device.token } })).status, 403)
  assert.equal((await fetch(base + '/usage', { method: 'POST', headers: { authorization: 'Bearer ' + access.localToken } })).status, 405)

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: scheme,
    locale: 'en-US', timezoneId: 'UTC', reducedMotion: 'reduce' })
  const page = await context.newPage()
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  const usagePage = page.locator('[data-usage-page]')
  const total = usagePage.locator('[data-usage-total]')
  const metric = usagePage.getByRole('navigation', { name: 'Usage metric' })
  const shortcutsSection = () => page.locator('[data-usage-page] h1').waitFor()
  await page.goto(base + workspace + '?token=' + encodeURIComponent(access.localToken))
  await page.locator('[data-navigation-usage]').click()
  await page.waitForURL(url => url.pathname === '/usage' && url.searchParams.get('from') === workspace)
  // History kept by the command line tools stays unread until the user asks for it.
  assert.equal(await usagePage.getByText('Includes native CLI history.').count(), 0)
  for (const source of ['claude', 'codex']) {
    const reloaded = page.waitForEvent('load')
    await usagePage.locator(`[data-history-source="${source}"]`).click()
    await reloaded
    assert.equal(await usagePage.locator(`[data-history-source="${source}"]`).isChecked(), true)
  }
  await total.getByText('$0.375', { exact: true }).waitFor()
  await usagePage.getByText('1 of 2 usage records had no recorded cost.', { exact: true }).waitFor()

  const ready = () => page.locator('[data-usage-keyboard="ready"]').waitFor()

  async function capture(mode: string) {
    for (const [width, height] of viewports) {
      await page.setViewportSize({ width, height })
      await page.mouse.move(1, 1)
      const wide = await usagePage.evaluate((element) => {
        const { right } = element.getBoundingClientRect()
        return element.scrollWidth <= element.clientWidth ? []
          : [...element.querySelectorAll('*')].filter(child => child.getBoundingClientRect().right > right + 0.5).map(child => child.outerHTML.slice(0, 160))
      })
      assert.deepEqual(wide, [], `The usage page scrolls sideways at ${width}px`)
      assert.ok(await usagePage.locator('select').evaluateAll(fields =>
        fields.every(field => field.getBoundingClientRect().height >= 44)), 'Usage filters have full-size touch targets.')
      if (destination) await page.screenshot({ path: join(destination, `usage-${mode}-${width}x${height}.png`), animations: 'disabled' })
    }
    await page.setViewportSize({ width: 1440, height: 900 })
  }
  await capture('cost')
  await ready()
  await page.keyboard.press('t')
  await page.waitForURL(url => url.searchParams.get('metric') === 'tokens')
  await total.getByText('300', { exact: true }).waitFor()
  await capture('tokens')
  await usagePage.getByRole('link', { name: 'Day', exact: true }).click()
  const dayBreakdown = usagePage.getByRole('region', { name: 'Breakdown', exact: true })
  assert.equal(await dayBreakdown.getByRole('listitem').count(), 2)
  await usagePage.getByRole('link', { name: 'Model', exact: true }).click()
  await ready()
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Shift+2' : 'Control+Shift+2')
  await page.waitForURL(url => url.searchParams.get('period') === '7')
  await usagePage.getByRole('link', { name: 'fixture-b', exact: true }).click()
  await total.getByText('200', { exact: true }).waitFor()
  await usagePage.getByRole('link', { name: 'Show all models' }).click()
  assert.equal((await page.locator('[data-usage-model]').count()), 1)
  await usagePage.getByLabel('Provider').selectOption('')
  await usagePage.getByRole('button', { name: 'Apply', exact: true }).click()
  await total.getByText('300', { exact: true }).waitFor()
  await usagePage.getByLabel('Profile').selectOption(String(derivedId('usage-profile-1')))
  await usagePage.getByRole('button', { name: 'Apply', exact: true }).click()
  await total.getByText('200', { exact: true }).waitFor()
  await usagePage.getByRole('link', { name: '24 hours', exact: true }).click()
  await usagePage.getByText('No usage recorded in this period.').waitFor()

  await metric.getByRole('link', { name: 'Limits', exact: true }).click()
  await usagePage.getByRole('meter', { name: 'Codex (default) Session remaining' }).waitFor()
  assert.equal(await usagePage.locator('time').first().getAttribute('datetime'), resetAt)
  await capture('limits')
  await ready()
  await page.keyboard.press('Escape')
  await page.waitForURL(base + workspace)
  await page.locator('[data-navigation-usage][aria-keyshortcuts]').waitFor()
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+U' : 'Control+U')
  await page.waitForURL(url => url.pathname === '/usage')
  await shortcutsSection()

  const noJs = await browser.newContext({ javaScriptEnabled: false, storageState: await context.storageState() })
  try {
    const lap = await noJs.newPage()
    await lap.goto(base + '/usage?metric=tokens&tz=UTC')
    await lap.locator('[data-usage-total]').getByText('300', { exact: true }).waitFor()
    await lap.getByLabel('Provider').selectOption('claude')
    await lap.getByRole('button', { name: 'Apply', exact: true }).click()
    await lap.locator('[data-usage-total]').getByText('100', { exact: true }).waitFor()
  }
  finally { await noJs.close() }
  await page.goto(base + '/usage?metric=tokens&tz=UTC')
  await total.getByText('300', { exact: true }).waitFor()
  const codex = join(directory, 'codex', 'sessions', 'fixture')
  mkdirSync(codex, { recursive: true })
  function rollout(id: string, turn: string, model: string, input: number, output: number, day: number,
    saveTo = codex, cwd: string | null = join(directory, 'Other project')) {
    const timestamp = new Date(fixtureClock - day * 86_400_000).toISOString()
    const values = [
      { type: 'session_meta', timestamp, payload: { id, ...(cwd && { cwd }) } },
      { type: 'turn_context', timestamp, payload: { turn_id: turn, model } },
      { type: 'event_msg', timestamp, payload: { type: 'token_count', info: {
        last_token_usage: { input_tokens: input, output_tokens: output },
      } } },
    ]
    writeFileSync(join(saveTo, id + '.jsonl'), values.map(value => JSON.stringify(value)).join('\n') + '\n')
  }
  rollout('bound-codex', 'bound-codex-turn', 'fixture-b', 180, 20, 2)
  rollout('outside-codex', 'outside-turn', 'fixture-cli', 450, 50, 3)
  const claude = join(directory, 'claude', 'projects', 'fixture')
  mkdirSync(claude, { recursive: true })
  const nativeMessage = {
    type: 'assistant', sessionId: 'outside-claude', timestamp: new Date(fixtureClock - 4 * 86_400_000).toISOString(),
    cwd: join(directory, 'Usage fixture'), costUSD: 0.05,
    message: { id: 'outside-message', model: 'fixture-claude-cli', text: 'Native fixture message is private.',
      usage: { input_tokens: 60, cache_read_input_tokens: 20, cache_creation_input_tokens: 10, output_tokens: 10 } },
  }
  writeFileSync(join(claude, 'outside-claude.jsonl'), (JSON.stringify(nativeMessage) + '\n').repeat(2))
  await usagePage.getByRole('link', { name: 'Refresh usage' }).click()
  await total.getByText('900', { exact: true }).waitFor()
  await usagePage.getByText('Includes native CLI history.', { exact: true }).waitFor()
  await usagePage.getByText('Other input tokens', { exact: true }).waitFor()
  await usagePage.getByText('Cache read tokens', { exact: true }).waitFor()
  await usagePage.getByText('Cache write tokens', { exact: true }).waitFor()
  assert.ok(!(await page.content()).includes('Native fixture message is private.'))
  assert.ok(!(await page.content()).includes('outside-claude.jsonl'))
  await capture('native-tokens')
  await metric.getByRole('link', { name: 'Cost', exact: true }).click()
  await total.getByText('$0.425', { exact: true }).waitFor()
  await usagePage.getByLabel('Profile').selectOption(String(derivedId('usage-profile-1')))
  await usagePage.getByRole('button', { name: 'Apply', exact: true }).click()
  await metric.getByRole('link', { name: 'Tokens', exact: true }).click()
  await total.getByText('700', { exact: true }).waitFor()
  const namedHome = join(directory, workspaces[0], '.named-codex')
  const namedSessions = join(namedHome, 'sessions', 'fixture')
  mkdirSync(namedSessions, { recursive: true })
  rollout('named-codex', 'named-turn', 'fixture-named', 30, 10, 1, namedSessions, null)
  addSavedProvider(databasePath, derivedId('usage-profile-0'), { kind: 'codex', name: 'Fixture account', home: './.named-codex' })
  await usagePage.getByRole('link', { name: 'Refresh usage' }).click()
  await total.getByText('700', { exact: true }).waitFor()
  await usagePage.getByLabel('Profile').selectOption(String(derivedId('usage-profile-0')))
  await usagePage.getByRole('button', { name: 'Apply', exact: true }).click()
  await total.getByText('240', { exact: true }).waitFor()
  await page.goto(base + workspace)
  const resize = page.getByRole('separator', { name: 'Resize workspace navigation' })
  await resize.press('Home')
  await page.waitForFunction(() => document.querySelector('[data-sidebar-resize]')?.getAttribute('aria-valuenow') === '192')
  const archiveTrigger = page.locator('[data-thread-actions-trigger]')
  await archiveTrigger.click()
  await page.getByRole('dialog', { name: 'Thread actions' }).getByRole('button', { name: 'Archive thread', exact: true }).click()
  await page.waitForURL(url => url.pathname === '/' && url.searchParams.has('workspace'))
  const undo = page.locator('[data-navigation-undo]').getByRole('button', { name: 'Undo', exact: true })
  await undo.waitFor()
  assert.ok(await undo.evaluate(button => {
    const { left, right, top, bottom } = button.getBoundingClientRect()
    const hit = button.ownerDocument.elementFromPoint((left + right) / 2, (top + bottom) / 2)
    return button.contains(hit)
  }), 'Undo is clickable beside Usage at the minimum sidebar width.')
  if (destination) await page.screenshot({ path: join(destination, 'usage-sidebar-undo-192.png'), animations: 'disabled' })
  await undo.click()
  await page.waitForURL(base + workspace)
  assert.deepEqual(errors, [])
  if (destination) writeFileSync(join(destination, 'usage-manifest.json'), JSON.stringify({
    browser: engine.name(), version: browser.version(), os: release(), scheme, fixtureClock, viewports, resetAt,
  }, null, 2))
  console.log(`USAGE DRIVE: PASS (${engine.name()}, ${scheme})`)
}
finally {
  await browser.close()
  host.stop()
  rmSync(directory, { recursive: true, force: true })
}
