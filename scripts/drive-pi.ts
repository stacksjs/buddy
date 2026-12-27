/**
 * Drive Harness with an installed Pi CLI and a loopback-only fixture model.
 *
 * HARNESS_PI_BINARY=/absolute/path/to/pi HARNESS_SCREENSHOT_DIR=/tmp/harness-pi \
 *   bun --config=/dev/null scripts/drive-pi.ts
 */
import type { Locator } from 'playwright-core'
import { launchBrowser } from './support/browser'
import type { Driver, ProviderEvent } from '../packages/drivers/src/types'
import type { ServeOptions } from '../packages/server/src/server'
import { Database } from 'bun:sqlite'
import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, webkit } from 'playwright-core'
import { registry } from '../packages/drivers/src/registry'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/index'

const binary = process.env.HARNESS_PI_BINARY
if (!binary) throw new Error('Set HARNESS_PI_BINARY to an installed Pi executable.')

// Prevent the signed-out fixture from discovering ambient model credentials.
const hostEnvironment = new Set(['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'USER', 'LOGNAME', 'SHELL', 'SystemRoot', 'USERPROFILE'])
for (const key of Object.keys(process.env)) {
  if (!hostEnvironment.has(key) && !key.startsWith('HARNESS_') && !key.startsWith('PLAYWRIGHT_')) delete process.env[key]
}

const root = await mkdtemp(join(tmpdir(), 'harness-pi-browser-'))
const project = join(root, 'project')
mkdirSync(project)
const marker = join(project, 'marker.txt')
const interruptedMarker = join(project, 'interrupted.txt')
const home = join(root, 'agent')
let endpointCalls = 0
const summary = 'Native compaction kept fixture-marker-4Z7Q.\nTreat <strong> and {{marker}} as literal source text.'
const summaryPrompts: string[] = []
const restartPrompt = 'Begin a harmless check and hold this response for a host restart.'
const restartPartial = 'Partial response before the host restarted.'
const restartReply = 'Recovered in the original Pi conversation.'
const restartRequests: string[] = []
const releasedRestart = Promise.withResolvers<void>()
const forkPrompts: Array<{ prompt: string, history: string, input: string }> = []
let sawNativeSummary = false
let autoCompactionPending = false
const autoCompactionStarted = Promise.withResolvers<void>()
const releasedAutoCompaction = Promise.withResolvers<void>()
const releasedStream = Promise.withResolvers<void>()
const releasedCompaction = Promise.withResolvers<void>()
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    const body = await request.json()
    if (!String(request.url).endsWith('/chat/completions') || body.model !== 'scratch') {
      return new Response('Unexpected synthetic request', { status: 400 })
    }
    endpointCalls += 1
    const prompt = JSON.stringify(body.messages.findLast((message: { role: string }) => message.role === 'user')?.content ?? '')
    const compacting = prompt.includes('a conversation to summarize') || prompt.includes('conversation messages to incorporate')
    const recall = prompt.includes('Recall the compacted marker.')
    const streamingUsage = prompt.includes('Stream a context sample.')
    const restarting = prompt.includes(restartPrompt)
    const recovered = prompt.includes('The Harness host restarted and interrupted')
    if (restarting || recovered) restartRequests.push(JSON.stringify(body.messages))
    const autoCompactionTrigger = prompt.includes('Trigger automatic context compaction.')
    if (autoCompactionTrigger && !compacting) autoCompactionPending = true
    if (compacting) {
      summaryPrompts.push(prompt)
      if (prompt.includes('Hold the native compact.')) await releasedCompaction.promise
      if (autoCompactionPending) {
        autoCompactionStarted.resolve()
        await releasedAutoCompaction.promise
        autoCompactionPending = false
      }
    }
    if (recall) sawNativeSummary = JSON.stringify(body.messages).includes(JSON.stringify(summary).slice(1, -1))
    const continuing = prompt.includes('Continue after Stop.')
    const forkPrompt = Array.from(prompt.matchAll(/Pi fork fixture: ([^."]+)\./gu)).at(-1)?.[1]
    if (forkPrompt) forkPrompts.push({ prompt: forkPrompt, history: JSON.stringify(body.messages), input: prompt })
    const end = restarting || recovered || continuing || compacting || recall || streamingUsage || autoCompactionTrigger || forkPrompt || body.messages.at(-1)?.role === 'tool'
    const delta = end
      ? { role: 'assistant', content: restarting ? restartPartial : recovered ? restartReply : compacting ? summary
        : recall ? 'fixture-marker-4Z7Q'
          : streamingUsage ? 'Streaming a Pi context sample.'
            : continuing ? 'Continued on Pi.' : autoCompactionTrigger ? 'Context limit fixture.'
              : forkPrompt ? `Pi saved ${forkPrompt}.` : 'Fixture done.' }
      : { role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + endpointCalls, type: 'function',
        function: { name: 'write', arguments: JSON.stringify({
          path: prompt.includes('Wait for approval before Stop.') ? interruptedMarker : marker,
          content: 'verified private fixture',
        }) } }] }
    const frame = (value: object, finishReason: string | null) => ({ id: 'completion-fixture', model: 'scratch', object: 'chat.completion.chunk',
      created: 1, choices: [{ index: 0, delta: value, finish_reason: finishReason }],
      usage: streamingUsage ? { prompt_tokens: 117, completion_tokens: 13, total_tokens: 130 }
        : autoCompactionTrigger && !compacting ? { prompt_tokens: 7100, completion_tokens: 5, total_tokens: 7105 }
          : { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 } })
    if (streamingUsage || restarting) {
      return new Response(new ReadableStream({
        start(controller) {
          const encode = new TextEncoder()
          controller.enqueue(encode.encode('data: ' + JSON.stringify(frame(delta, null)) + '\n\n'))
          void (restarting ? releasedRestart : releasedStream).promise.then(() => {
            controller.enqueue(encode.encode('data: ' + JSON.stringify(frame({}, 'stop')) + '\n\ndata: [DONE]\n\n'))
            controller.close()
          }).catch(() => {})
        },
      }), { headers: { 'Content-Type': 'text/event-stream' } })
    }
    return new Response('data: ' + JSON.stringify(frame(delta, null)) + '\n\n' +
      'data: ' + JSON.stringify(frame({}, end ? 'stop' : 'tool_calls')) + '\n\n' +
      'data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
  },
})

await Bun.write(join(home, 'models.json'), JSON.stringify({
  providers: { 'local-fixture': { baseUrl: server.url + 'v1', api: 'openai-completions', apiKey: 'synthetic-fixture',
    models: [{ id: 'scratch', name: 'Fixture', input: ['text'], reasoning: true, contextWindow: 8000,
      maxTokens: 512, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] } },
}))
await Bun.write(join(home, 'settings.json'), JSON.stringify({ compaction: { enabled: false, keepRecentTokens: 1 } }))
await Bun.write(join(home, 'extensions', 'dialogs.ts'), `
export default function (pi) {
  pi.registerCommand('fixture-dialogs', {
    description: 'Open harmless fixture dialogs',
    handler: async (_args, ctx) => {
      const route = await ctx.ui.select('Choose a route', ['North', '', 'South'])
      const label = await ctx.ui.input('Name a label', 'Optional fixture label')
      const notes = await ctx.ui.editor('Edit handoff notes', 'Line one\\nLine two')
      const confirmed = await ctx.ui.confirm('Share handoff?', 'Share the edited notes with the fixture team.')
      const repeated = await ctx.ui.confirm('Share handoff?', 'Share the edited notes with the fixture team.')
      const different = await ctx.ui.confirm('Share handoff?', 'Share the edited notes with the fixture reviewer.')
      pi.appendEntry('harness-dialogs', { route, label, notes, confirmed, repeated, different })
    },
  })
  pi.registerCommand('fixture-timeout', {
    description: 'Check native timeout and cancellation',
    handler: async (_args, ctx) => {
      const expired = await ctx.ui.select('Temporary choice', ['First', 'Second'], { timeout: 2200 })
      const declined = await ctx.ui.input('Decline this question', '')
      pi.appendEntry('harness-timeout', { expired, declined })
    },
  })
  pi.registerCommand('fixture-command-only', {
    description: 'Complete before Pi writes its first session file',
    handler: async () => { pi.appendEntry('harness-command-only', { handled: true }) },
  })
}
`)

const signedOut = join(root, 'signed-out')
const dbPath = join(root, 'test.sqlite')
{
  using db = new Database(dbPath)
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE profiles (id INTEGER PRIMARY KEY, name TEXT)')
  db.exec('CREATE TABLE provider_instances (id INTEGER PRIMARY KEY AUTOINCREMENT, profile_id INTEGER, driver_kind TEXT, binary_path TEXT, resolved_home TEXT, config TEXT, status TEXT)')
}
// Use the real registered adapter and two isolated Pi accounts. Other installed
// providers are irrelevant to this drive and may hold host credentials.
const driver: Driver = {
  ...registry.pi,
  probe: (config, options) => registry.pi.probe({ ...config, binaryPath: config.binaryPath ?? binary, home: config.home ?? signedOut }, options),
}
const options: ServeOptions = { port: 0, databasePath: dbPath, resolveDriver: kind => kind === 'pi' ? driver : null }
let host = await serve(options)
const at = 1770000000000
const profile = derivedId('pi-fixture-profile')
const workspace = derivedId('pi-fixture-workspace')
const browserName = process.env.HARNESS_BROWSER === 'webkit' ? 'webkit' : 'chromium'
const browser = await launchBrowser(browserName === 'webkit' ? webkit : chromium)
const viewport = { width: 1280, height: 800 }
const appearances = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
const captureDir = process.env.HARNESS_SCREENSHOT_DIR
if (captureDir) mkdirSync(captureDir, { recursive: true })
const page = await browser.newPage({ viewport, colorScheme: appearances, hasTouch: true })
const shot = (name: string) => captureDir && page.screenshot({ path: join(captureDir, name + '.png'), animations: 'disabled' })
const viewports = [[1440, 900], [1280, 800], [1024, 768], [820, 1180], [390, 844], [360, 800]] as const
const sizes = async (label: string, anchor?: Locator) => {
  for (const [width, height] of viewports) {
    await page.setViewportSize({ width, height })
    await page.waitForTimeout(100)
    if (anchor) await anchor.scrollIntoViewIfNeeded()
    const horizontal = await page.evaluate(() => (document.scrollingElement?.scrollWidth ?? 0) > innerWidth)
    assert.equal(horizontal, false, label + ' horizontally overflows at ' + width)
    await shot(label + '-' + width + 'x' + height)
  }
}
const settingsUrl = () => 'http://127.0.0.1:' + host.server.port + '/settings/providers?from=/?workspace=' + workspace
const picker = page.getByRole('dialog', { name: 'Agent and model' })
const message = page.getByRole('textbox', { name: 'Message', exact: true })
const writePrompt = 'Please write the harmless fixture marker.'
const reply = 'Fixture done.'
const errors: string[] = []
page.on('pageerror', error => errors.push(error.message))
const send = page.getByRole('button', { name: 'Send', exact: true })
const launchExtension = async (command: string) => {
  await message.fill(command)
  await send.click()
}
const openThread = async (id: number) => {
  await page.goto('http://127.0.0.1:' + host.server.port + '/s/' + id, { waitUntil: 'domcontentloaded', timeout: 60_000 })
  await page.locator('[data-composer][data-session-online="true"]').waitFor()
}
const sendForkPrompt = async (label: string) => {
  await launchExtension(`Pi fork fixture: ${label}.`)
  await page.getByText(`Pi saved ${label}.`, { exact: true }).waitFor()
  await page.waitForFunction(() => document.querySelector('[data-session-state]')?.textContent === 'idle')
}

async function verifyRestartContinuation(): Promise<void> {
  const recoveryId = derivedId('pi-recovery-thread')
  await host.engine.dispatch({ id: 'pi-recovery-thread', at, command: {
    type: 'session.create', workspaceId: workspace, driverKind: 'pi', providerInstanceId: 1, model: 'local-fixture/scratch',
  } })
  await page.setViewportSize(viewport)
  await openThread(recoveryId)
  await sendForkPrompt('a baseline before automatic restart')
  await launchExtension(restartPrompt)
  await page.getByText(restartPartial, { exact: true }).waitFor()
  const beforeRestart = host.engine.current.sessions.get(recoveryId)!
  const originalTurn = beforeRestart.turns.at(-1)!
  const recoveryFile = beforeRestart.providerSessionId
  assert.ok(existsSync(recoveryFile))
  assert.equal(originalTurn.boundProviderSessionId, recoveryFile)
  await page.goto('about:blank')
  host.stop()
  host = await serve(options)
  await openThread(recoveryId)
  await page.getByText(restartReply, { exact: true }).waitFor()
  const recoveredThread = host.engine.current.sessions.get(recoveryId)!
  assert.equal(recoveredThread.providerSessionId, recoveryFile)
  assert.equal(recoveredThread.turns.at(-2)?.status, 'interrupted')
  assert.equal(recoveredThread.turns.at(-1)?.restartedFromTurnId, originalTurn.id)
  assert.equal(restartRequests.length, 2)
  assert.ok(restartRequests[1]?.includes(restartPrompt))

  const otherHome = join(root, 'restart-other-account')
  const alias = join(otherHome, 'sessions', 'original.jsonl')
  mkdirSync(join(otherHome, 'sessions'), { recursive: true })
  await symlink(recoveryFile, alias)
  const modelCalls = endpointCalls
  const wrongAccount = await registry.pi.create({ binaryPath: binary, workspacePath: project, home: otherHome })
  try {
    for (const path of [recoveryFile, alias]) {
      const events: ProviderEvent[] = []
      for await (const event of wrongAccount.startTurn({
        text: 'This request must remain outside the original account.',
        providerSessionId: path, requireResume: true, restartContinuation: true,
      })) events.push(event)
      assert.deepEqual(events, [{ type: 'resume-unavailable' }])
      assert.equal(endpointCalls, modelCalls)
    }
  }
  finally { await wrongAccount.stop() }
  await sizes('restart-continuation', page.locator('[data-restart-continuation]:visible'))

}

async function verifyPi(): Promise<void> {
  await host.engine.dispatch({ id: 'pi-fixture-profile', at, command: { type: 'profile.create', name: 'Pi parity' } })
  await host.engine.dispatch({ id: 'pi-fixture-workspace', at, command: { type: 'workspace.add', profileId: profile, path: project } })
  await host.engine.dispatch({ id: 'pi-fixture-trust', at, command: { type: 'workspace.trust', workspaceId: workspace, trusted: true } })
  {
    using db = new Database(dbPath)
    db.query('INSERT INTO provider_instances (id, profile_id, driver_kind, binary_path, resolved_home, config) VALUES (?, ?, ?, ?, ?, ?)')
      .run(1, profile, 'pi', binary ?? null, home, JSON.stringify({ name: 'Work' }))
  }
  if (process.env.HARNESS_PI_SCENARIO === 'restart') {
    await verifyRestartContinuation()
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({ browserName, appearances, verifiedPiRestart: true, endpointCalls }))
    return
  }

  await page.goto(settingsUrl())
  await page.locator('[data-agent-row="pi"]').getByRole('button', { name: 'Open Pi', exact: true }).waitFor({ timeout: 10000 })
  await page.getByText('Use /login in Pi to connect a model provider.').waitFor()
  await page.getByRole('list', { name: 'Project provider accounts' }).getByText('Pi · Work', { exact: true }).waitFor()
  await sizes('providers')

  await page.setViewportSize(viewport)
  await page.goto('http://127.0.0.1:' + host.server.port + '/?workspace=' + workspace)
  await page.locator('[data-model-picker-trigger]').click()
  await picker.getByRole('button', { name: 'Pi · Work', exact: true }).click()
  await picker.locator('[data-draft-model-option]').filter({ hasText: 'Fixture' }).click()
  await picker.locator('[data-draft-model-options]').getByRole('button', { name: 'High', exact: true }).click()
  await sizes('model-picker')
  const done = picker.getByRole('button', { name: 'Done', exact: true })
  assert.ok((await done.boundingBox())!.height >= 44)
  await done.click()
  await message.fill(writePrompt)
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await page.waitForURL(url => /^\/s\/\d+$/u.test(url.pathname))
  const sessionId = Number(new URL(page.url()).pathname.slice(3))
  const deny = page.locator('[data-deny]:visible')
  await deny.waitFor({ timeout: 15000 })
  assert.match(await page.locator('[data-approval-detail]:visible').innerText(), /marker\.txt/u)
  await shot('approval-phone')
  assert.equal(existsSync(marker), false)
  await deny.click()
  await page.getByText(reply, { exact: true }).waitFor()
  const persisted = host.engine.current.sessions.get(sessionId)!
  assert.equal(persisted.providerInstanceId, 1)
  assert.equal(persisted.model, 'local-fixture/scratch')
  assert.equal(persisted.reasoningEffort, 'high')
  const native = persisted.providerSessionId
  assert.ok(existsSync(native))
  assert.equal(existsSync(marker), false)

  host.stop()
  host = await serve(options)
  await page.goto('http://127.0.0.1:' + host.server.port + '/s/' + sessionId)
  await page.getByText(reply, { exact: true }).waitFor()
  await page.waitForFunction(() => document.querySelector('[data-model-picker-label]')?.textContent?.includes('High'))
  await message.fill('Write it once more.')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await page.locator('[data-approve]:visible').click({ timeout: 15000 })
  await page.getByText(reply, { exact: true }).nth(1).waitFor()
  assert.equal(await readFile(marker, 'utf8'), 'verified private fixture')
  assert.equal(host.engine.current.sessions.get(sessionId)?.providerSessionId, native)
  assert.equal(endpointCalls, 4)

  await message.fill('Wait for approval before Stop.')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await deny.waitFor()
  assert.match(await page.locator('[data-approval-detail]:visible').innerText(), /interrupted\.txt/u)
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await deny.waitFor({ state: 'hidden' })
  await message.fill('Continue after Stop.')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await page.getByText('Continued on Pi.', { exact: true }).waitFor()
  assert.equal(existsSync(interruptedMarker), false)
  assert.equal(host.engine.current.sessions.get(sessionId)?.providerSessionId, native)

  const card = page.locator('[data-question-card]')
  const submitAnswer = card.getByRole('button', { name: 'Submit answer' })
  const completeExtension = async (type: string) => {
    await send.waitFor()
    assert.equal(host.engine.current.sessions.get(sessionId)?.state, 'idle')
    const entries = (await readFile(native, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    return entries.findLast(entry => entry.type === 'custom' && entry.customType === type)?.data
  }
  await launchExtension('/fixture-dialogs')
  await card.getByText('Choose a route', { exact: true }).waitFor()
  await shot('pi-extension-select-phone')
  await card.getByLabel('South').check()
  await submitAnswer.click()
  await card.getByPlaceholder('Optional fixture label').waitFor()
  assert.equal(await card.getByRole('button', { name: 'Attach files' }).count(), 0)
  await submitAnswer.click() // Send the literal empty value.
  const editor = card.locator('textarea')
  await editor.waitFor()
  assert.equal(await editor.inputValue(), 'Line one\nLine two')
  await page.reload()
  await editor.waitFor()
  assert.equal(await editor.inputValue(), 'Line one\nLine two')
  await sizes('pi-extension-editor')
  assert.ok((await submitAnswer.boundingBox())!.height >= 44)
  const notes = '  Review item 1\nReview item 2\n'
  await editor.fill(notes)
  await submitAnswer.click()
  const confirm = page.locator('[data-approval]:visible')
  await confirm.getByText('Share the edited notes with the fixture team.', { exact: true }).waitFor()
  await confirm.locator('[data-tool-approval-options]:visible summary').click()
  await confirm.getByRole('button', { name: 'Allow for this session', exact: true }).click()
  await confirm.getByText('Share the edited notes with the fixture reviewer.', { exact: true }).waitFor()
  await confirm.getByRole('button', { name: 'Deny', exact: true }).scrollIntoViewIfNeeded()
  await shot('pi-extension-confirm-phone')
  await confirm.getByRole('button', { name: 'Deny', exact: true }).click()
  assert.deepEqual(await completeExtension('harness-dialogs'),
    { route: 'South', label: '', notes, confirmed: true, repeated: true, different: false })

  await launchExtension('/fixture-timeout')
  await card.getByText('Temporary choice', { exact: true }).waitFor()
  await card.getByText('Decline this question', { exact: true }).waitFor()
  await card.getByRole('button', { name: 'Decline', exact: true }).click()
  assert.deepEqual(await completeExtension('harness-timeout'), {})
  assert.equal(endpointCalls, 6, 'Extension commands should settle without sending a model request')
  assert.ok(!JSON.stringify(host.engine.current.sessions.get(sessionId)).includes('Review item 2'), 'A private answer must stay out of the Harness transcript')
  await page.reload()
  await page.locator('[data-question-activity]').filter({ hasText: 'Edit handoff notes' }).getByText('Edit handoff notes', { exact: true }).waitFor()

  // The native Pi CLI reserves a file on startup but does not persist it before
  // the first real model turn. A command-only turn must survive this restart.
  const fresh = derivedId('pi-fixture-command-only')
  await host.engine.dispatch({ id: 'pi-fixture-command-only', at, command: {
    type: 'session.create', workspaceId: workspace, driverKind: 'pi', providerInstanceId: 1, model: 'local-fixture/scratch',
  } })
  const commandOnly = '/fixture-command-only'
  await host.engine.dispatch({ id: 'pi-fixture-first-turn', at, command: { type: 'session.turn.start', sessionId: fresh, text: commandOnly } })
  const firstTurn = host.engine.current.sessions.get(fresh)?.turns.at(-1)
  assert.ok(firstTurn)
  await host.runtime.runTurn(fresh, firstTurn.id, commandOnly)
  assert.equal(host.engine.current.sessions.get(fresh)?.state, 'idle')
  assert.equal(host.engine.current.sessions.get(fresh)?.providerSessionId, '')
  host.stop()
  host = await serve(options)
  await page.goto('http://127.0.0.1:' + host.server.port + '/s/' + fresh)
  await page.locator('[data-composer][data-session-online="true"]').waitFor()
  await message.fill('Continue after Stop.')
  await send.click()
  await page.getByText('Continued on Pi.', { exact: true }).waitFor()
  assert.ok(existsSync(host.engine.current.sessions.get(fresh)?.providerSessionId ?? ''))

  await page.setViewportSize(viewport)
  await page.goto('http://127.0.0.1:' + host.server.port + '/settings/appearance?from=/s/' + sessionId)
  await page.getByRole('checkbox', { name: 'Context window', exact: true }).check()
  await page.keyboard.press('Escape')
  await page.waitForURL(url => url.pathname === '/s/' + sessionId)
  await page.locator('[data-composer][data-session-online="true"]').waitFor()
  const contextWindow = page.locator('[data-context-window]')
  const meter = contextWindow.getByRole('meter')
  await launchExtension('Stream a context sample.')
  await contextWindow.getByText('130 / 8,000 tokens', { exact: true }).waitFor()
  assert.equal(await meter.getAttribute('value'), '130')
  assert.equal(host.engine.current.sessions.get(sessionId)?.turns.at(-1)?.status, 'running')
  await shot('pi-context-live-desktop')
  await page.reload()
  await contextWindow.getByText('130 / 8,000 tokens', { exact: true }).waitFor()
  releasedStream.resolve()
  await page.waitForFunction(() => document.querySelector('[data-session-state]')?.textContent === 'idle')
  await page.reload()
  await contextWindow.getByText('130 / 8,000 tokens', { exact: true }).waitFor()
  await page.locator('[data-composer][data-session-online="true"]').waitFor()

  const compactedEntries = async () => (await readFile(native, 'utf8')).split('\n').filter(Boolean)
    .map(line => JSON.parse(line)).filter(entry => entry.type === 'compaction')
  await launchExtension('/compact keep fixture-marker-4Z7Q')
  const compacted = page.locator('[data-context-compacted]:visible')
  await compacted.waitFor()
  assert.match(summaryPrompts[0] ?? '', /Additional focus: keep fixture-marker-4Z7Q/u)
  assert.ok((await compactedEntries()).at(-1)?.summary.startsWith(summary))
  const compactedTurn = host.engine.current.sessions.get(sessionId)?.turns.at(-1)
  assert.ok(compactedTurn?.contextCompacted && compactedTurn.tokensIn > 0)
  const details = compacted.locator('details')
  const toggle = details.locator('summary')
  const summaryText = details.locator('[data-compaction-summary]')
  const counts = details.locator('[data-compaction-counts]')
  const nativeCompact = (await compactedEntries()).at(-1)
  assert.equal(compactedTurn.contextCompaction?.tokensBefore, nativeCompact.tokensBefore)
  assert.equal(typeof compactedTurn.contextCompaction?.estimatedTokensAfter, 'number')
  assert.equal(await counts.innerText(), new Intl.NumberFormat().format(nativeCompact.tokensBefore)
    + ' to about ' + new Intl.NumberFormat().format(compactedTurn.contextCompaction!.estimatedTokensAfter!) + ' tokens')
  assert.equal(await summaryText.isHidden(), true)
  assert.equal(host.engine.current.sessions.get(sessionId)?.providerSessionId, native)
  await sizes('pi-compaction-complete', compacted)
  assert.ok((await toggle.boundingBox())!.height >= 44)
  await toggle.press('Enter')
  await summaryText.waitFor()
  assert.equal((await summaryText.textContent())?.slice(0, summary.length), summary)
  assert.equal(await summaryText.locator('strong').count(), 0)
  await sizes('pi-compaction-summary', toggle)
  await toggle.tap()
  assert.equal(await summaryText.isHidden(), true)
  await page.setViewportSize({ width: 390, height: 844 })
  await compacted.scrollIntoViewIfNeeded()
  await shot('pi-compaction-complete-phone')
  await page.locator('[data-workspace-actions-toggle]').click()
  await contextWindow.waitFor()
  await shot('pi-context-compacted-phone')
  await page.keyboard.press('Escape')

  host.stop()
  host = await serve(options)
  await page.goto('http://127.0.0.1:' + host.server.port + '/s/' + sessionId)
  await page.locator('[data-composer][data-session-online="true"]').waitFor()
  await compacted.waitFor()
  assert.equal(await summaryText.isHidden(), true)
  await toggle.tap()
  await summaryText.waitFor()
  assert.equal((await summaryText.textContent())?.slice(0, summary.length), summary)
  await toggle.tap()
  await launchExtension('Recall the compacted marker.')
  await page.getByText('fixture-marker-4Z7Q', { exact: true }).waitFor()
  assert.equal(sawNativeSummary, true)
  await page.waitForFunction(() => document.querySelector('[data-session-state]')?.textContent === 'idle')

  await page.reload()
  await page.locator('[data-composer][data-session-online="true"]').waitFor()
  await toggle.press('Space')
  await summaryText.waitFor()
  assert.equal((await summaryText.textContent())?.slice(0, summary.length), summary)
  assert.equal(await summaryText.locator('strong').count(), 0)
  await toggle.press('Space')
  assert.equal(await summaryText.isHidden(), true)

  const beforeStop = (await compactedEntries()).length
  await launchExtension('/compact Hold the native compact.')
  await waitForNativeCompact()
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('[data-session-state]')?.textContent === 'idle')
  await launchExtension('Continue after Stop.')
  await page.getByText('Continued on Pi.', { exact: true }).nth(1).waitFor()
  releasedCompaction.resolve()
  assert.equal((await compactedEntries()).length, beforeStop)
  assert.equal(host.engine.current.sessions.get(sessionId)?.providerSessionId, native)

  // Switch the idle CLI fixture's native settings, then open a second thread
  // with existing history and cross Pi's own 6,976-token compaction threshold.
  host.stop()
  await Bun.write(join(home, 'settings.json'), JSON.stringify({ compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 1 } }))
  host = await serve(options)
  await page.goto('http://127.0.0.1:' + host.server.port + '/s/' + fresh)
  await page.locator('[data-composer][data-session-online="true"]').waitFor()
  await launchExtension('Trigger automatic context compaction.')
  const awaitingNativeCompaction = AbortSignal.timeout(15000)
  await Promise.race([autoCompactionStarted.promise, new Promise<never>((_, reject) =>
    awaitingNativeCompaction.addEventListener('abort', () => reject(new Error('Pi did not start automatic compaction.')), { once: true }))])
  assert.equal(await compacted.count(), 0)
  await page.reload()
  await page.getByText('Context limit fixture.', { exact: true }).waitFor()
  assert.equal(await compacted.count(), 0)
  releasedAutoCompaction.resolve()
  await compacted.waitFor()
  assert.match(await counts.innerText(), /^7,105 to about [\d,]+ tokens$/u)
  assert.equal(await compacted.evaluate(marker => {
    const response = marker.closest('[data-turn]')?.querySelector('[data-response]')
    return Boolean(response && (response.compareDocumentPosition(marker) & Node.DOCUMENT_POSITION_FOLLOWING))
  }), true)
  await toggle.press('Enter')
  await summaryText.waitFor()
  assert.equal((await summaryText.textContent())?.slice(0, summary.length), summary)
  assert.equal((await readFile(host.engine.current.sessions.get(fresh)!.providerSessionId, 'utf8'))
    .split('\n').filter(line => line.startsWith('{"type":"compaction"')).length, 1)
  await shot('pi-automatic-compaction-summary')

  const forkProject = join(root, 'fork-project')
  mkdirSync(forkProject)
  execFileSync('git', ['init', '-qb', 'main'], { cwd: forkProject })
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'Initial'], { cwd: forkProject })
  const forkWorkspace = derivedId('pi-fork-workspace')
  await host.engine.dispatch({ id: 'pi-fork-workspace', at, command: { type: 'workspace.add', profileId: profile, path: forkProject } })
  await host.engine.dispatch({ id: 'pi-fork-trust', at, command: { type: 'workspace.trust', workspaceId: forkWorkspace, trusted: true } })
  const original = derivedId('pi-native-fork-source')
  await host.engine.dispatch({ id: 'pi-native-fork-source', at, command: {
    type: 'session.create', workspaceId: forkWorkspace, driverKind: 'pi', providerInstanceId: 1, model: 'local-fixture/scratch', isolate: true,
  } })
  const forkReply = async (label: string, parent: number) => {
    const response = page.locator('[data-turn]').filter({ hasText: `Pi saved ${label}.` })
    await response.getByRole('button', { name: 'Fork from this response' }).click()
    await page.waitForURL(url => /^\/s\/[0-9]+$/u.test(url.pathname) && url.pathname !== '/s/' + parent)
    await page.locator('[data-composer][data-session-online="true"]').waitFor()
    return Number(new URL(page.url()).pathname.split('/').at(-1))
  }
  await page.setViewportSize(viewport)
  await openThread(original)
  await sendForkPrompt('retained source response')
  await sendForkPrompt('later parent response')
  const record = () => host.engine.current.sessions.get(original)!
  const [first] = record().turns
  const sourceFile = record().providerSessionId
  const sourceContents = await readFile(sourceFile, 'utf8')
  assert.ok(first?.providerTurnId)
  const child = await forkReply('retained source response', original)
  const childRecord = () => host.engine.current.sessions.get(child)!
  const childFile = childRecord().providerSessionId
  assert.ok(childFile && childFile !== sourceFile)
  assert.ok(childRecord().worktreePath && childRecord().worktreePath !== record().worktreePath)
  assert.equal(childRecord().fork?.nativeSessionId, childFile)
  assert.equal(childRecord().turns[0]?.providerTurnId, first.providerTurnId)
  assert.equal(childRecord().turns.length, 1)
  assert.equal(await readFile(sourceFile, 'utf8'), sourceContents)
  assert.ok(!(await readFile(childFile, 'utf8')).includes('later parent response'))
  const forkBanner = page.getByText('Forked conversation', { exact: true })
  await forkBanner.waitFor()
  await sizes('pi-historical-fork', forkBanner)
  host.stop()
  host = await serve(options)
  await openThread(child)
  await sendForkPrompt('child continuation')
  const childRequest = forkPrompts.find(request => request.prompt === 'child continuation')
  assert.ok(childRequest?.history.includes('Pi saved retained source response.'))
  assert.ok(!childRequest?.history.includes('later parent response'))
  assert.equal(childRecord().providerSessionId, childFile)

  const grandchild = await forkReply('retained source response', child)
  const grandchildRecord = host.engine.current.sessions.get(grandchild)!
  assert.ok(grandchildRecord.fork?.nativeSessionId && grandchildRecord.providerSessionId !== childFile)
  assert.equal(grandchildRecord.turns.length, 1)
  await sendForkPrompt('grandchild continuation')
  const grandchildRequest = forkPrompts.find(request => request.prompt === 'grandchild continuation')
  assert.ok(grandchildRequest?.history.includes('Pi saved retained source response.'))
  assert.ok(!grandchildRequest?.history.includes('Pi fork fixture: child continuation.'))
  await openThread(original)
  await sendForkPrompt('parent continuation')
  const parentRequest = forkPrompts.find(request => request.prompt === 'parent continuation')
  assert.ok(parentRequest?.history.includes('Pi saved later parent response.'))
  assert.ok(!parentRequest?.history.includes('child continuation'))
  assert.equal(record().providerSessionId, sourceFile)

  const shared = derivedId('pi-native-shared-fork-source')
  await host.engine.dispatch({ id: 'pi-native-shared-fork-source', at, command: {
    type: 'session.create', workspaceId: forkWorkspace, driverKind: 'pi', providerInstanceId: 1, model: 'local-fixture/scratch',
  } })
  await openThread(shared)
  await sendForkPrompt('same folder response')
  const sharedFork = await forkReply('same folder response', shared)
  const sharedRecord = host.engine.current.sessions.get(sharedFork)!
  assert.ok(sharedRecord.fork?.nativeSessionId && sharedRecord.providerSessionId !== host.engine.current.sessions.get(shared)?.providerSessionId)
  await sendForkPrompt('same folder continuation')
  assert.ok(forkPrompts.find(request => request.prompt === 'same folder continuation')?.history.includes('Pi saved same folder response.'))
  const alternateHome = join(root, 'alternate-agent')
  const commandMarker = join(root, 'handoff-command-ran')
  const alternateModels = await Bun.file(join(home, 'models.json')).json()
  alternateModels.providers['local-fixture'].models[0].name = 'Alternate fixture model'
  await Bun.write(join(alternateHome, 'models.json'), JSON.stringify(alternateModels))
  await Bun.write(join(alternateHome, 'settings.json'), Bun.file(join(home, 'settings.json')))
  await Bun.write(join(alternateHome, 'extensions', 'handoff.ts'), `
import { writeFile } from 'node:fs/promises'
export default function (pi) {
  pi.registerCommand('fixture-handoff', {
    description: 'Complete locally without a model request',
    handler: async () => { await writeFile(${JSON.stringify(commandMarker)}, 'native command ran') },
  })
}
`)
  {
    using db = new Database(dbPath)
    db.query('INSERT INTO provider_instances (id, profile_id, driver_kind, binary_path, resolved_home, config) VALUES (?, ?, ?, ?, ?, ?)')
      .run(2, profile, 'pi', binary ?? null, alternateHome, JSON.stringify({ name: 'Alternate & team' }))
  }
  await page.setViewportSize(viewport)
  await openThread(shared)
  await page.locator('[data-model-picker-trigger]').click()
  await picker.getByRole('button', { name: 'Pi · Alternate & team', exact: true }).click()
  await picker.locator('[data-draft-model-option]').filter({ hasText: 'Alternate fixture model' }).click()
  await picker.getByRole('button', { name: 'Done', exact: true }).click()
  const beforeCommand = endpointCalls
  const slashCommand = '/fixture-handoff locally'
  await launchExtension(slashCommand)
  const commandTurn = page.locator('[data-turn]').filter({ hasText: slashCommand })
  const divider = commandTurn.locator('[data-provider-switch]')
  await divider.getByText('Context handoff', { exact: true }).waitFor()
  assert.equal(await divider.locator('[data-handoff-source]').textContent(), 'Pi · Work · Fixture')
  assert.equal(await divider.locator('[data-handoff-target]').textContent(), 'Pi · Alternate & team · Alternate fixture model')
  const endpoints = host.engine.current.sessions.get(shared)?.turns.at(-1)?.providerHandoff
  assert.equal(endpoints?.from.model, 'local-fixture/scratch')
  assert.equal(endpoints?.to.model, 'local-fixture/scratch')
  await page.waitForFunction(() => document.querySelector('[data-session-state]')?.textContent === 'idle')
  assert.equal(await readFile(commandMarker, 'utf8'), 'native command ran')
  assert.equal(endpointCalls, beforeCommand)
  assert.equal(host.engine.current.sessions.get(shared)?.providerSessionId, '')
  await sizes('pi-handoff-native-command', divider)
  const largerText = await page.addStyleTag({ content: '[data-provider-switch] { font-size: 20px; line-height: 1.5; }' })
  assert.equal(await divider.evaluate(element => {
    const row = element.querySelector('[data-handoff-target]')!.getBoundingClientRect()
    const bounds = element.getBoundingClientRect()
    return getComputedStyle(element).fontSize === '20px'
      && row.left >= bounds.left && row.right <= bounds.right
      && (document.scrollingElement?.scrollWidth ?? 0) <= innerWidth
  }), true)
  await shot('pi-handoff-large-text-360x800')
  await largerText.evaluate(style => (style as Element).remove())
  host.stop()
  {
    using db = new Database(dbPath)
    db.query("UPDATE provider_instances SET config = json_set(config, '$.name', ?) WHERE id = 2").run('Renamed account')
  }
  alternateModels.providers['local-fixture'].models[0].name = 'Renamed fixture model'
  await Bun.write(join(alternateHome, 'models.json'), JSON.stringify(alternateModels))
  host = await serve(options)
  await page.setViewportSize(viewport)
  await openThread(shared)
  await divider.getByText('Pi · Alternate & team · Alternate fixture model', { exact: true }).waitFor()
  assert.equal(await divider.locator('[data-handoff-source]').textContent(), 'Pi · Work · Fixture')
  await sendForkPrompt('continue after native command')
  const handoff = forkPrompts.find(request => request.prompt === 'continue after native command')
  assert.ok(handoff?.input.includes('Pi saved same folder response.'))
  assert.ok(!handoff?.input.includes(slashCommand))
  const continuedFile = host.engine.current.sessions.get(shared)?.providerSessionId
  assert.ok(continuedFile?.startsWith(alternateHome + '/'))
  assert.equal(host.engine.current.sessions.get(shared)?.providerInstanceId, 2)
  await sendForkPrompt('continue without a second import')
  const followUp = forkPrompts.find(request => request.prompt === 'continue without a second import')
  assert.ok(followUp?.history.includes('Pi saved same folder response.'))
  assert.ok(!followUp?.input.includes('Saved conversation history.'))
  assert.equal(host.engine.current.sessions.get(shared)?.providerSessionId, continuedFile)
  await sizes('pi-handoff-after-restart', page.getByText('Pi saved continue after native command.', { exact: true }))

  await verifyRestartContinuation()

  assert.deepEqual(errors, [])
  console.log(JSON.stringify({ browserName, appearances, checks: ['signed-out', 'catalog selection', 'reasoning', 'deny', 'restart and resume', 'allow', 'stop and continue', 'extension select, input, editor and confirm', 'dialog timeout and decline', 'restart after a first command-only turn', 'streamed context usage', 'native compaction and resumed summary', 'interrupt native compaction', 'automatic threshold compaction', 'historical and inherited native forks', 'same-folder native clone', 'native command during portable handoff', 'handoff labels survive account and catalog renames', 'automatic restart continuation in the original Pi file'], endpointCalls }))
}

try { await verifyPi() }
finally {
  releasedStream.resolve()
  releasedRestart.resolve()
  releasedCompaction.resolve()
  releasedAutoCompaction.resolve()
  await browser.close()
  host.stop()
  server.stop(true)
  await rm(root, { recursive: true, force: true })
}

async function waitForNativeCompact(): Promise<void> {
  const deadline = Date.now() + 15000
  while (!summaryPrompts.some(request => request.includes('Additional focus: Hold the native compact.'))) {
    if (Date.now() > deadline) throw new Error('Pi did not start the held native compaction.')
    await Bun.sleep(50)
  }
}
