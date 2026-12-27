import { describe, expect, it } from 'bun:test'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CursorDriver, GrokDriver, OpenCodeDriver } from '../src/acp'
import { AcpAgentRegistry } from '../src/acp-registry'
import { runConformance } from '../src/conformance'
import { AntigravityDriver, FxDriver } from '../src/extra-providers'
import { resolveDriver } from '../src/registry'

/**
 * Create a self-contained executable fixture CLI speaking ACP over stdio.
 * Supports `--version`, auth probes (`status`, `models`, `login --status`),
 * `initialize`, `session/new`, `session/prompt`, `session/cancel`, and tool calls.
 */
function makeAcpFixture(dir: string, options: { signedOut?: boolean } = {}): string {
  const scriptPath = join(dir, 'fake-acp-cli.mjs')
  const code = `#!${process.execPath}
const args = process.argv.slice(2)
if (args.includes('--version')) {
  console.log('fixture-acp 1.2.3')
  process.exit(0)
}
if (args[0] === 'status') {
  console.log(${JSON.stringify(options.signedOut ? 'Not logged in' : 'Logged in as tester')})
  process.exit(0)
}
if (args[0] === 'models') {
  console.log(${JSON.stringify(options.signedOut ? 'You are not authenticated.' : 'grok-4')})
  process.exit(0)
}
if (args[0] === 'login' && args[1] === '--status') process.exit(${options.signedOut ? 1 : 0})

const readline = await import('node:readline')
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')

let activePromptId = null
let activeTimer = null

rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false } } })
    return
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-fixture-1' } })
    return
  }
  if (msg.method === 'session/cancel') {
    if (activeTimer) {
      clearTimeout(activeTimer)
      activeTimer = null
    }
    if (activePromptId !== null) {
      const id = activePromptId
      activePromptId = null
      send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } })
    }
    return
  }
  if (msg.method === 'session/prompt') {
    const promptText = (msg.params?.prompt ?? []).map(p => p.text ?? '').join(' ')
    if (/slow|cancel/i.test(promptText)) {
      activePromptId = msg.id
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: 'sess-fixture-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working...' } } },
      })
      activeTimer = setTimeout(() => {
        if (activePromptId === msg.id) {
          activePromptId = null
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
        }
      }, 3000)
      return
    }
    if (/late/i.test(promptText)) {
      const update = fields => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-fixture-1', update: fields } })
      update({ sessionUpdate: 'tool_call', toolCallId: 'late', title: 'bash', kind: 'execute', status: 'pending', rawInput: {} })
      update({ sessionUpdate: 'tool_call', toolCallId: 'never', title: 'edit', status: 'pending' })
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'late', status: 'in_progress', rawInput: { command: 'bun test' } })
      update({ sessionUpdate: 'usage_update', used: 9000, size: 200000 })
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'late', status: 'completed' })
    }
    else if (/tool/i.test(promptText)) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'sess-fixture-1',
          update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'read_file', rawInput: { path: 'README.md' }, status: 'completed' },
        },
      })
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'sess-fixture-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fixture ok' } } },
    })
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
  }
})
`
  writeFileSync(scriptPath, code, 'utf8')
  chmodSync(scriptPath, 0o755)
  return scriptPath
}

describe('ACP provider conformance and custom ACP registry', () => {
  const withFixture = async (options: { signedOut?: boolean }, run: (binaryPath: string, workspacePath: string) => Promise<void>) => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-acp-providers-'))
    try { await run(makeAcpFixture(dir, options), dir) }
    finally { rmSync(dir, { recursive: true, force: true }) }
  }

  it.each([CursorDriver, GrokDriver, AntigravityDriver])('reports a signed-out $kind', driver =>
    withFixture({ signedOut: true }, async (binaryPath, workspacePath) => {
      expect((await driver.probe({ workspacePath, binaryPath })).status).toBe('unauthenticated')
      expect((await driver.probe({ workspacePath, binaryPath: join(workspacePath, 'no-such-bin') })).status).toBe('unavailable')
    }))

  it.each([CursorDriver, GrokDriver, OpenCodeDriver, AntigravityDriver, FxDriver])('runs a tool-call turn with $kind', driver =>
    withFixture({}, async (binaryPath, workspacePath) => {
      expect(resolveDriver(driver.kind)).toBe(driver)
      expect((await driver.probe({ workspacePath, binaryPath })).status).toBe('ready')
      const instance = await driver.create({ workspacePath, binaryPath })
      try {
        const events = []
        for await (const event of instance.startTurn({ text: 'run a tool check' })) events.push(event)
        expect(events.some(event => event.type === 'tool-call-begin')).toBe(true)
        expect(events.some(event => event.type === 'tool-call-end' && event.ok)).toBe(true)
        expect(events.some(event => event.type === 'assistant-delta' && event.text.includes('fixture ok'))).toBe(true)
        expect(events.filter(event => event.type === 'turn-complete' || event.type === 'error')).toHaveLength(1)
      }
      finally { await instance.stop() }
    }))

  it('shows a call once its arguments arrive, and how full the context is', () =>
    withFixture({}, async (binaryPath, workspacePath) => {
      const instance = await OpenCodeDriver.create({ workspacePath, binaryPath })
      try {
        const events = []
        for await (const event of instance.startTurn({ text: 'late arguments' })) events.push(event)
        expect(events.filter(event => event.type.startsWith('tool-call') || event.type === 'context-usage')).toEqual([
          { type: 'tool-call-begin', callId: 'late', toolName: 'bash', args: { command: 'bun test' } },
          { type: 'context-usage', usage: { usedTokens: 9000, maxTokens: 200_000 } },
          { type: 'tool-call-end', callId: 'late', ok: true },
          { type: 'tool-call-begin', callId: 'never', toolName: 'edit', args: {} },
        ])
      }
      finally { await instance.stop() }
    }))

  it('passes the conformance suite over the shared ACP client', () =>
    withFixture({}, async (binaryPath, workspacePath) => {
      const report = await runConformance({
        kind: 'cursor',
        probe: config => CursorDriver.probe({ ...config, binaryPath }),
        create: config => CursorDriver.create({ ...config, binaryPath }),
      }, workspacePath)
      expect(report.passed).toBe(true)
    }))

  it('starts Antigravity and fx with the arguments and model options their CLIs document', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-acp-launch-'))
    try {
      const log = join(dir, 'calls.jsonl')
      const bin = join(dir, 'recorder.mjs')
      writeFileSync(bin, `#!${process.execPath}
import { appendFileSync } from 'node:fs'
const record = value => appendFileSync(${JSON.stringify(log)}, JSON.stringify(value) + '\\n')
record({ args: process.argv.slice(2) })
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n')
for await (const line of console) {
  const { id, method, params } = JSON.parse(line)
  if (method === 'session/set_config_option') record({ configId: params.configId, value: params.value })
  if (id === undefined) continue
  if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: {} } })
  else if (method === 'session/new') send({ id, result: { sessionId: 'recorded' } })
  else if (method === 'session/prompt') send({ id, result: { stopReason: 'end_turn' } })
  else send({ id, result: {} })
}
`)
      chmodSync(bin, 0o755)
      const calls = async (driver: typeof FxDriver, model: string) => {
        writeFileSync(log, '')
        const instance = await driver.create({ workspacePath: dir, binaryPath: bin, model })
        try {
          const types: string[] = []
          for await (const event of instance.startTurn({ text: 'hello' })) types.push(event.type)
          expect(types).toContain('turn-complete')
        }
        finally {
          await instance.stop()
        }
        return readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      }
      expect(await calls(AntigravityDriver, 'default')).toEqual([{ args: ['acp'] }])
      expect(await calls(AntigravityDriver, 'gemini')).toEqual([{ args: ['acp'] }, { configId: 'model', value: 'gemini' }])
      expect(await calls(FxDriver, 'default')).toEqual([{ args: ['acp'] }])
      expect(await calls(FxDriver, 'grok')).toEqual([{ args: ['acp', '--model', 'grok'] }])
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('registers, serializes, probes, and runs custom ACP agents', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-custom-acp-'))
    try {
      const bin = makeAcpFixture(dir)
      const registry = new AcpAgentRegistry()
      registry.register({
        id: 'acme-coder',
        name: 'Acme Coder',
        binary: bin,
        args: ['acp'],
        modelFlag: '--model',
        authProbeArgs: ['status'],
        loggedOutPattern: 'not logged in',
      })
      const restored = AcpAgentRegistry.fromJSON(registry.toJSON())
      expect(restored.list()).toHaveLength(1)
      const driver = restored.resolveDriver('acme-coder')!
      expect((await driver.probe({ workspacePath: dir })).status).toBe('ready')
      const instance = await driver.create({ workspacePath: dir, model: 'acme-v1' })
      try {
        const events = []
        for await (const ev of instance.startTurn({ text: 'hello' })) events.push(ev)
        expect(events.some(ev => ev.type === 'turn-complete')).toBe(true)
      }
      finally {
        await instance.stop()
      }
      expect(restored.remove('acme-coder')).toBe(true)
      expect(restored.list()).toEqual([])
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
