import type { DriverConfig, ProviderEvent } from '../src/types'
import { expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CopilotDriver } from '../src/copilot'

/** A stand-in for `copilot --acp`, scripted by the text of each prompt. */
const fixture = `
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const record = entry => appendFileSync(join(import.meta.dirname, 'calls.jsonl'), JSON.stringify(entry) + '\\n')
record({ args: process.argv.slice(2) })
if (process.argv[2] === '--version') { console.log('GitHub Copilot CLI 1.0.114'); process.exit(0) }

const send = value => console.log(JSON.stringify({ jsonrpc: '2.0', ...value }))
const sessionId = 'copilot-fixture'
const event = fields => send({ method: 'github.com/copilot/sessionEvent', params: { sessionId, ...fields } })
const chunk = text => send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } })
const say = (text, fields = {}, data = {}) => {
  event({ type: 'assistant.message_delta', ...fields, data: { deltaContent: text, ...data } })
  chunk(text)
}
let lost = false

createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  record({ method, params })
  if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
  else if (method === 'session/new') {
    if (process.env.COPILOT_FIXTURE_SIGNED_OUT) send({ id, error: { code: -32000, message: 'Authentication required' } })
    else {
      send({ id, result: { sessionId } })
      send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'available_commands_update',
        availableCommands: [{ name: 'review', description: 'Check the changes', input: { hint: '<branch>' } }] } } })
    }
  }
  else if (method === 'session/load') {
    if (process.env.COPILOT_FIXTURE_SIGNED_OUT) send({ id, error: { code: -32000, message: 'Authentication required' } })
    else if (params.sessionId === 'gone') send({ id, error: { code: -32002, message: 'Session not found' } })
    else send({ id, result: {} })
  }
  else if (method === 'session/prompt') {
    const text = params.prompt[0].text
    if (text === 'lose the session') lost = true
    if (lost) return send({ id, error: { code: -32603, message: 'Internal error', data: { details: 'session event delivery failed: session not found: abc' } } })
    if (text === 'delegate') {
      say('Asking a helper. ')
      event({ type: 'subagent.started', agentId: 'agent-1', data: { toolCallId: 'task-1' } })
      say('helper by agent ', { agentId: 'agent-1' })
      say('helper by call ', {}, { parentToolCallId: 'task-1' })
      event({ type: 'subagent.completed', agentId: 'agent-1', data: { toolCallId: 'task-1' } })
      // Not announced by an event, so it belongs to the main reply.
      chunk('Unannounced. ')
      say('Done.')
    }
    else chunk('ok')
    send({ id, result: { stopReason: 'end_turn' } })
  }
})
`

function testCli() {
  const root = mkdtempSync(join(tmpdir(), 'harness-copilot-'))
  const binaryPath = join(root, 'copilot.mjs')
  writeFileSync(binaryPath, `#!${process.execPath}\n${fixture}`, { mode: 0o755 })
  const log = join(root, 'calls.jsonl')
  return {
    config: { binaryPath, workspacePath: root } satisfies DriverConfig as DriverConfig,
    calls: () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [],
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

async function collect(events: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const result: ProviderEvent[] = []
  for await (const event of events) result.push(event)
  return result
}

const reply = (events: ProviderEvent[]) => events.map(event => event.type === 'assistant-delta' ? event.text : '').join('')

it('starts Copilot in ACP mode, with a model only when one was chosen', async () => {
  const cli = testCli()
  try {
    expect(await CopilotDriver.probe(cli.config)).toMatchObject({ status: 'ready' })
    for (const model of [undefined, 'default', 'claude-sonnet-4.6']) {
      const instance = await CopilotDriver.create({ ...cli.config, model })
      expect(reply(await collect(instance.startTurn({ text: 'hello' })))).toBe('ok')
      await instance.stop()
    }
    expect(cli.calls().filter(call => call.args?.[0] === '--acp').map(call => call.args))
      .toEqual([['--acp'], ['--acp'], ['--acp', '--model', 'claude-sonnet-4.6']])
  }
  finally { cli.cleanup() }
})

it('keeps a subagent\'s text out of the main reply', async () => {
  const cli = testCli()
  const instance = await CopilotDriver.create(cli.config)
  try {
    expect(reply(await collect(instance.startTurn({ text: 'delegate' })))).toBe('Asking a helper. Unannounced. Done.')
    const meta = cli.calls().find(call => call.method === 'initialize').params.clientCapabilities._meta
    expect(meta['github.com/copilot'].events).toContain('assistant.message_delta')
  }
  finally {
    await instance.stop()
    cli.cleanup()
  }
})

it('keeps the commands the agent announces before its first turn', async () => {
  const cli = testCli()
  const instance = await CopilotDriver.create(cli.config)
  try {
    expect(instance.availableCommands?.()).toEqual([])
    await collect(instance.startTurn({ text: 'hello' }))
    expect(instance.availableCommands?.()).toEqual([{ prefix: '/', name: 'review', description: 'Check the changes', argumentHint: '<branch>' }])
  }
  finally {
    await instance.stop()
    cli.cleanup()
  }
})

it('withholds stdio MCP servers, which Copilot refuses from a client', async () => {
  const cli = testCli()
  const instance = await CopilotDriver.create({ ...cli.config, mcpServers: [
    { type: 'stdio', name: 'local', command: 'node', args: [], env: {} },
    { type: 'http', name: 'remote', url: 'https://mcp.example.test', headers: {} },
  ] })
  try {
    await collect(instance.startTurn({ text: 'hello' }))
    expect(cli.calls().find(call => call.method === 'session/new').params.mcpServers.map((server: { name: string }) => server.name)).toEqual(['remote'])
  }
  finally {
    await instance.stop()
    cli.cleanup()
  }
})

it('replaces a process that lost its session, then loads the same conversation', async () => {
  const cli = testCli()
  const instance = await CopilotDriver.create(cli.config)
  try {
    expect((await collect(instance.startTurn({ text: 'lose the session' }))).at(-1)?.type).toBe('error')
    const next = await collect(instance.startTurn({ text: 'hello', providerSessionId: 'copilot-fixture' }))
    expect(reply(next)).toBe('ok')
    expect(cli.calls().filter(call => call.args)).toHaveLength(2)
    expect(cli.calls().find(call => call.method === 'session/load').params.sessionId).toBe('copilot-fixture')
  }
  finally {
    await instance.stop()
    cli.cleanup()
  }
})

it('says how to sign in when Copilot refuses a session', async () => {
  const cli = testCli()
  process.env.COPILOT_FIXTURE_SIGNED_OUT = '1'
  const instance = await CopilotDriver.create(cli.config)
  try {
    // Signing in brings a saved conversation back, so it must not be replaced.
    for (const providerSessionId of [undefined, 'copilot-fixture'])
      expect((await collect(instance.startTurn({ text: 'hello', providerSessionId }))).at(-1))
        .toEqual({ type: 'error', message: 'Authentication required. Run `copilot login` to connect your account.' })
  }
  finally {
    delete process.env.COPILOT_FIXTURE_SIGNED_OUT
    await instance.stop()
    cli.cleanup()
  }
})

it('does not answer from an empty conversation when the saved one is gone', async () => {
  const cli = testCli()
  const instance = await CopilotDriver.create(cli.config)
  try {
    expect(await collect(instance.startTurn({ text: 'hello', providerSessionId: 'gone' }))).toEqual([{ type: 'resume-unavailable' }])
    expect(cli.calls().filter(call => call.method === 'session/new' || call.method === 'session/prompt')).toEqual([])
  }
  finally {
    await instance.stop()
    cli.cleanup()
  }
})
