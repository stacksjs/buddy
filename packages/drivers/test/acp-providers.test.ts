import { describe, expect, it } from 'bun:test'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CursorDriver, GrokDriver, OpenCodeDriver } from '../src/acp'
import { AcpAgentRegistry } from '../src/acp-registry'
import { runConformance } from '../src/conformance'
import { AntigravityDriver, FxDriver, MuseDriver } from '../src/extra-providers'
import { resolveDriver } from '../src/registry'

/**
 * Create a self-contained executable fixture CLI speaking ACP over stdio.
 * Supports `--version`, auth probes (`status`, `models`, `login --status`),
 * `initialize`, `session/new`, `session/prompt`, `session/cancel`, and tool calls.
 */
function makeAcpFixture(dir: string, options: { signedOut?: boolean } = {}): string {
  const scriptPath = join(dir, 'fake-acp-cli.mjs')
  const code = `#!/usr/bin/env bun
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
    if (/tool/i.test(promptText)) {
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
  it('passes probe, signed-out, missing binary, and tool-call turns for Cursor, Grok, OpenCode, Antigravity, and fx', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-acp-providers-'))
    try {
      const readyBin = makeAcpFixture(dir)
      const signedOutDir = mkdtempSync(join(dir, 'signedout-'))
      const signedOutBin = makeAcpFixture(signedOutDir, { signedOut: true })

      // Signed-out and missing-binary probes report honestly.
      expect((await CursorDriver.probe({ workspacePath: dir, binaryPath: join(dir, 'no-such-bin') })).status).toBe('unavailable')
      expect((await CursorDriver.probe({ workspacePath: dir, binaryPath: signedOutBin })).status).toBe('unauthenticated')
      expect((await GrokDriver.probe({ workspacePath: dir, binaryPath: signedOutBin })).status).toBe('unauthenticated')
      expect((await AntigravityDriver.probe({ workspacePath: dir, binaryPath: signedOutBin })).status).toBe('unauthenticated')

      // All ACP drivers pass a full tool-call turn through the shared ACP client.
      for (const driver of [CursorDriver, GrokDriver, OpenCodeDriver, AntigravityDriver, FxDriver]) {
        expect(resolveDriver(driver.kind)).toBe(driver)
        const probe = await driver.probe({ workspacePath: dir, binaryPath: readyBin })
        expect(probe.status).toBe('ready')

        const instance = await driver.create({ workspacePath: dir, binaryPath: readyBin })
        try {
          const events = []
          for await (const ev of instance.startTurn({ text: 'run a tool check' })) {
            events.push(ev)
          }
          expect(events.some(ev => ev.type === 'tool-call-begin')).toBe(true)
          expect(events.some(ev => ev.type === 'tool-call-end' && ev.ok)).toBe(true)
          expect(events.some(ev => ev.type === 'assistant-delta' && ev.text.includes('fixture ok'))).toBe(true)
          expect(events.filter(ev => ev.type === 'turn-complete' || ev.type === 'turn-error')).toHaveLength(1)
        }
        finally {
          await instance.stop()
        }
      }

      // Full conformance suite passes against CursorDriver backed by the ACP fixture.
      const report = await runConformance({
        kind: 'cursor',
        probe: cfg => CursorDriver.probe({ ...cfg, binaryPath: readyBin }),
        create: cfg => CursorDriver.create({ ...cfg, binaryPath: readyBin }),
      }, dir)
      expect(report.passed).toBe(true)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('starts Antigravity and fx with the arguments and model options their CLIs document', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-acp-launch-'))
    try {
      const log = join(dir, 'calls.jsonl')
      const bin = join(dir, 'recorder.mjs')
      writeFileSync(bin, `#!/usr/bin/env bun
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

  it('reports an installed Muse Code as unsupported instead of ready', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-muse-'))
    try {
      const bin = makeAcpFixture(dir)
      const probe = await MuseDriver.probe({ workspacePath: dir, binaryPath: bin })
      expect(probe.status).toBe('failed')
      expect(probe.message).toContain('cannot run Muse Code yet')
      expect((await MuseDriver.probe({ workspacePath: dir, binaryPath: join(dir, 'missing') })).status).toBe('unavailable')
      expect(resolveDriver('muse')).toBe(MuseDriver)
      await expect(MuseDriver.create({ workspacePath: dir, binaryPath: bin })).rejects.toThrow('cannot run Muse Code yet')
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
