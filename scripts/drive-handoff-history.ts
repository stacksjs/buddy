/** Reproduce an omitted history read with an installed provider and a local model fixture. */
import type { DriverConfig, ProviderEvent } from '../packages/drivers/src/types'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { chromium, webkit } from 'playwright-core'
import { launchBrowser } from './support/browser'
import { ClaudeDriver } from '../packages/drivers/src/claude'
import { CodexDriver } from '../packages/drivers/src/codex'
import { registry } from '../packages/drivers/src/registry'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'

/** The Claude Code that comes with the Agent SDK, for a machine without its own. */
function sdkClaude(): string | undefined {
  const path = join(import.meta.dir, `../node_modules/@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude`)
  return existsSync(path) ? path : undefined
}

const target = process.env.HARNESS_HANDOFF_PROVIDER === 'codex' ? CodexDriver
  : process.env.HARNESS_HANDOFF_PROVIDER === 'pi' ? registry.pi : ClaudeDriver
const source = target.kind === 'claude' ? 'codex' : 'claude'
const binaryPath = (target.kind === 'pi' ? process.env.HARNESS_PI_BINARY : undefined) ?? Bun.which(target.kind)
  ?? (target.kind === 'claude' ? sdkClaude() : undefined)
assert.ok(binaryPath, `Install ${target.kind} for this drive.`)
const root = mkdtempSync(join(tmpdir(), 'harness-handoff-history-'))
const databasePath = join(root, 'fixture.sqlite')
const projectPath = join(root, 'project')
const home = join(root, target.kind)
const omitted = 'A' + '🧪'.repeat(6000)
const firstText = omitted.slice(0, 1023)
const prompt = 'Recover the omitted history.'
const reply = 'Recovered the saved history through the tool.'
const declinedReply = 'The saved history request was declined.'
const calls: string[] = []
let messageCount = 0
let checkedPrompt = false

function checkHandoff(messages: string): void {
  assert.ok(messages.includes('Recent omitted IDs: 1:reply.'))
  assert.ok(!messages.includes(firstText))
  checkedPrompt = true
}

async function codexResponse(request: Request): Promise<Response> {
  const body = await request.json() as {
    input: Array<{ type: string, role?: string, output?: unknown, content?: unknown }>
    tools?: Array<{ type: string, name: string, tools?: Array<{ name: string }> }>
  }
  const namespace = body.tools?.find(tool => tool.type === 'namespace' && tool.tools?.some(entry => entry.name === 'read_thread_history'))
  const flat = body.tools?.find(tool => tool.type === 'function' && tool.name.endsWith('__read_thread_history'))
  const name = namespace ? 'read_thread_history' : flat?.name
  const latestPrompt = body.input.findLastIndex(item => item.type === 'message' && item.role === 'user' && JSON.stringify(item.content ?? '').includes(prompt))
  const result = body.input.slice(latestPrompt + 1).filter(item => item.type === 'function_call_output').map(item => JSON.stringify(item.output))
    .find(output => output.includes(firstText))
  if (result) calls.push(result)
  const requestMessages = JSON.stringify(body.input)
  const toolUse = name && !result && latestPrompt >= 0
  if (toolUse && !checkedPrompt) checkHandoff(requestMessages)
  const id = `resp_fixture_${++messageCount}`
  const text = result ? reply : 'The fixture has no history result yet.'
  const item = toolUse
    ? { id: `fc_${id}`, type: 'function_call', status: 'completed', name, ...(namespace ? { namespace: namespace.name } : {}),
        call_id: `call_${id}`, arguments: JSON.stringify({ itemId: '1:reply' }) }
    : { id: `msg_${id}`, type: 'message', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text, annotations: [] }] }
  const usage = { input_tokens: 100, output_tokens: 20, total_tokens: 120,
    input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } }
  const response = { id, object: 'response', created_at: 1, model: 'gpt-5.4', status: 'completed', error: null, output: [item], usage }
  const location = { item_id: item.id, output_index: 0, content_index: 0 }
  const events = [
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0,
      item: toolUse ? { ...item, status: 'in_progress', arguments: '' } : { ...item, status: 'in_progress', content: [] } },
    ...(!toolUse ? [
      { type: 'response.content_part.added', ...location, part: { type: 'output_text', text: '', annotations: [] } },
      { type: 'response.output_text.delta', ...location, delta: text },
      { type: 'response.output_text.done', ...location, text },
    ] : []),
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response },
  ]
  return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
}

async function piResponse(request: Request): Promise<Response> {
  const body = await request.json() as {
    model: string
    messages: Array<{ role: string, content?: unknown }>
    tools?: Array<{ function: { name: string } }>
  }
  const name = body.tools?.find(tool => tool.function.name.endsWith('__read_thread_history'))?.function.name
  const latestPrompt = body.messages.findLastIndex(item => item.role === 'user' && JSON.stringify(item.content ?? '').includes(prompt))
  const output = body.messages.slice(latestPrompt + 1).filter(item => item.role === 'tool').at(-1)
  const result = output && JSON.stringify(output.content ?? '').includes(firstText) ? JSON.stringify(output.content) : undefined
  if (result) calls.push(result)
  const toolUse = name && !output && latestPrompt >= 0
  if (toolUse && !checkedPrompt) checkHandoff(JSON.stringify(body.messages))
  const id = `pi_fixture_${++messageCount}`
  const delta = toolUse
    ? { role: 'assistant', tool_calls: [{ index: 0, id: `call_${id}`, type: 'function',
        function: { name, arguments: JSON.stringify({ itemId: '1:reply' }) } }] }
    : { role: 'assistant', content: result ? reply : output ? declinedReply : 'The fixture has no history result yet.' }
  const frame = (value: object, finishReason: string | null) => `data: ${JSON.stringify({
    id, model: body.model, object: 'chat.completion.chunk', created: 1,
    choices: [{ index: 0, delta: value, finish_reason: finishReason }],
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  })}\n\n`
  return new Response(frame(delta, null) + frame({}, toolUse ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n',
    { headers: { 'Content-Type': 'text/event-stream' } })
}

const model = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname
    if (target.kind === 'pi')
      return path === '/v1/chat/completions' && request.method === 'POST'
        ? piResponse(request) : new Response(null, { status: 404 })
    if (target.kind === 'codex') {
      if (path === '/v1/responses' && request.method === 'POST') return codexResponse(request)
      if (path === '/v1/models') return Response.json({ object: 'list', data: [] })
      return new Response(null, { status: 404 })
    }
    if (path === '/v1/messages/count_tokens') return Response.json({ input_tokens: 100 })
    if (path !== '/v1/messages') return new Response(null, { status: 404 })
    const body = await request.json() as {
      model: string
      stream?: boolean
      messages: Array<{ content: string | Array<{ type: string, content?: unknown }> }>
      tools?: Array<{ name: string }>
    }
    const name = body.tools?.find(tool => tool.name.endsWith('__read_thread_history'))?.name
    const historyResults = body.messages.flatMap(message => typeof message.content === 'string' ? [] : message.content)
      .filter(block => block.type === 'tool_result').map(block => JSON.stringify(block.content))
    const result = historyResults.find(block => block.includes(firstText))
    const requestMessages = JSON.stringify(body.messages)
    const toolUse = name && !result && requestMessages.includes(prompt)
    if (toolUse) checkHandoff(requestMessages)
    if (result) calls.push(result)
    const content = toolUse
      ? { type: 'tool_use', id: 'toolu_history_fixture', name, input: { itemId: '1:reply' } }
      : { type: 'text', text: result ? reply : 'The fixture has no history result yet.' }
    const stopReason = toolUse ? 'tool_use' : 'end_turn'
    const usage = { input_tokens: 100, output_tokens: 20 }
    const response = { id: 'msg_fixture_' + ++messageCount, role: 'assistant', type: 'message', model: body.model, content: [content], stop_reason: stopReason, stop_sequence: null, usage }
    if (!body.stream) return Response.json(response)
    const events = [
      { type: 'message_start', message: { ...response, content: [], stop_reason: null, usage: { ...usage, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: toolUse ? { ...content, input: {} } : { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: toolUse ? { type: 'input_json_delta', partial_json: JSON.stringify(content.input) } : { type: 'text_delta', text: content.text } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 20 } },
      { type: 'message_stop' },
    ]
    return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
  },
})
// The native CLI only sees the local model fixture and a disposable account directory.
if (target.kind === 'claude') {
  Object.assign(process.env, { ANTHROPIC_API_KEY: 'fixture-api-key', ANTHROPIC_BASE_URL: model.url.origin, ENABLE_CLAUDEAI_MCP_SERVERS: 'false', DISABLE_TELEMETRY: '1' })
  delete process.env.ANTHROPIC_AUTH_TOKEN
  delete process.env.CLAUDE_CODE_USE_BEDROCK
  delete process.env.CLAUDE_CODE_USE_VERTEX
  delete process.env.CLAUDE_CODE_USE_FOUNDRY
}
else if (target.kind === 'codex') {
  delete process.env.OPENAI_API_KEY
  delete process.env.OPENAI_BASE_URL
  delete process.env.OPENAI_IDENTITY_TOKEN_FILE
  delete process.env.ACCESS_TOKEN
  mkdirSync(home)
  writeFileSync(join(home, 'config.toml'), `model = "gpt-5.4"
model_provider = "fixture"
check_for_update_on_startup = false

[model_providers.fixture]
name = "Local fixture"
base_url = "${model.url.origin}/v1"
wire_api = "responses"
`)
}
else {
  const hostEnvironment = new Set(['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'USER', 'LOGNAME', 'SHELL', 'SystemRoot', 'USERPROFILE'])
  for (const key of Object.keys(process.env)) {
    if (!hostEnvironment.has(key) && !key.startsWith('HARNESS_') && !key.startsWith('PLAYWRIGHT_')) delete process.env[key]
  }
  mkdirSync(home)
  writeFileSync(join(home, 'models.json'), JSON.stringify({
    providers: { 'local-fixture': { baseUrl: `${model.url.origin}/v1`, api: 'openai-completions', apiKey: 'synthetic-fixture',
      models: [{ id: 'scratch', name: 'Fixture', input: ['text'], reasoning: true, contextWindow: 128000,
        maxTokens: 512, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] } },
  }))
  writeFileSync(join(home, 'settings.json'), JSON.stringify({ compaction: { enabled: false } }))
}
const configure = (config: DriverConfig) => ({ ...config, binaryPath, home })
const browserType = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const colorScheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
const captures = process.env.HARNESS_SCREENSHOT_DIR
let host: Awaited<ReturnType<typeof serve>> | undefined
let browser: Awaited<ReturnType<typeof browserType.launch>> | undefined
const startHost = () => serve({
  port: 0,
  databasePath,
  resolveDriver: (kind) => {
    if (kind === target.kind) return { ...target, probe: (config, options) => target.probe(configure(config), options), create: config => target.create(configure(config)) }
    if (kind !== source) return null
    return {
      kind: source,
      async probe() { return { status: 'ready' } },
      async create() {
        return {
          async *startTurn(): AsyncIterable<ProviderEvent> {
            yield { type: 'assistant-delta', text: omitted }
            yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
          },
          async interrupt() {},
          async respondApproval() {},
          async stop() {},
        }
      },
    }
  },
})
try {
  mkdirSync(projectPath)
  if (captures) mkdirSync(captures, { recursive: true })
  {
    using db = new Database(databasePath)
    db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
    db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
    db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
    db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  }
  host = await startHost()
  const workspaceId = derivedId('history-project')
  const sessionId = derivedId('history-session')
  const at = 1770000000000
  await host.engine.dispatch({ id: 'history-project', at, command: { type: 'workspace.register', path: projectPath, trusted: true } })
  await host.engine.dispatch({ id: 'history-session', at, command: { type: 'session.create', workspaceId, driverKind: source } })
  browser = await launchBrowser(browserType)
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, colorScheme, reducedMotion: 'reduce' })
  let modelReads = 0
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (url.pathname === '/drivers' && url.searchParams.get('models') === '1') modelReads++
  })
  await page.clock.setFixedTime(at)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  page.setDefaultTimeout(20000)
  await page.goto(`http://127.0.0.1:${host.server.port}/s/${sessionId}`)
  await page.locator('[data-prompt]').fill('Save a long response.')
  await page.locator('[data-send]').click()
  await page.getByText(omitted, { exact: true }).waitFor()
  await page.waitForFunction(() => document.querySelector('[data-session-state]')?.textContent === 'idle')
  await page.locator('[data-model-picker-trigger]').click()
  const picker = page.getByRole('dialog', { name: 'Agent and model' })
  await picker.getByRole('button', { name: target.kind === 'codex' ? /^Codex/u : target.kind === 'pi' ? /^Pi/u : /^Claude Code/u }).click()
  const models = picker.locator('[data-draft-model-option]')
  // Until the agent's own models arrive, its default is the only row.
  if (target.kind !== 'pi') await models.nth(1).waitFor()
  await (target.kind === 'pi' ? models.filter({ hasText: 'Fixture' }) : models.first()).click()
  // The picker stays open for a model with more to choose, such as its effort.
  if (target.kind !== 'codex') await picker.getByRole('button', { name: 'Done', exact: true }).click()
  await page.locator('[data-prompt]').fill(prompt)
  const modelLabel = page.locator('[data-model-picker-label]').filter({ hasText: /^Fixture/u })
  const pickerReads = modelReads
  if (target.kind === 'pi') {
    await page.reload()
    await modelLabel.waitFor()
    assert.equal(await page.locator('[data-prompt]').inputValue(), prompt)
    assert.equal(modelReads, pickerReads)
  }
  await page.locator('[data-send]').click()
  const handoff = page.locator('[data-turn="2"]')
  const approval = handoff.locator('[data-approval]').filter({ hasText: 'Read saved conversation history' })
  if (captures) {
    await approval.scrollIntoViewIfNeeded()
    await page.screenshot({ path: join(captures, 'handoff-history-approval.png'), animations: 'disabled' })
  }
  await approval.getByRole('button', { name: 'Allow', exact: true }).click()
  await handoff.getByText(reply, { exact: true }).waitFor()
  await page.waitForFunction(() => document.querySelector('[data-session-state]')?.textContent === 'idle')
  assert.ok(checkedPrompt && calls.length > 0)
  await page.reload()
  await handoff.getByText(reply, { exact: true }).waitFor()
  if (target.kind === 'pi') {
    await modelLabel.waitFor()
    assert.equal(await page.locator('[data-model-picker-trigger]').getAttribute('aria-describedby'), 'draft-model-label')
    assert.equal(modelReads, pickerReads)
  }
  await handoff.getByText('Read saved conversation history', { exact: true }).first().waitFor()
  for (const [width, height] of [[1440, 900], [1280, 800], [1024, 768], [820, 1180], [390, 844], [360, 800]] as const) {
    await page.setViewportSize({ width, height })
    await handoff.scrollIntoViewIfNeeded()
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
    if (captures) await page.screenshot({ path: join(captures, `handoff-history-${width}x${height}.png`), animations: 'disabled' })
  }
  if (target.kind !== 'claude') {
    const providerSessionId = host.engine.current.sessions.get(sessionId)?.providerSessionId
    assert.ok(providerSessionId)
    const callCount = calls.length
    host.stop()
    host = await startHost()
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.goto(`http://127.0.0.1:${host.server.port}/s/${sessionId}`)
    await handoff.getByText(reply, { exact: true }).waitFor()
    if (target.kind === 'pi') {
      await modelLabel.waitFor()
      assert.equal(modelReads, pickerReads)
    }
    await page.locator('[data-prompt]').fill(prompt)
    await page.locator('[data-send]').click()
    const continued = page.locator('[data-turn="3"]')
    await continued.locator('[data-approval]').filter({ hasText: 'Read saved conversation history' })
      .getByRole('button', { name: 'Allow', exact: true }).click()
    await continued.getByText(reply, { exact: true }).waitFor()
    await page.waitForFunction(() => document.querySelector('[data-session-state]')?.textContent === 'idle')
    assert.equal(host.engine.current.sessions.get(sessionId)?.providerSessionId, providerSessionId)
    assert.equal(calls.length, callCount + 1)
  }
  if (target.kind === 'pi') {
    const callCount = calls.length
    await page.locator('[data-prompt]').fill(prompt)
    await page.locator('[data-send]').click()
    const denied = page.locator('[data-turn="4"]')
    await denied.locator('[data-approval]').getByRole('button', { name: 'Deny', exact: true }).click()
    await denied.getByText(declinedReply, { exact: true }).waitFor()
    await page.waitForFunction(() => document.querySelector('[data-session-state]')?.textContent === 'idle')
    assert.equal(calls.length, callCount)

    await page.locator('[data-prompt]').fill(prompt)
    await page.locator('[data-send]').click()
    const interrupted = page.locator('[data-turn="5"]')
    await interrupted.locator('[data-approval]').getByRole('button', { name: 'Allow', exact: true }).waitFor()
    await page.getByRole('button', { name: 'Stop', exact: true }).click()
    await page.waitForFunction(() => document.querySelector('[data-session-state]')?.textContent === 'idle')
    assert.equal(calls.length, callCount)
  }
  assert.deepEqual(errors, [])
  console.log(`HANDOFF HISTORY DRIVE: PASS (${target.kind}, ${browserType.name()}, ${colorScheme})`)
}
finally {
  await browser?.close()
  host?.stop()
  model.stop(true)
  rmSync(root, { recursive: true, force: true })
}
