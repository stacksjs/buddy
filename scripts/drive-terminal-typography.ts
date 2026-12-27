import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, webkit } from 'playwright-core'
import { launchBrowser } from './support/browser'
import { version } from '../package.json'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'

const root = mkdtempSync(join(tmpdir(), 'harness-terminal-typography-'))
const databasePath = join(root, 'fixture.sqlite')
const workspacePath = join(root, 'Typography project')
mkdirSync(workspacePath)
{
  using database = new Database(databasePath)
  database.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  database.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  database.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  database.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
}
const shell = process.env.HARNESS_VERIFY_DEN === '1' ? 'den' : 'system'
if (shell === 'den') {
  const binary = Bun.which('den')
  assert.ok(binary, 'Install Den or put a local build on PATH for this drive.')
  const bin = join(root, 'bin')
  const config = join(root, 'den.jsonc')
  mkdirSync(bin)
  writeFileSync(config, JSON.stringify({ history: { file: join(root, 'den-history') } }))
  writeFileSync(join(bin, 'den'), '#!/bin/sh\nexec "$HARNESS_FIXTURE_DEN" --config "$HARNESS_FIXTURE_DEN_CONFIG" "$@"\n', { mode: 0o755 })
  process.env.HARNESS_FIXTURE_DEN = binary
  process.env.HARNESS_FIXTURE_DEN_CONFIG = config
  process.env.PATH = bin + ':' + process.env.PATH
}
else {
  process.env.HARNESS_TERMINAL_SHELL = '/bin/bash'
  process.env.HISTFILE = join(root, 'bash-history')
}
process.env.TERM_PROGRAM = 'fixture-launcher'
process.env.TERM_PROGRAM_VERSION = 'fixture-launcher-version'
delete process.env.COLORTERM
const server = await serve({ port: 0, databasePath })
const engine = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const colorScheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
const output = process.env.HARNESS_SCREENSHOT_DIR
if (output) mkdirSync(output, { recursive: true })
const browser = await launchBrowser(engine)
try {
  const at = 1770000000000
  await server.engine.dispatch({ id: 'typography-project', at, command: { type: 'workspace.register', path: workspacePath, trusted: true } })
  if (shell === 'den') await server.engine.dispatch({ id: 'typography-settings', at, command: { type: 'settings.update', changes: { terminalShell: shell } } })
  await server.engine.dispatch({ id: 'typography-session', at, command: { type: 'session.create', workspaceId: derivedId('typography-project'), driverKind: 'codex' } })
  const base = 'http://127.0.0.1:' + server.server.port
  const thread = base + '/s/' + derivedId('typography-session')
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme, reducedMotion: 'reduce' })
  await page.clock.setFixedTime(at)
  page.setDefaultTimeout(12000)
  page.setDefaultNavigationTimeout(60000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(thread)
  await page.locator('[data-terminal-toggle]').click()
  const terminal = page.getByRole('region', { name: 'Terminal', exact: true })
  const pane = terminal.locator('[data-terminal-host]').first()
  const content = pane.locator('[data-terminal-screen]')
  await pane.waitFor()
  if (shell === 'den') await terminal.getByRole('group', { name: /^den .* input and output$/i }).waitFor()

  async function measure(marker: string) {
    await pane.focus()
    await page.keyboard.type(`printf '${marker}:%s:%s\\n' "$HARNESS_FONT_FIXTURE" "$(stty size)"`)
    await pane.press('Enter')
    const match = new RegExp(marker + ':preserved:(\\d+) (\\d+)', 'u')
    await page.waitForFunction(pattern => new RegExp(pattern, 'u').test(document.querySelector('[data-terminal-screen]')?.textContent ?? ''), match.source)
    const [, rows, cols] = match.exec(await content.textContent() ?? '')!
    return { rows: Number(rows), cols: Number(cols) }
  }

  async function capture(name: string) {
    if (output) await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled' })
  }

  await pane.focus()
  await page.keyboard.type(`printf 'TERM_CAPS_%s_%s_%s\\n' "$TERM_PROGRAM" "$TERM_PROGRAM_VERSION" "$COLORTERM"`)
  await pane.press('Enter')
  await content.filter({ hasText: `TERM_CAPS_harness_${version}_truecolor` }).waitFor()
  await page.keyboard.type("printf '\\033[38;2;118;184;255mCOLOR_%s\\033[0m\\n' CHECK")
  await pane.press('Enter')
  const swatch = content.getByText('COLOR_CHECK', { exact: true })
  await swatch.waitFor()
  assert.equal(await swatch.evaluate(element => getComputedStyle(element).color), 'rgb(118, 184, 255)')
  await capture('terminal-truecolor')

  await pane.focus()
  await page.keyboard.type("printf 'FORWARD_DELETE_%s\\n' AXB")
  await pane.press('ArrowLeft')
  await pane.press('ArrowLeft')
  await pane.press('Delete')
  await pane.press('Enter')
  await content.filter({ hasText: 'FORWARD_DELETE_AB' }).waitFor()
  await page.keyboard.type('export HARNESS_FONT_FIXTURE=preserved')
  await pane.press('Enter')
  const before = await measure('BEFORE_FONT')
  await capture('terminal-default')

  const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
  async function openAppearance() {
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    const search = settings.getByRole('searchbox', { name: 'Search settings', exact: true })
    await search.fill('terminal font size')
    await search.press('Enter')
    await page.waitForURL(url => url.pathname === '/settings/appearance')
  }
  const preview = settings.locator('[data-terminal-font-preview]')
  const size = settings.getByRole('combobox', { name: 'Terminal font size', exact: true })
  const family = settings.getByRole('combobox', { name: 'Terminal font family', exact: true })
  const warning = settings.locator('#terminal-font-error')
  const reset = settings.getByRole('button', { name: 'Reset terminal font', exact: true })
  const close = settings.getByRole('button', { name: 'Close settings', exact: true })

  await openAppearance()
  await size.waitFor()
  assert.equal(await size.inputValue(), '12')
  await family.fill('Missing Harness Fixture Font')
  await family.press('Enter')
  assert.equal(await warning.textContent(), 'This font is unavailable on this device.')
  assert.equal(await family.getAttribute('aria-invalid'), 'true')
  assert.ok(!(await preview.evaluate(element => getComputedStyle(element).fontFamily)).includes('Missing Harness'))
  for (const candidate of ['Arial', 'Liberation Sans', 'DejaVu Sans', 'Times New Roman']) {
    await family.fill(candidate)
    await family.press('Enter')
    if ((await warning.textContent())?.includes('fixed-width')) break
  }
  assert.equal(await warning.textContent(), 'Choose a fixed-width font for the terminal.')
  let accepted = ''
  for (const candidate of ['Menlo', 'Monaco', 'DejaVu Sans Mono', 'Liberation Mono', 'Courier New']) {
    await family.fill(candidate)
    await family.press('Enter')
    if (await family.getAttribute('aria-invalid') !== 'true') {
      accepted = candidate
      break
    }
  }
  assert.ok(accepted, 'The host has a supported fixed-width font.')
  await size.selectOption('18')
  assert.equal(await size.inputValue(), '18')
  assert.equal(await preview.evaluate(element => getComputedStyle(element).fontSize), '18px')
  for (const [width, height] of [[1440, 900], [1280, 800], [1024, 768], [820, 1180], [390, 844], [360, 800]]) {
    await page.setViewportSize({ width, height })
    await reset.scrollIntoViewIfNeeded()
    const target = await reset.boundingBox()
    assert.ok(target && target.x >= 0 && target.x + target.width <= width && target.height >= 44)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
    await capture(`terminal-settings-${width}x${height}`)
  }
  await page.setViewportSize({ width: 1440, height: 900 })
  await close.click()
  await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-terminal-host]')!).fontSize === '18px')
  const after = await measure('AFTER_FONT')
  assert.ok(after.rows < before.rows && after.cols < before.cols, JSON.stringify({ before, after }))
  await capture('terminal-custom')
  await page.reload()
  await pane.waitFor()
  await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-terminal-host]')!).fontSize === '18px')
  assert.ok((await pane.evaluate(element => getComputedStyle(element).fontFamily)).includes(accepted))
  assert.deepEqual(await measure('REOPENED_FONT'), after)

  const fresh = await browser.newPage({ viewport: { width: 390, height: 844 }, colorScheme, hasTouch: true })
  await fresh.goto(base + '/settings/appearance')
  const freshSize = fresh.getByRole('slider', { name: 'Terminal font size', exact: true })
  await freshSize.waitFor()
  assert.equal(await freshSize.inputValue(), '12')
  await freshSize.scrollIntoViewIfNeeded()
  const track = (await freshSize.boundingBox())!
  await fresh.touchscreen.tap(track.x + track.width * 0.68, track.y + track.height / 2)
  await fresh.waitForFunction(() => Number((document.querySelector('#terminal-font-size') as HTMLInputElement).value) > 12)
  await fresh.reload()
  assert.ok(Number(await freshSize.inputValue()) > 12)
  await fresh.close()

  await openAppearance()
  await reset.click()
  assert.equal(await family.inputValue(), '')
  assert.equal(await size.inputValue(), '12')
  await close.click()
  await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-terminal-host]')!).fontSize === '12px')
  assert.deepEqual(await measure('RESET_FONT'), before)
  assert.deepEqual(errors, [])
  console.log('TERMINAL TYPOGRAPHY PASS', { browser: engine.name(), colorScheme, shell, accepted, before, after })
}
finally {
  await browser.close()
  server.stop()
  rmSync(root, { recursive: true, force: true })
}
