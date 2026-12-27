/**
 * Checks in a real browser that every agent reaches the composer picker and
 * Settings with its real state, and that a Muse Code thread runs from there.
 */
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { chromium, webkit } from 'playwright-core'
import { MuseDriver } from '../packages/drivers/src/index'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-agent-picker-')))
const databasePath = join(root, 'fixture.sqlite')
const workspacePath = join(root, 'Picker project')
mkdirSync(workspacePath)

// The real Muse driver runs here against a stand-in for the CLI.
const museBinary = join(root, 'muse')
const museLog = join(root, 'muse.log')
const museCatalog = JSON.stringify({ providerId: 'meta', models: [
  { modelId: 'muse-one', displayLabel: 'Muse One', providerId: 'meta', isDefault: true, variants: ['low', 'high'], defaultReasoningEffort: 'low' },
  { modelId: 'muse-two', displayLabel: 'Muse Two', providerId: 'meta', isDefault: false, variants: ['low', 'high'], defaultReasoningEffort: 'low' },
] })
writeFileSync(museBinary, `#!/bin/sh\nMUSE_LOG='${museLog}' MUSE_CATALOG='${museCatalog}' exec '${process.execPath}' '${join(import.meta.dir, '../packages/drivers/test/fixtures/muse-cli.ts')}' "$@"\n`)
chmodSync(museBinary, 0o755)
const museFrames = (method: string) => readFileSync(museLog, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(frame => frame.method === method)
{
  using database = new Database(databasePath)
  database.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  database.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  database.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  database.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
}
// Stands in for the real sign-in: it asks for a code and records the account.
const signedIn = join(root, 'signed-in')
const binDirectory = join(root, 'bin')
mkdirSync(binDirectory)
writeFileSync(join(binDirectory, 'agy'), `#!/bin/sh\necho "visit the link, then type the code"\nread code\n[ "$code" = 4321 ] && touch '${signedIn}'\n`, { mode: 0o755 })
process.env.PATH = `${binDirectory}:${process.env.PATH}`
const server = await serve({ port: 0, databasePath, resolveDriver: kind => ({
  kind,
  probe: async (config, options) => kind === 'muse'
    ? MuseDriver.probe({ ...config, binaryPath: museBinary }, options)
    : kind === 'antigravity' && !existsSync(signedIn) ? { status: 'unauthenticated', message: 'Run `agy login`.' } : { status: 'ready', version: '1.0.0' },
  create: async (config) => {
    if (kind !== 'muse') throw new Error('This drive only starts Muse Code turns.')
    return MuseDriver.create({ ...config, binaryPath: museBinary })
  },
}) })
const engine = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const output = process.env.HARNESS_SCREENSHOT_DIR
if (output) mkdirSync(output, { recursive: true })
// HARNESS_BROWSER_PATH runs an installed Chromium instead of Playwright's download.
const browser = await engine.launch({ executablePath: process.env.HARNESS_BROWSER_PATH })
try {
  await server.engine.dispatch({ id: 'picker-project', at: Date.now(), command: { type: 'workspace.register', path: workspacePath, trusted: true } })
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light', reducedMotion: 'reduce' })
  page.setDefaultTimeout(15_000)
  page.setDefaultNavigationTimeout(60_000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  const base = 'http://127.0.0.1:' + server.server.port
  await page.goto(`${base}/?project=${derivedId('picker-project')}`)

  const trigger = page.getByRole('button', { name: 'Choose agent and model' })
  await trigger.click()
  const account = (name: string) => page.locator('[data-draft-model-account]').filter({ hasText: name })
  await account('Muse Code').waitFor()
  assert.equal(await account('Antigravity').isDisabled(), true)
  assert.equal(await account('Muse Code').isDisabled(), false)
  const fx = page.locator('[data-draft-model-account]').filter({ hasText: /^\s*fx\b/u })
  assert.equal(await fx.isDisabled(), false)
  if (output) await page.screenshot({ path: join(output, 'agent-picker.png'), animations: 'disabled' })
  await fx.click()
  await page.locator('[data-draft-model-option]').first().click()
  await page.waitForFunction(() => /\bfx\b/u.test(document.querySelector('[aria-label="Choose agent and model"]')?.textContent ?? ''))

  // A profile can be renamed and, with what it takes along spelled out, deleted.
  const profiles = () => [...server.engine.current.profiles.values()].map(profile => profile.name)
  await server.engine.dispatch({ id: 'spare-profile', at: Date.now(), command: { type: 'profile.create', name: 'Spare' } })
  // Settings opened by their address stay open, for the profile seen last.
  await page.goto(`${base}/?profile=${derivedId('spare-profile')}`)
  await page.waitForFunction(id => localStorage.getItem('harness.profile') === id, String(derivedId('spare-profile')))
  await page.goto(`${base}/settings/threads`)
  await page.waitForURL(url => url.searchParams.get('from') === '/?profile=' + derivedId('spare-profile'))
  await page.getByLabel('Days before auto-settle').waitFor()
  assert.equal(new URL(page.url()).pathname, '/settings/threads')
  await page.goto(`${base}/settings/projects?from=${encodeURIComponent('/?profile=' + derivedId('spare-profile'))}`)
  const profileSettings = page.locator('[data-profile-settings]')
  assert.equal(await profileSettings.getByLabel('Profile name').inputValue(), 'Spare')
  await profileSettings.getByLabel('Profile name').fill('Side work')
  // Renaming draws the page again, with the new name in the sidebar.
  await Promise.all([page.waitForEvent('load'), profileSettings.getByRole('button', { name: 'Rename', exact: true }).click()])
  assert.equal(profiles().includes('Side work'), true)
  if (output) await page.screenshot({ path: join(output, 'profile-settings.png'), animations: 'disabled' })
  await profileSettings.getByRole('button', { name: 'Delete profile' }).click()
  await page.getByText('Delete Side work? This removes 0 threads and 0 projects').waitFor()
  if (output) await page.screenshot({ path: join(output, 'profile-delete.png'), animations: 'disabled' })
  await page.getByRole('button', { name: 'Delete profile' }).last().click()
  await page.waitForURL(url => !url.pathname.startsWith('/settings'))
  assert.equal(profiles().includes('Side work'), false)

  // Settings search finds a setting by the words people use for it.
  await page.goto(`${base}/settings/providers`)
  const settingsSearch = page.getByRole('searchbox', { name: 'Search settings' })
  await settingsSearch.fill('theme')
  if (output) await page.screenshot({ path: join(output, 'settings-search.png'), animations: 'disabled' })
  await settingsSearch.press('Enter')
  await page.waitForURL(url => url.pathname === '/settings/appearance')

  await page.goto(`${base}/settings/providers`)
  const row = (kind: string) => page.locator(`[data-agent-row="${kind}"]`)
  await row('muse').getByText(/ready/u).waitFor()
  assert.equal(await row('muse').getByRole('button', { name: 'Log in' }).isVisible(), false)
  assert.equal(await row('antigravity').getByRole('button', { name: 'Log in' }).isVisible(), true)
  assert.match(await row('fx').locator('[data-agent-state]').innerText(), /ready/u)
  if (output) {
    await row('fx').scrollIntoViewIfNeeded()
    await page.screenshot({ path: join(output, 'agent-settings.png'), animations: 'disabled' })
  }

  // Signing in needs no project or thread: the command runs in the dialog.
  await row('antigravity').getByRole('button', { name: 'Log in' }).click()
  const signIn = page.getByRole('dialog', { name: 'Sign in to Antigravity' })
  await signIn.getByText('visit the link').waitFor()
  if (output) await page.screenshot({ path: join(output, 'agent-login.png'), animations: 'disabled' })
  await page.keyboard.type('4321')
  await page.keyboard.press('Enter')
  await signIn.getByText('The sign-in command finished.').waitFor()
  await signIn.getByRole('button', { name: 'Done' }).click()
  await row('antigravity').getByText(/ready/u).waitFor()
  assert.equal(await row('antigravity').getByRole('button', { name: 'Log in' }).isVisible(), false)

  // Start a Muse thread with a chosen model and effort, and answer its request.
  await page.goto(`${base}/?project=${derivedId('picker-project')}`)
  await trigger.click()
  await account('Muse Code').click()
  await page.locator('[data-draft-model-option]').filter({ hasText: 'Muse Two' }).click()
  if (!await page.locator('[data-draft-model-reasoning]').isVisible()) await trigger.click()
  await page.locator('[data-draft-model-reasoning]').getByRole('button', { name: 'High', exact: true }).click()
  if (output) await page.screenshot({ path: join(output, 'muse-model.png'), animations: 'disabled' })
  await page.keyboard.press('Escape')
  const step = { method: 'approval/requested', approvalId: 'ask', currentRequirementId: { approvalId: 'ask', sourceIndex: 0 }, toolName: 'bash', rawArgs: '{"command":"ls notes"}',
    availableChoices: [{ choiceId: 'yes', label: 'Allow once', decision: 'approved', scope: 'once' }, { choiceId: 'no', label: 'Reject', decision: 'abort', scope: 'once' }] }
  const tool = { method: 'item/completed', item: { itemId: 'list', kind: 'toolCall', revision: 1, status: 'completed', tool: 'bash', args: '{"command":"ls notes"}' } }
  const reply = { method: 'item/completed', item: { itemId: 'reply', kind: 'agentMessage', revision: 1, status: 'completed', text: 'Listed the notes.' } }
  const prompt = page.getByRole('textbox', { name: 'Message', exact: true })
  await prompt.fill(JSON.stringify([step, 'await approval/decide', tool, reply, { method: 'turn/completed', turnId: '$turn', terminal: 'completed' }]))
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await page.locator('[data-approval]').filter({ hasText: 'ls notes' }).getByRole('button', { name: 'Allow once', exact: true }).click()
  await page.getByText('Listed the notes.', { exact: true }).first().waitFor()

  // A tool row names what ran, now and after a reload.
  assert.equal(await page.locator('[data-tool-detail]').filter({ visible: true }).first().innerText(), 'ls notes')

  // The whole reply can be copied as it was written.
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      write: async (items: ClipboardItem[]) => { Reflect.set(globalThis, 'copiedText', await (await items[0]!.getType('text/plain')).text()) },
      writeText: async (text: string) => { Reflect.set(globalThis, 'copiedText', text) },
    } })
  })
  await page.locator('[data-copy-response]').filter({ visible: true }).first().click()
  await page.waitForFunction(() => Reflect.get(globalThis, 'copiedText') === 'Listed the notes.')
  assert.equal(museFrames('session/start')[0].params.modelId, 'muse-two')
  assert.equal(museFrames('turn/start')[0].params.reasoningEffort, 'high')
  assert.equal(museFrames('approval/decide')[0].params.choiceId, 'yes')

  // The open thread can change its model without starting another conversation.
  await trigger.click()
  await page.locator('[data-draft-model-option]').filter({ hasText: 'Muse One' }).click()
  await page.keyboard.press('Escape')
  await prompt.fill('Thanks')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await page.getByText('ok', { exact: true }).first().waitFor()
  assert.deepEqual(museFrames('session/setModel').map(frame => frame.params.model.modelId), ['muse-one'])
  assert.equal(museFrames('session/start').length, 1)
  await page.reload()
  await page.locator('[data-tool-detail]').filter({ hasText: 'ls notes', visible: true }).first().waitFor()
  if (output) await page.screenshot({ path: join(output, 'muse-thread.png'), animations: 'disabled' })
  assert.deepEqual(errors, [])
  console.log('Agent picker drive passed.')
}
finally {
  await browser.close()
  server.stop()
  rmSync(root, { recursive: true, force: true })
}
process.exit(0)
