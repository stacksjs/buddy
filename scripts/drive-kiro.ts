/**
 * Kiro browser parity using a scripted CLI over the real ACP wire.
 *
 * HARNESS_SCREENSHOT_DIR=/tmp/harness-kiro bun --config=/dev/null scripts/drive-kiro.ts
 * Set HARNESS_BROWSER=webkit to use the installed Playwright WebKit build.
 */
import { Database } from 'bun:sqlite'
import { strict as assert } from 'node:assert'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, webkit } from 'playwright-core'
import { launchBrowser } from './support/browser'
import type { Driver } from '../packages/drivers/src/types'
import type { ServeOptions } from '../packages/server/src/server'
import { KiroDriver } from '../packages/drivers/src/kiro'
import { kiroCliFixture } from '../packages/drivers/test/fixtures/kiro-cli'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/index'

const root = mkdtempSync(join(tmpdir(), 'kiro-browser-'))
const workspacePath = join(root, 'fixture-project')
const defaultHome = join(root, 'default-home')
const readyHome = join(root, 'work-home')
const scratchDirectory = join(realpathSync(root), 'scratch')
const credentialDirectory = join(root, 'kiro-credentials')
const dbPath = join(root, 'test.sqlite')
process.once('exit', () => rmSync(root, { force: true, recursive: true }))
{
  using db = new Database(dbPath)
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE profiles (id INTEGER PRIMARY KEY, name TEXT)')
  db.exec('CREATE TABLE provider_instances (id INTEGER PRIMARY KEY AUTOINCREMENT, profile_id INTEGER, driver_kind TEXT, binary_path TEXT, resolved_home TEXT, config TEXT, status TEXT)')
}
for (const folder of [workspacePath, defaultHome, readyHome]) mkdirSync(folder)
writeFileSync(join(defaultHome, 'account.json'), JSON.stringify('signed-out'))
const readyAccount = {
  default_model: 'auto',
  reasoning: 'accept',
  fork: true,
  steering: 'wait',
  images: true,
  agents: [
    { value: 'kiro_default', name: 'Default agent' },
    { value: 'notes-assistant', name: 'Notes assistant' },
    { value: 'plan', name: 'Plan' },
  ],
  scratchRoot: scratchDirectory,
  models: [{ model_id: 'auto', model_name: 'Auto' }, { model_id: 'claude-opus-5.5', model_name: 'Fixture Opus' }, { model_id: 'claude-sonnet-5.5', model_name: 'Fixture Sonnet' }],
}
writeFileSync(join(readyHome, 'account.json'), JSON.stringify(readyAccount))
const binary = join(root, 'kiro-cli')
const alphaKey = 'fixture-kiro-secret-alpha'
const betaKey = 'fixture-kiro-secret-beta'
const rotatedKey = 'fixture-kiro-secret-rotated'
const kiroKeyFixtures = Object.fromEntries([[alphaKey, 'Alpha'], [betaKey, 'Beta'], [rotatedKey, 'Rotated']].map(([key, label]) => [
  key, { label, default_model: 'auto', models: [{ model_id: 'auto', model_name: label + ' model' }] },
]))
writeFileSync(binary, '#!' + process.execPath + '\nconst kiroKeyFixtures = ' + JSON.stringify(kiroKeyFixtures) + '\n' + kiroCliFixture, { mode: 0o755 })
const driver: Driver = {
  ...KiroDriver,
  probe: (config, options) => KiroDriver.probe({ ...config, binaryPath: config.binaryPath ?? binary, home: config.home ?? defaultHome }, options),
  create: config => KiroDriver.create({ ...config, binaryPath: config.binaryPath ?? binary, home: config.home ?? defaultHome }),
}
const hostOptions: ServeOptions = {
  databasePath: dbPath,
  scratchDirectory,
  kiroCredentialDirectory: credentialDirectory,
  resolveDriver: kind => kind === 'kiro' ? driver : null,
}
let host = await serve({ port: 0, ...hostOptions })
const browserName = process.env.HARNESS_BROWSER === 'webkit' ? 'webkit' : 'chromium'
const browser = await launchBrowser(browserName === 'webkit' ? webkit : chromium)
const captureDirectory = process.env.HARNESS_SCREENSHOT_DIR
if (captureDirectory) mkdirSync(captureDirectory, { recursive: true })
try {
  const at = 1770000000000
  const profile = derivedId('kiro-fixture-profile')
  const workspace = derivedId('kiro-fixture-workspace')
  await host.engine.dispatch({ id: 'kiro-fixture-profile', at, command: { type: 'profile.create', name: 'Kiro parity' } })
  await host.engine.dispatch({ id: 'kiro-fixture-workspace', at, command: { type: 'workspace.add', profileId: profile, path: workspacePath } })
  await host.engine.dispatch({ id: 'kiro-fixture-trust', at, command: { type: 'workspace.trust', workspaceId: workspace, trusted: true } })
  const accountId = 1
  {
    using db = new Database(dbPath)
    db.query('INSERT INTO provider_instances (id, profile_id, driver_kind, binary_path, resolved_home, config) VALUES (?, ?, ?, ?, ?, ?)')
      .run(accountId, profile, 'kiro', binary, readyHome, JSON.stringify({ name: 'Work' }))
  }
  const origin = 'http://127.0.0.1:' + host.server.port
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, colorScheme: process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light' })
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  const shot = (name: string) => captureDirectory && page.screenshot({ path: join(captureDirectory, name + '.png'), animations: 'disabled' })
  const route = '/?workspace=' + workspace
  await page.goto(origin + route)
  const picker = page.getByRole('dialog', { name: 'Agent and model' })
  const trigger = page.locator('[data-model-picker-trigger]')
  const draft = page.getByRole('textbox', { name: 'Message', exact: true })
  const send = page.locator('[data-composer][data-session-online="true"] [data-send]:enabled')
  const options = picker.locator('[data-draft-model-options]')
  const model = (name: string) => picker.locator('[data-draft-model-option]').filter({ hasText: name })
  async function choose(name: string, effort: string) {
    await trigger.click()
    await picker.getByRole('button', { name: 'Kiro · Work', exact: true }).click()
    await model(name).click()
    await options.getByRole('button', { name: effort, exact: true }).click()
  }
  await draft.fill('approve once')
  await choose('Fixture Opus', 'High')
  await shot('reasoning-picker-desktop')
  await page.setViewportSize({ width: 390, height: 844 })
  const maxButton = options.getByRole('button', { name: 'Max', exact: true })
  const optionBounds = (await options.boundingBox())!
  const maxBounds = (await maxButton.boundingBox())!
  assert.ok(maxBounds.y + maxBounds.height <= optionBounds.y + optionBounds.height)
  await shot('reasoning-picker-phone')
  await picker.getByRole('button', { name: 'Done', exact: true }).click()
  await page.reload()
  await page.waitForFunction(() => document.querySelector('[data-model-picker-label]')?.textContent?.includes('High'))
  assert.equal(await draft.inputValue(), 'approve once')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await page.waitForURL(url => /^\/s\/\d+$/u.test(url.pathname))
  const sessionId = Number(new URL(page.url()).pathname.slice(3))
  const approval = page.locator('[data-approval]').filter({ hasText: 'Review fixture edits' })
  await approval.waitFor()
  const initial = host.engine.current.sessions.get(sessionId)!
  assert.equal(initial.reasoningEffort, 'high')
  assert.equal(initial.providerInstanceId, accountId)
  assert.equal(initial.providerSessionId, 'kiro-native-fixture')
  await choose('Fixture Sonnet', 'Extra high')
  await picker.getByRole('button', { name: 'Done', exact: true }).click()
  await draft.fill('Run the queued model next.')
  await page.getByRole('button', { name: 'Queue', exact: true }).click()
  await page.locator('[data-follow-up]').getByText('Run the queued model next.').waitFor()
  for (let attempt = 0; attempt < 100 && !host.engine.current.sessions.get(sessionId)?.followUps.entries.length; attempt++)
    await Bun.sleep(25)
  assert.deepEqual(host.engine.current.sessions.get(sessionId)!.followUps.entries[0]?.modelSelection, { model: 'claude-sonnet-5.5', effort: 'xhigh' })
  await page.reload()
  await approval.getByRole('button', { name: 'Allow once', exact: true }).click()
  await page.locator('[data-model-change]:visible').getByText('Switched to Fixture Sonnet · Extra high', { exact: true }).waitFor()
  await page.locator('[data-response]').getByText('ok', { exact: true }).last().waitFor()
  await shot('reasoning-switched-phone')
  const after = host.engine.current.sessions.get(sessionId)!
  assert.equal(after.providerSessionId, 'kiro-native-fixture')
  assert.equal(after.handoff, undefined)
  assert.equal(after.model, 'claude-sonnet-5.5')
  assert.equal(after.reasoningEffort, 'xhigh')
  host.stop()
  host = await serve({ port: 0, ...hostOptions })
  await page.goto('http://127.0.0.1:' + host.server.port + '/s/' + sessionId)
  await page.locator('[data-model-picker-label]').getByText('Fixture Sonnet · Extra high', { exact: true }).waitFor()
  await draft.fill('Continue after restarting the host.')
  await send.click()
  await page.locator('[data-response]').getByText('ok', { exact: true }).nth(1).waitFor()
  await trigger.click()
  await picker.getByRole('button', { name: 'Kiro · Work', exact: true }).click()
  await model('Auto').click()
  await picker.getByRole('button', { name: 'Done', exact: true }).click()
  await draft.fill('Return to the account default.')
  await send.click()
  await page.locator('[data-response]').getByText('ok', { exact: true }).nth(2).waitFor()
  const final = host.engine.current.sessions.get(sessionId)!
  assert.equal(final.providerSessionId, 'kiro-native-fixture')
  assert.equal(final.model, 'default')
  assert.equal(final.reasoningEffort, undefined)
  assert.equal(final.turns.length, 4)
  const wire = readFileSync(join(readyHome, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(wire.filter(entry => entry.method === 'session/new').length, 1)
  assert.equal(wire.filter(entry => entry.method === 'session/load').length, 1)
  assert.equal(wire.filter(entry => entry.method === 'session/prompt').length, 4)
  assert.deepEqual(wire.filter(entry => entry.method === 'session/set_config_option').map(entry => [entry.params.configId, entry.params.value]), [
    ['autopilot', 'off'], ['model', 'claude-opus-5.5'], ['effortLevel', 'high'], ['model', 'claude-sonnet-5.5'], ['effortLevel', 'xhigh'],
    ['autopilot', 'off'], ['model', 'claude-sonnet-5.5'], ['effortLevel', 'xhigh'], ['model', 'auto'],
  ])
  assert.equal(await page.getByText('late duplicate from native replay').count(), 0)
  await page.locator('[data-fork-response]:visible').first().click()
  await page.waitForURL(url => /^\/s\/\d+$/u.test(url.pathname) && url.pathname !== '/s/' + sessionId)
  const forkId = Number(new URL(page.url()).pathname.slice(3))
  await page.locator('[data-response]').getByText('once', { exact: true }).waitFor()
  assert.equal(await page.getByText('Run the queued model next.', { exact: true }).count(), 0)
  await send.waitFor({ state: 'hidden' })
  for (let attempt = 0; attempt < 120 && host.engine.current.sessions.get(forkId)?.fork?.state === 'pending'; attempt++)
    await Bun.sleep(25)
  assert.equal(host.engine.current.sessions.get(forkId)?.providerSessionId, 'kiro-native-fork')
  host.stop()
  host = await serve({ port: 0, ...hostOptions })
  await page.goto('http://127.0.0.1:' + host.server.port + '/s/' + forkId)
  await draft.fill('Recall fork context.')
  await send.click()
  await page.getByText('Native history: approve once', { exact: true }).waitFor()
  await page.locator('[data-model-picker-label]').getByText('Auto', { exact: true }).waitFor()
  assert.equal(host.engine.current.sessions.get(forkId)?.model, 'default')
  assert.equal(host.engine.current.sessions.get(forkId)?.turns.length, 2)
  assert.equal(host.engine.current.sessions.get(forkId)?.providerInstanceId, accountId)
  assert.equal(host.engine.current.sessions.get(sessionId)?.turns.length, 4)
  await shot('kiro-native-fork-phone')
  await page.setViewportSize({ width: 1280, height: 800 })
  await shot('kiro-native-fork-desktop')
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('http://127.0.0.1:' + host.server.port + '/s/' + sessionId)
  await draft.fill('Recall fork context.')
  await send.click()
  await page.getByText('Native history: approve once / Run the queued model next. / Continue after restarting the host. / Return to the account default.', { exact: true }).waitFor()
  assert.equal(host.engine.current.sessions.get(sessionId)?.providerSessionId, 'kiro-native-fixture')
  assert.equal(host.engine.current.sessions.get(forkId)?.turns.length, 2)
  const forkWire = readFileSync(join(readyHome, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(forkWire.filter(entry => entry.method === 'session/fork').map(entry => [entry.params.sessionId, entry.params._meta.kiro.messageId]), [
    ['kiro-native-fixture', 'kiro-native-fixture-turn-1'],
  ])
  assert.equal(forkWire.filter(entry => entry.method === 'session/load' && entry.params.sessionId === 'kiro-native-fork').length, 1)
  assert.equal(forkWire.filter(entry => entry.method === 'session/new').length, 1)
  await page.goto('http://127.0.0.1:' + host.server.port + '/?profile=' + profile + '&project=none')
  await choose('Fixture Opus', 'High')
  await shot('reasoning-projectless-account')
  await picker.getByRole('button', { name: 'Done', exact: true }).click()
  await draft.fill('Start a projectless Kiro thread.')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await page.waitForURL(url => /^\/s\/\d+$/u.test(url.pathname))
  await page.locator('[data-response]').getByText('ok', { exact: true }).waitFor()
  const scratch = host.engine.current.sessions.get(Number(new URL(page.url()).pathname.slice(3)))!
  assert.equal(scratch.providerInstanceId, accountId)
  assert.equal(scratch.providerSessionId, 'kiro-native-scratch')
  assert.equal(scratch.reasoningEffort, 'high')
  assert.equal(host.engine.current.workspaces.get(scratch.workspaceId)?.scratch, true)
  await page.reload()
  await trigger.click()
  await picker.getByRole('button', { name: 'Kiro · Work', exact: true }).waitFor()
  await options.getByRole('button', { name: 'High', exact: true }).waitFor()
  const touch = await browser.newPage({ viewport: { width: 360, height: 800 }, hasTouch: true, colorScheme: process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light' })
  await touch.goto('http://127.0.0.1:' + host.server.port + route)
  await touch.locator('[data-model-picker-trigger]').tap()
  const touchPicker = touch.getByRole('dialog', { name: 'Agent and model' })
  await touchPicker.getByRole('button', { name: 'Kiro · Work', exact: true }).tap()
  await touchPicker.locator('[data-draft-model-option]').filter({ hasText: 'Fixture Opus' }).tap()
  const touchOptions = touchPicker.locator('[data-draft-model-options]')
  const touchAgent = touchOptions.getByRole('combobox', { name: 'Agent', exact: true })
  assert.ok((await touchAgent.boundingBox())!.height >= 44)
  await touchAgent.selectOption('notes-assistant')
  assert.equal(await touchAgent.inputValue(), 'notes-assistant')
  const touchMax = touchOptions.getByRole('button', { name: 'Max', exact: true })
  await touchMax.tap()
  assert.equal(await touchMax.getAttribute('aria-pressed'), 'true')
  if (captureDirectory) await touch.screenshot({ path: join(captureDirectory, 'reasoning-picker-touch-360.png'), animations: 'disabled' })
  await touch.close()
  await host.engine.dispatch({ id: 'kiro-use-steering', at, command: {
    type: 'settings.update', changes: { followUpBehavior: 'steer' },
  } })
  await page.goto('http://127.0.0.1:' + host.server.port + '/s/' + sessionId)
  await draft.fill('Hold for steering.')
  await send.click()
  await page.getByText('Waiting fixture tool', { exact: true }).waitFor()
  await draft.fill('Use the fixture style.')
  await page.getByRole('button', { name: 'Steer', exact: true }).click()
  const waiting = page.locator('[data-follow-up]').filter({ hasText: 'Use the fixture style.' }).getByText('Waiting for the agent')
  await waiting.waitFor()
  await page.reload()
  await waiting.waitFor()
  await shot('kiro-steering-pending-phone')
  writeFileSync(join(readyHome, 'deliver-steer'), '')
  await page.locator('[data-steered-message]').getByText('Use the fixture style.', { exact: true }).waitFor()
  await page.getByText('Steer received. [STEADY] Done. [STEER', { exact: true }).waitFor()
  await waiting.waitFor({ state: 'hidden' })
  assert.equal(await page.getByText('control note').count(), 0)
  const steered = host.engine.current.sessions.get(sessionId)!
  assert.equal(steered.providerSessionId, 'kiro-native-fixture')
  assert.equal(steered.turns.at(-1)?.prompt, 'Hold for steering.')
  assert.equal(steered.turns.at(-1)?.steered?.[0]?.text, 'Use the fixture style.')
  assert.equal(steered.followUps.entries.length, 0)
  await shot('kiro-steering-delivered-phone')
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.getByText('Steer received. [STEADY] Done. [STEER', { exact: true }).scrollIntoViewIfNeeded()
  await shot('kiro-steering-delivered-desktop')
  const steeringWire = readFileSync(join(readyHome, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(steeringWire.filter(entry => entry.method === '_session/steer').map(entry => entry.params), [
    { sessionId: 'kiro-native-fixture', message: 'Use the fixture style.' },
  ])
  assert.ok(steeringWire.filter(entry => entry.method === 'session/prompt').every(entry => entry.params.prompt[0].text !== 'Use the fixture style.'))
  assert.equal(steeringWire.filter(entry => entry.method === 'session/cancel').length, 0)
  const readNewFrames = () => readFileSync(join(readyHome, 'calls.jsonl'), 'utf8').trim().split('\n')
    .slice(steeringWire.length).map(line => JSON.parse(line))
  await page.setViewportSize({ width: 390, height: 844 })
  await draft.fill('Hold before activity.')
  await send.click()
  for (let attempt = 0; attempt < 120 && !readNewFrames().some(entry => entry.method === 'session/prompt'); attempt++)
    await Bun.sleep(25)
  assert.ok(readNewFrames().some(entry => entry.method === 'session/prompt'))
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  for (let attempt = 0; attempt < 40 && host.engine.current.sessions.get(sessionId)?.turns.at(-1)?.status !== 'interrupted'; attempt++)
    await Bun.sleep(25)
  assert.equal(host.engine.current.sessions.get(sessionId)?.turns.at(-1)?.status, 'interrupted')
  assert.ok(!readNewFrames().some(entry => entry.method === 'session/cancel'))
  writeFileSync(join(readyHome, 'start-prompt'), '')
  const interruptedTool = page.locator('[data-tool-state="interrupted"]').getByText('Interrupted', { exact: true })
  await interruptedTool.waitFor()
  await page.reload()
  await page.locator('[data-turn-interrupted]:visible').waitFor()
  await interruptedTool.waitFor()
  await page.getByText('Hold before activity.', { exact: true }).scrollIntoViewIfNeeded()
  await shot('kiro-early-stop-phone')
  await draft.fill('Continue after Stop.')
  await send.click()
  for (let attempt = 0; attempt < 120; attempt++) {
    const turn = host.engine.current.sessions.get(sessionId)?.turns.at(-1)
    if (turn?.prompt === 'Continue after Stop.' && turn.status === 'complete') break
    await Bun.sleep(25)
  }
  const continued = host.engine.current.sessions.get(sessionId)!
  assert.equal(continued.providerSessionId, 'kiro-native-fixture')
  assert.match(continued.turns.at(-1)?.response ?? '', /^ok$/u)
  const cancellationWire = readNewFrames().map(entry => typeof entry === 'string' ? entry : entry.method)
    .filter(method => ['session/prompt', 'prompt-started', 'session/cancel', 'prompt-cancelled'].includes(method))
  assert.deepEqual(cancellationWire, ['session/prompt', 'prompt-started', 'session/cancel', 'prompt-cancelled', 'session/prompt'])
  const image = {
    name: 'reference-pattern.png',
    mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAQklEQVR4nGMoPrsTK7Iq2oYVkaqeYdSCUQuGgAXUMgiX+lELRi0YChZQyyBc6kctGLVgKFhALYNwqR+1YNSCIWABAEpwtlu9JLzZAAAAAElFTkSuQmCC', 'base64'),
  }
  await draft.fill('Describe this image.')
  await page.locator('[data-composer-file-input]').setInputFiles(image)
  await page.locator('[data-composer-file][data-status="ready"]').getByText(image.name).waitFor()
  await shot('kiro-image-draft-phone')
  await send.click()
  await page.getByText('Image received.', { exact: true }).waitFor()
  await page.reload()
  await page.getByText('Image received.', { exact: true }).waitFor()
  await shot('kiro-image-transcript-phone')
  assert.deepEqual(readNewFrames().findLast(entry => entry.method === 'session/prompt')?.params, {
    sessionId: 'kiro-native-fixture',
    prompt: [{ type: 'text', text: 'Describe this image.' }, { type: 'image', mimeType: 'image/png', data: image.buffer.toString('base64') }],
  })
  const previousFrameCount = readNewFrames().length
  await draft.fill('Hold before image follow-up.')
  await send.click()
  await page.getByRole('button', { name: 'Stop', exact: true }).waitFor()
  await page.locator('[data-attach-composer]:enabled').waitFor()
  await draft.fill('Use this image instead.')
  await page.locator('[data-composer-file-input]').setInputFiles({ ...image, name: 'follow-up.png' })
  await page.locator('[data-composer-file][data-status="ready"]').getByText('follow-up.png').waitFor()
  const replace = page.getByRole('button', { name: 'Stop and send', exact: true })
  await replace.waitFor()
  await page.reload()
  await replace.waitFor()
  await page.getByRole('button', { name: 'Queue', exact: true }).waitFor()
  const activeTool = page.locator('[data-turn]').filter({ hasText: 'Hold before image follow-up.' })
    .getByText('Waiting fixture tool', { exact: true })
  for (const [width, height] of [[1440, 900], [1280, 800], [1024, 768], [820, 1180], [390, 844], [360, 800]] as const) {
    await page.setViewportSize({ width, height })
    await activeTool.scrollIntoViewIfNeeded()
    assert.equal(await page.locator('[data-composer-toolbar]').evaluate((toolbar) => {
      const left = toolbar.getBoundingClientRect().left
      const right = toolbar.getBoundingClientRect().right
      return [...toolbar.querySelectorAll('button')].every((button) => {
        if (button.offsetWidth === 0 || button.offsetHeight === 0) return true
        const bounds = button.getBoundingClientRect()
        return bounds.left >= left - 1 && bounds.right <= right + 1
      }) && document.documentElement.scrollWidth <= innerWidth
    }), true, `Image follow-up controls fit at ${width}×${height}`)
    await shot(`kiro-image-follow-up-${width}x${height}`)
  }
  await page.setViewportSize({ width: 390, height: 844 })
  await replace.click()
  const followUp = page.getByRole('button', { name: 'Preview follow-up.png' })
  await followUp.waitFor()
  for (let attempt = 0; attempt < 120 && host.engine.current.sessions.get(sessionId)?.turns.at(-1)?.status !== 'complete'; attempt++)
    await Bun.sleep(25)
  const replaced = host.engine.current.sessions.get(sessionId)!
  assert.equal(replaced.providerSessionId, 'kiro-native-fixture')
  assert.equal(replaced.turns.at(-2)?.status, 'interrupted')
  assert.equal(replaced.turns.at(-1)?.replacesTurnId, replaced.turns.at(-2)?.id)
  assert.equal(replaced.turns.at(-1)?.response, 'Image received.')
  assert.equal(replaced.followUps.entries.length, 0)
  const replacementFrames = readNewFrames().slice(previousFrameCount)
  const replacementWire = replacementFrames.map(entry => typeof entry === 'string' ? entry : entry.method)
    .filter(method => ['session/prompt', 'prompt-started', 'session/cancel', 'prompt-cancelled', '_session/steer', 'session/new', 'session/load'].includes(method))
  assert.deepEqual(replacementWire, ['session/prompt', 'prompt-started', 'session/cancel', 'prompt-cancelled', 'session/prompt'])
  assert.deepEqual(replacementFrames.findLast(entry => entry.method === 'session/prompt')?.params, {
    sessionId: 'kiro-native-fixture',
    prompt: [{ type: 'text', text: 'Use this image instead.' }, { type: 'image', mimeType: 'image/png', data: image.buffer.toString('base64') }],
  })
  await page.reload()
  await followUp.waitFor()
  await followUp.scrollIntoViewIfNeeded()
  await shot('kiro-image-follow-up-transcript-phone')
  await page.goto('http://127.0.0.1:' + host.server.port + '/?profile=' + profile + '&project=none')
  await choose('Fixture Opus', 'High')
  const agent = picker.getByRole('combobox', { name: 'Agent', exact: true })
  await agent.selectOption('notes-assistant')
  await picker.getByRole('button', { name: 'Done', exact: true }).click()
  await draft.fill('Start with the notes assistant.')
  await page.reload()
  await trigger.click()
  await agent.waitFor()
  assert.equal(await agent.inputValue(), 'notes-assistant')
  for (const [width, height] of [[1440, 900], [1280, 800], [1024, 768], [820, 1180], [390, 844], [360, 800]] as const) {
    await page.setViewportSize({ width, height })
    await agent.scrollIntoViewIfNeeded()
    const done = picker.getByRole('button', { name: 'Done', exact: true })
    await done.waitFor()
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    assert.ok(await agent.evaluate(select =>
      Math.abs(select.getBoundingClientRect().width - select.parentElement!.getBoundingClientRect().width) < 1))
    await shot(`kiro-agent-picker-${width}x${height}`)
  }
  await page.setViewportSize({ width: 390, height: 844 })
  await picker.getByRole('button', { name: 'Done', exact: true }).click()
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await page.waitForURL(url => /^\/s\/\d+$/u.test(url.pathname))
  const agentThreadId = Number(new URL(page.url()).pathname.slice(3))
  assert.notEqual(agentThreadId, sessionId)
  await page.locator('[data-response]').getByText('ok', { exact: true }).waitFor()
  assert.equal(host.engine.current.sessions.get(agentThreadId)?.kiroAgent, 'notes-assistant')
  const agentFrames = () => readFileSync(join(readyHome, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const firstAgentFrames = agentFrames().filter(entry => entry.method === 'session/set_config_option' && entry.params.sessionId === 'kiro-native-scratch')
  assert.deepEqual(firstAgentFrames.slice(-4).map(entry => [entry.params.configId, entry.params.value]), [
    ['autopilot', 'off'], ['mode', 'notes-assistant'], ['model', 'claude-opus-5.5'], ['effortLevel', 'high'],
  ])
  await draft.fill('Hold for agent selection.')
  await send.click()
  await page.getByText('Waiting fixture tool', { exact: true }).waitFor()
  await trigger.click()
  await agent.selectOption('plan')
  await picker.getByRole('button', { name: 'Done', exact: true }).click()
  await draft.fill('Use the plan agent next.')
  await page.getByRole('button', { name: 'Queue', exact: true }).click()
  const queuedAgent = page.locator('[data-follow-up]').filter({ hasText: 'Use the plan agent next.' })
  await queuedAgent.waitFor()
  assert.equal(await queuedAgent.getByRole('button', { name: 'Send now' }).isHidden(), true)
  await page.reload()
  await queuedAgent.waitFor()
  writeFileSync(join(readyHome, 'finish-agent-turn'), '')
  await page.locator('[data-model-change]').filter({ hasText: 'plan' }).waitFor()
  await page.locator('[data-turn]').filter({ hasText: 'Use the plan agent next.' }).getByText('ok', { exact: true }).waitFor()
  assert.equal(host.engine.current.sessions.get(agentThreadId)?.kiroAgent, 'plan')
  assert.equal(host.engine.current.sessions.get(agentThreadId)?.providerSessionId, 'kiro-native-scratch')
  const changeFrames = agentFrames().filter(entry => entry.method === 'session/set_config_option' && entry.params.sessionId === 'kiro-native-scratch')
  assert.deepEqual(changeFrames.slice(-3).map(entry => [entry.params.configId, entry.params.value]), [
    ['mode', 'plan'], ['model', 'claude-opus-5.5'], ['effortLevel', 'high'],
  ])
  host.stop()
  host = await serve({ port: 0, ...hostOptions })
  await page.goto('http://127.0.0.1:' + host.server.port + '/s/' + agentThreadId)
  const reopenedFrameCount = agentFrames().length
  await draft.fill('Continue with the saved agent.')
  await send.click()
  await page.locator('[data-turn]').filter({ hasText: 'Continue with the saved agent.' }).getByText('ok', { exact: true }).waitFor()
  assert.equal(host.engine.current.sessions.get(agentThreadId)?.kiroAgent, 'plan')
  const reopened = agentFrames().slice(reopenedFrameCount)
  assert.deepEqual(reopened.filter(entry => entry.method === 'session/load').map(entry => entry.params.sessionId), ['kiro-native-scratch'])
  assert.deepEqual(reopened.filter(entry => entry.method === 'session/set_config_option').map(entry => [entry.params.configId, entry.params.value]), [
    ['autopilot', 'off'], ['mode', 'plan'], ['model', 'claude-opus-5.5'], ['effortLevel', 'high'],
  ])
  await trigger.click()
  await agent.waitFor()
  await agent.locator('option[value="plan"]').waitFor({ state: 'attached' })
  writeFileSync(join(readyHome, 'account.json'), JSON.stringify({ ...readyAccount, agents: readyAccount.agents.filter(row => row.value !== 'plan') }))
  await picker.getByRole('button', { name: 'Refresh Kiro agents', exact: true }).click()
  await agent.locator('option[value="plan"]').waitFor({ state: 'detached' })
  assert.equal(await agent.locator('option:checked').textContent(), 'Agent unavailable')
  const keyOrigin = 'http://127.0.0.1:' + host.server.port
  const providerSettings = new URL('/settings/providers', keyOrigin)
  providerSettings.searchParams.set('from', '/s/' + sessionId)
  const endpoint = new URL('/providers/kiro-key', keyOrigin)
  endpoint.searchParams.set('profile', String(profile))
  const keyRequest = (method: string, target: URL, body?: object, origin = keyOrigin) =>
    fetch(target, { method, headers: { origin, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
  await page.goto(providerSettings.href)
  const newKeyAccount = page.getByRole('button', { name: 'Add API key account', exact: true })
  const keyField = page.getByLabel('Kiro API key', { exact: true })
  await newKeyAccount.click()
  await page.getByLabel('Account name', { exact: true }).fill('Review')
  await shot('kiro-key-form-phone')
  await keyField.fill(alphaKey)
  await page.getByRole('button', { name: 'Save key', exact: true }).click()
  const replaceKey = page.getByRole('button', { name: 'Replace key for Kiro · Review', exact: true })
  await replaceKey.waitFor()
  await shot('kiro-key-connected-phone')
  for (const [width, height] of [[1440, 900], [1280, 800], [1024, 768], [820, 1180], [390, 844], [360, 800]] as const) {
    await page.setViewportSize({ width, height })
    await replaceKey.scrollIntoViewIfNeeded()
    assert.ok(await replaceKey.evaluate(button => {
      const bounds = button.getBoundingClientRect()
      return bounds.left >= 0 && bounds.right <= innerWidth && bounds.top >= 0 && bounds.bottom <= innerHeight
        && document.documentElement.scrollWidth <= innerWidth
    }))
    await shot(`kiro-key-connected-${width}x${height}`)
  }
  const touchKeyPage = await browser.newPage({ viewport: { width: 360, height: 800 }, hasTouch: true,
    colorScheme: process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light' })
  await touchKeyPage.goto(providerSettings.href)
  const touchReplace = touchKeyPage.getByRole('button', { name: 'Replace key for Kiro · Review', exact: true })
  await touchReplace.waitFor()
  assert.ok((await touchReplace.boundingBox())!.height >= 44)
  await touchReplace.tap()
  assert.ok((await touchKeyPage.getByLabel('Kiro API key', { exact: true }).boundingBox())!.height >= 44)
  assert.equal(await touchKeyPage.getByLabel('Kiro API key', { exact: true }).inputValue(), '')
  if (captureDirectory) await touchKeyPage.screenshot({ path: join(captureDirectory, 'kiro-key-replace-touch-360.png'), animations: 'disabled' })
  await touchKeyPage.close()
  await page.setViewportSize({ width: 390, height: 844 })
  const replay = await keyRequest('POST', endpoint, { name: 'Review', apiKey: alphaKey })
  assert.equal(replay.status, 200)
  const { id: reviewAccount } = await replay.json()
  assert.equal((await keyRequest('POST', endpoint, { name: 'Review', apiKey: betaKey })).status, 409)
  assert.equal((await keyRequest('POST', endpoint, { name: 'Cross-site', apiKey: betaKey }, 'https://other.example.invalid')).status, 403)
  const second = await keyRequest('POST', endpoint, { name: 'Design', apiKey: betaKey })
  assert.equal(second.status, 201)
  const { id: designAccount } = await second.json()
  const catalogue = async (): Promise<Array<{ id: number, authentication?: string, models: Array<{ name: string }> }>> => {
    const response = await fetch(keyOrigin + '/drivers?workspace=' + workspace + '&models=1')
    const body = await response.text()
    assert.ok(![alphaKey, betaKey, rotatedKey].some(key => body.includes(key)))
    return JSON.parse(body).accounts
  }
  let accounts = await catalogue()
  assert.equal(accounts.find(row => row.id === reviewAccount)?.authentication, 'api-key')
  assert.equal(accounts.find(row => row.id === reviewAccount)?.models[0]?.name, 'Alpha model')
  assert.equal(accounts.find(row => row.id === designAccount)?.models[0]?.name, 'Beta model')
  assert.equal(accounts.find(row => row.id === accountId)?.authentication, 'native-login')
  const reviewCredential = (() => {
    using db = new Database(dbPath)
    const config = db.query<{ config: string }, [number]>('SELECT config FROM provider_instances WHERE id = ?').get(reviewAccount)!.config
    assert.ok(!config.includes(alphaKey))
    return JSON.parse(config).kiroCredentialId as string
  })()
  const storedKey = join(credentialDirectory, reviewCredential + '.json')
  if (process.platform !== 'win32') assert.equal(statSync(storedKey).mode & 0o077, 0)
  const alternate = derivedId('other-kiro-profile')
  await host.engine.dispatch({ id: 'other-kiro-profile', at, command: { type: 'profile.create', name: 'Other profile' } })
  const otherAccount = new URL(endpoint)
  otherAccount.searchParams.set('profile', String(alternate))
  otherAccount.searchParams.set('account', String(reviewAccount))
  assert.equal((await keyRequest('PUT', otherAccount, { apiKey: rotatedKey })).status, 404)
  await page.goto(keyOrigin + route)
  await trigger.click()
  await picker.getByRole('button', { name: 'Kiro · Review', exact: true }).click()
  await model('Alpha model').click()
  if (await picker.isVisible()) await picker.getByRole('button', { name: 'Done', exact: true }).click()
  await draft.fill('Check the API key account.')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await page.getByText('Fixture key account Alpha. [redacted]', { exact: true }).waitFor()
  const reviewSession = Number(new URL(page.url()).pathname.slice(3))
  assert.equal(host.engine.current.sessions.get(reviewSession)?.providerInstanceId, reviewAccount)
  const nativeReview = host.engine.current.sessions.get(reviewSession)?.providerSessionId
  assert.ok(nativeReview)
  providerSettings.searchParams.set('from', '/s/' + reviewSession)
  await page.goto(providerSettings.href)
  await replaceKey.click()
  assert.equal(await keyField.inputValue(), '')
  await keyField.fill(rotatedKey)
  await page.getByRole('button', { name: 'Save key', exact: true }).click()
  await page.getByText('API key saved.', { exact: true }).waitFor()
  accounts = await catalogue()
  assert.equal(accounts.find(row => row.id === reviewAccount)?.models?.[0]?.name, 'Rotated model', JSON.stringify(accounts))
  assert.equal(accounts.find(row => row.id === designAccount)?.models[0]?.name, 'Beta model')
  await page.goto(keyOrigin + '/s/' + reviewSession)
  await draft.fill('Continue with the replaced key.')
  await send.click()
  await page.getByText('Fixture key account Rotated. [redacted]', { exact: true }).waitFor()
  assert.equal(host.engine.current.sessions.get(reviewSession)?.providerSessionId, nativeReview)
  const reviewWire = readFileSync(join(credentialDirectory, reviewCredential + '.home', 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(reviewWire.filter(event => event.method === 'session/new').length, 1)
  assert.equal(reviewWire.filter(event => event.method === 'session/load').length, 1)
  await page.goto(providerSettings.href)
  const removeKey = page.getByRole('button', { name: 'Remove key for Kiro · Review', exact: true })
  await removeKey.click()
  const keepKey = page.getByRole('button', { name: 'Keep key', exact: true })
  await keepKey.waitFor()
  await page.waitForFunction(() => document.activeElement?.textContent?.trim() === 'Keep key', undefined, { timeout: 3000 })
  await keepKey.click()
  assert.equal(existsSync(storedKey), true)
  await removeKey.click()
  await page.getByRole('button', { name: 'Remove key', exact: true }).last().click()
  await page.getByText('API key removed.', { exact: true }).waitFor()
  assert.equal(existsSync(storedKey), false)
  await page.goto(keyOrigin + '/s/' + reviewSession)
  await draft.fill('Check that the connection was removed.')
  await send.click()
  await page.getByText('Update the Kiro API key for this account on the Harness host.', { exact: true }).waitFor()
  const transcript = await page.locator('body').innerText()
  assert.ok(![alphaKey, betaKey, rotatedKey].some(key => transcript.includes(key)))
  const eventPayloads = (() => {
    using db = new Database(dbPath)
    return JSON.stringify(db.query('SELECT payload FROM events').all())
  })()
  assert.ok(![alphaKey, betaKey, rotatedKey].some(key => eventPayloads.includes(key)))
  assert.deepEqual(errors, [])
  console.log('KIRO PARITY PASS', browserName, 'reasoning, native fork, projectless account, steering, images, account agents and API keys')
}
finally {
  await browser.close()
  host.stop()
  rmSync(root, { force: true, recursive: true })
}
