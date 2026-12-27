import type { Options, Query } from '@anthropic-ai/claude-agent-sdk'
import type { ProviderEvent } from '../src/types'
import { describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CursorDriver } from '../src/acp'
import { ClaudeInstance } from '../src/claude'
import { CodexDriver } from '../src/codex'
import { endProcess, STOP_TIMEOUT } from '../src/process-exit'

/**
 * Stop has to end the turn whatever the agent does. The thread's next message
 * waits for the current turn, so an agent that never answers would block it.
 */

const alive = (pid: number) => {
  try { return process.kill(pid, 0) }
  catch { return false }
}

async function withAgent(source: string, run: (agent: { binaryPath: string, workspacePath: string, frames: () => any[], pids: () => number[] }) => Promise<void>) {
  const workspacePath = mkdtempSync(join(tmpdir(), 'harness-stop-'))
  const binaryPath = join(workspacePath, 'agent')
  const log = join(workspacePath, 'frames.log')
  const frames = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
  const pids = () => frames().filter(frame => frame.pid).map(frame => frame.pid)
  writeFileSync(binaryPath, `#!${process.execPath}
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const record = frame => appendFileSync(${JSON.stringify(log)}, JSON.stringify(frame) + '\\n')
const send = frame => console.log(JSON.stringify({ jsonrpc: '2.0', ...frame }))
if (process.argv.includes('--version')) { console.log('1.0.0'); process.exit(0) }
record({ pid: process.pid })
createInterface({ input: process.stdin }).on('line', (line) => {
  const frame = JSON.parse(line)
  record(frame)
  const reply = result => send({ id: frame.id, result })
  ${source}
})
`, { mode: 0o755 })
  try { await run({ binaryPath, workspacePath, frames, pids }) }
  finally {
    for (const pid of pids()) if (alive(pid)) process.kill(pid, 'SIGKILL')
    rmSync(workspacePath, { recursive: true, force: true })
  }
}

async function collect(events: AsyncIterable<ProviderEvent>, on: (event: ProviderEvent) => void): Promise<ProviderEvent[]> {
  const seen: ProviderEvent[] = []
  for await (const event of events) {
    seen.push(event)
    on(event)
  }
  return seen
}

const acp = `
  if (frame.method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: {} })
  if (frame.method === 'session/new') reply({ sessionId: 'one' })
  if (frame.method === 'session/prompt') {
    globalThis.prompt = frame.id
    send({ id: 900, method: 'session/request_permission', params: { sessionId: 'one', toolCall: { title: 'rm' }, options: [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }] } })
  }`

describe('stopping an ACP agent', () => {
  it('answers the approval it waits for, so the turn can end', async () => {
    await withAgent(`${acp}
  if (frame.id === 900) send({ id: globalThis.prompt, result: { stopReason: 'cancelled' } })`, async ({ binaryPath, workspacePath, frames, pids }) => {
      const instance = await CursorDriver.create({ binaryPath, workspacePath })
      let stopped: Promise<void> | undefined
      const started = performance.now()
      await collect(instance.startTurn({ text: 'go' }), (event) => {
        if (event.type === 'approval-request') stopped = instance.interrupt()
      })
      await stopped
      expect(performance.now() - started).toBeLessThan(STOP_TIMEOUT)
      expect(frames().find(frame => frame.id === 900)?.result).toEqual({ outcome: { outcome: 'cancelled' } })
      // It cooperated, so the conversation stays open for the next message.
      expect(alive(pids()[0]!)).toBe(true)
      await instance.stop()
      expect(alive(pids()[0]!)).toBe(false)
    })
  }, 15_000)

  it('closes one that ignores the cancellation and SIGTERM', async () => {
    await withAgent(`process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); ${acp}`, async ({ binaryPath, workspacePath, pids }) => {
      const instance = await CursorDriver.create({ binaryPath, workspacePath })
      let stopped: Promise<void> | undefined
      await collect(instance.startTurn({ text: 'go' }), (event) => {
        if (event.type === 'approval-request') stopped = instance.interrupt()
      })
      await stopped
      expect(alive(pids()[0]!)).toBe(false)
    })
  }, 20_000)

  it('starts over after a failed start instead of reusing the process', async () => {
    await withAgent(`
  if (frame.method === 'initialize') send({ id: frame.id, error: { code: -32603, message: 'license server unreachable' } })`, async ({ binaryPath, workspacePath, frames, pids }) => {
      const instance = await CursorDriver.create({ binaryPath, workspacePath })
      for (let turn = 1; turn <= 2; turn++) {
        const events = await collect(instance.startTurn({ text: 'go' }), () => {})
        expect(events).toEqual([{ type: 'error', message: 'license server unreachable' }])
        expect(pids()).toHaveLength(turn)
        expect(pids().some(alive)).toBe(false)
      }
      expect(frames().filter(frame => frame.method).map(frame => frame.method)).toEqual(['initialize', 'initialize'])
      await instance.stop()
    })
  }, 15_000)
})

describe('stopping Codex', () => {
  const codex = `
  if (frame.method === 'initialize') reply({})
  if (frame.method === 'thread/start') reply({ thread: { id: 'thread' } })
  if (frame.method === 'turn/start') {
    reply({ turn: { id: 'turn' } })
    send({ id: 900, method: 'item/commandExecution/requestApproval', params: { threadId: 'thread', turnId: 'turn', itemId: 'i', command: 'rm', availableDecisions: ['accept', 'cancel'] } })
  }`

  it('cancels the open approval and closes a process that never ends the turn', async () => {
    await withAgent(codex, async ({ binaryPath, workspacePath, frames, pids }) => {
      const instance = await CodexDriver.create({ binaryPath, workspacePath })
      let stopped: Promise<void> | undefined
      await collect(instance.startTurn({ text: 'go' }), (event) => {
        if (event.type === 'approval-request') stopped = instance.interrupt()
      })
      await stopped
      expect(frames().find(frame => frame.id === 900)?.result).toEqual({ decision: 'cancel' })
      expect(frames().some(frame => frame.method === 'turn/interrupt')).toBe(true)
      expect(alive(pids()[0]!)).toBe(false)
    })
  }, 20_000)
})

describe('stopping Claude', () => {
  it('starts with the Claude Code system prompt and closes a process that ignores the interrupt', async () => {
    let options: Options | undefined
    let closed = 0
    const running = Promise.withResolvers<void>()
    const instance = new ClaudeInstance({ workspacePath: tmpdir() }, (input) => {
      options = input.options
      const end = Promise.withResolvers<void>()
      const stream = (async function* () {
        running.resolve()
        await end.promise
      })()
      return Object.assign(stream, { close() { closed++; end.resolve() }, interrupt: () => new Promise<void>(() => {}) }) as unknown as Query
    })
    const turn = collect(instance.startTurn({ text: 'go' }), () => {})
    await running.promise
    expect(options?.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code' })

    const started = performance.now()
    const stopped = instance.stop()
    await turn
    // The visible turn ends at once. The process gets a moment to do the same.
    expect(performance.now() - started).toBeLessThan(1000)
    await stopped
    expect(closed).toBeGreaterThan(0)
  }, 15_000)
})

it('does not wait for a program that never started', async () => {
  const { spawn } = await import('node:child_process')
  const child = spawn('/nonexistent-harness-agent')
  child.on('error', () => {})
  await endProcess(child)
})
