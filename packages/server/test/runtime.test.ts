import type { Query } from '@anthropic-ai/claude-agent-sdk'
import type { ApprovalSelection, Command, HostSettings, InputAnswer, WorktreeSelection } from '@harness/contract'
import type { Driver, DriverConfig, ProviderEvent, ProviderInstance, StartTurnInput } from '@harness/drivers'
import type { HarnessServer, ServeOptions } from '../src/server'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Database } from 'bun:sqlite'
import { decode, defaultHostSettings, encode } from '@harness/contract'
import { ChatGptCredentialStore, CodexDriver, PREVIEW_THREAD_ENV } from '@harness/drivers'
import { derivedId, reduce, workspaceSettings } from '@harness/engine'
import { ClaudeInstance } from '../../drivers/src/claude'
import { addSavedProvider, removeSavedProvider, renameSavedProvider, setSavedProviderEnabled } from '../src/provider-instances'
import { ProviderRuntime } from '../src/runtime'
import { serve as serveHarness } from '../src/server'

/**
 * A recorded-transcript driver (PLAN.md §13): every driver ships one so its
 * behaviour is reproducible without the real CLI. This one also lets a test
 * hold a turn open, which is how the approval round-trip is exercised.
 */
function fakeDriver(script: ProviderEvent[], hooks: {
  onInterrupt?: () => void
  onApproval?: (choice?: ApprovalSelection) => void
  gate?: Promise<void>
} = {}): { driver: Driver, approvals: Array<{ requestId: string, allow: boolean }> } {
  const approvals: Array<{ requestId: string, allow: boolean }> = []

  const instance: ProviderInstance = {
    async *startTurn() {
      for (const event of script) {
        yield event
        // Park after an approval request so the turn is still open when the
        // client answers — the real shape of a blocked tool call.
        if (event.type === 'approval-request' && hooks.gate) await hooks.gate
      }
    },
    async interrupt() { hooks.onInterrupt?.() },
    async respondApproval(requestId, allow, _reason, choice) {
      approvals.push({ requestId, allow })
      hooks.onApproval?.(choice)
    },
    async stop() {},
  }

  return {
    approvals,
    driver: {
      kind: 'claude',
      async probe() { return { status: 'ready' } },
      async create() { return instance },
    },
  }
}

let dir: string
let harness: HarnessServer
let port: number

async function serve(options: ServeOptions): Promise<HarnessServer> {
  // Let the OS choose the first listener. Keep that address on restart so
  // clients with the original endpoint exercise the real reconnect path.
  const host = await serveHarness({ ...options, port: options.port || port })
  port = host.server.port!
  return host
}

function prepareDatabase(path: string): void {
  const db = new Database(path)
  // Mirrors the migrated schema, including `PRAGMA foreign_keys = ON` — the
  // store enables it, and a test schema without the pragma silently tolerates
  // constraint violations that production rejects.
  db.exec('PRAGMA foreign_keys = ON')
  db.exec(`CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)`)
  db.exec(`CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)`)
  db.exec(`CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL,
    type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER,
    created_at TEXT, updated_at TEXT, uuid TEXT
  )`)
  db.exec(`CREATE TABLE command_receipts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER,
    created_at TEXT, updated_at TEXT, uuid TEXT
  )`)
  db.close()
}

/** The most a test waits for something that should arrive. It goes on as soon as it does. */
const arrival = 30_000

class Client {
  private socket: WebSocket
  events: any[] = []

  private constructor(socket: WebSocket) {
    this.socket = socket
    socket.binaryType = 'arraybuffer'
    socket.onmessage = e => this.events.push(decode(new Uint8Array(e.data as ArrayBuffer)))
  }

  static async connect(url: string, token?: string, origin?: string): Promise<Client> {
    const headers = {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(origin ? { origin } : {}),
    }
    const socket = new WebSocket(url, { headers } as never)
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve()
      socket.onerror = () => reject(new Error('connect failed'))
    })
    return new Client(socket)
  }

  send(frame: unknown): void { this.socket.send(encode(frame)) }

  /** Every event payload of a given type seen so far. */
  payloads(type: string): any[] {
    return this.events.filter(f => f?.t === 'event' && f.event.payload.type === type).map(f => f.event.payload)
  }

  private async waitForFrame(predicate: (frame: any) => boolean, timeoutMs: number): Promise<any> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const found = this.events.find(predicate)
      if (found) return found
      await Bun.sleep(10)
    }
    return null
  }

  async waitFor(type: string, timeoutMs = arrival, matches?: (payload: any) => boolean): Promise<any> {
    const frame = await this.waitForFrame(frame => frame?.t === 'event' && frame.event.payload.type === type
      && (!matches || matches(frame.event.payload)), timeoutMs)
    return frame?.event.payload ?? null
  }

  waitForDispatch(id: string): Promise<{ t: 'dispatched' | 'rejected', replayed?: boolean } | null> {
    return this.waitForFrame(frame => (frame?.t === 'dispatched' || frame?.t === 'rejected') && frame.id === id, arrival)
  }

  waitForRejection(id: string): Promise<unknown> {
    return this.waitForFrame(frame => frame?.t === 'rejected' && frame.id === id, arrival)
  }

  async readSettings(): Promise<HostSettings | null> {
    this.send({ t: 'read-settings' })
    const frame = await this.waitForFrame(frame => frame?.t === 'host-settings', arrival)
    return frame?.settings ?? null
  }

  /** The host's own answers and one project's, which travel apart. */
  async readProjectSettings(workspaceId: number): Promise<{ settings: HostSettings, projectSettings: Partial<HostSettings> } | null> {
    this.send({ t: 'read-settings', workspaceId })
    const frame = await this.waitForFrame(frame => frame?.t === 'host-settings' && frame.workspaceId === workspaceId, arrival)
    return frame ? { settings: frame.settings, projectSettings: frame.projectSettings } : null
  }

  /** The host's own answers and one profile's, which travel apart too. */
  async readProfileSettings(profileId: number): Promise<{ settings: HostSettings, profileSettings: Partial<HostSettings> } | null> {
    this.send({ t: 'read-settings', profileId })
    const frame = await this.waitForFrame(frame => frame?.t === 'host-settings' && frame.profileId === profileId, arrival)
    return frame ? { settings: frame.settings, profileSettings: frame.profileSettings } : null
  }

  async subscribeCreatedSession(id: string): Promise<number> {
    const receipt = await this.waitForFrame(frame => (frame?.t === 'dispatched' || frame?.t === 'rejected') && frame.id === id, 5000)
    if (receipt?.t !== 'dispatched') throw new Error(receipt?.message ?? 'Session creation was not acknowledged')
    const sessionId = derivedId(id)
    this.send({ t: 'subscribe', sessionId })
    const subscribed = await this.waitForFrame(frame => frame?.t === 'subscribed' && frame.sessionId === sessionId, 5000)
    if (!subscribed) throw new Error('Session subscription was not acknowledged')
    return sessionId
  }

  close(): void { this.socket.close() }
}

async function bootstrap(client: Client, workspace: string = dir, isolate = false, worktree?: WorktreeSelection, driverKind: Driver['kind'] = 'claude'): Promise<{ sessionId: number }> {
  client.send({ t: 'dispatch', envelope: { id: 'c_p', at: 1, command: { type: 'profile.create', name: 'P' } } })
  const profileId = derivedId('c_p')
  client.send({
    t: 'dispatch',
    envelope: { id: 'c_w', at: 2, command: { type: 'workspace.add', profileId, path: workspace } },
  })
  const workspaceId = derivedId('c_w')
  client.send({
    t: 'dispatch',
    envelope: { id: 'c_t', at: 3, command: { type: 'workspace.trust', workspaceId, trusted: true } },
  })
  client.send({
    t: 'dispatch',
    envelope: { id: 'c_s', at: 4, command: { type: 'session.create', workspaceId, driverKind, isolate, ...(worktree && { worktree }) } },
  })
  return { sessionId: await client.subscribeCreatedSession('c_s') }
}

/** Bootstrap, but asking for a checkout of its own. */
function bootstrapIsolated(client: Client, workspace: string): Promise<{ sessionId: number }> {
  return bootstrap(client, workspace, true)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'harness-runtime-'))
  prepareDatabase(join(dir, 'test.sqlite'))
  port = 0
})

afterEach(() => {
  try { harness.stop() }
  catch { /* already stopped */ }
  rmSync(dir, { recursive: true, force: true })
})

it('replays Claude subagent status and keeps child replies out of the parent transcript', async () => {
  const databasePath = join(dir, 'test.sqlite')
  const task = { taskId: 'worker', providerSessionId: 'claude-native-thread' }
  const script: ProviderEvent[] = [
    { type: 'session-bound', providerSessionId: task.providerSessionId },
    { type: 'subagent-update', update: { ...task, kind: 'started', parentCallId: 'launch', title: 'Review notes' } },
    { type: 'subagent-update', update: { ...task, kind: 'started', parentCallId: 'launch', title: 'Review notes' } },
    { type: 'tool-call-begin', callId: 'read', parentCallId: 'launch', toolName: 'Read', args: {} },
    { type: 'subagent-delta', parentCallId: 'launch', text: 'Worker ' },
    { type: 'subagent-delta', parentCallId: 'launch', text: 'reply' },
    { type: 'tool-call-end', callId: 'read', ok: true },
    { type: 'subagent-update', update: { ...task, kind: 'changed', status: 'completed', summary: 'Checked the notes' } },
    { type: 'subagent-update', update: { ...task, kind: 'changed', status: 'running', summary: 'Late progress' } },
    { type: 'assistant-delta', text: 'Parent reply' },
    { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 },
  ]
  const { driver } = fakeDriver(script)
  harness = await serve({ port: 0, databasePath, resolveDriver: () => driver })
  const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
  let sessionId: number
  try {
    sessionId = (await bootstrap(client)).sessionId
    client.send({ t: 'dispatch', envelope: { id: 'forged-subagent', at: 5, command: {
      type: 'thread.subagent.update', sessionId, turnId: 1, update: { ...task, kind: 'started' },
    } } })
    expect(await client.waitForRejection('forged-subagent')).toBeTruthy()
    client.send({ t: 'dispatch', envelope: { id: 'start-subagent', at: 5, command: {
      type: 'session.turn.start', sessionId, text: 'Ask a worker to review the notes',
    } } })
    expect(await client.waitFor('turn.completed', 30_000)).toBeTruthy()
    expect(client.payloads('subagent.updated').map(event => event.subagent.status)).toEqual(['running', 'completed'])
    expect(client.payloads('assistant.delta').map(event => event.text)).toEqual(['Parent reply'])
    expect(client.payloads('tool.call.began')[0]).toMatchObject({ callId: 'read', parentCallId: 'launch' })

    // The provider can reopen its task under a new launch call on a later turn.
    script.splice(0, script.length,
      { type: 'session-bound', providerSessionId: task.providerSessionId },
      { type: 'subagent-update', update: { ...task, kind: 'started', parentCallId: 'message', title: 'Review notes' } },
      { type: 'subagent-update', update: { ...task, kind: 'changed', status: 'stopped', summary: 'Stopped on request' } },
      { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 },
    )
    client.send({ t: 'dispatch', envelope: { id: 'resume-subagent', at: 6, command: {
      type: 'session.turn.start', sessionId, text: 'Resume the worker',
    } } })
    const origin = client.payloads('subagent.updated')[0].turnId
    expect(await client.waitFor('turn.completed', 30_000, event => event.turnId !== origin)).toBeTruthy()
    expect(client.payloads('subagent.updated').map(event => [event.turnId, event.subagent.status]))
      .toEqual([[origin, 'running'], [origin, 'completed'], [origin, 'running'], [origin, 'stopped']])

    const resumed = client.payloads('turn.completed').at(-1).turnId
    script.splice(0, script.length,
      { type: 'session-bound', providerSessionId: 'other-native-conversation' },
      { type: 'subagent-delta', parentCallId: 'launch', text: 'Different conversation private reply' },
      { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 },
    )
    client.send({ t: 'dispatch', envelope: { id: 'switch-after-subagent', at: 7, command: {
      type: 'session.turn.start', sessionId, text: 'Open another conversation',
    } } })
    expect(await client.waitFor('turn.completed', 30_000, event => event.turnId !== origin && event.turnId !== resumed)).toBeTruthy()
  }
  finally { client.close() }

  harness.stop()
  harness = await serve({ port: 0, databasePath, resolveDriver: () => driver })
  const turns = harness.engine.current.sessions.get(sessionId)?.turns
  expect(turns?.[0]).toMatchObject({
    response: 'Parent reply',
    subagents: [{ ...task, status: 'stopped', parentCallId: 'message', summary: 'Stopped on request' }],
    subagentReplies: [{ parentCallId: 'launch', text: 'Worker reply' }],
    toolCalls: [{ callId: 'read', ok: true, parentCallId: 'launch' }],
  })
  expect(turns?.[1]?.subagents).toBeUndefined()

  const parent = `http://127.0.0.1:${port}/s/${sessionId}`
  const child = `${parent}/subagents/${turns?.[0]?.id}/worker`
  const previousCwd = process.cwd()
  try {
    process.chdir(join(import.meta.dir, '../../..'))
    const rendered = await fetch(child)
    const html = await rendered.text()
    expect(rendered.status).toBe(200)
    expect(rendered.headers.get('cache-control')).toBe('private, no-store')
    expect(html).toContain('Worker reply')
    expect(html).toContain('Stopped on request')
    expect(html).toContain(`href="/s/${sessionId}#turn-${turns?.[0]?.id}"`)
    expect(html).not.toContain('Parent reply')
    expect(html).not.toContain('Different conversation private reply')
    expect((await fetch(`${child}-missing`)).status).toBe(404)
    expect((await fetch(child.replace(`/s/${sessionId}/`, '/s/99/'))).status).toBe(404)
    expect((await fetch(child, { headers: { origin: 'https://cross-origin.invalid' } })).status).toBe(403)
  }
  finally { process.chdir(previousCwd) }
}, 120_000)

it('persists late child activity after the root result and rejects it after the next turn', async () => {
  const databasePath = join(dir, 'test.sqlite')
  const task = { taskId: 'background-worker', providerSessionId: 'claude-background-fixture' }
  let report: StartTurnInput['onBackgroundSubagent']
  let adopt: StartTurnInput['onNativeSubagentContinuation']
  let observing = false
  let stopRequested = false
  let stopAttempts = 0
  const driver: Driver = {
    kind: 'claude',
    async probe() { return { status: 'ready' } },
    async create() {
      return {
        async *startTurn(input) {
          yield { type: 'session-bound', providerSessionId: task.providerSessionId }
          if (input.text === 'Launch worker') {
            report = input.onBackgroundSubagent
            adopt = input.onNativeSubagentContinuation
            observing = true
            yield { type: 'subagent-update', update: { ...task, kind: 'started', parentCallId: 'launch', title: 'Read notes' } }
            yield { type: 'tool-call-begin', callId: 'read', parentCallId: 'launch', toolName: 'Read', args: {} }
          }
          yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
        },
        hasBackgroundSubagents: () => observing,
        subagentStopState: () => observing ? stopRequested ? 'requested' : 'available' : undefined,
        async stopSubagent(launch) {
          expect(launch).toEqual({ ...task, parentCallId: 'launch' })
          stopAttempts++
          stopRequested = true
          return true
        },
        async respondApproval() {},
        async interrupt() {},
        async stop() {},
      }
    },
  }
  harness = await serve({ port: 0, databasePath, resolveDriver: () => driver })
  const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
  const previousCwd = process.cwd()
  try {
    process.chdir(join(import.meta.dir, '../../..'))
    const { sessionId } = await bootstrap(client)
    const send = (id: string, text: string) => client.send({ t: 'dispatch', envelope: {
      id, at: 5, command: { type: 'session.turn.start', sessionId, text },
    } })
    send('start-background', 'Launch worker')
    const root = await client.waitFor('turn.completed')
    expect(root).toBeTruthy()
    expect(report).toBeDefined()
    const child = `http://127.0.0.1:${port}/s/${sessionId}/subagents/${root.turnId}/${task.taskId}`
    async function childPage() {
      const response = await fetch(child)
      expect(response.status).toBe(200)
      return response.text()
    }
    const stop = (origin = new URL(child).origin, launch = 'launch') => fetch(
      child + '?' + new URLSearchParams({ turn: String(root.turnId), launch }),
      { method: 'POST', headers: { origin }, redirect: 'manual' },
    )
    expect(await childPage()).toContain('Stop subagent')
    expect((await stop('https://example.com')).status).toBe(403)
    expect((await stop(undefined, 'previous-launch')).status).toBe(409)
    expect(stopAttempts).toBe(0)
    expect((await stop()).status).toBe(303)
    expect(stopAttempts).toBe(1)
    expect(await childPage()).toContain('Stop requested.')
    const fragmentResponse = await fetch(child + '?view=activity')
    expect(fragmentResponse.status).toBe(200)
    expect(fragmentResponse.headers.get('cache-control')).toBe('private, no-store')
    const fragment = await fragmentResponse.text()
    expect(fragment).toContain('data-subagent-heading')
    expect(fragment).toContain('Stop requested.')
    expect(fragment).not.toContain('data-subagent-transcript')
    expect((await fetch(child + '?view=activity', { headers: { origin: 'https://cross-origin.invalid' } })).status).toBe(403)
    expect(await childPage()).toMatch(/>Running<\/span>/)
    observing = false
    expect(await childPage()).toMatch(/>Result unavailable<\/span>/)
    observing = true
    expect(await report?.(task.providerSessionId, { type: 'tool-call-end', callId: 'read', ok: true })).toBe(true)
    expect(await childPage()).toMatch(/>Completed<\/span>/)
    expect(await report?.('wrong-native-session', { type: 'subagent-delta', parentCallId: 'launch', text: 'Foreign reply' })).toBe(false)
    expect(await report?.(task.providerSessionId, { type: 'subagent-delta', parentCallId: 'launch', text: 'Late child reply' })).toBe(true)
    expect(await report?.(task.providerSessionId, {
      type: 'subagent-update', update: { ...task, kind: 'changed', status: 'stopped', summary: 'Read after root' },
    })).toBe(true)
    expect(await client.waitFor('subagent.delta')).toMatchObject({ turnId: root.turnId, text: 'Late child reply' })
    expect(await client.waitFor('subagent.updated', arrival, p => p.subagent.status === 'stopped')).toMatchObject({ turnId: root.turnId })

    expect(await childPage()).toMatch(/>Stopped<\/p>/)
    expect(await childPage()).not.toContain('Stop requested.')
    expect((await stop()).status).toBe(409)
    expect(stopAttempts).toBe(1)
    const continuation = (async function* (): AsyncIterable<ProviderEvent> {
      yield { type: 'assistant-delta', text: 'Unexpected wake' }
    })()
    expect(await adopt?.(task.providerSessionId, task.taskId, continuation)).toBe(false)
    send('another-foreground', 'New prompt')
    expect(await client.waitFor('turn.completed', arrival, p => p.turnId !== root.turnId)).toBeTruthy()
    expect(await report?.(task.providerSessionId, { type: 'subagent-delta', parentCallId: 'launch', text: 'Stale child reply' })).toBe(false)
    expect(harness.engine.current.sessions.get(sessionId)?.turns[0]?.subagentReplies)
      .toEqual([{ parentCallId: 'launch', text: 'Late child reply' }])
  }
  finally {
    process.chdir(previousCwd)
    client.close()
  }
}, 120_000)

it('drains a compatible queued prompt without closing the SDK stream of its background child', async () => {
  const databasePath = join(dir, 'test.sqlite')
  const releaseRoot = Promise.withResolvers<void>()
  const task = { type: 'system', session_id: 'retained-claude', task_id: 'child', tool_use_id: 'launch' }
  let queries = 0
  const driver: Driver = {
    kind: 'claude',
    async probe() { return { status: 'ready' } },
    async create(config) {
      return new ClaudeInstance(config, ({ prompt }) => {
        queries++
        return {
          async *[Symbol.asyncIterator]() {
            const prompts = (prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]()
            const result = { type: 'result', subtype: 'success', session_id: task.session_id,
              usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0 }
            expect(await prompts.next()).toMatchObject({ value: { message: { content: 'Launch worker' } } })
            yield { ...task, subtype: 'task_started', task_type: 'local_agent', description: 'Read notes' }
            await releaseRoot.promise
            yield { ...result, result: 'Worker launched' }
            expect(await prompts.next()).toMatchObject({ value: { message: { content: 'Queued follow-up' } } })
            yield { type: 'assistant', session_id: task.session_id, parent_tool_use_id: 'launch',
              message: { content: [{ type: 'text', text: 'Child reply after the follow-up' }] } }
            yield { ...task, subtype: 'task_notification', status: 'completed', summary: 'Done' }
            yield { ...result, result: 'Follow-up reply' }
          },
          close() {},
        } as unknown as Query
      })
    },
  }
  harness = await serve({ port: 0, databasePath, resolveDriver: () => driver })
  const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
  try {
    const { sessionId } = await bootstrap(client)
    client.send({ t: 'dispatch', envelope: { id: 'retained-launch', at: 5, command: {
      type: 'session.turn.start', sessionId, text: 'Launch worker',
    } } })
    const child = await client.waitFor('subagent.updated')
    client.send({ t: 'dispatch', envelope: { id: 'retained-follow-up', at: 6, command: {
      type: 'session.queue.add', sessionId, text: 'Queued follow-up',
    } } })
    await client.waitFor('queue.added')
    releaseRoot.resolve()
    const next = await client.waitFor('turn.completed', arrival, p => p.turnId !== child.turnId)
    expect(next.finalResponse).toBe('Follow-up reply')
    expect(queries).toBe(1)
    expect(await client.waitFor('subagent.delta')).toMatchObject({ turnId: child.turnId, text: 'Child reply after the follow-up\n\n' })
    const session = harness.engine.current.sessions.get(sessionId)
    expect(session?.turns.map(turn => [turn.prompt, turn.response, turn.status])).toEqual([
      ['Launch worker', 'Worker launched', 'complete'],
      ['Queued follow-up', 'Follow-up reply', 'complete'],
    ])
    expect(session?.turns[0]?.subagents?.[0]?.status).toBe('completed')
    expect(session?.turns[1]?.subagents).toBeUndefined()
    expect(session?.followUps.entries).toEqual([])
  }
  finally {
    releaseRoot.resolve()
    client.close()
  }
}, 120_000)

describe('MCP servers for a thread', () => {
  it('restarts the agent, in the same conversation, only when its servers changed', async () => {
    const launches: string[][] = []
    const hidden: Array<string[] | undefined> = []
    const texts: string[] = []
    const resumes: Array<string | undefined> = []
    harness = await serve({ port, databasePath: join(dir, 'test.sqlite'), resolveDriver: () => ({
      kind: 'claude',
      async probe() { return { status: 'ready' } },
      async create(config) {
        launches.push((config.mcpServers ?? []).map(server => server.name))
        hidden.push(config.hiddenSkills)
        return {
          availableSkills: () => ['net-mend', 'tide-check'].filter(name => !config.hiddenSkills?.includes(name)),
          async *startTurn(input) {
            resumes.push(input.providerSessionId)
            texts.push(input.text)
            if (!input.providerSessionId) yield { type: 'session-bound', providerSessionId: 'mcp-native-thread' }
            yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
          },
          async respondApproval() {},
          async interrupt() {},
          async stop() {},
        }
      },
    }) })
    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    try {
      const { sessionId } = await bootstrap(client)
      const { engine, runtime } = harness
      let next = 0
      const send = (command: Command) => engine.dispatch({ id: `mcp-${++next}`, at: Date.now(), command })
      const turn = async () => {
        await send({ type: 'session.turn.start', sessionId, text: 'Go' })
        await runtime.runTurn(sessionId, engine.current.sessions.get(sessionId)!.turns.at(-1)!.id, 'Go')
      }
      const profileId = [...engine.current.profiles.keys()][0]!
      for (const name of ['tracker', 'database']) await send({ type: 'mcp.add', profileId, name, transport: 'stdio', command: name })
      await turn()
      await turn()
      expect(launches).toEqual([['tracker', 'database']])
      await send({ type: 'session.mcp.set', sessionId, name: 'database', enabled: false })
      await turn()
      expect(launches).toEqual([['tracker', 'database'], ['tracker']])
      expect(resumes).toEqual([undefined, 'mcp-native-thread', 'mcp-native-thread'])
      // A hidden skill reaches the agent the same way, and what it listed stays known.
      await send({ type: 'session.skill.set', sessionId, name: 'net-mend', enabled: false })
      await turn()
      expect(hidden).toEqual([undefined, undefined, ['net-mend']])
      expect(texts.at(-1)).toStartWith('Go\n\nThe user turned these skills off for this thread.')
      expect(texts.at(-1)).toContain('listed earlier: net-mend.')
      await turn()
      expect(texts.at(-1)).toBe('Go')
      expect(hidden).toHaveLength(3)
      expect(runtime.availableSkills(sessionId)).toEqual(['tide-check', 'net-mend'])
      await runtime.stopSession(sessionId)
      expect(await (await fetch(`http://127.0.0.1:${port}/threads/commands?session=${sessionId}`)).json()).toMatchObject({ skills: ['tide-check', 'net-mend'] })
    }
    finally { client.close() }
  }, 20_000)
})

describe('thread permission policy', () => {
  it('snapshots project defaults, resumes with a changed mode and reapplies a lower host ceiling', async () => {
    const databasePath = join(dir, 'test.sqlite')
    const launches: unknown[] = []
    const resumes: Array<string | undefined> = []
    const driver: Driver = {
      kind: 'claude',
      async probe() { return { status: 'ready' } },
      async create(config) {
        launches.push({ mode: config.permissionMode, autoApprove: config.autoApprove })
        return {
          async *startTurn(input) {
            resumes.push(input.providerSessionId)
            if (!input.providerSessionId)
              yield { type: 'session-bound', providerSessionId: 'permission-native-thread' }
            if (config.permissionMode === 'full-access')
              yield { type: 'permission-fallback', fallback: { requested: 'full-access', effective: 'auto', reason: 'settings' } }
            yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
          },
          async respondApproval() {},
          async interrupt() {},
          async stop() {},
        }
      },
    }
    const options = { port, databasePath, resolveDriver: () => driver, autoApprove: true }
    harness = await serve(options)
    let client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    const send = (id: string, command: Command) => client.send({ t: 'dispatch', envelope: { id, at: Date.now(), command } })
    const workspaceId = derivedId('c_w')
    try {
      const legacy = (await bootstrap(client)).sessionId
      send('host-default', { type: 'settings.update', changes: { defaultPermissionMode: 'auto' } })
      expect(await client.waitForDispatch('host-default')).toMatchObject({ t: 'dispatched' })
      send('project-default', { type: 'settings.update', workspaceId, changes: { defaultPermissionMode: 'auto-accept-edits' } })
      expect(await client.waitForDispatch('project-default')).toMatchObject({ t: 'dispatched' })
      send('permission-thread', { type: 'session.create', workspaceId, driverKind: 'claude' })
      const sessionId = await client.subscribeCreatedSession('permission-thread')
      expect(harness.engine.current.sessions.get(legacy)?.permissionMode).toBeUndefined()
      expect(harness.engine.current.sessions.get(sessionId)?.permissionMode).toBe('auto-accept-edits')
      send('permission-first', { type: 'session.turn.start', sessionId, text: 'Review first' })
      expect(await client.waitForDispatch('permission-first')).toMatchObject({ t: 'dispatched' })
      const first = await client.waitFor('turn.completed')
      if (!first) throw new Error(JSON.stringify(client.events))
      expect(first.turnId).toBe(1)
      send('permission-mode-change', { type: 'session.permission.set', sessionId, mode: 'full-access' })
      expect(await client.waitFor('session.permission-changed')).toMatchObject({ mode: 'full-access' })
      send('permission-second', { type: 'session.turn.start', sessionId, text: 'Review again' })
      expect(await client.waitFor('turn.completed', arrival, event => event.turnId === 2)).toBeTruthy()
      const fallback = { requested: 'full-access', effective: 'auto', reason: 'settings' }
      expect(await client.waitFor('session.permission-fallback')).toMatchObject({ fallback })
      expect(launches).toEqual([{ mode: 'auto-accept-edits', autoApprove: false }, { mode: 'full-access', autoApprove: false }])
      expect(resumes).toEqual([undefined, 'permission-native-thread'])

      client.close()
      harness.stop()
      harness = await serve({ ...options, permissionCeiling: 'approval-required' })
      client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
      client.send({ t: 'subscribe', sessionId })
      expect(harness.engine.current.sessions.get(sessionId)).toMatchObject({ permissionMode: 'full-access', permissionFallback: fallback })
      send('above-permission-ceiling', { type: 'session.permission.set', sessionId, mode: 'auto' })
      expect(await client.waitForRejection('above-permission-ceiling')).toMatchObject({ message: expect.stringContaining('restricted') })
      send('permission-after-restart', { type: 'session.turn.start', sessionId, text: 'Review after restart' })
      expect(await client.waitFor('turn.completed', arrival, event => event.turnId === 3)).toBeTruthy()
      expect(launches.at(-1)).toEqual({ mode: 'approval-required', autoApprove: false })
      expect(resumes.at(-1)).toBe('permission-native-thread')
    }
    finally {
      client.close()
    }
  }, 40_000)

  it('keeps permission changes on the host while allowing paired clients to inherit a mode', async () => {
    const { driver } = fakeDriver([])
    harness = await serve({
      port,
      databasePath: join(dir, 'test.sqlite'),
      localTokenPath: join(dir, 'host-token'),
      remote: true,
      resolveDriver: () => driver,
    })
    const socket = `ws://127.0.0.1:${port}/ws`
    const access = harness.access!
    const paired = await access.redeem(access.openPairing().code, 'Permission fixture')
    if (!paired.ok) throw new Error('Fixture pairing failed.')
    const host = await Client.connect(socket, access.localToken)
    const device = await Client.connect(socket, paired.token)
    const send = (client: Client, id: string, command: Command) =>
      client.send({ t: 'dispatch', envelope: { id, at: Date.now(), command } })
    try {
      const { sessionId } = await bootstrap(host)
      const workspaceId = derivedId('c_w')
      send(host, 'paired-policy-default', { type: 'settings.update', workspaceId, changes: { defaultPermissionMode: 'approval-required' } })
      expect(await host.waitForDispatch('paired-policy-default')).toMatchObject({ t: 'dispatched' })
      const blocked: Record<string, Command> = {
        'paired-mode': { type: 'session.permission.set', sessionId, mode: 'full-access' },
        'paired-create-mode': { type: 'session.create', workspaceId, driverKind: 'claude', permissionMode: 'full-access' },
        'paired-project-mode': { type: 'settings.update', workspaceId, changes: { defaultPermissionMode: 'full-access' } },
        'paired-inherit-mode': { type: 'settings.update', workspaceId, changes: {}, inherit: ['defaultPermissionMode'] },
        'paired-sleep-preference': { type: 'settings.update', changes: { keepAwakeWhileAgentsWork: false } },
        'paired-update-preference': { type: 'settings.update', changes: { enableProviderUpdateChecks: false } },
        'paired-host-name': { type: 'settings.update', changes: { hostName: 'Renamed' } },
        'paired-restart-preference': { type: 'settings.update', changes: { continueThreadsAfterRestart: false } },
        'paired-project-restart-preference': { type: 'settings.update', workspaceId, changes: { continueThreadsAfterRestart: true } },
        'paired-restart-inherit': { type: 'settings.update', workspaceId, changes: {}, inherit: ['continueThreadsAfterRestart'] },
      }
      for (const [id, command] of Object.entries(blocked)) {
        send(device, id, command)
        expect(await device.waitForRejection(id)).toMatchObject({ message: expect.stringContaining('Harness host') })
      }
      send(device, 'paired-normal-thread', { type: 'session.create', workspaceId, driverKind: 'claude' })
      const created = await device.subscribeCreatedSession('paired-normal-thread')
      expect(harness.engine.current.sessions.get(created)?.permissionMode).toBe('approval-required')
      expect(harness.engine.current.sessions.get(sessionId)?.permissionMode).toBeUndefined()
    }
    finally {
      host.close()
      device.close()
    }
  }, 25_000)
})

describe('provider preview discovery', () => {
  it.skipIf(process.platform !== 'darwin' && (process.platform !== 'linux' || (!Bun.which('ss') && !Bun.which('lsof'))))(
    'lists only the thread’s development listener after its Codex turn settles',
    async () => {
      const binaryPath = join(dir, 'codex-preview-fixture')
      writeFileSync(join(dir, 'listener.js'), "const site = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('Fixture site') }); console.log(site.url.href)\n")
      writeFileSync(binaryPath, `#!${process.execPath}
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const threadId = 'native-preview'
const marker = '${PREVIEW_THREAD_ENV}'
let owner
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) continue
  const respond = result => console.log(JSON.stringify({ id, result }))
  if (method === 'thread/start') {
    owner = params.config?.['shell_environment_policy.set.' + marker]
    if (!owner || process.env[marker]) process.exit(1)
    respond({ thread: { id: threadId } })
  }
  else if (method === 'turn/start') {
    const urls = {}
    for (const [mode, args, env] of [
      ['owned', [], { ...process.env, [marker]: owner }],
      ['debugger', ['--remote-debugging-port=0'], { ...process.env, [marker]: owner }],
      ['argvOnly', [marker + '=' + owner], process.env],
    ]) {
      const child = Bun.spawn([process.execPath, 'listener.js', ...args], { stdout: 'pipe', env })
      appendFileSync('fixture-pids', child.pid + '\\n')
      for await (const chunk of child.stdout) {
        urls[mode] = new TextDecoder().decode(chunk).trim()
        break
      }
    }
    await Bun.write('fixture-sites.json', JSON.stringify(urls))
    const turnId = 'native-preview-turn'
    respond({ turn: { id: turnId } })
    console.log(JSON.stringify({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } }))
  }
  else respond({})
}
`, { mode: 0o755 })
      let owner: string | undefined
      const previewBrowserExecutable = process.env.HARNESS_TEST_PREVIEW_CHROMIUM
      harness = await serve({
        port, databasePath: join(dir, 'test.sqlite'), previewBrowserExecutable,
        remote: Boolean(previewBrowserExecutable), localTokenPath: join(dir, 'host-token'), resolveDriver: () => ({
          ...CodexDriver,
          async probe() { return { status: 'ready' } },
          create(config) {
            owner = config.previewOwner
            return CodexDriver.create({ ...config, binaryPath })
          },
        }),
      })
      const token = harness.access?.localToken
      const client = await Client.connect(`ws://127.0.0.1:${port}/ws`, token)
      const send = (id: string, command: Command) =>
        client.send({ t: 'dispatch', envelope: { id, at: 5, command } })
      const discover = (id: number) => fetch(`http://127.0.0.1:${port}/s/${id}/preview-servers`, {
        headers: token ? { authorization: 'Bearer ' + token } : {},
      }).then(response => response.json())
      const fixturePids = () => existsSync(join(dir, 'fixture-pids'))
        ? readFileSync(join(dir, 'fixture-pids'), 'utf8').trim().split('\n').filter(Boolean).map(Number)
        : []
      try {
        const { sessionId } = await bootstrap(client, dir, false, undefined, 'codex')
        send('other-thread', { type: 'session.create', driverKind: 'codex', workspaceId: derivedId('c_w') })
        expect(await client.waitForDispatch('other-thread')).toMatchObject({ t: 'dispatched' })
        send('start-development-server', { type: 'session.turn.start', sessionId, text: 'Start a local fixture site.' })
        expect(await client.waitFor('turn.completed', previewBrowserExecutable ? 15_000 : 3000)).toBeTruthy()
        expect(owner).toMatch(/^[a-f0-9]{64}$/u)
        expect(JSON.stringify(client.events)).not.toContain(owner!)
        const sites = await Bun.file(join(dir, 'fixture-sites.json')).json() as Record<string, string>
        expect(sites).toHaveProperty('argvOnly', expect.stringContaining('http://127.0.0.1:'))
        expect(await (await fetch(sites.owned!)).text()).toBe('Fixture site')
        const [sibling, source] = await Promise.all([discover(derivedId('other-thread')), discover(sessionId)])
        expect(sibling).toEqual({ status: 'ready', servers: [] })
        expect(source).toEqual({ status: 'ready', servers: [{ url: sites.owned, label: expect.any(String) }] })
        if (previewBrowserExecutable) {
          const access = harness.access!
          const pair = async (name: string, renewal?: Request) => {
            const outcome = await access.redeem(access.openPairing().code, name, renewal)
            if (!outcome.ok) throw new Error(outcome.reason)
            return outcome.token
          }
          const viewer = await pair('Preview viewer')
          const secondViewer = await pair('Other viewer')
          const cookies = (credential: string) => ({ cookie: 'harness_token=' + credential })
          const base = `http://127.0.0.1:${port}/s/`
          const endpoint = (id: number) => base + id + '/preview-browser'
          const open = async (id: number, url: string, credential = viewer) => {
            const request = () => fetch(endpoint(id), {
              method: 'POST', headers: { ...cookies(credential), 'content-type': 'application/json' }, body: JSON.stringify({ url }),
            })
            let response = await request()
            for (let retry = 0; retry < 2 && response.status === 503; retry++) {
              await response.body?.cancel()
              response = await request()
            }
            return response
          }
          const other = derivedId('other-thread')
          const inventory = (id: number) => endpoint(id) + '?servers=1'
          expect((await fetch(inventory(sessionId))).status).toBe(401)
          expect((await fetch(inventory(sessionId), { headers: { ...cookies(viewer), 'sec-fetch-site': 'same-site' } })).status).toBe(403)
          const relayHeaders = { ...cookies(viewer), origin: `https://127.0.0.1:${port}`, 'sec-fetch-site': 'same-origin' }
          expect((await fetch(inventory(sessionId), { headers: relayHeaders })).status).toBe(200)
          expect((await fetch(inventory(sessionId), { headers: { ...relayHeaders, origin: 'https://other.invalid' } })).status).toBe(403)
          expect(await (await fetch(inventory(sessionId), { headers: cookies(viewer) })).json()).toEqual(source)
          expect(await (await fetch(inventory(other), { headers: cookies(viewer) })).json()).toEqual(sibling)
          expect((await open(other, sites.owned!)).status).toBe(404)
          expect((await open(sessionId, sites.debugger!)).status).toBe(404)
          const started = await open(sessionId, sites.owned!)
          expect(started.status).toBe(201)
          const { id } = await started.json() as { id: string }
          const url = endpoint(sessionId) + '/' + id
          const frame = await fetch(url, { headers: cookies(viewer) })
          expect(frame.headers.get('content-type')).toBe('image/jpeg')
          expect(frame.headers.get('cache-control')).toBe('private, no-store')
          expect(JSON.parse(frame.headers.get('x-harness-preview-navigation')!)).toEqual({ url: sites.owned, back: false, forward: false })
          expect([...new Uint8Array(await frame.arrayBuffer()).slice(0, 2)]).toEqual([0xFF, 0xD8])
          expect((await fetch(endpoint(other) + '/' + id, { headers: cookies(viewer) })).status).toBe(404)
          expect((await fetch(url, { headers: cookies(secondViewer) })).status).toBe(404)
          const input = (address: string, credential: string, body: unknown) => fetch(address, {
            method: 'PATCH', headers: { ...cookies(credential), 'content-type': 'application/json' }, body: JSON.stringify(body),
          })
          expect((await input(url, secondViewer, { type: 'key', key: 'Enter' })).status).toBe(404)
          expect((await input(url, viewer, { type: 'click', x: 2, y: 0 })).status).toBe(400)
          expect((await input(url, viewer, { type: 'key', key: 'Enter' })).status).toBe(204)
          const pick = { type: 'element', x: 0.02, y: 0.02, frame: { width: 1024, height: 720 }, url: sites.owned }
          expect((await input(url, secondViewer, pick)).status).toBe(404)
          const picked = await input(url, viewer, pick)
          expect(picked.status).toBe(200)
          expect(picked.headers.get('content-type')).toBe('image/jpeg')
          expect(JSON.parse(picked.headers.get('x-harness-preview-element')!)).toMatchObject({ tag: expect.any(String) })
          await picked.arrayBuffer()
          const draftQuery = new URLSearchParams({ scope: `session:${sessionId}`, draft: 'a'.repeat(32), name: 'preview.txt' })
          const draftUrl = new URL('/composer-attachments?' + draftQuery, url)
          const publicOrigin = 'https://' + draftUrl.host
          const upload = (origin: string, site: string) => fetch(draftUrl, {
            method: 'POST', headers: { ...cookies(viewer), origin, 'sec-fetch-site': site }, body: 'Preview capture fixture',
          })
          expect((await upload(publicOrigin, 'cross-site')).status).toBe(403)
          expect((await upload('https://other.invalid', 'same-origin')).status).toBe(403)
          expect((await upload(publicOrigin, 'same-origin')).status).toBe(201)
          const viewport = { type: 'viewport', size: { width: 390, height: 844 } }
          expect((await input(url, secondViewer, viewport)).status).toBe(404)
          expect((await input(url, viewer, { type: 'viewport', size: { width: 3840, height: 3840 } })).status).toBe(400)
          expect((await input(url, viewer, viewport)).status).toBe(204)
          expect((await fetch(url, { headers: cookies(secondViewer), method: 'DELETE' })).status).toBe(204)
          expect((await fetch(url, { headers: cookies(viewer) })).status).toBe(200)
          const renewed = await pair('Preview viewer', new Request(url, { headers: cookies(viewer) }))
          expect((await fetch(url, { headers: cookies(viewer) })).status).toBe(401)
          expect((await fetch(url, { headers: cookies(renewed) })).status).toBe(404)
          const fresh = await open(sessionId, sites.owned!, renewed)
          expect(fresh.status).toBe(201)
          const current = endpoint(sessionId) + '/' + (await fresh.json() as { id: string }).id
          const deviceId = access.authenticate(new Request(current, { headers: cookies(renewed) })).deviceId!
          send('revoke-preview-device', { type: 'device.revoke', deviceId })
          expect(await client.waitForDispatch('revoke-preview-device')).toMatchObject({ t: 'dispatched' })
          expect((await fetch(current, { headers: cookies(renewed) })).status).toBe(401)
          expect((await input(current, renewed, { type: 'key', key: 'Enter' })).status).toBe(401)
          expect((await fetch(inventory(sessionId), { headers: cookies(renewed) })).status).toBe(401)
        }
        process.kill(fixturePids()[0]!)
        const deadline = Date.now() + 2500
        let stopped = await discover(sessionId)
        while (stopped.servers.length && Date.now() < deadline) {
          await Bun.sleep(50)
          stopped = await discover(sessionId)
        }
        expect(stopped).toEqual({ status: 'ready', servers: [] })
      }
      finally {
        client.close()
        for (const pid of fixturePids()) {
          try { process.kill(pid) }
          catch { /* This listener has already exited. */ }
        }
      }
    },
    process.env.HARNESS_TEST_PREVIEW_CHROMIUM ? 75_000 : 12_000,
  )
})

describe('composer attachments', () => {
  it('delivers a project-scoped first attachment and a queued attachment exactly once', async () => {
    const databasePath = join(dir, 'test.sqlite')
    const delivered: StartTurnInput[] = []
    const firstTurn = Promise.withResolvers<void>()
    const driver: Driver = {
      kind: 'claude',
      async probe() { return { status: 'ready' } },
      async create() {
        return {
          async *startTurn(input) {
            delivered.push(input)
            if (delivered.length === 1) await firstTurn.promise
            yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
          },
          async interrupt() { firstTurn.resolve() },
          async respondApproval() {},
          async stop() { firstTurn.resolve() },
        }
      },
    }
    const start = () => serve({ port, databasePath, resolveDriver: () => driver })
    harness = await start()
    const wsUrl = `ws://127.0.0.1:${port}/ws`
    const client = await Client.connect(wsUrl)
    const { sessionId } = await bootstrap(client)
    const root = `http://127.0.0.1:${port}/composer-attachments`
    const draft = 'a'.repeat(32)
    const projectScope = `project:${derivedId('c_w')}`
    const sessionScope = `session:${sessionId}`
    const params = (scope: string) => new URLSearchParams({ scope, draft, name: 'fixture.txt' })
    const upload = async (scope: string, body: string, key?: string) => {
      const response = await fetch(`${root}?${params(scope)}`, { method: 'POST', body, headers: key ? { 'Idempotency-Key': key } : undefined })
      expect(response.status).toBe(201)
      return await response.json() as { id: string, name: string }
    }
    const send = (id: string, command: Command) => {
      client.events = client.events.filter(frame => frame.id !== id)

      client.send({ t: 'dispatch', envelope: { id, at: Date.now(), command } })
      return client.waitForDispatch(id)
    }

    try {
      const first = await upload(projectScope, 'first attachment contents')
      const firstInput = { scope: projectScope, draft, ids: [first.id] }
      const direct = { type: 'session.turn.start', sessionId, text: '', uploads: firstInput } as const
      expect((await fetch(`${root}/${first.id}?session=${sessionId}`)).status).toBe(404)
      expect(await send('duplicated-refs', { ...direct, uploads: { ...firstInput, ids: [first.id, first.id] } })).toMatchObject({ t: 'rejected' })
      expect(await send('wrong-bucket', { ...direct, uploads: { ...firstInput, scope: sessionScope } })).toMatchObject({ t: 'rejected' })
      expect(await send('first-message', direct)).toMatchObject({ t: 'dispatched', replayed: false })
      expect(await send('first-message-retry', direct)).toMatchObject({ t: 'rejected' })

      const [second, retry] = await Promise.all([
        upload(sessionScope, 'second attachment contents', 'offline-attachment'),
        upload(sessionScope, 'second attachment contents', 'offline-attachment'),
      ])
      expect(retry).toEqual(second)
      expect(second.id).not.toBe(first.id)
      expect((await fetch(`${root}?${params(sessionScope)}`, {
        method: 'POST', body: 'a different file', headers: { 'Idempotency-Key': 'offline-attachment' },
      })).status).toBe(409)
      const queue = {
        type: 'session.queue.add', sessionId, text: '',
        uploads: { scope: sessionScope, draft, ids: [second.id] },
      } satisfies Command
      expect(await send('queue-files', queue)).toMatchObject({ t: 'dispatched', replayed: false })
      expect(await send('queue-files', queue)).toMatchObject({ t: 'dispatched', replayed: true })
      expect((await fetch(`${root}/${second.id}?${params(sessionScope)}`, { method: 'DELETE' })).status).toBe(409)
      firstTurn.resolve()
      expect(await client.waitFor('turn.completed', arrival, turn => turn.turnId === 2)).not.toBeNull()
      expect(delivered).toHaveLength(2)
      for (const [index, contents] of ['first attachment contents', 'second attachment contents'].entries()) {
        const path = JSON.parse(delivered[index]!.text.split('- ')[1]!) as string
        expect(await Bun.file(path).text()).toBe(contents)
      }
      expect(harness.engine.current.sessions.get(sessionId)?.turns.map(turn => turn.prompt)).toEqual(['', ''])
      expect(await send('first-message', direct)).toMatchObject({ t: 'dispatched', replayed: true })
      client.close()
      harness.stop()
      harness = await start()
      expect(harness.engine.current.sessions.get(sessionId)?.turns.map(turn => turn.attachments?.[0]?.id)).toEqual([first.id, second.id])
      expect(await upload(sessionScope, 'second attachment contents', 'offline-attachment')).toEqual(second)
      const download = await fetch(`${root}/${first.id}?session=${sessionId}`)
      expect(download.status).toBe(200)
      expect(download.headers.get('content-type')).toBe('application/octet-stream')
      expect(await download.text()).toBe('first attachment contents')
      expect((await fetch(`${root}/${first.id}?session=${sessionId + 1}`)).status).toBe(404)
    }
    finally {
      firstTurn.resolve()
      client.close()
    }
  })
})

describe('fork recovery', () => {
  it.each([true, false])('continues a historical Claude fork with native history available = %s', async (available) => {
    const databasePath = join(dir, 'test.sqlite')
    const forkCalls: string[] = []
    const delivered: StartTurnInput[] = []
    const driver: Driver = {
      kind: 'claude',
      async probe() { return { status: 'ready' } },
      async create() {
        return {
          async *startTurn(input) {
            delivered.push(input)
            if (!input.providerSessionId) yield { type: 'session-bound', providerSessionId: `claude-${delivered.length}` }
            yield { type: 'assistant-delta', text: 'Fixture response.' }
            yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0, providerTurnId: `response-${delivered.length}` }
          },
          async fork(input) {
            forkCalls.push(`${input.providerSessionId}:${input.providerTurnId}`)
            if (!available) return null
            const copied = `copy-${forkCalls.length}`
            return { providerSessionId: `fork-${forkCalls.length}`, copiedProviderTurnIds: { [input.providerTurnId!]: copied } }
          },
          async interrupt() {},
          async respondApproval() {},
          async stop() {},
        }
      },
    }
    const start = () => serve({ port, databasePath, resolveDriver: () => driver })
    const connect = () => Client.connect(`ws://127.0.0.1:${port}/ws`)
    harness = await start()
    const client = await connect()
    const dispatch = (id: string, command: Command) => client.send({ t: 'dispatch', envelope: { id, at: 1, command } })
    try {
      const { sessionId } = await bootstrap(client)
      dispatch('claude-source-first', { type: 'session.turn.start', sessionId, text: 'Original first prompt' })
      expect(await client.waitFor('turn.completed')).toMatchObject({ providerTurnId: 'response-1' })
      dispatch('claude-source-later', { type: 'session.turn.start', sessionId, text: 'Later parent prompt' })
      expect(await client.waitFor('turn.completed', arrival, p => p.turnId === 2)).toMatchObject({ providerTurnId: 'response-2' })
      const command = { type: 'session.fork' as const, sessionId, turnId: 1 }
      dispatch('claude-source-fork', command)
      const forkId = await client.subscribeCreatedSession('claude-source-fork')
      expect(await client.waitFor(available ? 'session.fork-finished' : 'session.fork-portable')).toBeTruthy()
      expect(forkCalls).toEqual(['claude-1:response-1'])
      expect(harness.engine.current.sessions.get(forkId)?.turns).toHaveLength(1)
      expect(harness.engine.current.sessions.get(sessionId)?.turns[0]?.providerTurnId).toBe('response-1')
      dispatch('claude-fork-follow-up', { type: 'session.turn.start', sessionId: forkId, text: 'Continue in the fork' })
      expect(await client.waitFor('turn.completed', arrival, p => p.providerTurnId === 'response-3')).toBeTruthy()
      if (available) expect(delivered[2]).toMatchObject({ text: 'Continue in the fork', providerSessionId: 'fork-1', requireResume: true })
      else {
        expect(delivered[2]?.providerSessionId).toBeUndefined()
        expect(delivered[2]?.text).toContain('Original first prompt')
        expect(delivered[2]?.text).not.toContain('Later parent prompt')
      }

      harness.stop()
      harness = await start()
      const resumed = await connect()
      try {
        resumed.send({ t: 'dispatch', envelope: { id: 'claude-source-fork', at: 1, command } })
        expect(await resumed.waitForDispatch('claude-source-fork')).toMatchObject({ replayed: true })
        expect(harness.engine.current.sessions.get(forkId)?.turns[0]?.nativeFork?.providerSessionId).toBe(available ? 'fork-1' : undefined)
        expect(harness.engine.current.sessions.get(sessionId)?.providerSessionId).toBe('claude-1')
        resumed.send({ t: 'dispatch', envelope: { id: 'claude-nested-fork', at: 1, command: { type: 'session.fork', sessionId: forkId, turnId: 1 } } })
        const nestedId = await resumed.subscribeCreatedSession('claude-nested-fork')
        if (available) expect(await resumed.waitFor('session.fork-finished')).toMatchObject({ providerSessionId: 'fork-2' })
        expect(harness.engine.current.sessions.get(nestedId)?.fork?.state).toBe('ready')
        expect(forkCalls).toEqual(available ? ['claude-1:response-1', 'fork-1:copy-1'] : ['claude-1:response-1'])
      }
      finally { resumed.close() }
    }
    finally { client.close() }
  })

  it('marks an interrupted fork and refuses to start a fresh provider conversation after restart', async () => {
    const databasePath = join(dir, 'test.sqlite')
    let providerResolutions = 0
    const resolveDriver = () => {
      providerResolutions++
      return null
    }
    harness = await serve({ port, databasePath, resolveDriver })
    const append = (id: string, command: Command) => harness.engine.dispatch({ id, at: 1, command })
    const internal = (id: string, command: Command) => harness.engine.dispatchInternal({ id, at: 1, command })
    const profileId = derivedId('fork-profile')
    const workspaceId = derivedId('fork-workspace')
    const sessionId = derivedId('fork-source')
    await append('fork-profile', { type: 'profile.create', name: 'Local' })
    await append('fork-workspace', { type: 'workspace.add', profileId, path: dir })
    await append('fork-trust', { type: 'workspace.trust', workspaceId, trusted: true })
    await append('fork-source', { type: 'session.create', workspaceId, driverKind: 'codex' })
    await internal('fork-source-bound', { type: 'thread.session.set', sessionId, providerSessionId: 'native-source' })
    await append('fork-prompt', { type: 'session.turn.start', sessionId, text: 'First message' })
    await internal('fork-answer', { type: 'thread.message.assistant.delta', sessionId, turnId: 1, text: 'First answer' })
    await internal('fork-complete', { type: 'thread.turn.complete', sessionId, turnId: 1, tokensIn: 1, tokensOut: 1, cost: 0 })
    await append('fork-pending', { type: 'session.fork', sessionId, turnId: 1 })
    const targetId = derivedId('fork-pending')
    expect(harness.engine.current.sessions.get(targetId)?.fork?.state).toBe('pending')

    harness.stop()
    harness = await serve({ port, databasePath, resolveDriver })
    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    try {
      client.send({ t: 'dispatch', envelope: { id: 'fork-pending', at: 1, command: { type: 'session.fork', sessionId, turnId: 1 } } })
      expect(await client.waitForDispatch('fork-pending')).toMatchObject({ t: 'dispatched', replayed: true })
      expect(harness.engine.current.sessions.get(targetId)).toMatchObject({
        providerSessionId: '', fork: { state: 'failed', error: expect.stringContaining('host restarted') },
      })
      client.send({ t: 'dispatch', envelope: { id: 'fork-rejected-turn', at: 2, command: { type: 'session.turn.start', sessionId: targetId, text: 'Do not create a provider session' } } })
      expect(await client.waitForDispatch('fork-rejected-turn')).toMatchObject({ t: 'rejected' })
      expect(harness.engine.current.sessions.get(sessionId)?.turns[0]?.response).toBe('First answer')
      expect(providerResolutions).toBe(0)
    }
    finally {
      client.close()
    }
  })
})

describe('manual compaction', () => {
  it('queues the provider operation, preserves the native conversation, and replays confirmation', async () => {
    const databasePath = join(dir, 'test.sqlite')
    const prompts: StartTurnInput[] = []
    const compactions: string[] = []
    const first = Promise.withResolvers<void>()
    const { driver } = fakeDriver([])
    const resolveDriver = () => ({
      ...driver,
      async create(config: DriverConfig) {
        return {
          ...await driver.create(config),
          async steer() { return 'delivered' as const },
          async *startTurn(input: StartTurnInput): AsyncIterable<ProviderEvent> {
            prompts.push(input)
            if (!input.providerSessionId) yield { type: 'session-bound', providerSessionId: 'saved-conversation' }
            if (prompts.length === 1) {
              yield { type: 'steering-ready' }
              await first.promise
            }
            yield { type: 'assistant-delta', text: 'An existing answer.' }
            yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
          },
          async *compact(providerSessionId: string): AsyncIterable<ProviderEvent> {
            compactions.push(providerSessionId)
            yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0, contextCompacted: true }
          },
        }
      },
    })
    harness = await serve({ port, databasePath, resolveDriver })
    let client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    const { sessionId } = await bootstrap(client)
    const send = (id: string, command: Command) => client.send({ t: 'dispatch', envelope: { id, at: 10, command } })
    try {
      send('compact-without-conversation', { type: 'session.turn.start', sessionId, text: '/compact' })
      expect(await client.waitFor('session.failed')).toMatchObject({ message: expect.stringContaining('start this provider conversation') })
      expect(prompts).toHaveLength(0)
      expect(compactions).toHaveLength(0)

      send('pre-compact', { type: 'session.turn.start', sessionId, text: 'The first request.' })
      expect(await client.waitFor('turn.steering-ready')).toMatchObject({ turnId: 2 })
      const queued = { type: 'session.queue.add', sessionId, text: '/compact' } as const
      send('queued-compact', queued)
      expect(await client.waitFor('queue.added')).toMatchObject({ entry: { text: '/compact' } })
      send('compact-as-steer', { type: 'session.turn.steer', sessionId, turnId: 2, id: 'queued-compact' })
      expect(await client.waitForRejection('compact-as-steer')).toMatchObject({ message: expect.stringContaining('wait for the current turn') })
      expect(compactions).toHaveLength(0)
      first.resolve()

      expect(await client.waitFor('turn.completed', arrival, event => event.turnId === 3)).toMatchObject({ turnId: 3, contextCompacted: true })
      expect(compactions).toEqual(['saved-conversation'])
      expect(prompts.map(prompt => prompt.text)).toEqual(['The first request.'])
      client.close()
      harness.stop()
      harness = await serve({ port, databasePath, resolveDriver })
      client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
      client.send({ t: 'subscribe', sessionId })
      expect(await client.waitFor('turn.completed', arrival, event => event.turnId === 3)).toMatchObject({ contextCompacted: true })
      send('queued-compact', queued)
      expect(await client.waitForDispatch('queued-compact')).toMatchObject({ replayed: true })
      send('after-compact', { type: 'session.turn.start', sessionId, text: 'The next request.' })
      expect(await client.waitFor('turn.completed', arrival, event => event.turnId === 4)).toMatchObject({ turnId: 4 })
      expect(prompts[1]).toMatchObject({ text: 'The next request.', providerSessionId: 'saved-conversation' })
      expect(compactions).toHaveLength(1)
      expect(harness.engine.current.sessions.get(sessionId)?.turns[2]).toMatchObject({ prompt: '/compact', contextCompacted: true })
    }
    finally {
      first.resolve()
      client.close()
    }
  })
})

describe('Claude idle compaction', () => {
  it.each(['keep', 'compact', 'off', 'failure', 'restart', 'scheduled', 'disabled-before-timer'] as const)(
    'preserves one native conversation and prompt when the outcome is %s', async (scenario) => {
      const databasePath = join(dir, 'test.sqlite')
      const scheduled = scenario === 'scheduled' || scenario === 'disabled-before-timer'
      const order: Array<[string, string | undefined]> = []
      const gate = Promise.withResolvers<void>()
      const { driver } = fakeDriver([])
      const resolveDriver = () => ({
        ...driver,
        async create(config: DriverConfig) {
          return {
            ...await driver.create(config),
            async *startTurn(input: StartTurnInput): AsyncIterable<ProviderEvent> {
              order.push([input.text, input.providerSessionId])
              if (!input.providerSessionId) yield { type: 'session-bound', providerSessionId: 'claude-context' }
              yield { type: 'assistant-delta', text: 'The fixture acknowledged the request.' }
              yield {
                type: 'turn-complete', tokensIn: 5, tokensOut: 3, costMicros: 0,
                ...(input.text === 'Seed context' ? { contextUsage: {
                  usedTokens: 220_000, maxTokens: 1_000_000,
                  promptCacheExpiresAt: Date.now() + (scheduled ? 120_000 + 700 : -1000),
                } } : {}),
              }
            },
            async *compact(providerSessionId: string): AsyncIterable<ProviderEvent> {
              order.push(['/compact', providerSessionId])
              if (scenario === 'restart') await gate.promise
              if (scenario === 'failure') yield { type: 'error', message: 'Compaction was unavailable.' }
              else yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0, contextCompacted: true }
            },
          }
        },
      })
      harness = await serve({ port, databasePath, resolveDriver })
      let client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
      const { sessionId } = await bootstrap(client)
      const send = (id: string, command: Command) => client.send({ t: 'dispatch', envelope: { id, at: 10, command } })

      try {
        if (scheduled || scenario === 'off') {
          send('idle-settings', { type: 'settings.update', changes: { claudeIdleCompaction: scheduled ? 'beforeCacheExpires' : 'off' } })
          expect(await client.waitForDispatch('idle-settings')).toMatchObject({ t: 'dispatched' })
        }
        send('idle-seed', { type: 'session.turn.start', sessionId, text: 'Seed context' })
        expect(await client.waitFor('turn.completed')).toMatchObject({ turnId: 1, contextUsage: { usedTokens: 220_000 } })

        if (scenario === 'scheduled') {
          expect(await client.waitFor('turn.completed', arrival, event => event.turnId === 2)).toMatchObject({ contextCompacted: true })
          expect(client.payloads('turn.started').at(-1)).toMatchObject({ automaticCompaction: true })
          expect(order).toEqual([['Seed context', undefined], ['/compact', 'claude-context']])
          return
        }
        if (scenario === 'disabled-before-timer') {
          send('turn-off', { type: 'settings.update', changes: { claudeIdleCompaction: 'off' } })
          expect(await client.waitForDispatch('turn-off')).toMatchObject({ t: 'dispatched' })
          await Bun.sleep(900)
          expect(order).toEqual([['Seed context', undefined]])
          return
        }

        const command: Command = {
          type: 'session.turn.start', sessionId, text: 'Deliver the real follow-up.',
          ...(scenario === 'keep' ? {} : { compactAfterTurnId: 1 }),
        }
        send('idle-return', command)
        const needsRecovery = scenario === 'failure' || scenario === 'restart'
        if (needsRecovery) {
          expect(await client.waitFor('queue.added')).toMatchObject({ entry: { id: 'idle-return', text: command.text } })
          if (scenario === 'restart') {
            client.close()
            harness.stop()
            gate.resolve()
            harness = await serve({ port, databasePath, resolveDriver })
            client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
            client.send({ t: 'subscribe', sessionId })
            expect(await client.waitFor('turn.interrupted')).toMatchObject({ turnId: 2 })
          }
          else expect(await client.waitFor('session.failed')).toMatchObject({ message: 'Compaction was unavailable.' })
          expect(harness.engine.current.sessions.get(sessionId)?.followUps).toMatchObject({ held: true, entries: [{ text: command.text }] })
          expect(order.map(([text]) => text)).not.toContain(command.text)
          send('idle-recover', { type: 'session.queue.send', sessionId, id: 'idle-return' })
        }

        const shouldCompact = scenario !== 'keep' && scenario !== 'off'
        expect(await client.waitFor('turn.completed', arrival, event => event.turnId === (shouldCompact ? 3 : 2))).toBeTruthy()
        send('idle-return', command)
        expect(await client.waitForDispatch('idle-return')).toMatchObject({ t: 'dispatched' })
        expect(order).toEqual<unknown>([
          ['Seed context', undefined],
          ...(shouldCompact ? [['/compact', 'claude-context']] : []),
          [command.text, 'claude-context'],
        ])
        expect(harness.engine.current.sessions.get(sessionId)?.followUps.entries).toHaveLength(0)
      }
      finally {
        gate.resolve()
        client.close()
      }
    },
  )
})

describe('Claude automatic compaction threshold', () => {
  it('applies a changed window on the next turn without replacing the native conversation', async () => {
    const launches: Array<number | undefined> = []
    const bindings: Array<string | undefined> = []
    const { driver } = fakeDriver([])
    harness = await serve({
      port, databasePath: join(dir, 'test.sqlite'), resolveDriver: () => ({
        ...driver,
        async create(config) {
          launches.push(config.claudeAutoCompactAfter)
          return {
            ...await driver.create(config),
            async *startTurn(input: StartTurnInput): AsyncIterable<ProviderEvent> {
              bindings.push(input.providerSessionId)
              if (!input.providerSessionId) yield { type: 'session-bound', providerSessionId: 'threshold-conversation' }
              yield { type: 'assistant-delta', text: 'The selected Claude runtime handled this turn.' }
              yield { type: 'turn-complete', tokensIn: 5, tokensOut: 3, costMicros: 0 }
            },
          }
        },
      }),
    })
    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    const { sessionId } = await bootstrap(client)
    const send = (id: string, command: Command) => client.send({ t: 'dispatch', envelope: { id, at: 10, command } })
    try {
      send('threshold-original', { type: 'session.turn.start', sessionId, text: 'Start with the default window.' })
      expect(await client.waitFor('turn.completed')).toMatchObject({ turnId: 1 })
      send('threshold-invalid', { type: 'settings.update', changes: { claudeAutoCompactAfter: 99_999 } })
      expect(await client.waitForDispatch('threshold-invalid')).toMatchObject({ t: 'rejected' })
      send('threshold-set', { type: 'settings.update', changes: { claudeAutoCompactAfter: 300_000 } })
      expect(await client.waitForDispatch('threshold-set')).toMatchObject({ t: 'dispatched' })
      send('threshold-custom', { type: 'session.turn.start', sessionId, text: 'Continue with the selected window.' })
      expect(await client.waitFor('turn.completed', arrival, event => event.turnId === 2)).toBeTruthy()
      send('threshold-clear', { type: 'settings.update', changes: { claudeAutoCompactAfter: null } })
      expect(await client.waitForDispatch('threshold-clear')).toMatchObject({ t: 'dispatched' })
      send('threshold-default', { type: 'session.turn.start', sessionId, text: 'Continue with the default again.' })
      expect(await client.waitFor('turn.completed', arrival, event => event.turnId === 3)).toBeTruthy()
      expect(launches).toEqual([undefined, 300_000, undefined])
      expect(bindings).toEqual([undefined, 'threshold-conversation', 'threshold-conversation'])
    }
    finally { client.close() }
  })
})

describe('Claude account compaction preferences', () => {
  it('isolates account overrides from the host defaults and from paired devices after restart', async () => {
    const databasePath = join(dir, 'test.sqlite')
    {
      using db = new Database(databasePath)
      db.exec('CREATE TABLE provider_instances (id INTEGER PRIMARY KEY, profile_id INTEGER, driver_kind TEXT, binary_path TEXT, resolved_home TEXT, config TEXT)')
    }
    const launches = new Map<string | undefined, Array<number | undefined>>()
    const compactions: string[] = []
    const { driver } = fakeDriver([])
    const options = {
      port, databasePath, remote: true, localTokenPath: join(dir, 'host-token'),
      resolveDriver: (): Driver => ({
        ...driver,
        async create(config) {
          const windows = launches.get(config.binaryPath) ?? []
          windows.push(config.claudeAutoCompactAfter)
          launches.set(config.binaryPath, windows)
          return {
            ...await driver.create(config),
            async *startTurn(input: StartTurnInput): AsyncIterable<ProviderEvent> {
              yield { type: 'session-bound', providerSessionId: input.providerSessionId ?? config.binaryPath ?? 'default' }
              yield { type: 'assistant-delta', text: 'Fixture context recorded.' }
              yield { type: 'turn-complete', tokensIn: 2, tokensOut: 1, costMicros: 0, contextUsage: {
                usedTokens: 220_000, promptCacheExpiresAt: Date.now() + (input.text === 'Refresh the beta account cache' ? 120_700 : -1000),
              } }
            },
            async *compact(providerSessionId: string): AsyncIterable<ProviderEvent> {
              compactions.push(providerSessionId)
              yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0, contextCompacted: true }
            },
          }
        },
      }),
    }
    harness = await serve(options)
    const access = harness.access!
    const { code } = access.openPairing()
    const paired = await access.redeem(code, 'Compaction fixture')
    if (!paired.ok) throw new Error('Fixture pairing failed')
    const socketUrl = `ws://127.0.0.1:${port}/ws`
    let host = await Client.connect(socketUrl, access.localToken)
    const device = await Client.connect(socketUrl, paired.token)
    const profileId = derivedId('compaction-project')
    const otherProfileId = derivedId('another-compaction-profile')
    await harness.engine.dispatch({ id: 'compaction-project', at: 1, command: { type: 'workspace.register', path: dir, trusted: true } })
    await harness.engine.dispatch({ id: 'another-compaction-profile', at: 1, command: { type: 'profile.create', name: 'Other' } })
    {
      using db = new Database(databasePath)
      const insert = db.query('INSERT INTO provider_instances (id, profile_id, driver_kind, binary_path) VALUES (?, ?, ?, ?)')
      insert.run(1, profileId, 'claude', 'claude-work-fixture')
      insert.run(2, profileId, 'claude', 'claude-personal-fixture')
      insert.run(3, profileId, 'codex', 'codex-fixture')
    }
    const send = (id: string, command: Command, client = host) => client.send({ t: 'dispatch', envelope: { id, at: 10, command } })
    const localEdit = { type: 'profile.claude-compaction.update', profileId, providerInstanceId: 1,
      changes: { idleCompaction: 'whenReturning', autoCompactAfter: 300_000 } } as const

    try {
      send('paired-account-compaction', localEdit, device)
      expect(await device.waitForRejection('paired-account-compaction')).toMatchObject({ message: expect.stringContaining('Harness host') })
      const fromPaired = await fetch(`http://127.0.0.1:${port}/drivers?workspace=${profileId}`, {
        headers: { authorization: `Bearer ${paired.token}` },
      }).then(response => response.json())
      expect(fromPaired.canEditProviderAccounts).toBe(false)
      send('foreign-account-compaction', { ...localEdit, profileId: otherProfileId })
      expect(await host.waitForRejection('foreign-account-compaction')).toBeTruthy()
      send('wrong-driver-compaction', { ...localEdit, providerInstanceId: 3 })
      expect(await host.waitForRejection('wrong-driver-compaction')).toBeTruthy()
      send('compaction-host-defaults', { type: 'settings.update', changes: { claudeIdleCompaction: 'off', claudeAutoCompactAfter: 400_000 } })
      expect(await host.waitForDispatch('compaction-host-defaults')).toMatchObject({ t: 'dispatched' })
      send('compaction-work', localEdit)
      expect(await host.waitForDispatch('compaction-work')).toMatchObject({ t: 'dispatched' })
      send('compaction-personal', { ...localEdit, providerInstanceId: 2, changes: { autoCompactAfter: 'default' } })
      expect(await host.waitForDispatch('compaction-personal')).toMatchObject({ t: 'dispatched' })

      host.close()
      device.close()
      harness.stop()
      harness = await serve(options)
      host = await Client.connect(socketUrl, harness.access!.localToken)
      send('compaction-work', localEdit)
      expect(await host.waitForDispatch('compaction-work')).toMatchObject({ replayed: true })

      for (const providerInstanceId of [1, 2]) {
        const label = `account-compaction-${providerInstanceId}`
        send(label, { type: 'session.create', workspaceId: profileId, driverKind: 'claude', providerInstanceId })
        const sessionId = await host.subscribeCreatedSession(label)
        send(`${label}-seed`, { type: 'session.turn.start', sessionId, text: 'Seed the account context' })
        expect(await host.waitFor('turn.completed', arrival, event => event.turnId === 1)).toBeTruthy()
        host.events = []
        send(`${label}-continue`, { type: 'session.turn.start', sessionId, text: 'Continue the account thread', compactAfterTurnId: 1 })
        expect(await host.waitFor('turn.completed', arrival, event => event.turnId === (providerInstanceId === 1 ? 3 : 2))).toBeTruthy()
        host.events = []
        if (providerInstanceId === 2) {
          send('compaction-personal-inherit', { ...localEdit, providerInstanceId, changes: { autoCompactAfter: null } })
          expect(await host.waitForDispatch('compaction-personal-inherit')).toMatchObject({ t: 'dispatched' })
          send(`${label}-inherit`, { type: 'session.turn.start', sessionId, text: 'Continue with the host window' })
          expect(await host.waitFor('turn.completed', arrival, event => event.turnId === 3)).toBeTruthy()
        }
      }
      expect(compactions).toEqual(['claude-work-fixture'])
      const workSessionId = derivedId('account-compaction-1')
      send('compaction-work-beta', { ...localEdit, changes: { idleCompaction: 'beforeCacheExpires' } })
      expect(await host.waitForDispatch('compaction-work-beta')).toMatchObject({ t: 'dispatched' })
      send('compaction-work-refresh', { type: 'session.turn.start', sessionId: workSessionId, text: 'Refresh the beta account cache' })
      expect(await host.waitFor('turn.completed', arrival, event => event.turnId === 5 && event.contextCompacted)).toBeTruthy()
      expect(compactions).toEqual(['claude-work-fixture', 'claude-work-fixture'])
      expect(Object.fromEntries(launches)).toEqual({ 'claude-work-fixture': [300_000], 'claude-personal-fixture': [undefined, 400_000] })
    }
    finally {
      host.close()
      device.close()
    }
  })
})

describe('fresh provider session', () => {
  it.each(['direct', 'switch-provider'] as const)('preserves the thread and starts the %s provider without earlier context', async mode => {
    const databasePath = join(dir, 'test.sqlite')
    const calls: Array<{ driver: string, input: StartTurnInput, nativeId: string }> = []
    let launches = 0
    const { driver } = fakeDriver([])
    const options = {
      port, databasePath, resolveDriver: (kind: Driver['kind']): Driver => ({
        ...driver,
        kind,
        async create(config) {
          const createdId = `native-${kind}-${++launches}`
          return {
            ...await driver.create(config),
            async *startTurn(input: StartTurnInput): AsyncIterable<ProviderEvent> {
              const nativeId = input.providerSessionId ?? createdId
              calls.push({ driver: kind, input, nativeId })
              if (!input.providerSessionId) yield { type: 'session-bound', providerSessionId: nativeId }
              yield { type: 'assistant-delta', text: `Reply to ${input.text}` }
              yield { type: 'turn-complete', tokensIn: 5, tokensOut: 3, costMicros: 0 }
            },
          }
        },
      }),
    }
    harness = await serve(options)
    const url = `ws://127.0.0.1:${port}/ws`
    let client = await Client.connect(url)
    const { sessionId } = await bootstrap(client)
    const send = (id: string, command: Command) => client.send({ t: 'dispatch', envelope: { id, at: 20, command } })
    const oldPrompt = 'Remember the earlier draft.'
    const freshPrompt = 'Take an independent look.'
    try {
      send('fresh-source', { type: 'session.turn.start', sessionId, text: oldPrompt })
      expect(await client.waitFor('turn.completed', arrival, event => event.turnId === 1)).toBeTruthy()
      send('fresh-slash', { type: 'session.turn.start', sessionId, text: '/clear' })
      expect(await client.waitForRejection('fresh-slash')).toBeTruthy()
      const fresh: Command = mode === 'direct'
        ? { type: 'session.turn.start', sessionId, text: freshPrompt, freshContext: true }
        : { type: 'session.handoff', sessionId, driverKind: 'codex', afterTurnId: 1, text: freshPrompt, freshContext: true }
      send('fresh-entry', fresh)
      expect(await client.waitFor('turn.started', arrival, event => event.turnId === 2)).toMatchObject({ freshContext: true })
      expect(await client.waitFor('turn.completed', arrival, event => event.turnId === 2)).toBeTruthy()
      expect(calls).toHaveLength(2)
      expect(calls[1]?.input.text).toBe(freshPrompt)
      expect(calls[1]?.input.historicalContext).toBeUndefined()
      expect(calls[1]?.input.providerSessionId).toBeUndefined()
      expect(calls[1]?.nativeId).not.toBe(calls[0]?.nativeId)
      const originalNativeId = calls[0]!.nativeId
      const freshNativeId = calls[1]!.nativeId

      client.close()
      harness.stop()
      harness = await serve(options)
      client = await Client.connect(url)
      client.send({ t: 'subscribe', sessionId })
      expect(await client.waitFor('turn.completed', arrival, event => event.turnId === 2)).toBeTruthy()
      send('fresh-entry', fresh)
      expect(await client.waitForDispatch('fresh-entry')).toMatchObject({ replayed: true })
      expect(harness.engine.current.sessions.get(sessionId)?.turns.map(turn => turn.prompt)).toEqual([oldPrompt, freshPrompt])
      expect(harness.engine.current.sessions.get(sessionId)?.providerSessionId).toBe(freshNativeId)

      send('fresh-switch', {
        type: 'session.handoff', sessionId, driverKind: mode === 'direct' ? 'codex' : 'claude',
        afterTurnId: 2, text: 'Continue across providers.',
      })
      expect(await client.waitFor('turn.completed', arrival, event => event.turnId === 3)).toBeTruthy()
      expect(calls[2]?.input.text).toContain(freshPrompt)
      expect(calls[2]?.input.text).not.toContain(oldPrompt)
      expect(calls[2]?.input.providerSessionId).toBeUndefined()
      expect(calls[2]?.nativeId).not.toBe(originalNativeId)

      send('fresh-return', {
        type: 'session.handoff', sessionId, driverKind: mode === 'direct' ? 'claude' : 'codex',
        afterTurnId: 3, text: 'Return to the fresh conversation.',
      })
      expect(await client.waitFor('turn.completed', arrival, event => event.turnId === 4)).toBeTruthy()
      expect(calls[3]?.nativeId).toBe(freshNativeId)
      expect(calls[3]?.input.text).not.toContain(oldPrompt)
    }
    finally { client.close() }
  })

  it('keeps the fresh-context flag on a queued message through a restart', async () => {
    const databasePath = join(dir, 'test.sqlite')
    const gate = Promise.withResolvers<void>()
    const bindings: Array<string | undefined> = []
    let launches = 0
    const { driver } = fakeDriver([])
    const options = {
      port, databasePath, resolveDriver: () => ({
        ...driver,
        async create(config: DriverConfig) {
          const id = `native-queued-${++launches}`
          return {
            ...await driver.create(config),
            async steer() { return 'delivered' as const },
            async *startTurn(input: StartTurnInput): AsyncIterable<ProviderEvent> {
              bindings.push(input.providerSessionId)
              if (!input.providerSessionId) yield { type: 'session-bound', providerSessionId: id }
              if (input.text === 'Keep this turn running.') {
                yield { type: 'steering-ready' }
                await gate.promise
              }
              yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
            },
          }
        },
      }),
    }
    harness = await serve(options)
    const url = `ws://127.0.0.1:${port}/ws`
    let client = await Client.connect(url)
    const { sessionId } = await bootstrap(client)
    const send = (id: string, command: Command) => client.send({ t: 'dispatch', envelope: { id, at: 20, command } })
    try {
      send('fresh-hold', { type: 'session.turn.start', sessionId, text: 'Keep this turn running.' })
      expect(await client.waitFor('turn.steering-ready')).toBeTruthy()
      send('fresh-queued', { type: 'session.queue.add', sessionId, text: 'Start fresh when ready.', freshContext: true })
      expect(await client.waitFor('queue.added')).toMatchObject({ entry: { freshContext: true } })
      send('fresh-steer', { type: 'session.turn.steer', sessionId, turnId: 1, id: 'fresh-queued' })
      expect(await client.waitForRejection('fresh-steer')).toMatchObject({ message: expect.stringContaining('wait') })
      client.close()
      harness.stop()
      gate.resolve()
      harness = await serve(options)
      client = await Client.connect(url)
      client.send({ t: 'subscribe', sessionId })
      expect(await client.waitFor('turn.interrupted')).toBeTruthy()
      expect(await client.waitFor('turn.started', arrival, event => event.turnId === 2)).toMatchObject({ restartedFromTurnId: 1 })
      expect(await client.waitFor('turn.completed', arrival, event => event.turnId === 2)).toBeTruthy()
      expect(harness.engine.current.sessions.get(sessionId)?.followUps).toMatchObject({ held: true, entries: [{ freshContext: true }] })
      send('fresh-resume', { type: 'session.queue.send', sessionId, id: 'fresh-queued' })
      expect(await client.waitFor('turn.started', arrival, event => event.turnId === 3)).toMatchObject({ freshContext: true })
      expect(await client.waitFor('turn.completed', arrival, event => event.turnId === 3)).toBeTruthy()
      expect(harness.engine.current.sessions.get(sessionId)?.providerSessionId).toBe('native-queued-3')
      expect(bindings).toEqual([undefined, 'native-queued-1', undefined])
    }
    finally {
      gate.resolve()
      client.close()
    }
  })
})

describe('provider handoff', () => {
  it('recovers an omitted item in the destination turn and after restart, only while its workspace is trusted', async () => {
    const databasePath = join(dir, 'test.sqlite')
    const omitted = 'A' + '🧪'.repeat(6_000)
    const { driver } = fakeDriver([])
    let destination = Promise.withResolvers<StartTurnInput>()
    let finish = Promise.withResolvers<void>()
    const resolveDriver = (kind: Driver['kind']): Driver => ({
      ...driver,
      kind,
      ...(kind === 'claude' ? { supportsHandoffHistory: true } : {}),
      async create(config) {
        return {
          ...await driver.create(config),
          async *startTurn(input) {
            if (kind === 'codex') yield { type: 'assistant-delta', text: omitted }
            else {
              destination.resolve(input)
              await finish.promise
              yield { type: 'assistant-delta', text: 'Read the saved item.' }
            }
            yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
          },
        }
      },
    })
    const start = () => serve({ port, databasePath, resolveDriver })
    harness = await start()
    let client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    const { sessionId } = await bootstrap(client, dir, false, undefined, 'codex')
    const send = (id: string, command: Command) => client.send({ t: 'dispatch', envelope: { id, at: 10, command } })
    const completed = (turnId: number) => client.waitFor('turn.completed', arrival, event => event.turnId === turnId)
    try {
      send('history-original', { type: 'session.turn.start', sessionId, text: 'Save a long response.' })
      expect(await completed(1)).toBeTruthy()
      send('history-handoff', { type: 'session.handoff', sessionId, afterTurnId: 1, driverKind: 'claude', text: 'Recover the saved reply.' })
      const handoff = await destination.promise
      expect(handoff.text).toContain('Recent omitted IDs: 1:reply.')
      expect(handoff.text).toEndWith('\n\nNew user request:\nRecover the saved reply.')
      expect(handoff.text).not.toContain('🧪')
      const read = handoff.readHandoffHistory!
      const first = read({ itemId: '1:reply' })
      expect(first).toMatchObject({
        item: { id: '1:reply', role: 'assistant', textLength: omitted.length, text: omitted.slice(0, 1023) },
        nextTextOffset: 1023,
      })
      expect(read({ itemId: '1:reply', textOffset: 1023 })).toMatchObject({ item: { text: omitted.slice(1023, 2047) } })
      expect(read({ itemId: '1:reply', textOffset: 1024 })).toHaveProperty('error')
      let recovered = ''
      let textOffset: number | null = 0
      while (textOffset !== null) {
        const next = read({ itemId: '1:reply', textOffset })
        if (!('item' in next)) throw new Error('The saved reply became unavailable.')
        recovered += next.item.text
        if (next.nextTextOffset !== null) expect(next.nextTextOffset).toBeGreaterThan(textOffset)
        textOffset = next.nextTextOffset
      }
      expect(recovered).toBe(omitted)
      expect(read({})).toMatchObject({ items: [{ id: '1:reply' }, { id: '1:prompt' }], earlierPosition: null })
      expect(read({ itemId: '2:prompt' })).toHaveProperty('error')
      finish.resolve()
      expect(await completed(2)).toBeTruthy()
      expect(read({ itemId: '1:reply' })).toHaveProperty('error')

      client.close()
      harness.stop()
      destination = Promise.withResolvers()
      finish = Promise.withResolvers()
      harness = await start()
      client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
      client.send({ t: 'subscribe', sessionId })
      send('history-reopen', { type: 'session.turn.start', sessionId, text: 'Read the saved reply again.' })
      const reopened = await destination.promise
      expect(reopened.text).toBe('Read the saved reply again.')
      const readReopened = reopened.readHandoffHistory!
      expect(readReopened({ itemId: '1:reply' })).toEqual(first)
      send('history-revoke', { type: 'workspace.trust', workspaceId: derivedId('c_w'), trusted: false })
      expect(await client.waitForDispatch('history-revoke')).toMatchObject({ t: 'dispatched' })
      expect(readReopened({ itemId: '1:reply' })).toHaveProperty('error')
    }
    finally {
      finish.resolve()
      client.close()
    }
  })

  it.each(['shared', 'separate', 'fresh'] as const)('chooses the correct Codex continuation for %s mode', async (mode) => {
    const databasePath = join(dir, 'test.sqlite')
    const profileId = derivedId('switch-profile')
    const workspaceId = derivedId('switch-workspace')
    const sessionId = derivedId('switch-session')
    const shared = join(dir, 'shared')
    const separate = join(dir, 'separate')
    mkdirSync(shared)
    mkdirSync(separate)
    const native = mode === 'shared'
    {
      using db = new Database(databasePath)
      db.exec('CREATE TABLE provider_instances (id INTEGER PRIMARY KEY, profile_id INTEGER, driver_kind TEXT, binary_path TEXT, resolved_home TEXT, config TEXT)')
      const add = db.query("INSERT INTO provider_instances VALUES (?, ?, 'codex', NULL, ?, ?)")
      add.run(1, profileId, './first', JSON.stringify({ name: 'Original <account>', codexSharedHome: shared }))
      add.run(2, profileId, './second', JSON.stringify({ name: 'Alternate & team', codexSharedHome: mode === 'separate' ? separate : shared }))
    }
    const calls: Array<{ home?: string, input: StartTurnInput }> = []
    const { driver } = fakeDriver([])
    let modelCatalogProbes = 0
    const resolveDriver = (kind: Driver['kind']): Driver => ({
      ...driver,
      kind,
      async probe(config, options) {
        if (kind !== 'codex' || !config.home || !options?.includeModels) return { status: 'ready' }
        modelCatalogProbes++
        const catalog = config.home.endsWith('/first')
          ? [['source-model', 'Original Catalog Model'], ['target-model', 'Wrong account label']]
          : [['target-model', 'Alternate Catalog Model']]
        return { status: 'ready', models: catalog.map(([id, name]) => ({
          id: id!, name: name!, isDefault: false, reasoningEfforts: [], speedTiers: [],
        })) }
      },
      async create(config: DriverConfig) {
        return {
          ...await driver.create(config),
          async *startTurn(input: StartTurnInput): AsyncIterable<ProviderEvent> {
            calls.push({ home: config.home, input })
            if (!input.providerSessionId)
              yield { type: 'session-bound', providerSessionId: calls.length === 1 ? 'original-native' : 'replacement-native' }
            yield { type: 'assistant-delta', text: 'Fixture reply.' }
            yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
          },
        }
      },
    })
    const start = () => serve({ port, databasePath, resolveDriver })
    harness = await start()
    const send = async (id: string, command: Command) => harness.engine.dispatch({ id, at: 2, command })
    await send('switch-profile', { type: 'profile.create', name: 'Accounts' })
    await send('switch-workspace', { type: 'workspace.add', profileId, path: dir })
    await send('switch-trust', { type: 'workspace.trust', workspaceId, trusted: true })
    await send('switch-session', { type: 'session.create', workspaceId, driverKind: 'codex', providerInstanceId: 1, model: 'source-model' })
    let client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    const tell = (id: string, command: Command) => client.send({ t: 'dispatch', envelope: { id, at: 10, command } })
    const completed = (turnId: number) => client.waitFor('turn.completed', arrival, event => event.turnId === turnId)
    const forgedMode = {
      resumeCodexSession: true,
      handoffLabels: { from: { modelName: 'Forged origin' }, to: { modelName: 'Forged destination' } },
    }
    const handoff = {
      from: { driverKind: 'codex', account: 'Original <account>', model: 'source-model',
        ...(mode === 'fresh' ? {} : { modelName: 'Original Catalog Model' }) },
      to: { driverKind: 'codex', account: 'Alternate & team', model: 'target-model',
        ...(mode === 'shared' ? { modelName: 'Alternate Catalog Model' } : {}) },
    }
    const destinationHome = join(dir, mode === 'separate' ? 'replacement' : 'second')
    try {
      client.send({ t: 'subscribe', sessionId })
      tell('before-switch', { type: 'session.turn.start', sessionId, text: 'Original prompt.' })
      expect(await completed(1)).toBeTruthy()
      if (mode !== 'fresh') {
        const catalog = await fetch(`http://127.0.0.1:${port}/drivers?workspace=${workspaceId}&models=1`)
        expect(catalog.ok).toBe(true)
        expect(await catalog.json()).toMatchObject({ accounts: [
          { id: 1, models: [{ id: 'source-model', name: 'Original Catalog Model' }, { id: 'target-model', name: 'Wrong account label' }] },
          { id: 2, models: [{ id: 'target-model', name: 'Alternate Catalog Model' }] },
        ] })
        expect(modelCatalogProbes).toBe(2)
      }
      if (mode === 'separate') {
        using db = new Database(databasePath)
        db.query('UPDATE provider_instances SET resolved_home = ? WHERE id = 2').run('./replacement')
      }
      tell('switch-account', {
        type: 'session.handoff', sessionId, driverKind: 'codex', providerInstanceId: 2, model: 'target-model', afterTurnId: 1, text: 'Switch accounts.',
        ...(mode === 'fresh' ? { freshContext: true } : {}),
        ...forgedMode,
      })
      const switched = await client.waitFor('session.provider-switched')
      expect(switched).toMatchObject({ providerInstanceId: 2 })
      expect(switched?.resumeNative).toBe(native ? true : undefined)
      expect((await client.waitFor('turn.started', arrival, event => event.turnId === 2))?.providerHandoff).toEqual(handoff)
      expect(await completed(2)).toBeTruthy()
      expect(modelCatalogProbes).toBe(mode === 'fresh' ? 0 : 2)
      expect(calls[1]?.home).toBe(destinationHome)
      expect(calls[1]?.input.providerSessionId).toBe(native ? 'original-native' : undefined)
      if (native || mode === 'fresh') expect(calls[1]?.input.text).toBe('Switch accounts.')
      else expect(calls[1]?.input.text).toContain('Original prompt.')

      client.close()
      harness.stop()
      {
        using db = new Database(databasePath)
        db.query("UPDATE provider_instances SET config = json_set(config, '$.name', ?) WHERE id = 2").run('Renamed account')
      }
      harness = await start()
      const expectedId = native ? 'original-native' : 'replacement-native'
      expect(harness.engine.current.sessions.get(sessionId)).toMatchObject({ providerInstanceId: 2, providerSessionId: expectedId, turns: [expect.anything(), expect.objectContaining({ providerHandoff: handoff })] })
      expect(harness.engine.current.sessions.get(sessionId)?.modelName).toBe(mode === 'shared' ? 'Alternate Catalog Model' : undefined)
      client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
      client.send({ t: 'subscribe', sessionId })
      tell('after-restart', { type: 'session.turn.start', sessionId, text: 'After restart.' })
      expect(await completed(3)).toBeTruthy()
      expect(calls[2]).toMatchObject({ home: destinationHome, input: { providerSessionId: expectedId, text: 'After restart.' } })
    }
    finally {
      client.close()
    }
  })

  it('replays the accepted Pi labels for creation and a queued selection without a catalog', async () => {
    const databasePath = join(dir, 'test.sqlite')
    const workspaceId = derivedId('label-workspace')
    const sessionId = derivedId('label-session')
    const { driver } = fakeDriver([{ type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }])
    let catalogReads = 0
    const resolveDriver = (kind: Driver['kind']): Driver => ({
      ...driver, kind,
      async probe(_config, options) {
        if (kind !== 'pi' || !options?.includeModels) return { status: 'ready' }
        catalogReads++
        return { status: 'ready', models: [
          { id: 'fixture/one', name: 'First display name', isDefault: false, reasoningEfforts: [], speedTiers: [] },
          { id: 'fixture/two', name: 'Second display name', isDefault: false, reasoningEfforts: [], speedTiers: [] },
        ] }
      },
    })
    const options = { port, databasePath, resolveDriver }
    harness = await serve(options)
    const dispatch = (id: string, command: Command) => harness.engine.dispatch({ id, at: 2, command })
    await dispatch('label-workspace', { type: 'workspace.register', path: dir, trusted: true })
    expect((await fetch(`http://127.0.0.1:${port}/drivers?workspace=${workspaceId}&models=1`)).ok).toBe(true)
    await dispatch('label-session', { type: 'session.create', workspaceId, driverKind: 'pi', model: 'fixture/one' })
    expect(harness.engine.current.sessions.get(sessionId)?.modelName).toBe('First display name')
    await dispatch('label-queued', { type: 'session.queue.add', sessionId, text: 'Use the next model.', modelSelection: { model: 'fixture/two', effort: 'high' } })
    expect(harness.engine.current.sessions.get(sessionId)?.followUps.entries[0]?.modelName).toBe('Second display name')

    harness.stop()
    harness = await serve(options)
    expect(harness.engine.current.sessions.get(sessionId)?.modelName).toBe('First display name')
    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    const send = (id: string, command: Command) => client.send({ t: 'dispatch', envelope: { id, at: 10, command } })
    try {
      client.send({ t: 'subscribe', sessionId })
      send('label-dequeue', { type: 'session.queue.send', sessionId, id: 'label-queued' })
      expect(await client.waitFor('turn.started')).toMatchObject({ modelName: 'Second display name' })
      expect(await client.waitFor('turn.completed')).toBeTruthy()
      expect(harness.engine.current.sessions.get(sessionId)?.modelName).toBe('Second display name')

      send('label-unknown', { type: 'session.turn.start', sessionId, text: 'Try an unknown model.', modelSelection: { model: 'fixture/unknown' } })
      expect(await client.waitFor('turn.started', arrival, event => event.turnId === 2)).toMatchObject({ modelSelection: { model: 'fixture/unknown' } })
      expect(harness.engine.current.sessions.get(sessionId)?.modelName).toBeUndefined()
      expect(catalogReads).toBe(1)

      const profileId = harness.engine.current.workspaces.get(workspaceId)!.profileId
      const scratchCatalog = await fetch(`http://127.0.0.1:${port}/drivers?workspace=0&profile=${profileId}&scope=scratch&models=1`)
      expect(scratchCatalog.ok).toBe(true)
      await dispatch('label-scratch', { type: 'session.scratch.create', profileId, label: 'Model label', driverKind: 'pi', model: 'fixture/one' })
      expect(harness.engine.current.sessions.get(derivedId('label-scratch'))?.modelName).toBe('First display name')
    }
    finally { client.close() }
  })

  it.each(['resumed', 'missing', 'ambiguous', 'over-capacity', 'changed-model', 'small-window', 'text-window', 'image-window'] as const)('continues a saved account after host restart when the return is %s', async (outcome) => {
    const databasePath = join(dir, 'test.sqlite')
    {
      using db = new Database(databasePath)
      db.exec('CREATE TABLE provider_instances (id INTEGER PRIMARY KEY, profile_id INTEGER, driver_kind TEXT, binary_path TEXT, resolved_home TEXT, config TEXT)')
      db.query("INSERT INTO provider_instances VALUES (7, ?, 'claude', NULL, '/fixture/alternate', NULL)").run(derivedId('c_p'))
    }
    const calls: Array<{ home?: string, input: StartTurnInput }> = []
    const { driver } = fakeDriver([])
    const resolveDriver = () => ({
      ...driver,
      async create(config: DriverConfig) {
        return {
          ...await driver.create(config),
          async *startTurn(input: StartTurnInput): AsyncIterable<ProviderEvent> {
            calls.push({ home: config.home, input })
            if (input.requireResume && (outcome === 'missing' || outcome === 'ambiguous')) {
              if (outcome === 'missing') yield { type: 'resume-unavailable' }
              else yield { type: 'error', message: 'The provider disconnected during the return.' }
              return
            }
            if (!input.providerSessionId) {
              const providerSessionId = config.home ? 'alternate-native' : calls.length === 1 ? 'original-native' : 'replacement-native'
              yield { type: 'session-bound', providerSessionId }
            }
            yield { type: 'assistant-delta', text: config.home ? 'The alternate response.' : 'The original response.' }
            const usage = outcome === 'text-window' || outcome === 'image-window'
              ? { usedTokens: 16_000, maxTokens: 40_000 }
              : (outcome === 'over-capacity' || outcome === 'changed-model' || outcome === 'small-window')
                  ? { usedTokens: 30_000, maxTokens: 32_000 } : undefined
            yield {
              type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0,
              ...(calls.length === 1 && usage ? { contextUsage: usage } : {}),
            }
          },
        }
      },
    })
    harness = await serve({ port, databasePath, resolveDriver })
    let client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    const { sessionId } = await bootstrap(client)
    const send = (id: string, command: Command) => client.send({ t: 'dispatch', envelope: { id, at: 10, command } })
    const tell = (id: string, text: string) => send(id, { type: 'session.turn.start', sessionId, text })
    const completed = (turnId: number) => client.waitFor('turn.completed', arrival, event => event.turnId === turnId)
    const restart = async () => {
      client.close()
      harness.stop()
      harness = await serve({ port, databasePath, resolveDriver })
      client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
      client.send({ t: 'subscribe', sessionId })
    }
    try {
      tell('return-original', 'The original request.')
      expect(await completed(1)).toMatchObject({ turnId: 1 })
      send('return-depart', { type: 'session.handoff', sessionId, afterTurnId: 1, driverKind: 'claude', providerInstanceId: 7, text: 'The alternate request.' })
      expect(await completed(2)).toMatchObject({ turnId: 2 })
      expect(calls[1]).toMatchObject({ home: '/fixture/alternate', input: { text: expect.stringContaining('The original response.') } })
      expect(calls[1]?.input.providerSessionId).toBeUndefined()

      await restart()
      const text = 'Return to the original account.' + (outcome === 'small-window' ? 'a'.repeat(22_000) : '')
      let uploads: { scope: string, draft: string, ids: string[] } | undefined
      if (outcome === 'image-window') {
        const scope = `session:${sessionId}`
        const draft = 'c'.repeat(32)
        const query = new URLSearchParams({ scope, draft, name: 'fixture.png' })
        const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==', 'base64')
        const uploaded = await fetch(`http://127.0.0.1:${port}/composer-attachments?${query}`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: image })
        expect(uploaded.status).toBe(201)
        const reference = await uploaded.json() as { id: string, image: boolean }
        expect(reference.image).toBe(true)
        uploads = { scope, draft, ids: [reference.id] }
      }
      send('return-to-original', {
        type: 'session.handoff', sessionId, afterTurnId: 2, driverKind: 'claude', text,
        ...(outcome === 'changed-model' ? { model: 'different-model' } : {}),
        ...(uploads ? { uploads } : {}),
      })
      if (outcome === 'small-window') {
        expect(await client.waitFor('session.failed')).toMatchObject({ message: expect.stringContaining('too little room') })
        expect(calls).toHaveLength(2)
        return
      }
      if (outcome === 'ambiguous') {
        expect(await client.waitFor('session.failed')).toMatchObject({ message: 'The provider disconnected during the return.' })
        expect(calls).toHaveLength(3)
        await restart()
        tell('return-retry', 'Retry on the original account.')
        expect(await completed(4)).toMatchObject({ turnId: 4 })
      }
      else {
        expect(await completed(3)).toMatchObject({ turnId: 3 })
      }

      expect(calls[2]?.home).toBeUndefined()
      if (outcome === 'over-capacity' || outcome === 'image-window') {
        expect(calls).toHaveLength(3)
        expect(calls[2]?.input.providerSessionId).toBeUndefined()
        expect(calls[2]?.input.requireResume).toBeUndefined()
        expect(calls[2]?.input.text).toContain('The original response.')
        expect(calls[2]?.input.text).toContain('The alternate response.')
        const prompt = calls[2]?.input.text
        if (outcome === 'image-window') {
          expect(prompt).toContain(`${text}\n\nAttached files (host paths):\n- `)
          const path = JSON.parse(prompt!.split('Attached files (host paths):\n- ')[1]!) as string
          expect((await Bun.file(path).bytes()).slice(0, 8)).toEqual(Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]))
          expect(harness.engine.current.sessions.get(sessionId)?.turns.at(-1)?.prompt).toBe(text)
        }
        else expect(prompt).toEndWith(text)
        expect(harness.engine.current.sessions.get(sessionId)?.providerSessionId).toBe('replacement-native')
        return
      }
      expect(calls[2]?.input.providerSessionId).toBe('original-native')
      expect(calls[2]?.input.requireResume).toBe(true)
      expect(calls[2]?.input.text).toContain('The alternate response.')
      expect(calls[2]?.input.text).not.toContain('The original response.')
      if (outcome === 'resumed' || outcome === 'changed-model' || outcome === 'text-window') {
        expect(calls).toHaveLength(3)
        expect(harness.engine.current.sessions.get(sessionId)?.providerSessionId).toBe('original-native')
      }
      else {
        expect(calls).toHaveLength(4)
        expect(calls[3]?.input.providerSessionId).toBeUndefined()
        expect(calls[3]?.input.text).toContain('The original response.')
        expect(calls[3]?.input.text).toContain('The alternate response.')
        expect(harness.engine.current.sessions.get(sessionId)?.providerSessionId).toBe('replacement-native')
        expect(harness.engine.current.sessions.get(sessionId)?.turns).toHaveLength(outcome === 'missing' ? 3 : 4)
      }
    }
    finally {
      client.close()
    }
  })

  it.each(['resumed', 'retry'] as const)('preserves a deferred handoff after a command and host restart (%s)', async (mode) => {
    const databasePath = join(dir, 'test.sqlite')
    const calls: StartTurnInput[] = []
    const { driver } = fakeDriver([])
    const resolveDriver = (kind: Driver['kind']): Driver => ({
      ...driver,
      kind,
      async create() {
        return {
          ...await driver.create({ workspacePath: dir, autoApprove: false }),
          async *startTurn(input) {
            const attempt = calls.push(input)
            if (!input.providerSessionId) yield { type: 'session-bound', providerSessionId: `native-${attempt}` }
            if (attempt === 3 && mode === 'retry') {
              yield { type: 'error', message: 'History delivery could not be confirmed.' }
              return
            }
            if (!input.text.startsWith('/fixture-command')) yield { type: 'assistant-delta', text: 'Saved earlier response.' }
            yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
          },
        }
      },
    })
    harness = await serve({ port, databasePath, resolveDriver })
    const socket = `ws://127.0.0.1:${port}/ws`
    let client = await Client.connect(socket)
    const { sessionId } = await bootstrap(client)
    const send = (id: string, command: Command) => client.send({ t: 'dispatch', envelope: { id, at: 10, command } })
    const tell = (id: string, text: string) => send(id, { type: 'session.turn.start', sessionId, text })
    const completed = (turnId: number) => client.waitFor('turn.completed', arrival, event => event.turnId === turnId)
    try {
      tell('slash-source', 'Keep the source context.')
      expect(await completed(1)).toBeTruthy()
      send('slash-switch', { type: 'session.handoff', sessionId, afterTurnId: 1, driverKind: 'pi', text: '/fixture-command option' })
      expect(await completed(2)).toBeTruthy()
      expect(calls[1]?.text).toBe('/fixture-command option')

      client.close()
      harness.stop()
      harness = await serve({ port, databasePath, resolveDriver })
      client = await Client.connect(socket)
      client.send({ t: 'subscribe', sessionId })
      tell('slash-followup', '/tmp/example is the file I meant.')
      if (mode === 'retry') expect(await client.waitFor('session.failed')).toMatchObject({ message: 'History delivery could not be confirmed.' })
      else expect(await completed(3)).toBeTruthy()
      expect(calls).toHaveLength(3)
      expect(calls[2]?.providerSessionId).toBe('native-2')
      expect(calls[2]?.text).toContain('Keep the source context.')
      expect(calls[2]?.text).not.toContain('/fixture-command')
      expect(calls[2]?.text).toEndWith('/tmp/example is the file I meant.')

      tell('slash-next', 'Continue normally.')
      expect(await completed(4)).toBeTruthy()
      if (mode === 'retry') {
        expect(calls[3]?.providerSessionId).toBeUndefined()
        expect(calls[3]?.text).toContain('Keep the source context.')
        expect(calls[3]?.text).not.toContain('/tmp/example')
      }
      else expect(calls[3]).toMatchObject({ providerSessionId: 'native-2', text: 'Continue normally.' })
    }
    finally { client.close() }
  })

  it('replays a switch once and retries uncertain delivery in a fresh conversation after restart', async () => {
    const databasePath = join(dir, 'test.sqlite')
    const inputs: StartTurnInput[] = []
    const { driver } = fakeDriver([])
    const resolveDriver = (kind: Driver['kind']): Driver => ({
      ...driver,
      kind,
      async create(config) {
        return {
          ...await driver.create(config),
          acceptsHistoricalContext: kind === 'codex',
          async *startTurn(input) {
            const attempt = inputs.push(input)
            if (attempt === 1) {
              yield { type: 'session-bound', providerSessionId: 'source-account-native-id' }
              yield { type: 'assistant-delta', text: 'The original answer.' }
            }
            if (attempt === 2) {
              yield { type: 'session-bound', providerSessionId: 'ambiguous-target-native-id' }
              yield { type: 'error', message: 'The provider disconnected.' }
              return
            }
            if (attempt === 3) yield { type: 'session-bound', providerSessionId: 'replacement-native-id' }
            yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
          },
        }
      },
    })
    harness = await serve({ port, databasePath, resolveDriver })
    let client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    const { sessionId } = await bootstrap(client)
    const send = (id: string, command: Command) => client.send({ t: 'dispatch', envelope: { id, at: 10, command } })
    try {
      send('original-message', { type: 'session.turn.start', sessionId, text: 'The original request.' })
      expect(await client.waitFor('turn.completed')).toMatchObject({ turnId: 1 })
      const switchProvider = { type: 'session.handoff', sessionId, afterTurnId: 1, driverKind: 'codex', text: 'Continue elsewhere.' } as const
      send('stale-switch', { ...switchProvider, afterTurnId: 0 })
      expect(await client.waitForRejection('stale-switch')).toMatchObject({ message: expect.stringContaining('another device') })
      send('handoff-switch', switchProvider)
      expect(await client.waitFor('session.provider-switched')).toMatchObject({ afterTurnId: 1, driverKind: 'codex' })
      expect(await client.waitFor('session.failed')).toMatchObject({ message: 'The provider disconnected.' })
      expect(inputs[1]?.providerSessionId).toBeUndefined()
      expect(inputs[1]?.text).toBe('Continue elsewhere.')
      expect(JSON.stringify(inputs[1]?.historicalContext?.items)).toContain('The original answer.')

      client.close()
      harness.stop()
      harness = await serve({ port, databasePath, resolveDriver })
      client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
      client.send({ t: 'subscribe', sessionId })
      send('handoff-switch', switchProvider)
      expect(await client.waitForDispatch('handoff-switch')).toMatchObject({ t: 'dispatched', replayed: true })
      expect(inputs).toHaveLength(2)
      send('handoff-retry', { type: 'session.turn.start', sessionId, text: 'Retry the continuation.' })
      expect(await client.waitFor('turn.completed', arrival, event => event.turnId === 3)).toMatchObject({ turnId: 3 })
      expect(inputs[2]?.providerSessionId).toBeUndefined()
      expect(inputs[2]?.text).toBe('Retry the continuation.')
      expect(JSON.stringify(inputs[2]?.historicalContext?.items)).toContain('The original request.')
      expect(JSON.stringify(inputs[2]?.historicalContext?.items)).not.toContain('Continue elsewhere.')
      send('handoff-follow-up', { type: 'session.turn.start', sessionId, text: 'Follow up without repeating context.' })
      expect(await client.waitFor('turn.completed', arrival, event => event.turnId === 4)).toMatchObject({ turnId: 4 })
      expect(inputs[3]).toMatchObject({ text: 'Follow up without repeating context.', providerSessionId: 'replacement-native-id' })
      expect(harness.engine.current.sessions.get(sessionId)?.turns.map(turn => turn.prompt)).toEqual([
        'The original request.', 'Continue elsewhere.', 'Retry the continuation.', 'Follow up without repeating context.',
      ])
    }
    finally {
      client.close()
    }
  })
})

describe('a turn drives the provider', () => {
  it('tells the client why a provider check did not come back ready', async () => {
    const databasePath = join(dir, 'reasons.sqlite')
    prepareDatabase(databasePath)
    const { driver } = fakeDriver([])

    // One driver per outcome a Providers row has to explain: signed out,
    // missing runtime, a check that ran out of time, and ready.
    const probes: Record<string, Awaited<ReturnType<Driver['probe']>>> = {
      claude: { status: 'unauthenticated', message: 'Run `claude auth login` on this machine.' },
      codex: { status: 'unavailable', message: 'codex is not installed' },
      opencode: { status: 'failed', message: 'Claude Code did not report account status within 25 seconds.' },
      cursor: { status: 'ready', version: '1.2.3', message: 'ready, and this sentence is not worth showing' },
    }
    harness = await serve({
      port,
      databasePath,
      resolveDriver: kind => ({ ...driver, kind, async probe() { return probes[kind] ?? { status: 'ready' } } }),
    })
    const catalog = await fetch(`http://127.0.0.1:${port}/drivers?workspace=0`).then(response => response.json())
    const byKind = new Map<string, { status: string, message?: string, version?: string }>(
      catalog.drivers.map((entry: { kind: string }) => [entry.kind, entry]),
    )
    expect(byKind.get('claude')).toEqual<unknown>({ kind: 'claude', status: 'unauthenticated', message: 'Run `claude auth login` on this machine.' })
    expect(byKind.get('codex')).toEqual<unknown>({ kind: 'codex', status: 'unavailable', message: 'codex is not installed' })
    expect(byKind.get('opencode')?.message).toContain('within 25 seconds')

    // A ready driver has nothing to explain, so the row stays quiet.
    expect(byKind.get('cursor')).toEqual<unknown>({ kind: 'cursor', status: 'ready', version: '1.2.3' })
  })

  it('rates the installed provider version in the catalog', async () => {
    const databasePath = join(dir, 'compatibility.sqlite')
    prepareDatabase(databasePath)
    const { driver } = fakeDriver([])
    const versions: Partial<Record<string, string>> = {
      codex: 'codex-cli 0.141.0',
      claude: '0.141.0',
      opencode: '0.171.0-alpha.13.2',
    }
    harness = await serve({
      port,
      databasePath,
      resolveDriver: kind => ({ ...driver, kind, async probe() { return { status: 'ready', ...(versions[kind] ? { version: versions[kind] } : {}) } } }),
    })
    const catalog = await fetch(`http://127.0.0.1:${port}/drivers?workspace=0`).then(response => response.json())
    const byKind = new Map<string, { status: string, version?: string, compatibility?: { status: string, message: string } }>(
      catalog.drivers.map((entry: { kind: string }) => [entry.kind, entry]),
    )

    // Ready and unusable at once: the version that advertised a catalog it
    // then refused. The rating is what the row has to say.
    expect(byKind.get('codex')?.status).toBe('ready')
    expect(byKind.get('codex')?.compatibility).toEqual<unknown>({
      status: 'broken',
      message: 'This version of the CLI does not work with Harness. Use 0.172.0.',
      recommendedVersion: '0.172.0',
      recommendedRange: '>=0.171.0',
    })

    // The same version number on a driver the table says nothing about, and a
    // prerelease of the supported line, are both left unrated.
    expect(byKind.get('claude')).toEqual<unknown>({ kind: 'claude', status: 'ready', version: '0.141.0' })
    expect(byKind.get('opencode')).toEqual<unknown>({ kind: 'opencode', status: 'ready', version: '0.171.0-alpha.13.2' })
  })

  it('refuses to launch a version that cannot run a turn, and sends once it is updated', async () => {
    const databasePath = join(dir, 'broken-launch.sqlite')
    prepareDatabase(databasePath)
    const { driver } = fakeDriver([
      { type: 'assistant-delta', text: 'The updated CLI ran the turn.' },
      { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 },
    ])
    let version = 'codex-cli 0.141.0'
    let created = 0
    harness = await serve({
      port: 0,
      databasePath,
      resolveDriver: kind => ({
        ...driver,
        kind,
        async probe() { return { status: 'ready', version } },
        async create(config) {
          created++
          return driver.create(config)
        },
      }),
    })
    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    try {
      const { sessionId } = await bootstrap(client, dir, false, undefined, 'codex')
      client.send({ t: 'dispatch', envelope: {
        id: 'broken-version-turn', at: 5, command: { type: 'session.turn.start', sessionId, text: 'Review the fixture.' },
      } })

      // The refusal names the installed version and the one to install. The
      // CLI is never started: letting it run would fail the same prompt from
      // inside the provider, naming a model rather than the version.
      const refused = await client.waitFor('session.failed')
      expect(refused.message).toBe('Codex 0.141.0 does not work with Harness. Update Codex to 0.172.0, then send again.')
      expect(created).toBe(0)
      expect(harness.engine.current.sessions.get(sessionId)?.state).toBe('failed')
      expect(harness.engine.current.sessions.get(sessionId)?.turns.at(-1)?.status).not.toBe('complete')

      // Updating the CLI is the whole remedy, and the same thread takes it.
      version = '0.172.0'
      client.send({ t: 'dispatch', envelope: {
        id: 'updated-version-turn', at: 6, command: { type: 'session.turn.start', sessionId, text: 'Review the fixture again.' },
      } })
      expect(await client.waitFor('turn.completed')).toBeTruthy()
      expect(created).toBe(1)
      expect(harness.engine.current.sessions.get(sessionId)?.state).toBe('idle')
    }
    finally {
      client.close()
    }
  })

  it('leaves a version it merely does not support to the user', async () => {
    const databasePath = join(dir, 'unsupported-launch.sqlite')
    prepareDatabase(databasePath)
    const { driver } = fakeDriver([
      { type: 'assistant-delta', text: 'The old CLI ran the turn anyway.' },
      { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 },
    ])
    let created = 0
    harness = await serve({
      port: 0,
      databasePath,
      // 0.170.0 sits in the unsupported range, which nobody has observed
      // failing. Providers says so; the launch is still the user's to make.
      resolveDriver: kind => ({
        ...driver,
        kind,
        async probe() { return { status: 'ready', version: '0.170.0' } },
        async create(config) {
          created++
          return driver.create(config)
        },
      }),
    })
    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    try {
      const { sessionId } = await bootstrap(client, dir, false, undefined, 'codex')
      client.send({ t: 'dispatch', envelope: {
        id: 'unsupported-version-turn', at: 5, command: { type: 'session.turn.start', sessionId, text: 'Review the fixture.' },
      } })
      expect(await client.waitFor('turn.completed')).toBeTruthy()
      expect(created).toBe(1)
      expect(harness.engine.current.sessions.get(sessionId)?.state).toBe('idle')
    }
    finally {
      client.close()
    }
  })

  it('creates projectless threads on an empty profile and keeps separate host folders', async () => {
    const databasePath = join(dir, 'test.sqlite')
    const scratchDirectory = join(dir, 'scratch')
    const { driver } = fakeDriver([{ type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }])
    harness = await serve({
      port,
      databasePath,
      scratchDirectory,
      resolveDriver: () => ({
        ...driver,
        create(config) {
          writeFileSync(join(config.workspacePath, 'kept.txt'), 'fixture')
          return driver.create(config)
        },
      }),
    })
    const envelope = {
      id: 'scratch-first', at: 1,
      command: { type: 'session.scratch.create', driverKind: 'claude', label: '../write scratch file' },
    } as const
    const first = await harness.engine.dispatch(envelope)
    const sessionId = derivedId(envelope.id)
    const workspace = harness.engine.current.workspaces.get(sessionId)!
    expect(workspace).toMatchObject({ id: sessionId, profileId: sessionId, scratch: true, trusted: true })
    expect(workspace.path).toMatch(new RegExp(`^${RegExp.escape(scratchDirectory)}/[^/]*write-scratch-file-`))
    expect(existsSync(scratchDirectory)).toBe(false)
    const replayed = await harness.engine.dispatch({ ...envelope, command: { ...envelope.command, label: 'different' } })
    expect(replayed).toEqual({ ...first, replayed: true })

    const second = { ...envelope, id: 'scratch-second', command: { ...envelope.command, profileId: sessionId } }
    await harness.engine.dispatch(second)
    expect(harness.engine.current.workspaces.get(derivedId(second.id))?.path).not.toBe(workspace.path)
    expect(harness.engine.current.profiles.size).toBe(1)
    await expect(harness.engine.dispatch({
      ...envelope,
      id: 'client-cannot-set-host-path',
      command: { type: 'thread.scratch.create', driverKind: 'claude', path: dir },
    })).rejects.toThrow('not client-dispatchable')

    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    try {
      client.send({ t: 'subscribe', sessionId })
      client.send({ t: 'dispatch', envelope: {
        id: 'scratch-turn', at: 2, command: { type: 'session.turn.start', sessionId, text: 'write the fixture' },
      } })
      expect(await client.waitFor('turn.completed')).toBeTruthy()
      expect(readFileSync(join(workspace.path, 'kept.txt'), 'utf8')).toBe('fixture')
    }
    finally {
      client.close()
    }
    harness.stop()
    harness = await serve({ port, databasePath, scratchDirectory, resolveDriver: () => driver })
    expect(harness.engine.current.workspaces.get(sessionId)).toEqual(workspace)
    expect(readFileSync(join(workspace.path, 'kept.txt'), 'utf8')).toBe('fixture')
    await harness.engine.dispatch({
      id: 'scratch-promote', at: 3, command: { type: 'workspace.promote', workspaceId: sessionId },
    })
    const promoted = harness.engine.current.workspaces.get(sessionId)
    expect(promoted).toEqual({ id: sessionId, profileId: sessionId, path: workspace.path, trusted: true })
    expect(harness.engine.current.sessions.get(sessionId)?.workspaceId).toBe(sessionId)
    expect(readFileSync(join(workspace.path, 'kept.txt'), 'utf8')).toBe('fixture')
  })

  it('uses only the selected project account for provider status and launch', async () => {
    const databasePath = join(dir, 'test.sqlite')
    const profileId = derivedId('configured-profile')
    const otherProfileId = derivedId('other-profile')
    const workspaceId = derivedId('configured-workspace')
    const db = new Database(databasePath)
    db.exec(`
      CREATE TABLE profiles (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE provider_instances (
        id INTEGER PRIMARY KEY AUTOINCREMENT, profile_id INTEGER NOT NULL REFERENCES profiles(id), driver_kind TEXT,
        binary_path TEXT, resolved_home TEXT, config TEXT, status TEXT
      );
    `)
    db.close()

    const launched: DriverConfig[] = []
    const probed: DriverConfig[] = []
    const usageHomes: Array<string | undefined> = []
    const { driver } = fakeDriver([{ type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }])
    harness = await serve({
      port,
      databasePath,
      resolveDriver: () => ({
        ...driver,
        async probe(config, options) {
          probed.push(config)
          const result = await driver.probe(config)
          if (options?.includeUsage) {
            usageHomes.push(config.home)
            return { ...result, usage: { status: 'ready', windows: [{
              id: 'primary', label: 'Session', durationMinutes: 300, usedPercent: config.home ? 75 : 10,
            }] } }
          }
          return options?.includeModels && config.home?.endsWith('/work-account')
            ? { ...result, models: [{ id: 'fixture-work', name: 'Fixture Work', isDefault: true, reasoningEfforts: [], speedTiers: [] }] }
            : result
        },
        create(config) {
          launched.push(config)
          return driver.create(config)
        },
      }),
    })

    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    try {
      await harness.engine.dispatch({ id: 'configured-profile', at: 1, command: { type: 'profile.create', name: 'P' } })
      await harness.engine.dispatch({ id: 'other-profile', at: 1, command: { type: 'profile.create', name: 'Other' } })
      const work = { kind: 'claude', name: 'Work', binaryPath: './bin/claude', home: './work-account' } as const
      expect(addSavedProvider(databasePath, profileId, work)).toBe(1)
      expect(addSavedProvider(databasePath, profileId, work)).toBe(1)
      expect(() => addSavedProvider(databasePath, profileId, { ...work, home: './different' })).toThrow('already has different launch settings')
      expect(() => addSavedProvider(databasePath, otherProfileId + 1, work)).toThrow('No Harness profile')
      expect(addSavedProvider(databasePath, profileId, { kind: 'claude', name: 'Personal', binaryPath: '/fixture/personal/claude', home: '/fixture/personal/account' })).toBe(2)
      expect(addSavedProvider(databasePath, otherProfileId, { kind: 'claude', name: 'Other' })).toBe(3)
      const codex = { kind: 'codex', name: 'Codex', home: './codex-account', codexSharedHome: './shared-codex' } as const
      expect(addSavedProvider(databasePath, profileId, codex)).toBe(4)
      expect(addSavedProvider(databasePath, profileId, codex)).toBe(4)
      expect(() => addSavedProvider(databasePath, profileId, { ...codex, codexSharedHome: './other-shared' }))
        .toThrow('already has different launch settings')
      expect(() => addSavedProvider(databasePath, profileId, { ...codex, home: undefined }))
        .toThrow('requires a separate native login home')
      expect(removeSavedProvider(databasePath, otherProfileId, 2)).toBe(false)
      await harness.engine.dispatch({ id: 'configured-workspace', at: 2, command: { type: 'workspace.add', profileId, path: dir } })
      const catalog = (includeModels = false) => fetch(`http://127.0.0.1:${port}/drivers?workspace=${workspaceId}${includeModels ? '&models=1' : ''}`)
        .then(response => response.json())
      expect(await catalog(true)).toMatchObject({ accounts: [] })
      await harness.engine.dispatch({ id: 'trust-configured-workspace', at: 3, command: { type: 'workspace.trust', workspaceId, trusted: true } })
      const profileCatalog = await catalog()
      expect(profileCatalog.accounts).toEqual([
        { id: 1, kind: 'claude', name: 'Work', status: 'ready' },
        { id: 2, kind: 'claude', name: 'Personal', status: 'ready' },
        { id: 4, kind: 'codex', name: 'Codex', status: 'ready' },
      ])
      expect(JSON.stringify(profileCatalog)).not.toContain('/fixture/')
      expect(JSON.stringify(profileCatalog)).not.toContain('shared-codex')
      expect(probed).toContainEqual({ workspacePath: dir, binaryPath: join(dir, 'bin/claude'), home: join(dir, 'work-account') })
      expect(probed).toContainEqual({ workspacePath: dir, home: join(dir, 'codex-account'), codexSharedHome: join(dir, 'shared-codex') })
      const withModels = await catalog(true)
      expect(withModels.accounts.map((account: { id: number, models?: Array<{ id: string }> }) => [account.id, account.models?.map(model => model.id)]))
        .toEqual([[1, ['fixture-work']], [2, undefined], [4, undefined]])
      expect(JSON.stringify(withModels)).not.toContain('/fixture/')
      const scratchCatalog = await fetch(`http://127.0.0.1:${port}/drivers?workspace=0&profile=${profileId}&scope=scratch&models=1`)
        .then(response => response.json())
      expect(scratchCatalog.accounts).toEqual([{ id: 2, kind: 'claude', name: 'Personal', status: 'ready' }])
      expect(JSON.stringify(scratchCatalog)).not.toContain('/fixture/')
      for (const providerInstanceId of [1, 3, 4, 99]) {
        await expect(harness.engine.dispatch({
          id: `invalid-scratch-account-${providerInstanceId}`, at: 4,
          command: { type: 'session.scratch.create', profileId, driverKind: 'claude', providerInstanceId, label: 'Unavailable' },
        })).rejects.toThrow('saved account in this profile')
      }
      expect(usageHomes).toEqual([])
      const usage = await fetch(`http://127.0.0.1:${port}/drivers?profile=${otherProfileId}&workspace=${workspaceId}&usage=1`)
        .then(response => response.json())
      expect(usage.accounts.map(({ id, usage }: { id: number, usage?: { windows: Array<{ usedPercent: number }> } }) =>
        [id, usage?.windows[0]?.usedPercent])).toEqual([[1, undefined], [2, undefined], [4, 75]])
      expect(usageHomes).toEqual([undefined, join(dir, 'codex-account')])
      expect(JSON.stringify(usage)).not.toContain('/codex-account')
      expect(JSON.stringify(await catalog())).not.toContain('"usage"')
      const favorite = { driverKind: 'claude', providerInstanceId: 1, model: 'fixture-work' }
      const favoriteCommand = { type: 'profile.model-favorite.set', profileId, favorite, selected: true }
      client.send({ t: 'dispatch', envelope: { id: 'save-work-favorite', at: 4, command: favoriteCommand } })
      expect(await client.waitFor('profile.model-favorite.changed')).toMatchObject({ profileId, favorite, selected: true })
      expect((await catalog(true)).favorites).toEqual([favorite])
      client.send({ t: 'dispatch', envelope: { id: 'other-profile-favorite', at: 4, command: { ...favoriteCommand, profileId: otherProfileId } } })
      expect(await client.waitForRejection('other-profile-favorite')).toMatchObject({ message: expect.stringContaining('unavailable in the selected profile') })
      probed.length = 0
      for (const id of [3, 4, 99]) {
        await expect(harness.engine.dispatch({
          id: `invalid-account-${id}`,
          at: 4,
          command: { type: 'session.create', workspaceId, driverKind: 'claude', providerInstanceId: id },
        })).rejects.toThrow('unavailable for this project')
      }
      expect(harness.engine.current.sessions.size).toBe(0)

      const id = 'use-personal-account'
      const sessionId = derivedId(id)
      const creation = await harness.engine.dispatch({
        id,
        at: 5,
        command: { type: 'session.create', workspaceId, driverKind: 'claude', providerInstanceId: 2, model: 'fixture-model' },
      })
      expect(creation.events[0]?.payload).toMatchObject({ providerInstanceId: 2 })
      expect(harness.engine.current.sessions.get(sessionId)?.providerInstanceId).toBe(2)

      client.send({ t: 'subscribe', sessionId })
      client.send({ t: 'dispatch', envelope: {
        id: 'configured-turn', at: 6, command: { type: 'session.turn.start', sessionId, text: 'hello' },
      } })
      expect(await client.waitFor('turn.completed')).toBeTruthy()
      const expected = { workspacePath: dir, binaryPath: '/fixture/personal/claude', home: '/fixture/personal/account', model: 'fixture-model' }
      expect(probed).toMatchObject([expected])
      expect(launched).toMatchObject([expected])
      expect(JSON.stringify(creation.events)).not.toContain('/fixture/personal')

      // Turning an account off from Providers settings keeps the row and its
      // launch settings. The host stops using it everywhere at once: the
      // catalog reports it without probing its CLI, new threads refuse it, and
      // the thread that already selected it says so on its next send.
      const setEnabled = (body: unknown, headers: Record<string, string> = {}) =>
        fetch(`http://127.0.0.1:${port}/providers/enabled?profile=${profileId}`, {
          method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
        })
      expect((await setEnabled({ account: 2, enabled: false }, { 'sec-fetch-site': 'cross-site' })).status).toBe(403)
      expect((await setEnabled({ account: 2 })).status).toBe(400)
      expect((await setEnabled({ account: 99, enabled: false })).status).toBe(404)
      expect(setSavedProviderEnabled(databasePath, otherProfileId, 2, false)).toBe(false)
      expect(await setEnabled({ account: 2, enabled: false }).then(response => response.json())).toEqual({ account: 2, enabled: false })
      probed.length = 0
      expect((await catalog()).accounts).toEqual([
        { id: 1, kind: 'claude', name: 'Work', status: 'ready' },
        { id: 2, kind: 'claude', name: 'Personal', status: 'disabled' },
        { id: 4, kind: 'codex', name: 'Codex', status: 'ready' },
      ])
      expect(probed.some(config => config.binaryPath === '/fixture/personal/claude')).toBe(false)
      await expect(harness.engine.dispatch({
        id: 'turned-off-session', at: 7,
        command: { type: 'session.create', workspaceId, driverKind: 'claude', providerInstanceId: 2 },
      })).rejects.toThrow('turned off')
      await expect(harness.engine.dispatch({
        id: 'turned-off-scratch', at: 7,
        command: { type: 'session.scratch.create', profileId, driverKind: 'claude', providerInstanceId: 2, label: 'Off' },
      })).rejects.toThrow('turned off')

      // Its own settings stay editable while it is off: the command changes how
      // the account would run, not whether it runs now.
      client.send({ t: 'dispatch', envelope: { id: 'turned-off-compaction', at: 7, command: {
        type: 'profile.claude-compaction.update', profileId, providerInstanceId: 2, changes: { idleCompaction: 'off' },
      } } })
      expect(await client.waitFor('profile.claude-compaction.updated')).toMatchObject({ providerInstanceId: 2 })
      client.send({ t: 'dispatch', envelope: {
        id: 'turned-off-turn', at: 7, command: { type: 'session.turn.start', sessionId, text: 'while it is off' },
      } })
      expect(await client.waitFor('session.failed', arrival, payload => String(payload.message).includes('turned off')))
        .toMatchObject({ message: expect.stringContaining('Providers settings') })
      expect(launched).toHaveLength(1)

      expect(await setEnabled({ account: 2, enabled: true }).then(response => response.json())).toEqual({ account: 2, enabled: true })
      expect((await catalog()).accounts).toMatchObject([{ id: 1 }, { id: 2, status: 'ready' }, { id: 4 }])
      const reopened = await harness.engine.dispatch({
        id: 'turned-on-session', at: 8,
        command: { type: 'session.create', workspaceId, driverKind: 'claude', providerInstanceId: 2, model: 'fixture-model' },
      })
      expect(reopened.events[0]?.payload).toMatchObject({ providerInstanceId: 2 })

      // Renaming changes what the reader calls the account and nothing else.
      // Threads hold its id, so the thread already running on it keeps running.
      const setName = (body: unknown, headers: Record<string, string> = {}) =>
        fetch(`http://127.0.0.1:${port}/providers/name?profile=${profileId}`, {
          method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
        })
      expect((await setName({ account: 2, name: 'Blocked' }, { 'sec-fetch-site': 'cross-site' })).status).toBe(403)
      expect((await fetch(`http://127.0.0.1:${port}/providers/name?profile=${profileId}`)).status).toBe(405)
      expect((await setName({ account: 2 })).status).toBe(400)
      expect((await setName({ account: 99, name: 'Nobody' })).status).toBe(404)
      for (const name of ['', '   ', 'x'.repeat(81)]) {
        const refused = await setName({ account: 2, name })
        expect(refused.status).toBe(400)
        expect(await refused.json()).toMatchObject({ error: 'Enter an account name from 1 to 80 characters.' })
      }
      // The name is how an attached account is recognised again, so two
      // accounts of one driver cannot share it. Another driver can.
      const clash = await setName({ account: 2, name: 'work' })
      expect(clash.status).toBe(400)
      expect(await clash.json()).toMatchObject({ error: 'Another account of this provider already has that name.' })
      expect(await setName({ account: 4, name: 'Work' }).then(response => response.json())).toEqual({ account: 4, name: 'Work' })
      expect(renameSavedProvider(databasePath, otherProfileId, 2, 'Elsewhere')).toBe(false)

      expect(await setName({ account: 2, name: '  Personal laptop  ' }).then(response => response.json()))
        .toEqual({ account: 2, name: 'Personal laptop' })
      expect((await catalog()).accounts).toEqual([
        { id: 1, kind: 'claude', name: 'Work', status: 'ready' },
        { id: 2, kind: 'claude', name: 'Personal laptop', status: 'ready' },
        { id: 4, kind: 'codex', name: 'Work', status: 'ready' },
      ])
      client.send({ t: 'dispatch', envelope: {
        id: 'renamed-account-turn', at: 8, command: { type: 'session.turn.start', sessionId, text: 'after the rename' },
      } })
      expect(await client.waitFor('turn.completed')).toBeTruthy()
      // The running instance is not restarted for a rename: nothing about how
      // the account launches changed, only what it is called.
      expect(launched).toHaveLength(1)

      expect(removeSavedProvider(databasePath, profileId, 2)).toBe(true)
      client.send({ t: 'dispatch', envelope: {
        id: 'removed-account-turn', at: 7, command: { type: 'session.turn.start', sessionId, text: 'another turn' },
      } })
      expect(await client.waitFor('session.failed', arrival, payload => String(payload.message).includes('no longer available')))
        .toMatchObject({ message: expect.stringContaining('account is no longer available') })
      expect(launched).toHaveLength(1)
    }
    finally {
      client.close()
    }
  })

  it('runs the selected ChatGPT plan on the host and excludes it from paired clients', async () => {
    const databasePath = join(dir, 'test.sqlite')
    const credentialsPath = join(dir, 'credentials')
    using db = new Database(databasePath)
    db.exec(`
      CREATE TABLE profiles (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE provider_instances (
        id INTEGER PRIMARY KEY AUTOINCREMENT, profile_id INTEGER NOT NULL REFERENCES profiles(id), driver_kind TEXT,
        binary_path TEXT, resolved_home TEXT, config TEXT, status TEXT
      );
    `)
    const clientId = 'oaiapp_managed_fixture'
    const token = 'fixture-managed-access-token'
    const store = new ChatGptCredentialStore(credentialsPath, {
      fetch: Object.assign(async () => Response.json({}), { preconnect() {} }),
    })
    await store.saveSession({
      clientId,
      subject: 'fixture-managed-account',
      accessToken: token,
      refreshToken: 'fixture-managed-refresh',
      idToken: 'fixture-managed-id-token',
      scopes: ['openid', 'resource.invoke', 'chatgpt.tokens.use.direct'],
      expiresAt: Date.now() + 3_600_000,
    })

    const launched: DriverConfig[] = []
    const { driver } = fakeDriver([
      { type: 'session-bound', providerSessionId: 'host-only-native' },
      { type: 'assistant-delta', text: 'Host-only account response.' },
      { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 },
    ])
    harness = await serve({
      port, databasePath, remote: true, localTokenPath: join(dir, 'host-token'), chatGptCredentialDirectory: credentialsPath,
      resolveDriver: kind => ({
        ...driver,
        kind,
        async probe(config) {
          const connected = await config.chatGptPlan?.connected()
          return { status: connected === false ? 'unauthenticated' : 'ready' }
        },
        create(config) {
          launched.push(config)
          return driver.create(config)
        },
      }),
    })
    const access = harness.access!
    const { code } = access.openPairing()
    const paired = await access.redeem(code, 'Test Device')
    if (!paired.ok) throw new Error('Fixture device pairing failed')
    const host = await Client.connect(`ws://127.0.0.1:${port}/ws`, access.localToken)
    const device = await Client.connect(`ws://127.0.0.1:${port}/ws`, paired.token)
    const crossSite = await Client.connect(`ws://127.0.0.1:${port}/ws`, access.localToken, 'https://outside.example')
    try {
      const key = 'managed-project'
      const workspaceId = derivedId(key)
      await harness.engine.dispatch({ id: key, at: 1, command: { type: 'workspace.register', path: dir, trusted: true } })
      const accountId = addSavedProvider(databasePath, workspaceId, { kind: 'codex', name: 'Fixture plan', chatGptClientId: clientId })
      const pick = { type: 'session.create', workspaceId, driverKind: 'codex', providerInstanceId: accountId } as const
      const catalog = (token: string, includeModels = false) => fetch(`http://127.0.0.1:${port}/drivers?workspace=${workspaceId}${includeModels ? '&models=1' : ''}`, {
        headers: { authorization: `Bearer ${token}` },
      }).then(res => res.json())
      const listed = await catalog(access.localToken)
      expect(listed.accounts).toEqual([{ id: accountId, kind: 'codex', name: 'Fixture plan', status: 'ready', auth: 'chatgpt' }])
      expect(JSON.stringify(listed)).not.toContain(clientId)
      expect((await catalog(paired.token)).accounts).toEqual([])
      const scratchCatalog = (token: string) => fetch(`http://127.0.0.1:${port}/drivers?profile=${workspaceId}&scope=scratch`, {
        headers: { authorization: `Bearer ${token}` },
      }).then(response => response.json())
      expect((await scratchCatalog(access.localToken)).accounts).toEqual(listed.accounts)
      expect((await scratchCatalog(paired.token)).accounts).toEqual([])
      const scratch = { type: 'session.scratch.create', profileId: workspaceId, driverKind: 'codex', providerInstanceId: accountId, label: 'Managed account' }
      device.send({ t: 'dispatch', envelope: { id: 'device-scratch', at: 2, command: scratch } })
      expect(await device.waitForRejection('device-scratch')).toMatchObject({ message: expect.stringContaining('only on the Harness host') })
      crossSite.send({ t: 'dispatch', envelope: { id: 'cross-site-scratch', at: 2, command: scratch } })
      expect(await crossSite.waitForRejection('cross-site-scratch')).toMatchObject({ message: expect.stringContaining('only on the Harness host') })
      const usageUrl = `http://127.0.0.1:${port}/drivers?workspace=${workspaceId}&usage=1`
      expect((await fetch(usageUrl, { headers: { authorization: `Bearer ${paired.token}` } })).status).toBe(403)
      expect((await fetch(usageUrl, { headers: { authorization: `Bearer ${access.localToken}`, origin: 'https://outside.example' } })).status).toBe(403)
      const favorite = { driverKind: 'codex', providerInstanceId: accountId, model: 'fixture-plan-model' }
      const favoriteCommand = { type: 'profile.model-favorite.set', profileId: workspaceId, favorite, selected: true }
      device.send({ t: 'dispatch', envelope: { id: 'device-save-favorite', at: 2, command: favoriteCommand } })
      expect(await device.waitForRejection('device-save-favorite')).toMatchObject({ message: expect.stringContaining('only on the Harness host') })
      host.send({ t: 'dispatch', envelope: { id: 'host-save-favorite', at: 2, command: favoriteCommand } })
      expect(await host.waitFor('profile.model-favorite.changed')).toMatchObject({ favorite })
      expect((await catalog(access.localToken, true)).favorites).toEqual([favorite])
      expect((await catalog(paired.token, true)).favorites).toEqual([])

      device.send({ t: 'dispatch', envelope: { id: 'device-create', at: 2, command: pick } })
      expect(await device.waitForRejection('device-create')).toMatchObject({ message: expect.stringContaining('only on the Harness host') })
      crossSite.send({ t: 'dispatch', envelope: { id: 'cross-site-create', at: 2, command: pick } })
      expect(await crossSite.waitForRejection('cross-site-create')).toMatchObject({ message: expect.stringContaining('only on the Harness host') })
      const creation = await harness.engine.dispatch({ id: 'host-create', at: 3, command: pick })
      const sessionId = derivedId('host-create')
      const command = { type: 'session.turn.start', sessionId, text: 'fixture prompt' }
      device.send({ t: 'dispatch', envelope: { id: 'device-turn', at: 4, command } })
      expect(await device.waitForRejection('device-turn')).toMatchObject({ message: expect.stringContaining('only on the Harness host') })
      expect(launched).toHaveLength(0)

      host.send({ t: 'subscribe', sessionId })
      host.send({ t: 'dispatch', envelope: { id: 'host-turn', at: 5, command } })
      expect(await host.waitFor('turn.completed')).toBeTruthy()
      expect(launched).toHaveLength(1)
      expect(await launched[0]?.chatGptPlan?.accessToken()).toBe(token)
      expect(launched[0]?.home).toStartWith(credentialsPath)
      const persisted = JSON.stringify([creation, db.query('SELECT payload FROM events').all(), db.query('SELECT config FROM provider_instances').all()])
      expect(persisted).not.toContain(token)
      expect(persisted).not.toContain('fixture-managed-refresh')
      expect(persisted).not.toContain('fixture-managed-account')

      await store.signOut(clientId)
      expect((await catalog(access.localToken)).accounts[0].status).toBe('unauthenticated')
      host.send({ t: 'dispatch', envelope: { id: 'host-after-disconnect', at: 6, command } })
      expect(await host.waitFor('session.failed')).toMatchObject({ message: expect.stringContaining('Reconnect the selected ChatGPT plan') })
      expect(launched).toHaveLength(1)

      await harness.engine.dispatch({ id: 'leave-managed-provider', at: 7, command: {
        type: 'session.handoff', sessionId, afterTurnId: 2, driverKind: 'claude', text: 'Continue elsewhere',
      } })
      const historicalFork = { type: 'session.fork', sessionId, turnId: 1 }
      device.send({ t: 'dispatch', envelope: { id: 'device-historical-fork', at: 8, command: historicalFork } })
      expect(await device.waitForRejection('device-historical-fork')).toMatchObject({ message: expect.stringContaining('only on the Harness host') })
      expect(harness.engine.current.sessions.has(derivedId('device-historical-fork'))).toBe(false)
      expect(removeSavedProvider(databasePath, workspaceId, accountId)).toBe(true)
      host.send({ t: 'dispatch', envelope: { id: 'portable-account-fork', at: 9, command: historicalFork } })
      expect(await host.waitForDispatch('portable-account-fork')).toMatchObject({ t: 'dispatched' })
      expect(harness.engine.current.sessions.get(derivedId('portable-account-fork'))).toMatchObject({
        driverKind: 'claude', providerSessionId: '', handoff: { pending: true, afterTurnId: 1 },
      })
      expect(launched).toHaveLength(1)
    }
    finally {
      host.close()
      device.close()
      crossSite.close()
    }
  })

  it('disconnects a managed ChatGPT plan from the host, stopping its threads and keeping their history', async () => {
    const databasePath = join(dir, 'test.sqlite')
    const credentialsPath = join(dir, 'credentials')
    using db = new Database(databasePath)
    db.exec(`
      CREATE TABLE profiles (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE provider_instances (
        id INTEGER PRIMARY KEY AUTOINCREMENT, profile_id INTEGER NOT NULL REFERENCES profiles(id), driver_kind TEXT,
        binary_path TEXT, resolved_home TEXT, config TEXT, status TEXT
      );
    `)
    const clientId = 'oaiapp_disconnect_fixture'
    // Stands in for OpenAI: a discovery document and a revocation endpoint that
    // answers however the test needs, so no request leaves the machine.
    let revocationStatus = 200
    const revocations: string[] = []
    const transport = {
      fetch: Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
        if (url.pathname === '/.well-known/openid-configuration') {
          return Response.json({ issuer: 'https://auth.openai.com', revocation_endpoint: 'https://auth.openai.com/oauth/revoke' })
        }
        if (url.pathname === '/oauth/revoke') {
          revocations.push(String(init?.body))
          return new Response(null, { status: revocationStatus })
        }
        return new Response(null, { status: 404 })
      }, { preconnect() {} }),
    }
    const store = new ChatGptCredentialStore(credentialsPath, transport)
    const session = {
      clientId,
      subject: 'fixture-disconnect-account',
      accessToken: 'fixture-disconnect-access-token',
      refreshToken: 'fixture-disconnect-refresh',
      idToken: 'fixture-disconnect-id-token',
      scopes: ['openid', 'resource.invoke', 'chatgpt.tokens.use.direct'],
      expiresAt: Date.now() + 3_600_000,
    }
    await store.saveSession(session)

    const stopped: string[] = []
    const { driver } = fakeDriver([
      { type: 'session-bound', providerSessionId: 'managed-disconnect-native' },
      { type: 'assistant-delta', text: 'Recorded before the disconnect.' },
      { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 },
    ])
    harness = await serve({
      port, databasePath, remote: true, localTokenPath: join(dir, 'host-token'),
      chatGptCredentialDirectory: credentialsPath, chatGptTransport: transport,
      resolveDriver: kind => ({
        ...driver,
        kind,
        async probe(config) {
          const connected = await config.chatGptPlan?.connected()
          return { status: connected === false ? 'unauthenticated' : 'ready', message: connected === false ? 'Reconnect the ChatGPT plan on this host.' : undefined }
        },
        async create(config) {
          const instance = await driver.create(config)
          return { ...instance, async stop() {
            stopped.push('managed')
            await instance.stop()
          } }
        },
      }),
    })
    const access = harness.access!
    const { code } = access.openPairing()
    const paired = await access.redeem(code, 'Test Device')
    if (!paired.ok) throw new Error('Fixture device pairing failed')
    const host = await Client.connect(`ws://127.0.0.1:${port}/ws`, access.localToken)
    try {
      const key = 'managed-disconnect-project'
      const workspaceId = derivedId(key)
      await harness.engine.dispatch({ id: key, at: 1, command: { type: 'workspace.register', path: dir, trusted: true } })
      const accountId = addSavedProvider(databasePath, workspaceId, { kind: 'codex', name: 'Fixture plan', chatGptClientId: clientId })
      const cliAccountId = addSavedProvider(databasePath, workspaceId, { kind: 'codex', name: 'Fixture CLI login', home: join(dir, 'codex-home') })
      await harness.engine.dispatch({ id: 'managed-thread', at: 2, command: {
        type: 'session.create', workspaceId, driverKind: 'codex', providerInstanceId: accountId,
      } })
      const sessionId = derivedId('managed-thread')
      host.send({ t: 'subscribe', sessionId })
      host.send({ t: 'dispatch', envelope: { id: 'managed-turn', at: 3, command: { type: 'session.turn.start', sessionId, text: 'fixture prompt' } } })
      expect(await host.waitFor('turn.completed')).toBeTruthy()
      expect(harness.engine.current.sessions.get(sessionId)?.state).toBe('idle')

      const disconnect = (token: string, body: unknown, method = 'POST', origin?: string) =>
        fetch(`http://127.0.0.1:${port}/providers/chatgpt?profile=${workspaceId}`, {
          method,
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(origin ? { origin } : {}) },
          ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
        })

      // The credential lives on this host, so nobody else gets to revoke it.
      expect((await disconnect(paired.token, { account: accountId, action: 'disconnect' })).status).toBe(403)
      expect((await disconnect(access.localToken, { account: accountId, action: 'disconnect' }, 'POST', 'https://outside.example')).status).toBe(403)
      expect((await disconnect(access.localToken, null, 'GET')).status).toBe(405)
      expect((await disconnect(access.localToken, { account: accountId })).status).toBe(400)
      expect((await disconnect(access.localToken, { account: 0, action: 'disconnect' })).status).toBe(400)
      // A CLI login is a different connection and is not disconnected here.
      expect((await disconnect(access.localToken, { account: cliAccountId, action: 'disconnect' })).status).toBe(404)
      expect(await store.connected(clientId)).toBe(true)
      expect(stopped).toEqual([])

      const response = await disconnect(access.localToken, { account: accountId, action: 'disconnect' })
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ account: accountId, stopped: [sessionId], revoked: true })
      expect(revocations).toEqual([new URLSearchParams({ client_id: clientId, token: session.refreshToken, token_type_hint: 'refresh_token' }).toString()])
      expect(stopped).toEqual(['managed'])

      // Stopped, with the turn it already ran still in the log.
      const thread = harness.engine.current.sessions.get(sessionId)
      expect(thread?.state).toBe('stopped')
      expect(thread?.turns.map(turn => turn.status)).toEqual(['complete'])
      expect(db.query('SELECT 1 FROM events WHERE session_id = ? AND type = ?').get(sessionId, 'session.stopped')).toBeTruthy()

      // The account and its registration both survive, so reconnecting is the
      // same account rather than a new one.
      expect(await store.connected(clientId)).toBe(false)
      expect(await store.registration(clientId)).toMatchObject({ clientId, subject: session.subject })
      const catalog = await fetch(`http://127.0.0.1:${port}/drivers?workspace=${workspaceId}`, {
        headers: { authorization: `Bearer ${access.localToken}` },
      }).then(response => response.json())
      expect(catalog.accounts).toContainEqual({
        id: accountId, kind: 'codex', name: 'Fixture plan', auth: 'chatgpt',
        status: 'unauthenticated', message: 'Reconnect the ChatGPT plan on this host.',
      })

      // Disconnecting an account that is already disconnected has nothing to
      // revoke and nothing to stop, and is not an error.
      const repeated = await disconnect(access.localToken, { account: accountId, action: 'disconnect' })
      expect(await repeated.json()).toEqual({ account: accountId, stopped: [], revoked: true })

      // Reconnected, then disconnected while OpenAI refuses the revocation:
      // the host credential still goes, and the host says it could not be
      // confirmed rather than reporting a revocation that did not happen.
      await store.saveSession(session)
      revocationStatus = 400
      const unconfirmed = await disconnect(access.localToken, { account: accountId, action: 'disconnect' })
      expect(await unconfirmed.json()).toEqual({ account: accountId, stopped: [], revoked: false })
      expect(await store.connected(clientId)).toBe(false)
      const persisted = JSON.stringify([db.query('SELECT payload FROM events').all(), db.query('SELECT config FROM provider_instances').all()])
      expect(persisted).not.toContain(session.refreshToken)
      expect(persisted).not.toContain(session.accessToken)
    }
    finally {
      host.close()
    }
  })

  it('streams deltas into the log as they arrive', async () => {
    const { driver } = fakeDriver([
      { type: 'session-bound', providerSessionId: 'prov_1' },
      { type: 'assistant-delta', text: 'Hello ' },
      { type: 'assistant-delta', text: 'world' },
      { type: 'turn-complete', tokensIn: 5, tokensOut: 9, costMicros: 1200 },
    ])
    harness = await serve({ port, databasePath: join(dir, 'test.sqlite'), resolveDriver: () => driver })

    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    const { sessionId } = await bootstrap(client)
    client.send({ t: 'dispatch', envelope: { id: 'c_turn', at: 5, command: { type: 'session.turn.start', sessionId, text: 'hi' } } })

    await client.waitFor('turn.completed')

    const session = harness.engine.current.sessions.get(sessionId)!
    expect(session.turns[0]!.response).toBe('Hello world')
    expect(session.turns[0]!.status).toBe('complete')
    expect(session.providerSessionId).toBe('prov_1')
    client.close()
  })

  it('pushes each delta as its own event rather than one lump at the end', async () => {
    const { driver } = fakeDriver([
      { type: 'assistant-delta', text: 'a' },
      { type: 'assistant-delta', text: 'b' },
      { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 },
    ])
    harness = await serve({ port, databasePath: join(dir, 'test.sqlite'), resolveDriver: () => driver })

    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    const { sessionId } = await bootstrap(client)
    client.send({ t: 'dispatch', envelope: { id: 'c_turn', at: 5, command: { type: 'session.turn.start', sessionId, text: 'hi' } } })
    await client.waitFor('turn.completed')

    // Two separate delta events. A single concatenated one would mean the
    // client only sees the transcript once the turn is over.
    expect(client.payloads('assistant.delta').map(p => p.text)).toEqual(['a', 'b'])
    client.close()
  })

  it.each([true, false])('replays the final answer with streamed commentary present %s', async (streamed) => {
    const databasePath = join(dir, 'test.sqlite')
    const finalResponse = 'The resolved answer.'
    const { driver } = fakeDriver([
      ...(streamed ? [{ type: 'assistant-delta' as const, text: `Checking the facts.\n\n${finalResponse}` }] : []),
      { type: 'turn-complete', finalResponse, tokensIn: 1, tokensOut: 1, costMicros: 0 },
    ])
    const start = () => serve({ port, databasePath, resolveDriver: () => driver })
    harness = await start()
    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    const { sessionId } = await bootstrap(client)
    client.send({ t: 'dispatch', envelope: { id: 'c_answer', at: 5, command: { type: 'session.turn.start', sessionId, text: 'Check the facts' } } })
    expect(await client.waitFor('turn.completed')).toMatchObject({ finalResponse, responseForkable: true })
    const expected = streamed
      ? { response: `Checking the facts.\n\n${finalResponse}`, finalResponse }
      : { response: finalResponse, finalResponse: undefined }
    const projected = () => harness.engine.current.sessions.get(sessionId)?.turns[0]
    expect(projected()?.response).toBe(expected.response)
    expect(projected()?.finalResponse).toBe(expected.finalResponse)
    client.close()
    harness.stop()
    harness = await start()
    expect(projected()?.response).toBe(expected.response)
    expect(projected()?.finalResponse).toBe(expected.finalResponse)
  })

  it('records tool calls and their results', async () => {
    const { driver } = fakeDriver([
      { type: 'tool-call-begin', callId: 'tc1', toolName: 'Bash', args: { command: 'ls' } },
      { type: 'tool-call-end', callId: 'tc1', ok: true },
      { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 },
    ])
    harness = await serve({ port, databasePath: join(dir, 'test.sqlite'), resolveDriver: () => driver })

    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    const { sessionId } = await bootstrap(client)
    client.send({ t: 'dispatch', envelope: { id: 'c_turn', at: 5, command: { type: 'session.turn.start', sessionId, text: 'hi' } } })
    await client.waitFor('turn.completed')

    expect((await client.waitFor('tool.call.began')).toolName).toBe('Bash')
    expect((await client.waitFor('tool.call.ended')).ok).toBe(true)
    client.close()
  })

  it('surfaces a provider error without wedging the session', async () => {
    const { driver } = fakeDriver([{ type: 'error', message: 'the agent fell over' }])
    harness = await serve({ port, databasePath: join(dir, 'test.sqlite'), resolveDriver: () => driver })

    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    const { sessionId } = await bootstrap(client)
    client.send({ t: 'dispatch', envelope: { id: 'c_turn', at: 5, command: { type: 'session.turn.start', sessionId, text: 'hi' } } })

    expect(await client.waitFor('session.failed')).toBeTruthy()
    client.close()
  })

  it('reports a session whose driver this build does not ship', async () => {
    harness = await serve({ port, databasePath: join(dir, 'test.sqlite'), resolveDriver: () => null })

    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    const { sessionId } = await bootstrap(client)
    client.send({ t: 'dispatch', envelope: { id: 'c_turn', at: 5, command: { type: 'session.turn.start', sessionId, text: 'hi' } } })

    // An unavailable provider is a reported failure, not a crash.
    expect(await client.waitFor('session.failed')).toBeTruthy()
    client.close()
  })

  it('names a workspace that has gone missing', async () => {
    // Agents run with the workspace as their cwd, and a missing cwd surfaces
    // from deep inside the provider as something unrelated — the Claude SDK
    // calls it "native binary exists but failed to launch", which sends you to
    // inspect a binary that is fine. Caught here, it names the actual problem.
    let created = false
    const driver: Driver = {
      kind: 'claude',
      async probe() { return { status: 'ready' } },
      async create() { created = true; throw new Error('should never be created') },
    }
    harness = await serve({ port, databasePath: join(dir, 'test.sqlite'), resolveDriver: () => driver })

    // Registered at a path that does not exist, which is what a workspace looks
    // like after a rename, an unmounted volume, or /tmp being swept.
    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    const { sessionId } = await bootstrap(client, join(dir, 'gone-away'))
    client.send({ t: 'dispatch', envelope: { id: 'c_turn', at: 5, command: { type: 'session.turn.start', sessionId, text: 'hi' } } })

    const failed = await client.waitFor('session.failed')
    expect(failed.message).toContain('no longer exists')
    expect(created).toBe(false)
    client.close()
  })

  it('reports the remedy when the CLI is present but signed out', async () => {
    // The gate is a probe before create. Without it the session would open,
    // the user would send a prompt, and the failure would arrive mid-turn with
    // no indication that the fix is one command.
    let created = false
    const driver: Driver = {
      kind: 'codex',
      async probe() { return { status: 'unauthenticated', message: 'run `codex login`' } },
      async create() {
        created = true
        throw new Error('should never be created')
      },
    }
    harness = await serve({ port, databasePath: join(dir, 'test.sqlite'), resolveDriver: () => driver })

    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    const { sessionId } = await bootstrap(client)
    client.send({ t: 'dispatch', envelope: { id: 'c_turn', at: 5, command: { type: 'session.turn.start', sessionId, text: 'hi' } } })

    const failed = await client.waitFor('session.failed')
    expect(failed.message).toContain('codex login')
    expect(created).toBe(false)
    client.close()
  })
})

describe('a session can have a checkout of its own', () => {
  async function waitForSettlement(url: string, status: string) {
    const deadline = Date.now() + 5000
    let job
    while (Date.now() < deadline) {
      job = await (await fetch(url)).json()
      if (job?.status === status) return job
      await Bun.sleep(20)
    }
    throw new Error(`Expected settlement status ${status}, received ${job?.status ?? 'none'}`)
  }

  function repoWorkspace2(): string {
    const path = join(dir, 'repo')
    mkdirSync(path)
    const run = (...args: string[]) => spawnSync('git', args, { cwd: path })
    run('init', '-q')
    run('config', 'user.email', 'test@example.com')
    run('config', 'user.name', 'Test')
    writeFileSync(join(path, 'app.txt'), 'original\n')
    run('add', '.')
    run('commit', '-qm', 'first')
    return path
  }

  it.skipIf(process.platform === 'win32')('settles by stored activity after restart and runs the authorized worktree cleanup once', async () => {
    const workspace = repoWorkspace2()
    const databasePath = join(dir, 'test.sqlite')
    const marker = join(dir, 'automatic-cleanup')
    const { driver } = fakeDriver([{ type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }])
    const options = { port, databasePath, resolveDriver: () => driver }
    harness = await serve(options)
    const socket = `ws://127.0.0.1:${port}/ws`
    let client = await Client.connect(socket)
    try {
      const { sessionId } = await bootstrapIsolated(client, workspace)
      const workspaceId = derivedId('c_w')
      const dispatch = (id: string, command: Command) => client.send({ t: 'dispatch', envelope: { id, at: 5, command } })
      dispatch('automatic-cleanup-prepare', { type: 'session.turn.start', sessionId, text: 'Prepare checkout.' })
      expect(await client.waitFor('turn.completed')).toBeTruthy()
      const http = `http://127.0.0.1:${port}`
      const saved = await fetch(`${http}/s/${sessionId}/project-scripts`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'save', script: { name: 'Clean checkout', command: `printf 'cleaned\\n' >> "${marker}"`, runOnSettle: true } }),
      })
      expect(saved.status).toBe(201)
      dispatch('idle-policy-off', { type: 'settings.update', changes: { autoSettleAfterDays: null } })
      expect(await client.waitForDispatch('idle-policy-off')).toMatchObject({ t: 'dispatched' })
      const create = async (id: string) => {
        dispatch(id, { type: 'session.create', workspaceId, driverKind: 'claude' })
        return client.subscribeCreatedSession(id)
      }
      const empty = await create('idle-empty')
      const never = await create('idle-never')
      const recent = await create('idle-recent')
      dispatch('idle-protect', { type: 'session.organize', sessionId: never, action: 'auto-settle', mode: 'never' })
      expect(await client.waitForDispatch('idle-protect')).toMatchObject({ t: 'dispatched' })
      client.close()
      harness.stop()
      {
        using db = new Database(databasePath)
        db.query("UPDATE events SET created_at = datetime('now', '-8 days') WHERE session_id IN (?, ?, ?)").run(sessionId, empty, never)
      }
      harness = await serve(options)
      client = await Client.connect(socket)
      expect(harness.engine.current.sessions.get(sessionId)?.navigation?.settledAt).toBeFalsy()
      dispatch('idle-policy-on', { type: 'settings.update', changes: { autoSettleAfterDays: 7 } })
      expect(await client.waitForDispatch('idle-policy-on')).toMatchObject({ t: 'dispatched' })
      expect(await waitForSettlement(`${http}/s/${sessionId}/project-settlement`, 'completed')).toMatchObject({ exitCode: 0 })
      expect(readFileSync(marker, 'utf8')).toBe('cleaned\n')
      const sessions = harness.engine.current.sessions
      expect(sessions.get(empty)?.navigation?.settledAutomatically).toBe(true)
      expect(sessions.get(sessionId)?.navigation?.settledAutomatically).toBe(true)
      expect(sessions.get(never)?.navigation?.settledAt).toBeFalsy()
      expect(sessions.get(recent)?.navigation?.settledAt).toBeFalsy()
      expect(sessions.get(recent)!.lastActivityAt).toBeGreaterThan(Date.now() - 60_000)
      dispatch('forged-idle', { type: 'thread.settle.inactive', sessionId: recent })
      expect(await client.waitForRejection('forged-idle')).toBeTruthy()
      dispatch('idle-restore', { type: 'session.organize', sessionId, action: 'unsettle' })
      expect(await client.waitForDispatch('idle-restore')).toMatchObject({ t: 'dispatched' })
      client.close()
      harness.stop()
      harness = await serve(options)
      expect(harness.engine.current.sessions.get(sessionId)?.keepActiveUntilTurn).toBe(true)
      expect(harness.engine.current.sessions.get(sessionId)?.navigation?.settledAt).toBeFalsy()
      expect(readFileSync(marker, 'utf8')).toBe('cleaned\n')
    }
    finally { client.close() }
  }, 25_000)

  it.skipIf(process.platform === 'win32')('commits and runs one settlement script per isolated checkout transition', async () => {
    const workspace = repoWorkspace2()
    const databasePath = join(dir, 'test.sqlite')
    const gate = join(dir, 'settlement-gate')
    const succeed = join(dir, 'settlement-succeed')
    const marker = join(dir, 'settlement-launches')
    const command = `printf '%s\\n' "$T3CODE_WORKTREE_PATH" >> "${marker}"\nprintf 'Fixture cleanup\\n'\nwhile /bin/test ! -f "${gate}"; do sleep 0.1; done\n/bin/test -f "${succeed}" || exit 7`
    writeFileSync(join(workspace, 't3.json'), JSON.stringify({ scripts: [{ name: 'Clean checkout', command, runOnSettle: true }] }))
    const { driver } = fakeDriver([{ type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }])
    const options = { port, databasePath, resolveDriver: () => driver }
    harness = await serve(options)
    const socket = `ws://127.0.0.1:${port}/ws`
    let client = await Client.connect(socket)
    try {
      const { sessionId } = await bootstrapIsolated(client, workspace)
      const base = `http://127.0.0.1:${port}/s/${sessionId}`
      const post = (operation: unknown) => fetch(`${base}/project-scripts`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(operation),
      })
      const { imports } = await (await fetch(`${base}/project-scripts`)).json()
      expect(imports[0]).toMatchObject({ runOnSettle: true })
      const imported = await post({ action: 'import', key: imports[0].key })
      expect(imported.status).toBe(201)
      const { script } = await imported.json()
      expect((await post({ action: 'save', script: { name: 'Another cleanup', command: 'exit 9', runOnSettle: true } })).status).toBe(201)
      const { scripts } = await (await fetch(`${base}/project-scripts`)).json()
      expect(scripts.map((entry: { name: string, runOnSettle: boolean }) => [entry.name, entry.runOnSettle]))
        .toEqual([['Clean checkout', false], ['Another cleanup', true]])
      expect((await post({ action: 'save', id: script.id, script })).status).toBe(200)
      expect(existsSync(marker)).toBe(false)
      const dispatch = (id: string, command: Command) => client.send({ t: 'dispatch', envelope: { id, at: 5, command } })
      dispatch('before-settlement', { type: 'session.turn.start', sessionId, text: 'Prepare an isolated checkout.' })
      expect(await client.waitFor('turn.completed')).toBeTruthy()
      const checkout = harness.engine.current.sessions.get(sessionId)!.worktreePath
      expect(checkout).not.toBe(workspace)
      const settle = { type: 'session.organize', sessionId, action: 'settle' } as const
      {
        using db = new Database(databasePath)
        db.exec(`CREATE TRIGGER fail_settlement_intent BEFORE INSERT ON harness_project_settlements
          BEGIN SELECT RAISE(ABORT, 'fixture refused settlement intent'); END`)
      }
      dispatch('rolled-back-settlement', settle)
      expect(await client.waitForRejection('rolled-back-settlement')).toBeTruthy()
      expect(harness.engine.current.sessions.get(sessionId)?.navigation?.settledAt).toBeFalsy()
      expect(existsSync(marker)).toBe(false)
      {
        using db = new Database(databasePath)
        expect(db.query('SELECT command_id FROM command_receipts WHERE command_id = ?').get('rolled-back-settlement')).toBeNull()
        db.exec('DROP TRIGGER fail_settlement_intent')
      }
      const getJob = (status: string) => waitForSettlement(`${base}/project-settlement`, status)
      const verificationStarted = Promise.withResolvers<void>()
      const continueVerification = Promise.withResolvers<void>()
      const verifyCheckout = ProviderRuntime.prototype.checkProjectWorktree
      const verification = spyOn(ProviderRuntime.prototype, 'checkProjectWorktree').mockImplementation(async function (this: ProviderRuntime, scope) {
        verificationStarted.resolve()
        await continueVerification.promise
        return verifyCheckout.call(this, scope)
      })
      try {
        dispatch('first-settlement', settle)
        expect(await client.waitForDispatch('first-settlement')).toMatchObject({ t: 'dispatched', replayed: false })
        await verificationStarted.promise
        const waiting = await (await fetch(`${base}/project-settlement`)).json()
        expect(waiting).toMatchObject({ status: 'pending', output: '' })
      }
      finally {
        continueVerification.resolve()
        verification.mockRestore()
      }
      const running = await getJob('running')
      expect(running).toMatchObject({ name: 'Clean checkout' })
      client.send({ t: 'term-open', workspaceId: derivedId('c_w'), sessionId, resumeKey: running.resumeKey, resumeOnly: true })
      for (let attempt = 0; attempt < 100 && !client.events.some(frame => frame.t === 'term-opened'); attempt++) await Bun.sleep(20)
      expect(client.events.some(frame => frame.t === 'term-opened')).toBe(true)
      writeFileSync(gate, '')
      const failed = await getJob('failed')
      expect(failed).toMatchObject({ exitCode: 7, output: 'Fixture cleanup' })
      expect(failed).not.toHaveProperty('command')
      client.close()
      harness.stop()
      harness = await serve(options)
      client = await Client.connect(socket)
      expect(await getJob('failed')).toMatchObject({ resumeKey: failed.resumeKey, exitCode: 7 })
      client.send({ t: 'term-open', workspaceId: derivedId('c_w'), sessionId, resumeKey: failed.resumeKey, resumeOnly: true })
      for (let attempt = 0; attempt < 100 && !client.events.some(frame => frame.t === 'term-opened'); attempt++) await Bun.sleep(20)
      const terminal = client.events.find(frame => frame.t === 'term-opened')
      expect(terminal).toMatchObject({ exit: { code: 7 } })
      expect(JSON.stringify(terminal.checkpoint)).toContain('Fixture cleanup')
      dispatch('first-settlement', settle)
      expect(await client.waitForDispatch('first-settlement')).toMatchObject({ replayed: true })
      expect(readFileSync(marker, 'utf8')).toBe(checkout + '\n')
      dispatch('reopen-before-drop', { ...settle, action: 'unsettle' })
      expect(await client.waitForDispatch('reopen-before-drop')).toMatchObject({ t: 'dispatched' })
      writeFileSync(succeed, '')
      dispatch('drop-settlement', { ...settle, action: 'drop', destination: 'settled' })
      expect(await client.waitForDispatch('drop-settlement')).toMatchObject({ t: 'dispatched' })
      const completed = await getJob('completed')
      expect(completed).toMatchObject({ exitCode: 0, output: '' })
      expect(completed.resumeKey).not.toBe(failed.resumeKey)
      expect(readFileSync(marker, 'utf8')).toBe((checkout + '\n').repeat(2))
      using db = new Database(databasePath)
      expect(db.query('SELECT resume_key FROM harness_terminal_history WHERE resume_key = ?').get(completed.resumeKey)).toBeNull()
    }
    finally { client.close() }
  }, 25_000)

  it.skipIf(process.platform === 'win32')('recovers a pending host settlement after restart without launching from a paired or shared checkout', async () => {
    const workspace = repoWorkspace2()
    const databasePath = join(dir, 'test.sqlite')
    const marker = join(dir, 'authorized-cleanup')
    const { driver } = fakeDriver([{ type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }])
    const options = { port, databasePath, localTokenPath: join(dir, 'host-token'), remote: true, resolveDriver: () => driver }
    harness = await serve(options)
    const socket = `ws://127.0.0.1:${port}/ws`
    const paired = await harness.access!.redeem(harness.access!.openPairing().code, 'Fixture remote')
    if (!paired.ok) throw new Error('Fixture pairing failed.')
    const device = await Client.connect(socket, paired.token)
    let host = await Client.connect(socket, harness.access!.localToken)
    try {
      const { sessionId } = await bootstrapIsolated(host, workspace)
      const base = `http://127.0.0.1:${port}/s/${sessionId}`
      const auth = (token = harness.access!.localToken) => ({ authorization: `Bearer ${token}` })
      const settlementUrl = `${base}/project-settlement`
      const status = async () => (await fetch(settlementUrl, { headers: auth() })).json()
      const save = await fetch(`${base}/project-scripts`, {
        method: 'POST',
        headers: { ...auth(), 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'save', script: { name: 'Clean checkout', command: `printf 'cleaned\\n' >> "${marker}"`, runOnSettle: true } }),
      })
      expect(save.status).toBe(201)
      const dispatch = (id: string, command: Command, socket = host) => socket.send({ t: 'dispatch', envelope: { id, at: 5, command } })
      const settle = { type: 'session.organize', sessionId, action: 'settle' } as const
      dispatch('authorized-prepare', { type: 'session.turn.start', sessionId, text: 'Prepare an isolated checkout.' })
      expect(await host.waitFor('turn.completed')).toBeTruthy()
      dispatch('shared-thread', { type: 'session.create', workspaceId: derivedId('c_w'), driverKind: 'claude' })
      const shared = await host.subscribeCreatedSession('shared-thread')
      dispatch('shared-settle', { ...settle, sessionId: shared })
      expect(await host.waitForDispatch('shared-settle')).toMatchObject({ t: 'dispatched' })
      expect(await (await fetch(`http://127.0.0.1:${port}/s/${shared}/project-settlement`, { headers: auth() })).json()).toBeNull()
      dispatch('paired-settle', settle, device)
      expect(await device.waitForDispatch('paired-settle')).toMatchObject({ t: 'dispatched' })
      expect((await fetch(settlementUrl, { headers: auth(paired.token) })).status).toBe(403)
      expect(await status()).toBeNull()
      expect(existsSync(marker)).toBe(false)
      dispatch('unsettle-before-host', { ...settle, action: 'unsettle' })
      expect(await host.waitForDispatch('unsettle-before-host')).toMatchObject({ t: 'dispatched' })
      {
        using db = new Database(databasePath)
        db.exec(`CREATE TRIGGER defer_settlement_claim BEFORE UPDATE ON harness_project_settlements
          WHEN NEW.status = 'running' BEGIN SELECT RAISE(ABORT, 'fixture host stopped before launch'); END`)
      }
      dispatch('host-settle-after-pairing', settle)
      expect(await host.waitForDispatch('host-settle-after-pairing')).toMatchObject({ t: 'dispatched' })
      const pending = await status()
      expect(pending).toMatchObject({ status: 'pending' })
      expect(existsSync(marker)).toBe(false)
      host.close()
      harness.stop()
      {
        using db = new Database(databasePath)
        db.exec('DROP TRIGGER defer_settlement_claim')
      }
      harness = await serve(options)
      host = await Client.connect(socket, harness.access!.localToken)
      let job = await status()
      for (let attempt = 0; attempt < 100 && job?.status !== 'completed'; attempt++) {
        await Bun.sleep(25)
        job = await status()
      }
      expect(job).toMatchObject({ status: 'completed', resumeKey: pending.resumeKey, exitCode: 0 })
      expect(readFileSync(marker, 'utf8')).toBe('cleaned\n')
    }
    finally {
      device.close()
      host.close()
    }
  }, 25_000)

  it.skipIf(process.platform === 'win32').each([true, false])('runs initial and restored worktree setup with provider waiting set to %s', async (waitForSetup) => {
    const workspace = repoWorkspace2()
    const gate = join(dir, 'finish-setup')
    const started = join(dir, 'started-setup')
    const { driver } = fakeDriver([{ type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }])
    const launches: string[] = []
    harness = await serve({ port, databasePath: join(dir, 'test.sqlite'), resolveDriver: () => ({
      ...driver,
      async create(config) {
        launches.push(config.workspacePath)
        return driver.create(config)
      },
    }) })
    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    try {
      const { sessionId } = await bootstrapIsolated(client, workspace)
      const base = `http://127.0.0.1:${port}/s/${sessionId}`
      // Polling should see the complete marker, even on a slow or loaded runner.
      const command = [
        'test "$PWD" = "$T3CODE_WORKTREE_PATH" || exit 11',
        'test -f "$T3CODE_PROJECT_ROOT/app.txt" || exit 12',
        `{ if test -f "${started}"; then cat "${started}"; fi; printf 'started\\n'; } > "${started}.tmp"`,
        `mv "${started}.tmp" "${started}"`,
        `while /bin/test ! -f "${gate}"; do sleep 0.1; done`,
        "printf 'setup fixture finished\\n'",
      ].join('\n')
      writeFileSync(join(workspace, 't3.json'), JSON.stringify({ scripts: [{ name: 'Fixture setup', command, runOnWorktreeCreate: true, async: !waitForSetup }] }))
      const { imports } = await (await fetch(`${base}/project-scripts`)).json()
      expect(imports[0]).toMatchObject({ waitForSetup, runOnWorktreeCreate: true })
      expect(await (await fetch(`${base}/project-setup`)).json()).toBeNull()
      const post = (operation: unknown) => fetch(`${base}/project-scripts`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(operation),
      })
      expect((await post({ action: 'import', key: imports[0].key })).status).toBe(201)
      expect(existsSync(started)).toBe(false)
      const turn = (id: string) => client.send({ t: 'dispatch', envelope: { id, at: 5, command: { type: 'session.turn.start', sessionId, text: 'Work in isolation.' } } })
      turn('setup-first-turn')
      for (let attempt = 0; attempt < 300 && !existsSync(started); attempt++) await Bun.sleep(20)
      expect(readFileSync(started, 'utf8')).toBe('started\n')
      const running = await (await fetch(`${base}/project-setup`)).json()
      expect(running).toMatchObject({ name: 'Fixture setup', status: 'running' })
      expect(running).not.toHaveProperty('command')
      if (waitForSetup) expect(launches).toHaveLength(0)
      else expect(await client.waitFor('turn.completed')).toBeTruthy()
      writeFileSync(gate, '')
      expect(await client.waitFor('turn.completed')).toBeTruthy()
      let setup = running
      for (let attempt = 0; attempt < 100 && setup.status === 'running'; attempt++) {
        await Bun.sleep(20)
        setup = await (await fetch(`${base}/project-setup`)).json()
      }
      expect(setup).toMatchObject({ status: 'completed', exitCode: 0, resumeKey: running.resumeKey })
      expect(launches).toEqual<unknown>([harness.engine.current.sessions.get(sessionId)?.worktreePath])
      turn('setup-second-turn')
      expect(await client.waitFor('turn.completed', arrival, payload => payload.turnId === 2)).toBeTruthy()
      expect(readFileSync(started, 'utf8')).toBe('started\n')

      const checkout = launches[0]!
      rmSync(gate)
      rmSync(checkout, { recursive: true })
      turn('setup-restored-turn')
      expect(await client.waitFor('session.worktree-restored')).toBeTruthy()
      for (let attempt = 0; attempt < 300 && readFileSync(started, 'utf8') === 'started\n'; attempt++) await Bun.sleep(20)
      expect(readFileSync(started, 'utf8')).toBe('started\nstarted\n')
      const runningAgain = await (await fetch(`${base}/project-setup`)).json()
      expect(runningAgain).toMatchObject({ name: 'Fixture setup', status: 'running' })
      expect(runningAgain.resumeKey).not.toBe(running.resumeKey)
      if (waitForSetup) expect(launches).toEqual([checkout])
      else expect(await client.waitFor('turn.completed', arrival, payload => payload.turnId === 3)).toBeTruthy()
      writeFileSync(gate, '')
      expect(await client.waitFor('turn.completed', arrival, payload => payload.turnId === 3)).toBeTruthy()
      expect(launches).toEqual([checkout, checkout])
      turn('setup-restored-turn')
      for (let attempt = 0; attempt < 100 && !client.events.some(frame => frame.id === 'setup-restored-turn' && frame.replayed); attempt++) await Bun.sleep(20)
      expect(client.events.find(frame => frame.id === 'setup-restored-turn' && frame.replayed)).toBeTruthy()
      expect(readFileSync(started, 'utf8')).toBe('started\nstarted\n')
      expect(client.payloads('session.worktree-restored')).toHaveLength(1)
    }
    finally { client.close() }
  }, 35_000)

  it.skipIf(process.platform === 'win32')('reruns setup for a queued message only when the host sent it', async () => {
    const workspace = repoWorkspace2()
    const databasePath = join(dir, 'test.sqlite')
    const marker = join(dir, 'setup-runs')
    const { driver } = fakeDriver([{ type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }])
    harness = await serve({ port, databasePath, remote: true, localTokenPath: join(dir, 'host-token'), resolveDriver: () => driver })
    const access = harness.access!
    const paired = await access.redeem(access.openPairing().code, 'Fixture remote')
    if (!paired.ok) throw new Error('Fixture pairing failed.')
    const url = `ws://127.0.0.1:${port}/ws`
    const host = await Client.connect(url, access.localToken)
    const device = await Client.connect(url, paired.token)
    try {
      const { sessionId } = await bootstrap(host, workspace, true)
      device.send({ t: 'subscribe', sessionId })
      const saved = await fetch(`http://127.0.0.1:${port}/s/${sessionId}/project-scripts`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${access.localToken}` },
        body: JSON.stringify({ action: 'save', script: { name: 'Prepare project', command: `printf 'ready\\n' >> "${marker}"`, runOnWorktreeCreate: true, waitForSetup: true } }),
      })
      expect(saved.status).toBe(201)
      const message = (client: Client, id: string, type: 'session.turn.start' | 'session.queue.add') =>
        client.send({ t: 'dispatch', envelope: { id, at: 5, command: { type, sessionId, text: 'Work in isolation.' } } })
      message(host, 'queue-setup-first', 'session.turn.start')
      expect(await host.waitFor('turn.completed')).toBeTruthy()
      expect(readFileSync(marker, 'utf8')).toBe('ready\n')
      const checkout = harness.engine.current.sessions.get(sessionId)!.worktreePath

      rmSync(checkout, { recursive: true })
      message(device, 'queue-setup-device', 'session.queue.add')
      expect(await host.waitFor('turn.completed', arrival, payload => payload.turnId === 2)).toBeTruthy()
      expect(existsSync(checkout)).toBe(true)
      expect(readFileSync(marker, 'utf8')).toBe('ready\n')

      rmSync(checkout, { recursive: true })
      message(host, 'queue-setup-host', 'session.queue.add')
      expect(await host.waitFor('turn.completed', arrival, payload => payload.turnId === 3)).toBeTruthy()
      expect(readFileSync(marker, 'utf8')).toBe('ready\nready\n')
      using db = new Database(databasePath, { readonly: true })
      expect(db.query('SELECT id FROM harness_host_messages').all()).toEqual([])
    }
    finally {
      host.close()
      device.close()
    }
  }, 35_000)

  it.skipIf(process.platform === 'win32')('defers setup after restoring two checkouts for a file rewind across restart', async () => {
    const workspace = repoWorkspace2()
    const child = join(workspace, 'child')
    mkdirSync(child)
    expect(spawnSync('git', ['init', '-q'], { cwd: child }).status).toBe(0)
    expect(spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'child'], { cwd: child }).status).toBe(0)
    const databasePath = join(dir, 'test.sqlite')
    const marker = join(dir, 'setup-generations')
    const { driver } = fakeDriver([{ type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }])
    const options = { port, databasePath, resolveDriver: () => driver }
    harness = await serve(options)
    const socket = `ws://127.0.0.1:${port}/ws`
    let client = await Client.connect(socket)
    try {
      const { sessionId } = await bootstrapIsolated(client, workspace)
      const base = `http://127.0.0.1:${port}/s/${sessionId}`
      const setup = () => fetch(`${base}/project-setup`).then(response => response.json())
      const saved = await fetch(`${base}/project-scripts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'save', script: {
          name: 'Prepare project',
          command: `test -f child/.git && printf 'ready\\n' >> "${marker}"`,
          runOnWorktreeCreate: true,
          waitForSetup: true,
        } }),
      })
      expect(saved.status).toBe(201)
      const turn = (id: string) => client.send({ t: 'dispatch', envelope: { id, at: 5, command: { type: 'session.turn.start', sessionId, text: 'Work in isolation.' } } })
      turn('setup-before-rewind')
      expect(await client.waitFor('turn.completed')).toBeTruthy()
      const first = await setup()
      expect(first).toMatchObject({ status: 'completed', exitCode: 0 })
      const session = harness.engine.current.sessions.get(sessionId)!
      expect(session.combinedWorktree?.checkouts).toHaveLength(2)
      const checkpointId = session.checkpoints.find(checkpoint => checkpoint.kind === 'turn-start')!.id
      rmSync(session.worktreePath, { recursive: true })
      client.send({ t: 'dispatch', envelope: { id: 'setup-file-rewind', at: 6, command: { type: 'session.checkpoint.revert', sessionId, checkpointId } } })
      expect(await client.waitForDispatch('setup-file-rewind')).toMatchObject({ t: 'dispatched' })
      const restored = await client.waitFor('checkpoint.restored')
      expect(client.payloads('checkpoint.restore-failed')).toEqual([])
      expect(restored).toMatchObject({ checkpointId })
      expect(client.payloads('session.worktree-restored')).toHaveLength(1)
      expect(readFileSync(marker, 'utf8')).toBe('ready\n')
      const pending = await setup()
      expect(pending.status).toBe('pending')
      expect(pending.resumeKey).not.toBe(first.resumeKey)
      client.close()
      harness.stop()
      harness = await serve(options)
      client = await Client.connect(socket)
      client.send({ t: 'subscribe', sessionId })
      expect(await setup()).toMatchObject({ status: 'pending', resumeKey: pending.resumeKey })
      client.send({ t: 'term-open', workspaceId: derivedId('c_w'), sessionId, resumeKey: first.resumeKey, resumeOnly: true })
      for (let attempt = 0; attempt < 100 && !client.events.some(frame => frame.t === 'term-opened'); attempt++) await Bun.sleep(20)
      expect(client.events.find(frame => frame.t === 'term-opened')).toMatchObject({ exit: { code: 0 } })
      turn('setup-after-rewind')
      expect(await client.waitFor('turn.completed', arrival, payload => payload.turnId === 2)).toBeTruthy()
      expect(await setup()).toMatchObject({ status: 'completed', resumeKey: pending.resumeKey, exitCode: 0 })
      expect(readFileSync(marker, 'utf8')).toBe('ready\nready\n')
      expect(readFileSync(join(workspace, 'app.txt'), 'utf8')).toBe('original\n')
    }
    finally { client.close() }
  }, 60_000)

  it.skipIf(process.platform === 'win32')('keeps an uncertain worktree setup blocked until an explicit retry after restart', async () => {
    const workspace = repoWorkspace2()
    const databasePath = join(dir, 'test.sqlite')
    const { driver } = fakeDriver([{ type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }])
    const options = { port, databasePath, resolveDriver: () => driver }
    harness = await serve(options)
    const socket = `ws://127.0.0.1:${port}/ws`
    let client = await Client.connect(socket)
    try {
      const { sessionId } = await bootstrapIsolated(client, workspace)
      const base = `http://127.0.0.1:${port}/s/${sessionId}`
      const script = { name: 'Fixture setup', command: "printf 'fixture setup output\\n'; exit 7", runOnWorktreeCreate: true, waitForSetup: true }
      const post = (operation: unknown) => fetch(`${base}/project-scripts`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(operation),
      })
      const saved = await post({ action: 'save', script })
      expect(saved.status).toBe(201)
      const id = (await saved.json()).script.id
      const turn = (id: string) => client.send({ t: 'dispatch', envelope: { id, at: 5, command: { type: 'session.turn.start', sessionId, text: 'Work in isolation.' } } })
      turn('setup-failure')
      expect(await client.waitFor('session.failed')).toMatchObject({ message: expect.stringContaining('exited with code 7') })
      const failed = await (await fetch(`${base}/project-setup`)).json()
      expect(failed).toMatchObject({ status: 'failed', exitCode: 7 })
      expect(client.payloads('turn.completed')).toHaveLength(0)
      client.close()
      harness.stop()
      {
        using db = new Database(databasePath)
        db.query("UPDATE harness_project_setup SET status = 'running', exitCode = NULL WHERE session_id = ?").run(sessionId)
      }
      harness = await serve(options)
      client = await Client.connect(socket)
      client.send({ t: 'subscribe', sessionId })
      expect(await (await fetch(`${base}/project-setup`)).json()).toMatchObject({ status: 'interrupted', resumeKey: failed.resumeKey })
      turn('setup-no-effect-replay')
      expect(await client.waitFor('session.failed', arrival, payload => payload.message.includes('was interrupted'))).toBeTruthy()
      expect(client.payloads('turn.completed')).toHaveLength(0)
      expect((await post({ action: 'save', id, script: { ...script, command: "printf 'fixture setup recovered\\n'" } })).status).toBe(200)
      expect((await post({ action: 'retry-setup' })).status).toBe(204)
      expect(await (await fetch(`${base}/project-setup`)).json()).toMatchObject({ status: 'pending', resumeKey: expect.not.stringMatching(failed.resumeKey) })
      client.send({ t: 'term-open', workspaceId: derivedId('c_w'), sessionId, resumeKey: failed.resumeKey, resumeOnly: true })
      for (let attempt = 0; attempt < 100 && !client.events.some(frame => frame.t === 'term-opened'); attempt++) await Bun.sleep(20)
      const opened = client.events.find(frame => frame.t === 'term-opened')
      expect(opened).toMatchObject({ exit: { code: null } })
      expect(JSON.stringify(opened.checkpoint)).toContain('fixture setup output')
      turn('setup-explicit-retry')
      expect(await client.waitFor('turn.completed')).toBeTruthy()
      expect(await (await fetch(`${base}/project-setup`)).json()).toMatchObject({ status: 'completed', exitCode: 0 })
    }
    finally { client.close() }
  }, 20_000)

  it('runs the agent in a worktree and leaves the workspace alone', async () => {
    // What isolation buys: the agent edits its own checkout, so a second
    // session — or the person at the keyboard — is not working in the same
    // files.
    const workspace = repoWorkspace2()
    let ranIn = ''

    const driver: Driver = {
      kind: 'claude',
      async probe() { return { status: 'ready' } },
      async create(config) {
        ranIn = config.workspacePath
        return {
          async *startTurn() {
            writeFileSync(join(ranIn, 'app.txt'), 'agent edited this\n')
            yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
          },
          async interrupt() {}, async respondApproval() {}, async stop() {},
        }
      },
    }
    harness = await serve({ port, databasePath: join(dir, 'test.sqlite'), resolveDriver: () => driver })

    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    const { sessionId } = await bootstrapIsolated(client, workspace)
    client.send({ t: 'dispatch', envelope: { id: 'c_turn', at: 5, command: { type: 'session.turn.start', sessionId, text: 'edit' } } })
    expect(await client.waitFor('turn.completed')).toBeTruthy()

    const session = harness.engine.current.sessions.get(sessionId)!
    expect(session.branch).toBe(`harness/session-${sessionId}`)
    expect(session.worktreePath).toBeTruthy()

    // The agent ran in the worktree, not the workspace.
    expect(ranIn).toBe(session.worktreePath)
    expect(readFileSync(join(session.worktreePath, 'app.txt'), 'utf8')).toBe('agent edited this\n')
    expect(readFileSync(join(workspace, 'app.txt'), 'utf8')).toBe('original\n')
    client.close()
  }, 30_000)

  it('runs in the workspace when not asked to isolate', async () => {
    // Unchanged behaviour for every existing session.
    const workspace = repoWorkspace2()
    let ranIn = ''
    const driver: Driver = {
      kind: 'claude',
      async probe() { return { status: 'ready' } },
      async create(config) {
        ranIn = config.workspacePath
        return { async *startTurn() { yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 } }, async interrupt() {}, async respondApproval() {}, async stop() {} }
      },
    }
    harness = await serve({ port, databasePath: join(dir, 'test.sqlite'), resolveDriver: () => driver })

    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    const { sessionId } = await bootstrap(client, workspace)
    client.send({ t: 'dispatch', envelope: { id: 'c_turn', at: 5, command: { type: 'session.turn.start', sessionId, text: 'x' } } })
    await client.waitFor('turn.completed')

    expect(ranIn).toBe(workspace)
    expect(harness.engine.current.sessions.get(sessionId)!.worktreePath).toBe('')
    client.close()
  }, 30_000)

  it('still runs when the workspace is not a repository', async () => {
    // `--isolate` on a plain directory must not be a footgun: there is nothing
    // to branch from, and the turn should simply run where it is.
    const { driver } = fakeDriver([{ type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }])
    harness = await serve({ port, databasePath: join(dir, 'test.sqlite'), resolveDriver: () => driver })

    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    const { sessionId } = await bootstrapIsolated(client, dir)
    client.send({ t: 'dispatch', envelope: { id: 'c_turn', at: 5, command: { type: 'session.turn.start', sessionId, text: 'x' } } })

    expect(await client.waitFor('turn.completed')).toBeTruthy()
    expect(harness.engine.current.sessions.get(sessionId)!.worktreePath).toBe('')
    client.close()
  }, 30_000)

  it.each(['present', 'missing before send', 'missing before file rewind', 'deleted branch before file rewind and send'] as const)('reuses the same worktree across turns with checkout %s', async (scenario) => {
    const workspace = repoWorkspace2()
    const { driver } = fakeDriver([{ type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }])
    const opened: string[] = []
    harness = await serve({ port, databasePath: join(dir, 'test.sqlite'), resolveDriver: () => ({
      ...driver,
      async create(config) {
        opened.push(config.workspacePath)
        return driver.create(config)
      },
    }) })

    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    const { sessionId } = await bootstrapIsolated(client, workspace)
    client.send({ t: 'dispatch', envelope: { id: 'c_t1', at: 5, command: { type: 'session.turn.start', sessionId, text: 'one' } } })
    expect(await client.waitFor('turn.completed')).toBeTruthy()
    const session = harness.engine.current.sessions.get(sessionId)!
    const first = session.worktreePath
    if (scenario !== 'present') rmSync(first, { recursive: true })
    if (scenario === 'deleted branch before file rewind and send') {
      const deleted = spawnSync('git', ['update-ref', '-d', `refs/heads/${session.branch}`], { cwd: workspace })
      expect(deleted.status).toBe(0)
      const checkpointId = session.checkpoints.find(checkpoint => checkpoint.kind === 'turn-start')!.id
      client.send({ t: 'dispatch', envelope: { id: 'reject-file-recovery', at: 6, command: { type: 'session.checkpoint.revert', sessionId, checkpointId } } })
      expect(await client.waitFor('checkpoint.restore-failed')).toMatchObject({ checkpointId, message: expect.stringContaining('branch') })
      expect(existsSync(first)).toBe(false)
    }
    if (scenario === 'missing before file rewind') {
      const checkpointId = session.checkpoints.find(checkpoint => checkpoint.kind === 'turn-start')!.id
      client.send({ t: 'dispatch', envelope: { id: 'file-recovery', at: 6, command: { type: 'session.checkpoint.revert', sessionId, checkpointId } } })
      expect(await client.waitFor('checkpoint.restored')).toMatchObject({ checkpointId })
      expect(existsSync(first)).toBe(true)
    }

    client.send({ t: 'dispatch', envelope: { id: 'c_t2', at: 6, command: { type: 'session.turn.start', sessionId, text: 'two' } } })
    expect(await client.waitFor('turn.completed', arrival, event => event.turnId === 2)).toBeTruthy()

    expect(harness.engine.current.sessions.get(sessionId)!.worktreePath).toBe(first)
    expect(client.payloads('session.isolated')).toHaveLength(1)
    expect(opened).toEqual(scenario === 'present' ? [first] : [first, first])
    client.close()
  }, 30_000)

  it('runs project layout commands only for the trusted host and cleans up through the configured command', async () => {
    const workspace = repoWorkspace2()
    const log = join(workspace, 'layout-fixture.log')
    writeFileSync(join(workspace, 't3.json'), JSON.stringify({
      worktreeLayout: {
        create: [
          'test "$PWD" = "$T3_PROJECT_ROOT"',
          'test -z "$T3_WORKTREE_REPOSITORIES"',
          'git worktree add -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH" HEAD',
          'printf "created\\n" >> "$T3_PROJECT_ROOT/layout-fixture.log"',
          'touch "$T3_WORKTREE_ROOT/setup-marker"',
        ].join(' && '),
        remove: 'rm "$T3_WORKTREE_ROOT/setup-marker" && printf "removed\\n" >> "$T3_PROJECT_ROOT/layout-fixture.log"',
      },
    }))
    const databasePath = join(dir, 'test.sqlite')
    const opened: string[] = []
    const { driver } = fakeDriver([{ type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }])
    harness = await serve({
      port, databasePath, remote: true, localTokenPath: join(dir, 'host-token'),
      resolveDriver: () => ({
        ...driver,
        async create(config: DriverConfig) {
          opened.push(config.workspacePath)
          return driver.create(config)
        },
      }),
    })
    const access = harness.access!
    const paired = await access.redeem(access.openPairing().code, 'Fixture remote')
    if (!paired.ok) throw new Error('Fixture pairing failed.')
    const url = `ws://127.0.0.1:${port}/ws`
    const host = await Client.connect(url, access.localToken)
    const device = await Client.connect(url, paired.token)
    try {
      const { sessionId } = await bootstrap(host, workspace, true)
      const requestOptions = async (token: string) => {
        const response = await fetch(`http://127.0.0.1:${port}/workspace-repositories?workspace=${derivedId('c_w')}`, {
          headers: { authorization: `Bearer ${token}` },
        })
        return response.json()
      }
      expect(await requestOptions(paired.token)).toMatchObject({ requiresProjectCommand: true, canStartWorktree: false })
      expect(await requestOptions(access.localToken)).toMatchObject({ requiresProjectCommand: true, canStartWorktree: true })
      device.send({ t: 'subscribe', sessionId })
      const turn = (client: Client, id: string) => client.send({ t: 'dispatch', envelope: {
        id, at: 5, command: { type: 'session.turn.start', sessionId, text: 'Fixture turn' },
      } })
      turn(device, 'layout-device')
      expect(await device.waitFor('session.failed')).toMatchObject({ message: expect.stringContaining('trusted Harness host') })
      expect(existsSync(log)).toBe(false)
      expect(opened).toEqual([])
      turn(host, 'layout-host')
      expect(await host.waitFor('turn.completed')).toBeTruthy()
      const ready = harness.engine.current.sessions.get(sessionId)?.combinedWorktree
      expect(ready?.checkouts).toHaveLength(1)
      expect(opened).toEqual<unknown>([ready?.path])
      expect(readFileSync(log, 'utf8')).toBe('created\n')
      {
        using db = new Database(databasePath, { readonly: true })
        const events = db.query("SELECT payload FROM events WHERE type IN ('session.worktree-reserved', 'session.isolated')").all()
        expect(JSON.stringify(events)).not.toContain('layout-fixture.log')
      }
      turn(device, 'layout-device-resume')
      expect(await device.waitFor('turn.completed', arrival, event => event.turnId === 3)).toBeTruthy()
      expect(readFileSync(log, 'utf8')).toBe('created\n')
      host.send({ t: 'dispatch', envelope: { id: 'layout-delete', at: 8, command: { type: 'profile.delete', profileId: derivedId('c_p') } } })
      expect(await host.waitForDispatch('layout-delete')).toMatchObject({ t: 'dispatched' })
      for (let i = 0; i < 300 && existsSync(ready!.path); i++) await Bun.sleep(20)
      expect(readFileSync(log, 'utf8')).toBe('created\nremoved\n')
      expect(existsSync(ready!.path)).toBe(false)
    }
    finally {
      host.close()
      device.close()
    }
  }, 30_000)

  it('stops a running project layout through the thread interruption command', async () => {
    const workspace = repoWorkspace2()
    writeFileSync(join(workspace, 't3.json'), JSON.stringify({
      worktreeLayout: {
        create: 'touch "$T3_PROJECT_ROOT/setup-started" && sleep 60 && touch "$T3_PROJECT_ROOT/setup-fell-through"',
      },
    }))
    const { driver } = fakeDriver([])
    harness = await serve({ port, databasePath: join(dir, 'test.sqlite'), resolveDriver: () => driver })
    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    try {
      const { sessionId } = await bootstrap(client, workspace, true)
      client.send({ t: 'dispatch', envelope: {
        id: 'start-layout-to-stop', at: 5, command: { type: 'session.turn.start', sessionId, text: 'Run the fixture setup' },
      } })
      for (let i = 0; i < 300 && !existsSync(join(workspace, 'setup-started')); i++) await Bun.sleep(10)
      expect(existsSync(join(workspace, 'setup-started'))).toBe(true)
      client.send({ t: 'dispatch', envelope: {
        id: 'stop-layout', at: 6, command: { type: 'session.turn.interrupt', sessionId },
      } })
      expect(await client.waitFor('turn.interrupted')).toBeTruthy()
      const intent = harness.engine.current.sessions.get(sessionId)?.worktreeIntent
      if (!intent) throw new Error('The layout was not reserved.')
      const result = join(intent.path, '..', '.harness-layout-create-failed')
      for (let i = 0; i < 300 && !existsSync(result); i++) await Bun.sleep(10)
      expect(existsSync(result)).toBe(true)
      expect(existsSync(join(workspace, 'setup-fell-through'))).toBe(false)
      expect(client.payloads('session.failed')).toHaveLength(0)
    }
    finally { client.close() }
  }, 30_000)

  it('recovers a completed layout after a failed isolation write without running its command twice', async () => {
    const workspace = repoWorkspace2()
    const attempts = join(workspace, 'layout-attempts')
    writeFileSync(join(workspace, 't3.json'), JSON.stringify({
      worktreeLayout: {
        create: 'printf "ran\\n" >> "$T3_PROJECT_ROOT/layout-attempts" && git worktree add -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH" HEAD',
      },
    }))
    const databasePath = join(dir, 'test.sqlite')
    const { driver } = fakeDriver([{ type: 'turn-complete', tokensIn: 0, tokensOut: 0, costMicros: 0 }])
    const options = { port, databasePath, resolveDriver: () => driver }
    harness = await serve(options)
    const url = `ws://127.0.0.1:${port}/ws`
    let client = await Client.connect(url)
    try {
      const { sessionId } = await bootstrap(client, workspace, true)
      {
        using db = new Database(databasePath)
        db.exec("CREATE TRIGGER reject_layout_result BEFORE INSERT ON events WHEN NEW.type = 'session.isolated' BEGIN SELECT RAISE(ABORT, 'fixture refused isolation'); END")
      }
      const start = (id: string) => client.send({ t: 'dispatch', envelope: {
        id, at: 5, command: { type: 'session.turn.start', sessionId, text: 'Use the custom layout' },
      } })
      start('layout-initial')
      expect(await client.waitFor('session.failed')).toMatchObject({ message: expect.stringContaining('record the checkout') })
      const path = harness.engine.current.sessions.get(sessionId)?.worktreeIntent?.path
      expect(path && existsSync(path)).toBe(true)
      client.close()
      harness.stop()
      {
        using db = new Database(databasePath)
        db.exec('DROP TRIGGER reject_layout_result')
      }
      harness = await serve(options)
      client = await Client.connect(url)
      expect(harness.engine.current.sessions.get(sessionId)?.worktreePath).toBe(path)
      client.send({ t: 'subscribe', sessionId })
      start('layout-recovered')
      expect(await client.waitFor('turn.completed')).toBeTruthy()
      expect(readFileSync(attempts, 'utf8')).toBe('ran\n')
    }
    finally { client.close() }
  }, 30_000)

  it('does not launch the provider after a known layout failure and rolls back its clean checkout', async () => {
    const workspace = repoWorkspace2()
    const git = (...args: string[]) => spawnSync('git', args, { cwd: workspace, encoding: 'utf8' }).stdout.trim()
    writeFileSync(join(workspace, 't3.json'), JSON.stringify({
      worktreeLayout: { create: 'git worktree add -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH" HEAD && exit 7' },
    }))
    const { driver } = fakeDriver([])
    let launched = false
    harness = await serve({
      port, databasePath: join(dir, 'test.sqlite'),
      resolveDriver: () => ({ ...driver, async create(config: DriverConfig) { launched = true
        return driver.create(config) } }),
    })
    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    try {
      const { sessionId } = await bootstrap(client, workspace, true)
      const turn = (id: string) => client.send({ t: 'dispatch', envelope: {
        id, at: 5, command: { type: 'session.turn.start', sessionId, text: 'Fixture turn' },
      } })
      turn('layout-failure')
      expect(await client.waitFor('session.failed')).toMatchObject({ message: expect.stringContaining('exit status 7') })
      expect(launched).toBe(false)
      expect(git('worktree', 'list', '--porcelain').match(/^worktree /gmu)).toHaveLength(1)
      const intent = harness.engine.current.sessions.get(sessionId)?.worktreeIntent
      expect(intent && existsSync(intent.path)).toBe(false)
      expect(git('branch', '--list', `harness/session-${sessionId}`)).toContain(`harness/session-${sessionId}`)
      turn('layout-failure-retry')
      expect(await client.waitFor('session.failed', arrival, event => String(event.message).includes('failed previously'))).toBeTruthy()
      expect(launched).toBe(false)
    }
    finally { client.close() }
  }, 30_000)

  it('resumes a partially created combined checkout and preserves other Git worktrees', async () => {
    const workspace = join(dir, 'multi-repo')
    const api = join(workspace, 'api')
    const web = join(workspace, 'packages', 'web')
    const git = (cwd: string, ...args: string[]) => {
      const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
      if (result.status !== 0) throw new Error(result.stderr)
      return result.stdout.trim()
    }
    for (const [path, branch] of [[api, 'main'], [web, 'trunk']] as const) {
      mkdirSync(path, { recursive: true })
      git(path, 'init', '-qb', branch)
      git(path, 'config', 'user.email', 'fixture@example.invalid')
      git(path, 'config', 'user.name', 'Fixture')
      writeFileSync(join(path, 'base.txt'), `${branch} baseline\n`)
      git(path, 'add', '.')
      git(path, 'commit', '-qm', 'Baseline')
    }
    git(api, 'switch', '-qc', 'feature/team')
    writeFileSync(join(api, 'base.txt'), 'Chosen branch\n')
    git(api, 'commit', '-qam', 'Selected base')
    const apiBase = git(api, 'rev-parse', 'HEAD')
    git(api, 'switch', 'main')
    const webBase = git(web, 'rev-parse', 'HEAD')
    git(web, 'switch', '-qc', 'draft/local')
    writeFileSync(join(web, 'base.txt'), 'Unrelated local branch\n')
    git(web, 'commit', '-qam', 'Unrelated local branch')
    const other = join(dir, 'user-checkout')
    git(web, 'worktree', 'add', '-qb', 'user/checkout', other, 'trunk')
    writeFileSync(join(other, 'unsaved.txt'), 'User checkout stays\n')
    writeFileSync(join(workspace, 'shared.txt'), 'Shared project file\n')

    const databasePath = join(dir, 'test.sqlite')
    const opened: string[] = []
    const { driver } = fakeDriver([{ type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }])
    const options = { port, databasePath, resolveDriver: () => ({
      ...driver,
      async create(config: DriverConfig) {
        opened.push(config.workspacePath)
        writeFileSync(join(config.workspacePath, 'api', 'agent.txt'), 'API changes\n')
        writeFileSync(join(config.workspacePath, 'packages', 'web', 'agent.txt'), 'Web changes\n')
        return driver.create(config)
      },
    }) }
    harness = await serve(options)
    const url = `ws://127.0.0.1:${port}/ws`
    let client = await Client.connect(url)
    try {
      const { sessionId } = await bootstrap(client, workspace, true, { baseBranch: 'feature/team', repositories: ['api', 'packages/web'] })
      const branch = `harness/session-${sessionId}`
      git(web, 'branch', branch, 'trunk')
      const turn = (id: string) => client.send({ t: 'dispatch', envelope: { id, at: 5, command: { type: 'session.turn.start', sessionId, text: 'Work in both repositories' } } })
      turn('multi-reservation')
      expect(await client.waitFor('session.failed')).toMatchObject({ message: expect.stringContaining('reserved worktree') })
      expect(opened).toEqual([])
      const intent = harness.engine.current.sessions.get(sessionId)?.worktreeIntent
      if (!intent || !('checkouts' in intent)) throw new Error('The combined worktree was not reserved.')
      expect(intent.checkouts.map(entry => [entry.key, entry.base])).toEqual([['api', apiBase], ['packages/web', webBase]])
      const first = join(intent.path, 'api')
      expect(git(first, 'rev-parse', 'HEAD')).toBe(apiBase)
      expect(existsSync(join(intent.path, 'packages', 'web'))).toBe(false)
      writeFileSync(join(first, 'retained.txt'), 'Survived the incomplete checkout\n')
      client.close()
      harness.stop()
      git(web, 'branch', '-D', branch)
      harness = await serve(options)
      client = await Client.connect(url)
      expect(harness.engine.current.sessions.get(sessionId)?.worktreePath).toBe('')
      expect(existsSync(join(intent.path, 'packages', 'web'))).toBe(false)
      client.send({ t: 'subscribe', sessionId })
      turn('multi-retry')
      expect(await client.waitFor('turn.completed')).toBeTruthy()
      expect(opened).toEqual([intent.path])
      expect(readFileSync(join(intent.path, 'shared.txt'), 'utf8')).toBe('Shared project file\n')
      expect(readFileSync(join(first, 'base.txt'), 'utf8')).toBe('Chosen branch\n')
      expect(readFileSync(join(intent.path, 'packages', 'web', 'base.txt'), 'utf8')).toBe('trunk baseline\n')
      expect(git(api, 'show', `${branch}:retained.txt`)).toBe('Survived the incomplete checkout')
      expect(git(web, 'show', `${branch}:agent.txt`)).toBe('Web changes')
      expect(existsSync(join(web, 'agent.txt'))).toBe(false)
      const review = await fetch(`http://127.0.0.1:${port}/s/${sessionId}/diff/options?repository=packages%2Fweb`)
      expect(await review.json()).toMatchObject({ isRepository: true, repositories: [{ key: 'api' }, { key: 'packages/web' }] })

      writeFileSync(join(first, 'branch-note.txt'), 'Only the API worktree changes branch\n')
      const commitRoute = `http://127.0.0.1:${port}/s/${sessionId}/git/commit?scope=working&repository=api`
      const commitReview = await fetch(commitRoute).then(response => response.json())
      expect(commitReview).toMatchObject({ branch, canCreateBranch: true, files: ['branch-note.txt'] })
      const committed = await fetch(commitRoute, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ revision: commitReview.revision, message: 'Isolate API change', newBranch: true }),
      })
      expect(committed.status).toBe(201)
      expect(await committed.json()).toMatchObject({ branch: 'feature/isolate-api-change' })
      const combined = harness.engine.current.sessions.get(sessionId)?.combinedWorktree
      expect(combined?.checkouts.map(checkout => [checkout.key, checkout.branch])).toEqual([
        ['api', 'feature/isolate-api-change'], ['packages/web', branch],
      ])
      expect(git(api, 'show', 'feature/isolate-api-change:branch-note.txt')).toBe('Only the API worktree changes branch')
      expect(git(api, 'branch', '--show-current')).toBe('main')

      client.send({ t: 'dispatch', envelope: { id: 'multi-delete', at: 6, command: { type: 'profile.delete', profileId: derivedId('c_p') } } })
      expect(await client.waitForDispatch('multi-delete')).toMatchObject({ t: 'dispatched' })
      for (let attempt = 0; attempt < 300 && existsSync(intent.path); attempt++) await Bun.sleep(20)
      expect(existsSync(intent.path)).toBe(false)
      expect(git(api, 'worktree', 'list', '--porcelain')).not.toContain(first)
      expect(git(web, 'worktree', 'list', '--porcelain')).toContain('branch refs/heads/user/checkout')
      expect(readFileSync(join(other, 'unsaved.txt'), 'utf8')).toBe('User checkout stays\n')
      expect(git(web, 'show', `${branch}:agent.txt`)).toBe('Web changes')
      expect(git(api, 'show', 'feature/isolate-api-change:branch-note.txt')).toBe('Only the API worktree changes branch')
    }
    finally { client.close() }
  }, 30_000)

  it.each(['session.worktree-reserved', 'session.isolated'] as const)('recovers safely when recording %s fails', async (failure) => {
    const workspace = repoWorkspace2()
    const databasePath = join(dir, 'test.sqlite')
    const checkouts: string[] = []
    const { driver } = fakeDriver([{ type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }])
    const options = { port, databasePath, resolveDriver: () => ({
      ...driver,
      async create(config: DriverConfig) {
        checkouts.push(config.workspacePath)
        return driver.create(config)
      },
    }) }
    harness = await serve(options)
    let client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    try {
      const { sessionId } = await bootstrapIsolated(client, workspace)
      const git = (...args: string[]) => spawnSync('git', args, { cwd: workspace, encoding: 'utf8' }).stdout.trim()
      {
        using db = new Database(databasePath)
        db.exec(`CREATE TRIGGER fail_worktree_event BEFORE INSERT ON events WHEN NEW.type = '${failure}'
          BEGIN SELECT RAISE(ABORT, 'fixture refused worktree event'); END`)
      }
      const turn = (id: string) => client.send({ t: 'dispatch', envelope: { id, at: 5, command: { type: 'session.turn.start', sessionId, text: 'work in isolation' } } })
      turn('worktree-first-turn')
      expect(await client.waitFor('session.failed')).toMatchObject({ message: expect.stringContaining('Retry the turn') })
      const interrupted = harness.engine.current.sessions.get(sessionId)!
      const intent = interrupted.worktreeIntent
      expect(interrupted.worktreePath).toBe('')
      expect(checkouts).toHaveLength(0)
      if (failure === 'session.isolated') {
        expect(intent).toBeDefined()
        expect(git('worktree', 'list', '--porcelain')).toContain(`worktree ${intent!.path}`)
        writeFileSync(join(intent!.path, 'preserve.txt'), 'Retained through restart\n')
      }
      else {
        expect(intent).toBeUndefined()
        expect(git('branch', '--list', 'harness/*')).toBe('')
      }

      client.close()
      harness.stop()
      {
        using db = new Database(databasePath)
        db.exec('DROP TRIGGER fail_worktree_event')
      }
      harness = await serve(options)
      client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
      expect(checkouts).toHaveLength(0)
      expect(harness.engine.current.sessions.get(sessionId)?.worktreePath).toBe(intent?.path ?? '')
      client.send({ t: 'subscribe', sessionId })
      turn('worktree-retry-turn')
      expect(await client.waitFor('turn.completed')).toBeTruthy()
      const recovered = harness.engine.current.sessions.get(sessionId)!
      expect(checkouts).toEqual([recovered.worktreePath])
      expect(recovered.worktreeIntent).toBeUndefined()
      expect(git('worktree', 'list', '--porcelain').match(/^worktree /gmu)).toHaveLength(2)
      if (intent) expect(readFileSync(join(recovered.worktreePath, 'preserve.txt'), 'utf8')).toBe('Retained through restart\n')
      using db = new Database(databasePath)
      expect(db.query("SELECT COUNT(*) AS count FROM events WHERE session_id = ? AND type = 'session.isolated'").get(sessionId)).toEqual({ count: 1 })
    }
    finally { client.close() }
  }, 30_000)
})

describe('checkpoint and revert', () => {
  /** A workspace that is a real repository, since checkpoints are git. */
  function repoWorkspace(): string {
    const path = join(dir, 'work')
    mkdirSync(path)
    const run = (...args: string[]) => spawnSync('git', args, { cwd: path })
    run('init', '-q')
    run('config', 'user.email', 'test@example.com')
    run('config', 'user.name', 'Test')
    writeFileSync(join(path, 'tracked.txt'), 'original\n')
    run('add', '.')
    run('commit', '-qm', 'first')
    return path
  }

  it('captures a checkpoint before the agent runs, and reverts to it', async () => {
    // The point of the whole feature: an agent edits a file, and the edit can
    // be taken back without hand-reverting anything.
    const workspace = repoWorkspace()

    const instance: ProviderInstance = {
      async *startTurn() {
        // Stand in for the agent's edits.
        writeFileSync(join(workspace, 'tracked.txt'), 'the agent changed this\n')
        writeFileSync(join(workspace, 'agent-made-this.ts'), 'export const x = 1\n')
        yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
      },
      async interrupt() {},
      async respondApproval() {},
      async stop() {},
    }
    const driver: Driver = {
      kind: 'claude',
      async probe() { return { status: 'ready' } },
      async create() { return instance },
    }
    harness = await serve({
      port,
      databasePath: join(dir, 'test.sqlite'),
      resolveDriver: () => driver,
      workspacePath: () => workspace,
    })

    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    const { sessionId } = await bootstrap(client, workspace)
    client.send({ t: 'dispatch', envelope: { id: 'c_turn', at: 5, command: { type: 'session.turn.start', sessionId, text: 'edit it' } } })
    await client.waitFor('turn.completed')

    // The snapshot was taken before the edits, not after.
    const captured = await client.waitFor('checkpoint.captured')
    expect(captured.kind).toBe('turn-start')
    expect(captured.vcsRef).toMatch(/^[0-9a-f]{40}$/)
    expect(readFileSync(join(workspace, 'tracked.txt'), 'utf8')).toBe('the agent changed this\n')
    const completed = harness.engine.current.sessions.get(sessionId)?.checkpoints.find(point => point.kind === 'turn-end')
    expect(completed).toMatchObject({ turnId: captured.turnId })
    const review = `http://127.0.0.1:${port}/s/${sessionId}/diff?comparison=turn&target=${captured.turnId}`
    const recorded = await (await fetch(review)).json()
    expect(recorded).toMatchObject({ scope: 'turn', comparisonLabel: '1' })
    expect(recorded.patch).toContain('+the agent changed this')

    client.send({
      t: 'dispatch',
      envelope: { id: 'c_rev', at: 6, command: { type: 'session.checkpoint.revert', sessionId, checkpointId: captured.checkpointId } },
    })
    expect(await client.waitFor('checkpoint.reverted')).toBeTruthy()

    // `checkpoint.reverted` only means the revert was accepted; the git work
    // happens after it. Waiting on the completion event rather than on a delay
    // or on one file — polling `tracked.txt` passed as soon as the rewrite
    // half finished, while the removal half was still running.
    const restored = await client.waitFor('checkpoint.restored')
    expect(restored).toBeTruthy()

    expect(readFileSync(join(workspace, 'tracked.txt'), 'utf8')).toBe('original\n')
    // And the file the agent created is gone, not left behind.
    expect(existsSync(join(workspace, 'agent-made-this.ts'))).toBe(false)
    expect((await (await fetch(review)).json()).patch).toBe(recorded.patch)
    client.close()
  }, 15_000)

  for (const isolated of [false, true]) {
    it(`reviews a turn in each ${isolated ? 'isolated checkout' : 'project repository'} after restart`, async () => {
      const project = join(dir, 'project')
      const keys = ['api[dev]', 'web']
      const git = (cwd: string, ...args: string[]) => {
        const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
        if (result.status !== 0) throw new Error(result.stderr)
        return result.stdout
      }
      for (const key of keys) {
        const path = join(project, key)
        mkdirSync(path, { recursive: true })
        git(path, 'init', '-qb', 'main')
        writeFileSync(join(path, 'shared.txt'), 'Original file\n')
        writeFileSync(join(path, '.gitignore'), 'private*\n')
        git(path, 'add', '.')
        git(path, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base')
      }
      const driver: Driver = {
        kind: 'claude',
        async probe() { return { status: 'ready' } },
        async create({ workspacePath }) {
          return {
            async *startTurn() {
              for (const key of keys) {
                const path = join(workspacePath, key)
                writeFileSync(join(path, 'shared.txt'), `Changed in ${key}\n`)
                git(path, 'add', 'shared.txt')
                writeFileSync(join(path, 'shared.txt'), `Changed in ${key}\nUnstaged line\n`)
                writeFileSync(join(path, 'binary.dat'), Uint8Array.of(0, 1, 2))
                writeFileSync(join(path, 'private[1].txt'), 'ignored fixture')
              }
              yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
            },
            async interrupt() {}, async respondApproval() {}, async stop() {},
          }
        },
      }
      const databasePath = join(dir, 'test.sqlite')
      harness = await serve({ port, databasePath, resolveDriver: () => driver })
      const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
      const { sessionId } = await bootstrap(client, project, isolated, isolated ? { repositories: keys } : undefined)
      client.send({ t: 'dispatch', envelope: { id: 'repo_turn', at: 5, command: { type: 'session.turn.start', sessionId, text: 'edit both' } } })
      const completed = await client.waitFor('turn.completed')
      expect(completed).toBeTruthy()
      if (!isolated) {
        for (const key of keys) {
          const path = join(project, key)
          expect(git(path, 'show', ':shared.txt')).toBe(`Changed in ${key}\n`)
          expect(readFileSync(join(path, 'shared.txt'), 'utf8')).toContain('Unstaged line')
        }
      }
      client.close()
      harness.stop()
      harness = await serve({ port, databasePath, resolveDriver: () => driver })

      const endpoint = `http://127.0.0.1:${port}/s/${sessionId}/diff`
      const files = await (await fetch(`${endpoint}/turn-files?target=${completed.turnId}`)).json()
      expect(files.repositories.map(({ key }: { key: string }) => key).sort()).toEqual([...keys].sort())
      for (const { summary } of files.repositories) {
        expect(summary).toMatchObject({ total: 2, insertions: 2, deletions: 1 })
        expect(summary.files).toEqual(expect.arrayContaining([
          { path: 'binary.dat', status: 'added', insertions: 0, deletions: 0 },
          { path: 'shared.txt', status: 'modified', insertions: 2, deletions: 1 },
        ]))
      }
      expect((await fetch(`${endpoint}/turn-files?target=missing`)).status).toBe(404)
      for (const [key, other] of [[keys[0]!, keys[1]!], [keys[1]!, keys[0]!]]) {
        const params = new URLSearchParams({ repository: key })
        expect((await (await fetch(`${endpoint}/options?${params}`)).json()).turns).toEqual([{ id: completed.turnId, number: 1 }])
        params.set('comparison', 'turn')
        params.set('target', String(completed.turnId))
        const recorded = await (await fetch(`${endpoint}?${params}`)).json()
        expect(recorded).toMatchObject({ scope: 'turn', comparisonLabel: '1', comparisonTarget: String(completed.turnId) })
        expect(recorded.patch).toContain(`+Changed in ${key}`)
        expect(recorded.patch).toContain('+Unstaged line')
        expect(recorded.patch).not.toContain(`+Changed in ${other}`)
        expect(recorded.files.map(({ path }: { path: string }) => path).sort()).toEqual(['binary.dat', 'shared.txt'])
      }
      const root = await (await fetch(`${endpoint}/options`)).json()
      expect(root.turns).toEqual([])
      expect(root.hasProjectRepository).toBe(false)

      const session = harness.engine.current.sessions.get(sessionId)!
      const checkpointId = session.checkpoints.find(point => point.kind === 'turn-start')!.id
      const checkouts = keys.map(key => session.combinedWorktree?.checkouts.find(checkout => checkout.key === key)?.path ?? join(project, key))
      const indexes = checkouts.map(path => git(path, 'rev-parse', '--path-format=absolute', '--git-path', 'index').trim())
      const previous = indexes.map(path => readFileSync(path))
      const rewind = await Client.connect(`ws://127.0.0.1:${port}/ws`)
      rewind.send({ t: 'subscribe', sessionId })
      expect(await rewind.waitFor('turn.completed')).toBeTruthy()

      // Git can read a locked index, but publishing the prepared index must fail.
      // This forces recovery after both working trees and the first index changed.
      const lock = indexes[1] + '.lock'
      writeFileSync(lock, 'another process owns this lock', { flag: 'wx' })
      const command = { type: 'session.checkpoint.revert', sessionId, checkpointId } as const
      rewind.send({ t: 'dispatch', envelope: { id: 'rewind_locked', at: 6, command } })
      expect(await rewind.waitFor('checkpoint.reverted')).toMatchObject({ checkpointId, coordinated: true })
      rewind.send({ t: 'dispatch', envelope: { id: 'rewind_concurrent_turn', at: 7, command: { type: 'session.turn.start', sessionId, text: 'do not run' } } })
      expect(await rewind.waitForRejection('rewind_concurrent_turn')).toBeTruthy()
      expect(await rewind.waitFor('checkpoint.restore-failed')).toMatchObject({ checkpointId, message: expect.stringContaining('web') })
      expect(readFileSync(lock, 'utf8')).toBe('another process owns this lock')
      rmSync(lock)
      for (const [i, path] of checkouts.entries()) {
        expect(readFileSync(indexes[i]!)).toEqual(previous[i])
        expect(readFileSync(join(path, 'shared.txt'), 'utf8')).toBe(`Changed in ${keys[i]}\nUnstaged line\n`)
        expect(readFileSync(join(path, 'binary.dat'))).toEqual(Buffer.from([0, 1, 2]))
      }

      if (!isolated) {
        const late = join(project, 'late[repo]')
        mkdirSync(late)
        git(late, 'init', '-qb', 'main')
        writeFileSync(join(late, 'remaining.txt'), 'no baseline')
      }
      rewind.send({ t: 'dispatch', envelope: { id: 'rewind_retry', at: 8, command } })
      const restored = await rewind.waitFor('checkpoint.restored')
      expect(restored).toMatchObject({ checkpointId })
      if (!isolated) {
        expect(restored.skipped).toEqual(['late[repo]'])
        expect(readFileSync(join(project, 'late[repo]', 'remaining.txt'), 'utf8')).toBe('no baseline')
      }
      for (const path of checkouts) {
        expect(readFileSync(join(path, 'shared.txt'), 'utf8')).toBe('Original file\n')
        expect(existsSync(join(path, 'binary.dat'))).toBe(false)
        expect(readFileSync(join(path, 'private[1].txt'), 'utf8')).toBe('ignored fixture')
        expect(git(path, 'diff', '--cached', '--name-only')).toBe('')
        const end = Date.now() + 3000
        while (git(path, 'for-each-ref', 'refs/harness/rewind') && Date.now() < end) await Bun.sleep(30)
        expect(git(path, 'for-each-ref', 'refs/harness/rewind')).toBe('')
      }
      rewind.close()
      const contents = checkouts.map(path => readFileSync(join(path, 'shared.txt'), 'utf8'))
      await harness.engine.dispatch({ id: 'rewind_interrupted', at: 9, command })
      harness.stop()
      harness = await serve({ port, databasePath, resolveDriver: () => driver })
      const state = harness.engine.current.sessions.get(sessionId)!
      expect(state.pendingRewind).toBeUndefined()
      expect(state.rewindNotice).toContain('The host restarted during rewind.')
      expect(checkouts.map(path => readFileSync(join(path, 'shared.txt'), 'utf8'))).toEqual(contents)
    }, 45_000)
  }

  it.skipIf(process.platform === 'win32')('settles a turn only after both isolated repository commits finish', async () => {
    const project = join(dir, 'project')
    const keys = ['api', 'web']
    const gate = join(dir, 'finish-turn-commits')
    const started = keys.map(key => join(dir, key + '-commit-started'))
    const shellPath = (path: string) => "'" + path.replaceAll("'", "'\\''") + "'"
    const git = (cwd: string, ...args: string[]) => {
      const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
      if (result.status !== 0) throw new Error(result.stderr)
      return result.stdout.trim()
    }
    for (const [index, key] of keys.entries()) {
      const path = join(project, key)
      mkdirSync(path, { recursive: true })
      git(path, 'init', '-qb', 'main')
      writeFileSync(join(path, 'shared.txt'), 'Original file\n')
      git(path, 'add', 'shared.txt')
      git(path, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base')
      const hooks = join(path, '.git', 'harness-test-hooks')
      mkdirSync(hooks)
      writeFileSync(join(hooks, 'pre-commit'), `#!/bin/sh
touch ${shellPath(started[index]!)}
attempt=0
while [ ! -f ${shellPath(gate)} ]; do
  attempt=$((attempt+1))
  [ "$attempt" -lt 800 ] || exit 1
  sleep 0.05
done
`, { mode: 0o755 })
      git(path, 'config', 'core.hooksPath', hooks)
    }
    const driver: Driver = {
      kind: 'claude',
      async probe() { return { status: 'ready' } },
      async create({ workspacePath }) {
        return {
          async *startTurn() {
            for (const key of keys) writeFileSync(join(workspacePath, key, 'shared.txt'), `Changed in ${key}\n`)
            yield { type: 'assistant-delta', text: 'Updated both repositories.' }
            yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
          },
          async respondApproval() {}, async interrupt() {}, async stop() {},
        }
      },
    }
    harness = await serve({ port, databasePath: join(dir, 'test.sqlite'), resolveDriver: () => driver })
    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    const { sessionId } = await bootstrap(client, project, true, { repositories: keys })
    client.send({ t: 'dispatch', envelope: { id: 'repo-commit-turn', at: 5, command: { type: 'session.turn.start', sessionId, text: 'Edit both' } } })
    let startedTogether = false
    try {
      const deadline = Date.now() + 20_000
      while (!started.every(path => existsSync(path)) && Date.now() < deadline) await Bun.sleep(20)
      startedTogether = started.every(path => existsSync(path))
      expect(client.payloads('turn.completed')).toHaveLength(0)
    }
    finally { writeFileSync(gate, '') }
    const completed = await client.waitFor('turn.completed', 30_000)
    expect(completed).toBeTruthy()
    expect(startedTogether).toBe(true)
    const session = harness.engine.current.sessions.get(sessionId)!
    expect(session.checkpoints.find(point => point.kind === 'turn-end')?.repositories?.map(repo => repo.key).sort()).toEqual(keys)
    const checkouts = session.combinedWorktree?.checkouts ?? []
    expect(checkouts).toHaveLength(2)
    for (const checkout of checkouts) {
      expect(git(checkout.path, 'log', '-1', '--format=%s')).toBe(`harness: turn ${completed.turnId}`)
      expect(git(checkout.path, 'diff', '--cached', '--name-only')).toBe('')
      expect(readFileSync(join(checkout.repository, 'shared.txt'), 'utf8')).toBe('Original file\n')
    }
    client.close()
  }, 65_000)

  it('runs a turn in a workspace that is not a repository', async () => {
    // Checkpointing is best-effort. A plain directory must not stop a turn.
    const { driver } = fakeDriver([{ type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }])
    harness = await serve({ port, databasePath: join(dir, 'test.sqlite'), resolveDriver: () => driver })

    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    const { sessionId } = await bootstrap(client)
    client.send({ t: 'dispatch', envelope: { id: 'c_turn', at: 5, command: { type: 'session.turn.start', sessionId, text: 'hi' } } })

    expect(await client.waitFor('turn.completed')).toBeTruthy()
    expect(client.payloads('checkpoint.captured')).toEqual([])
    client.close()
  })
})

describe('conversation rewind', () => {
  it('reconciles a crash by reading native history, restores files to the draft, and continues the same thread', async () => {
    const started: StartTurnInput[] = []
    const checks: boolean[] = []
    const driver: Driver = {
      kind: 'codex',
      async probe() { return { status: 'ready' } },
      async create() {
        return {
          async *startTurn(input) {
            started.push(input)
            yield { type: 'session-bound', providerSessionId: 'native-thread' }
            yield { type: 'assistant-delta', text: 'A complete response' }
            yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0, providerTurnId: `native-${started.length}` }
          },
          async rewind(input) {
            checks.push(input.verifyOnly === true)
            expect(input).toMatchObject({ providerSessionId: 'native-thread', beforeTurnId: 'native-2', newestTurnId: 'native-3', retainedTurnId: 'native-1' })
            return { outcome: 'rewound' }
          },
          async interrupt() {},
          async respondApproval() {},
          async stop() {},
        }
      },
    }
    const start = () => serve({ port, databasePath: join(dir, 'test.sqlite'), resolveDriver: () => driver })
    harness = await start()
    const wsUrl = `ws://127.0.0.1:${port}/ws`
    const first = await Client.connect(wsUrl)
    const { sessionId } = await bootstrap(first, dir, false, undefined, 'codex')
    const root = `http://127.0.0.1:${port}/composer-attachments`
    const scope = `session:${sessionId}`
    const draft = 'a'.repeat(32)
    const send = (client: Client, id: string, command: Command) => {
      client.send({ t: 'dispatch', envelope: { id, at: Date.now(), command } })
      return client.waitForDispatch(id)
    }
    const original = new URLSearchParams({ scope, draft, name: 'notes.txt' })
    const response = await fetch(`${root}?${original}`, { method: 'POST', body: 'Retained attachment' })
    expect(response.status).toBe(201)
    const file = await response.json() as { id: string }
    for (const [offset, text] of ['Keep this prompt', 'Edit this prompt', 'Remove this prompt'].entries()) {
      const turnId = offset + 1
      const uploads = turnId === 2 ? { scope, draft, ids: [file.id] } : undefined
      expect(await send(first, `turn-${turnId}`, { type: 'session.turn.start', sessionId, text, uploads })).toMatchObject({ t: 'dispatched' })
      expect(await first.waitFor('turn.completed', arrival, event => event.turnId === turnId)).toBeTruthy()
    }
    const command = { type: 'session.turn.rewind', sessionId, turnId: 2 } as const
    await harness.engine.dispatch({ id: 'edit-earlier', at: Date.now(), command })
    first.close()
    harness.stop()
    harness = await start()
    const restored = await Client.connect(wsUrl)
    try {
      restored.send({ t: 'subscribe', sessionId })
      expect(await restored.waitFor('turn.rewind-settled')).toMatchObject({ outcome: 'uncertain' })
      expect(await send(restored, 'unsafe-send', { type: 'session.turn.start', sessionId, text: 'Keep it pending' })).toMatchObject({ t: 'rejected' })
      expect(await send(restored, 'edit-earlier', command)).toMatchObject({ t: 'dispatched', replayed: true })
      expect(checks).toEqual([])
      expect(await send(restored, 'check-edit', { ...command, verifyOnly: true })).toMatchObject({ t: 'dispatched' })
      expect(await restored.waitFor('turn.rewind-settled', arrival, event => event.outcome === 'rewound')).toBeTruthy()
      expect(checks).toEqual([true])
      const session = harness.engine.current.sessions.get(sessionId)
      expect(session?.turns.map(turn => turn.prompt)).toEqual(['Keep this prompt'])
      expect(session?.rewoundPrompt).toMatchObject({ text: 'Edit this prompt', attachments: [{ id: file.id }] })
      expect((await fetch(`${root}/${file.id}?${original}`, { method: 'DELETE' })).status).toBe(409)
      const destination = 'b'.repeat(32)
      const query = new URLSearchParams({ scope, draft: destination, session: String(sessionId), operation: 'edit-earlier' })
      const forbidden = new URLSearchParams(query)
      forbidden.set('scope', `project:${derivedId('c_w')}`)
      expect((await fetch(`${root}/rewind?${forbidden}`, { method: 'PUT' })).status).toBe(409)
      for (let attempt = 0; attempt < 2; attempt++) {
        const transfer = await fetch(`${root}/rewind?${query}`, { method: 'PUT' })
        expect(transfer.status).toBe(200)
        expect(await transfer.json()).toMatchObject([{ id: file.id, name: 'notes.txt' }])
      }
      expect(await send(restored, 'edit-and-send', { type: 'session.turn.start', sessionId, text: 'Edited prompt',
        uploads: { scope, draft: destination, ids: [file.id] },
      })).toMatchObject({ t: 'dispatched' })
      expect(await restored.waitFor('turn.completed', arrival, event => event.turnId === 4)).toBeTruthy()
      expect(started.at(-1)?.providerSessionId).toBe('native-thread')
      expect(session?.turns.map(turn => turn.id)).toEqual([1, 4])
      const download = await fetch(`${root}/${file.id}?session=${sessionId}`)
      expect(await download.text()).toBe('Retained attachment')
    }
    finally {
      restored.close()
    }
  })
})

describe('Claude conversation rewind', () => {
  it.each(['resume', 'restart-first-prompt'] as const)('retains the native boundary across SQLite replay for %s', async (mode) => {
    const inputs: StartTurnInput[] = []
    const rewinds: Parameters<NonNullable<ProviderInstance['rewind']>>[0][] = []
    const driver: Driver = {
      kind: 'claude',
      async probe() { return { status: 'ready' } },
      async create() {
        return {
          async *startTurn(input) {
            const id = inputs.push(input)
            if (input.text === 'Failed after rewind') {
              yield { type: 'error', message: 'Fixture failure after checking resume.' }
              return
            }
            if (!input.providerSessionId) yield { type: 'session-bound', providerSessionId: `native-claude-session-${id}` }
            yield { type: 'assistant-delta', text: 'Finished the fixture.' }
            yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0, providerTurnId: `assistant-${id}` }
          },
          async rewind(input) { rewinds.push(input); return { outcome: 'rewound' } },
          async interrupt() {}, async respondApproval() {}, async stop() {},
        }
      },
    }
    const start = () => serve({ port, databasePath: join(dir, 'test.sqlite'), resolveDriver: () => driver })
    harness = await start()
    const url = `ws://127.0.0.1:${port}/ws`
    let client = await Client.connect(url)
    const { sessionId } = await bootstrap(client)
    const send = (id: string, command: Command) => {
      client.events = client.events.filter(frame => frame.id !== id)
      client.send({ t: 'dispatch', envelope: { id, at: Date.now(), command } })
      return client.waitForDispatch(id)
    }
    const selected = mode === 'resume' ? 2 : 1
    try {
      for (const turnId of [1, 2, 3]) {
        expect(await send(`claude-turn-${turnId}`, { type: 'session.turn.start', sessionId, text: `Prompt ${turnId}` })).toMatchObject({ t: 'dispatched' })
        expect(await client.waitFor('turn.completed', arrival, point => point.turnId === turnId)).toBeTruthy()
      }
      const command = { type: 'session.turn.rewind', sessionId, turnId: selected } as const
      expect(await send('claude-rewind', command)).toMatchObject({ t: 'dispatched', replayed: false })
      expect(await client.waitFor('turn.rewind-settled')).toMatchObject({ outcome: 'rewound' })
      expect(rewinds).toEqual([{ providerSessionId: 'native-claude-session-1', beforeTurnId: `assistant-${selected}`, newestTurnId: 'assistant-3',
        ...(selected === 2 && { retainedTurnId: 'assistant-1' }), verifyOnly: false,
      }])
      client.close()
      harness.stop()
      harness = await start()
      client = await Client.connect(url)
      client.send({ t: 'subscribe', sessionId })
      expect(await send('claude-rewind', command)).toMatchObject({ t: 'dispatched', replayed: true })
      const session = harness.engine.current.sessions.get(sessionId)!
      expect(session.turns.map(turn => turn.id)).toEqual(selected === 2 ? [1] : [])
      expect(session.rewoundPrompt?.text).toBe(`Prompt ${selected}`)
      expect(session.providerSessionId).toBe(selected === 2 ? 'native-claude-session-1' : '')
      if (selected === 2) {
        expect(await send('failed-retry', { type: 'session.turn.start', sessionId, text: 'Failed after rewind' })).toMatchObject({ t: 'dispatched' })
        expect(await client.waitFor('session.failed')).toMatchObject({ message: 'Fixture failure after checking resume.' })
        expect(inputs[3]).toMatchObject({ providerSessionId: 'native-claude-session-1', requireResume: true, resumeSessionAt: 'assistant-1' })
        client.close()
        harness.stop()
        harness = await start()
        client = await Client.connect(url)
        client.send({ t: 'subscribe', sessionId })
      }
      const continuedId = selected === 2 ? 5 : 4
      expect(await send('edited-claude-prompt', { type: 'session.turn.start', sessionId, text: 'Edited prompt' })).toMatchObject({ t: 'dispatched' })
      expect(await client.waitFor('turn.completed', arrival, point => point.turnId === continuedId)).toBeTruthy()
      if (selected === 2)
        expect(inputs.at(-1)).toMatchObject({ providerSessionId: 'native-claude-session-1', requireResume: true, resumeSessionAt: 'assistant-1' })
      else expect(inputs.at(-1)?.providerSessionId).toBeUndefined()
      expect(harness.engine.current.sessions.get(sessionId)?.providerSessionId).toBe(selected === 2 ? 'native-claude-session-1' : 'native-claude-session-4')
      expect(rewinds).toHaveLength(1)
    }
    finally { client.close() }
  })
})

describe('conversation and file rewind', () => {
  it.each(['single', 'repositories', 'missing-single', 'missing-child', 'missing-project', 'locked-index', 'new-edit', 'provider-refuses', 'shared', 'verify-after-crash', 'confirmed-before-crash'] as const)(
    'coordinates %s without replaying file changes', async (scenario) => {
      // Real Git operations across three turns and multiple checkouts can
      // run slowly alongside browser drives. Keep the event waits bounded.
      const workspace = join(dir, 'project')
      mkdirSync(workspace)
      const keys = scenario === 'single' || scenario === 'missing-single' ? [''] : ['api', 'packages/web']
      const git = (cwd: string, ...args: string[]) => {
        const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
        if (result.status !== 0) throw new Error(`Git ${args.join(' ')}: ${result.stderr}`)
        return result.stdout
      }
      for (const key of keys) {
        const root = join(workspace, key)
        mkdirSync(root, { recursive: true })
        git(root, 'init', '-qb', 'main')
        writeFileSync(join(root, 'shared.txt'), 'Original file\n')
        git(root, 'add', 'shared.txt')
        git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Original file')
      }
      let turns = 0
      const checks: boolean[] = []
      const driver: Driver = {
        kind: 'codex',
        async probe() { return { status: 'ready' } },
        async create({ workspacePath }) {
          return {
            async *startTurn() {
              turns++
              for (const key of keys) {
                writeFileSync(join(workspacePath, key, 'shared.txt'), `Change from turn ${turns}\n`)
                if (turns === 2) writeFileSync(join(workspacePath, key, 'added.txt'), 'created by selected turn')
              }
              yield { type: 'session-bound', providerSessionId: 'native-worktree-thread' }
              yield { type: 'assistant-delta', text: `Response ${turns}` }
              yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0, providerTurnId: `native-${turns}` }
            },
            async rewind(input) {
              checks.push(input.verifyOnly === true)
              expect(input).toMatchObject({ providerSessionId: 'native-worktree-thread', beforeTurnId: 'native-2', newestTurnId: 'native-3', retainedTurnId: 'native-1' })
              if (scenario === 'new-edit') writeFileSync(join(workspacePath, keys.at(-1)!, 'shared.txt'), 'New local edit while Codex was rewinding.\n')
              if (scenario === 'provider-refuses') return { outcome: 'unchanged', message: 'Provider declined the rewind.' }
              return { outcome: 'rewound' }
            },
            async interrupt() {}, async respondApproval() {}, async stop() {},
          }
        },
      }
      const start = () => serve({ port, databasePath: join(dir, 'test.sqlite'), resolveDriver: () => driver })
      harness = await start()
      const url = `ws://127.0.0.1:${port}/ws`
      let client = await Client.connect(url)
      const { sessionId } = await bootstrap(client, workspace, true, keys[0] ? { repositories: keys } : undefined, 'codex')
      const send = (id: string, command: Command) => {
        client.events = client.events.filter(frame => frame.id !== id)
        client.send({ t: 'dispatch', envelope: { id, at: Date.now(), command } })
        return client.waitForDispatch(id)
      }
      const session = () => harness.engine.current.sessions.get(sessionId)!
      try {
        for (const turnId of [1, 2, 3]) {
          expect(await send(`fixture-turn-${turnId}`, { type: 'session.turn.start', sessionId, text: `Prompt ${turnId}` })).toMatchObject({ t: 'dispatched' })
          expect(await client.waitFor('turn.completed', 30_000, event => event.turnId === turnId)).toBeTruthy()
        }
        expect(Boolean(session().worktreePath)).toBe(true)
        const checkouts = keys.map(key => join(session().worktreePath, key))
        for (const path of checkouts) {
          writeFileSync(join(path, 'shared.txt'), 'Staged before rewinding.\n')
          git(path, 'add', 'shared.txt')
          writeFileSync(join(path, 'shared.txt'), 'Unstaged before rewinding.\n')
        }
        const target = session().checkpoints.find(checkpoint => checkpoint.kind === 'turn-start' && checkpoint.turnId === 2)!
        const indexes = checkouts.map(path => git(path, 'rev-parse', '--path-format=absolute', '--git-path', 'index').trimEnd())
        const savedIndexes = indexes.map(path => readFileSync(path))
        const heads = checkouts.map(path => git(path, 'rev-parse', 'HEAD'))
        const command = { type: 'session.turn.rewind', sessionId, turnId: 2, restoreFiles: true } as const
        if (scenario === 'shared') {
          await harness.engine.dispatch({ id: 'shared-rewind-folder', at: 9, command: { type: 'workspace.add', profileId: derivedId('c_p'), path: checkouts[0]! } })
          const workspaceId = derivedId('shared-rewind-folder')
          await harness.engine.dispatch({ id: 'shared-rewind-trust', at: 10, command: { type: 'workspace.trust', workspaceId, trusted: true } })
          await harness.engine.dispatch({ id: 'shared-rewind-thread', at: 11, command: { type: 'session.create', workspaceId, driverKind: 'codex' } })
          expect(await send('combined-edit', command)).toMatchObject({ t: 'rejected' })
          expect(checks).toEqual([])
          expect(session().turns).toHaveLength(3)
          return
        }
        if (scenario === 'locked-index') writeFileSync(indexes.at(-1)! + '.lock', 'another Git operation', { flag: 'wx' })
        if (scenario.startsWith('missing-')) {
          const missing = scenario === 'missing-project' ? dirname(session().worktreePath) : checkouts.at(-1)!
          rmSync(missing, { recursive: true })
          client.close()
          harness.stop()
          harness = await start()
          client = await Client.connect(url)
          client.send({ t: 'subscribe', sessionId })
          expect(existsSync(missing)).toBe(false)
        }
        if (scenario === 'verify-after-crash' || scenario === 'confirmed-before-crash') {
          await harness.engine.dispatch({ id: 'combined-edit', at: 12, command })
          if (scenario === 'confirmed-before-crash') {
            await harness.engine.dispatchInternal({ id: 'provider-confirmed', at: 13,
              command: { type: 'thread.turn.rewind-provider-confirmed', sessionId, operation: 'combined-edit' },
            })
          }
          client.close()
          harness.stop()
          harness = await start()
          client = await Client.connect(url)
          client.send({ t: 'subscribe', sessionId })
          if (scenario === 'verify-after-crash') {
            expect(await client.waitFor('turn.rewind-settled')).toMatchObject({ outcome: 'uncertain' })
            expect(await send('read-after-crash', { type: 'session.turn.rewind', sessionId, turnId: 2, verifyOnly: true })).toMatchObject({ t: 'dispatched' })
          }
        }
        else {
          expect(await send('combined-edit', command)).toMatchObject({ t: 'dispatched', replayed: false })
          expect(await client.waitFor('turn.rewind-requested')).toMatchObject({ checkpointId: target.id })
        }
        const rejected = scenario === 'locked-index' || scenario === 'provider-refuses'
        const outcome = rejected ? 'unchanged' : 'rewound'
        expect(await client.waitFor('turn.rewind-settled', 40_000, event => event.outcome === outcome)).toBeTruthy()
        expect(await send('combined-edit', command)).toMatchObject({ t: 'dispatched', replayed: true })
        expect(checks).toEqual(scenario === 'locked-index' || scenario === 'confirmed-before-crash' ? [] : [scenario === 'verify-after-crash'])
        expect(session().turns.map(turn => turn.id)).toEqual(rejected ? [1, 2, 3] : [1])
        if (!rejected) expect(session().rewoundPrompt?.text).toBe('Prompt 2')
        const restored = scenario === 'single' || scenario === 'repositories' || scenario.startsWith('missing-')
        for (const [i, path] of checkouts.entries()) {
          if (restored) {
            expect(readFileSync(join(path, 'shared.txt'), 'utf8')).toBe('Change from turn 1\n')
            expect(existsSync(join(path, 'added.txt'))).toBe(false)
            expect(git(path, 'diff', '--cached', '--name-only')).toBe('')
            expect(git(path, 'rev-parse', 'HEAD')).toBe(heads[i]!)
          }
          else {
            const concurrent = scenario === 'new-edit' && i === checkouts.length - 1
            expect(readFileSync(join(path, 'shared.txt'), 'utf8')).toBe(concurrent ? 'New local edit while Codex was rewinding.\n' : 'Unstaged before rewinding.\n')
            expect(existsSync(join(path, 'added.txt'))).toBe(true)
            expect(readFileSync(indexes[i]!)).toEqual(savedIndexes[i]!)
          }
          expect(readFileSync(join(workspace, keys[i]!, 'shared.txt'), 'utf8')).toBe('Original file\n')
        }
        if (scenario === 'new-edit') expect(session().conversationRewindNotice).toContain('Files changed while preparing the rewind')
        if (scenario === 'verify-after-crash' || scenario === 'confirmed-before-crash')
          expect(session().conversationRewindNotice).toContain('Check the working trees and staging')
        if (scenario === 'locked-index') expect(readFileSync(indexes.at(-1)! + '.lock', 'utf8')).toBe('another Git operation')
      }
      finally { client.close() }
    }, 120_000,
  )
})

describe('queued follow-up delivery', () => {
  it('keeps terminal excerpts through queue edits, delivery, and replay', async () => {
    const databasePath = join(dir, 'test.sqlite')
    const gate = Promise.withResolvers<void>()
    const prompts: string[] = []
    const steering: string[] = []
    const driver: Driver = {
      kind: 'claude',
      async probe() { return { status: 'ready' } },
      async create() {
        return {
          async *startTurn(input) {
            prompts.push(input.text)
            if (prompts.length === 1) {
              yield { type: 'assistant-delta', text: 'Waiting' }
              yield { type: 'steering-ready' }
              await gate.promise
            }
            yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
          },
          async interrupt() { gate.resolve() },
          async steer(text) {
            steering.push(text)
            return 'delivered'
          },
          async respondApproval() {},
          async stop() { gate.resolve() },
        }
      },
    }
    const start = () => serve({ port, databasePath, resolveDriver: () => driver })
    harness = await start()
    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    const { sessionId } = await bootstrap(client)
    const excerpt = { id: 'first-excerpt', terminal: 'Terminal 2', lineStart: 8, lineEnd: 9, text: 'console output\n~~~ <script>fixture</script>' }
    const next = { ...excerpt, id: 'second-excerpt', lineStart: 12, lineEnd: 12, text: 'second output' }
    const send = (id: string, command: Record<string, unknown>) => {
      client.events = client.events.filter(frame => frame.id !== id)
      client.send({ t: 'dispatch', envelope: { id, at: Date.now(), command: { ...command, sessionId } } })
      return client.waitForDispatch(id)
    }
    try {
      expect(await send('invalid-excerpt', {
        type: 'session.turn.start', text: '', terminalExcerpts: [{ ...excerpt, lineEnd: 7 }],
      })).toMatchObject({ t: 'rejected' })
      expect(await send('start-excerpt', {
        type: 'session.turn.start', text: 'Inspect output', terminalExcerpts: [excerpt],
      })).toMatchObject({ t: 'dispatched' })
      expect(await client.waitFor('assistant.delta')).toMatchObject({ text: 'Waiting' })
      expect(await client.waitFor('turn.steering-ready')).toMatchObject({ turnId: 1 })
      expect(await send('steer-excerpt', {
        type: 'session.turn.steer', turnId: 1, text: 'Also check this', terminalExcerpts: [next],
      })).toMatchObject({ t: 'dispatched' })
      expect(await client.waitFor('turn.steer.resolved')).toMatchObject({ outcome: 'delivered', text: 'Also check this', terminalExcerpts: [next] })
      expect(steering).toEqual(['Also check this\n\nTerminal 2, line 12\n~~~\nsecond output\n~~~'])
      expect(await send('queue-excerpt', {
        type: 'session.queue.add', text: '', terminalExcerpts: [excerpt],
      })).toMatchObject({ t: 'dispatched' })
      const edit = { type: 'session.queue.edit', id: 'queue-excerpt', text: '', previousText: '', terminalExcerpts: [next] }
      expect(await send('stale-excerpt', { ...edit, previousTerminalExcerptIds: [] })).toMatchObject({ t: 'rejected' })
      expect(await send('edit-excerpt', { ...edit, previousTerminalExcerptIds: [excerpt.id] })).toMatchObject({ t: 'dispatched' })
      gate.resolve()
      expect(await client.waitFor('turn.completed', arrival, turn => turn.turnId === 2)).toBeTruthy()
      expect(prompts).toEqual([
        'Inspect output\n\nTerminal 2, lines 8 to 9\n~~~~\nconsole output\n~~~ <script>fixture</script>\n~~~~',
        'Terminal 2, line 12\n~~~\nsecond output\n~~~',
      ])
      client.close()
      harness.stop()
      harness = await start()
      expect(harness.engine.current.sessions.get(sessionId)?.turns.map(turn => [turn.prompt, turn.terminalExcerpts]))
        .toEqual([['Inspect output', [excerpt]], ['', [next]]])
      expect(harness.engine.current.sessions.get(sessionId)?.turns[0]?.steered?.[0]?.terminalExcerpts).toEqual([next])
    }
    finally {
      gate.resolve()
      client.close()
    }
  }, 20_000)

  it('shares an editable order across clients and delivers each entry once after completion', async () => {
    const gate = Promise.withResolvers<void>()
    const delivered: string[] = []
    const driver: Driver = {
      kind: 'claude',
      async probe() { return { status: 'ready' } },
      async create() {
        return {
          async *startTurn({ text }) {
            delivered.push(text)
            if (text === 'First turn') {
              yield { type: 'assistant-delta', text: 'Waiting' }
              await gate.promise
            }
            yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
          },
          async respondApproval() {},
          async interrupt() { gate.resolve() },
          async stop() { gate.resolve() },
        }
      },
    }
    harness = await serve({ port, databasePath: join(dir, 'test.sqlite'), resolveDriver: () => driver })
    const url = `ws://127.0.0.1:${port}/ws`
    const first = await Client.connect(url)
    const second = await Client.connect(url)
    const { sessionId } = await bootstrap(first)
    second.send({ t: 'subscribe', sessionId })
    const dispatch = (client: Client, id: string, command: Record<string, unknown>) => {
      client.send({ t: 'dispatch', envelope: { id, at: Date.now(), command: { ...command, sessionId } } })
    }

    try {
      dispatch(first, 'first-turn', { type: 'session.turn.start', text: 'First turn' })
      expect(await first.waitFor('assistant.delta')).toMatchObject({ text: 'Waiting' })

      for (const [id, text] of [['one', 'First follow-up'], ['two', 'Second follow-up'], ['three', 'Remove me']]) {
        dispatch(first, id!, { type: 'session.queue.add', text })
        expect(await first.waitForDispatch(id!)).toMatchObject({ replayed: false })
      }
      dispatch(second, 'one', { type: 'session.queue.add', text: 'Duplicate retry' })
      expect(await second.waitForDispatch('one')).toMatchObject({ replayed: true })
      dispatch(second, 'move-two', { type: 'session.queue.move', id: 'two', direction: 'up' })
      dispatch(second, 'edit-two', { type: 'session.queue.edit', id: 'two', text: 'Edited follow-up', previousText: 'Second follow-up' })
      dispatch(second, 'remove-three', { type: 'session.queue.remove', id: 'three' })
      expect(await first.waitFor('queue.removed')).toMatchObject({ id: 'three' })
      dispatch(first, 'old-edit', { type: 'session.queue.edit', id: 'two', text: 'Overwritten', previousText: 'Second follow-up' })
      expect(await first.waitForRejection('old-edit')).toMatchObject({ message: expect.stringContaining('edited on another device') })
      dispatch(first, 'forged-advance', { type: 'thread.queue.advance' })
      expect(await first.waitForRejection('forged-advance')).toBeTruthy()
      expect(harness.engine.current.sessions.get(sessionId)?.followUps.entries.map(entry => entry.id)).toEqual(['two', 'one'])
      expect(delivered).toEqual(['First turn'])

      gate.resolve()
      expect(await second.waitFor('turn.completed', arrival, event => event.turnId === 3)).toBeTruthy()
      expect(delivered).toEqual(['First turn', 'Edited follow-up', 'First follow-up'])
      expect(second.payloads('turn.started').map(event => event.queuedId)).toEqual([undefined, 'two', 'one'])
      expect(harness.engine.current.sessions.get(sessionId)?.followUps.entries).toEqual([])
    }
    finally {
      gate.resolve()
      first.close()
      second.close()
    }
  })

  it('steers once across clients and holds ambiguous delivery across a host restart', async () => {
    const databasePath = join(dir, 'test.sqlite')
    const activeTurn = Promise.withResolvers<void>()
    const firstSteer = Promise.withResolvers<'delivered'>()
    const droppedSteer = Promise.withResolvers<'uncertain'>()
    const steeringCalls: string[] = []
    const started: string[] = []
    const driver: Driver = {
      kind: 'claude',
      async probe() { return { status: 'ready' } },
      async create() {
        return {
          async *startTurn({ text }) {
            started.push(text)
            if (text === 'Active turn') {
              yield { type: 'steering-ready' }
              await activeTurn.promise
            }
            yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
          },
          async steer(text) {
            steeringCalls.push(text)
            return text === 'Queued update' ? firstSteer.promise : droppedSteer.promise
          },
          async respondApproval() {},
          async interrupt() { activeTurn.resolve() },
          async stop() { activeTurn.resolve() },
        }
      },
    }
    const options = { port, databasePath, resolveDriver: () => driver }
    harness = await serve(options)
    const url = `ws://127.0.0.1:${port}/ws`
    const first = await Client.connect(url)
    const second = await Client.connect(url)
    const { sessionId } = await bootstrap(first)
    second.send({ t: 'subscribe', sessionId })
    const dispatch = (client: Client, id: string, command: Record<string, unknown>) => {
      client.send({ t: 'dispatch', envelope: { id, at: Date.now(), command: { ...command, sessionId } } })
    }
    try {
      dispatch(first, 'first-turn', { type: 'session.turn.start', text: 'Active turn' })
      expect(await first.waitFor('turn.steering-ready')).toMatchObject({ turnId: 1 })
      dispatch(first, 'queued', { type: 'session.queue.add', text: 'Queued update' })
      expect(await first.waitForDispatch('queued')).toMatchObject({ t: 'dispatched' })
      const steer = { type: 'session.turn.steer', id: 'queued', turnId: 1 }
      dispatch(first, 'steer-first', steer)
      expect(await second.waitFor('turn.steer.requested')).toMatchObject({ turnId: 1, id: 'queued' })
      dispatch(second, 'steer-first', steer)
      expect(await second.waitForDispatch('steer-first')).toMatchObject({ replayed: true })
      dispatch(second, 'steer-again', steer)
      expect(await second.waitForRejection('steer-again')).toBeTruthy()
      expect(steeringCalls).toEqual(['Queued update'])
      firstSteer.resolve('delivered')
      expect(await first.waitFor('turn.steer.resolved')).toMatchObject({ id: 'queued', outcome: 'delivered' })
      expect(harness.engine.current.sessions.get(sessionId)?.turns).toMatchObject([{
        id: 1, steered: [{ id: 'queued', text: 'Queued update' }],
      }])
      dispatch(first, 'ambiguous', { type: 'session.turn.steer', turnId: 1, text: 'Unconfirmed update' })
      expect(await second.waitFor('turn.steer.requested', arrival, event => event.id === 'ambiguous')).toBeTruthy()
      expect(steeringCalls).toEqual(['Queued update', 'Unconfirmed update'])
      expect(started).toEqual(['Active turn'])
    }
    finally {
      firstSteer.resolve('delivered')
      first.close()
      second.close()
      harness.stop()
      droppedSteer.resolve('uncertain')
    }

    harness = await serve(options)
    const restored = await Client.connect(url)
    try {
      restored.send({ t: 'subscribe', sessionId })
      expect(await restored.waitFor('turn.steer.resolved', arrival, event => event.id === 'ambiguous')).toMatchObject({ turnId: 1, outcome: 'uncertain' })
      expect(harness.engine.current.sessions.get(sessionId)?.followUps).toEqual({
        held: true, entries: [{ id: 'ambiguous', text: 'Unconfirmed update', steeringIssue: 'uncertain' }],
      })
      dispatch(restored, 'resume', { type: 'session.queue.send' })
      expect(await restored.waitForRejection('resume')).toBeTruthy()
      expect(started).toEqual(['Active turn'])
      dispatch(restored, 'confirm', { type: 'session.queue.send', id: 'ambiguous', confirmResend: true })
      expect(await restored.waitFor('turn.completed', arrival, event => event.turnId === 2)).toBeTruthy()
      expect(started).toEqual(['Active turn', 'Unconfirmed update'])
      expect(steeringCalls).toEqual(['Queued update', 'Unconfirmed update'])
    }
    finally {
      restored.close()
    }
  })

  it('holds an interrupted queue across restart and rejects a competing send of the same entry', async () => {
    const path = join(dir, 'test.sqlite')
    const gate = Promise.withResolvers<void>()
    const delivered: string[] = []
    const driver: Driver = {
      kind: 'claude',
      async probe() { return { status: 'ready' } },
      async create() {
        return {
          async *startTurn({ text }) {
            delivered.push(text)
            if (text === 'Interrupt me') {
              yield { type: 'assistant-delta', text: 'Working' }
              await gate.promise
            }
            yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
          },
          async respondApproval() {},
          async interrupt() { gate.resolve() },
          async stop() { gate.resolve() },
        }
      },
    }

    harness = await serve({ port, databasePath: path, resolveDriver: () => driver })
    const url = `ws://127.0.0.1:${port}/ws`
    const original = await Client.connect(url)
    const { sessionId } = await bootstrap(original)
    const dispatch = (client: Client, id: string, command: Record<string, unknown>) => {
      client.send({ t: 'dispatch', envelope: { id, at: Date.now(), command: { ...command, sessionId } } })
    }
    dispatch(original, 'interrupted-turn', { type: 'session.turn.start', text: 'Interrupt me' })
    expect(await original.waitFor('assistant.delta')).toBeTruthy()
    dispatch(original, 'held-entry', { type: 'session.queue.add', text: 'Resume once' })
    expect(await original.waitFor('queue.added')).toBeTruthy()
    original.close()
    harness.stop()

    harness = await serve({ port, databasePath: path, resolveDriver: () => driver })
    const first = await Client.connect(url)
    const second = await Client.connect(url)
    try {
      first.send({ t: 'subscribe', sessionId })
      second.send({ t: 'subscribe', sessionId })
      expect(await second.waitFor('turn.interrupted')).toMatchObject({ turnId: 1 })
      expect(harness.engine.current.sessions.get(sessionId)?.followUps).toEqual({
        held: true, entries: [{ id: 'held-entry', text: 'Resume once' }],
      })
      expect(delivered).toEqual(['Interrupt me'])
      const send = { type: 'session.queue.send', id: 'held-entry' }
      dispatch(first, 'send-first', send)
      dispatch(second, 'send-second', send)
      expect(await first.waitFor('turn.completed', arrival, event => event.turnId === 2)).toBeTruthy()
      expect(delivered).toEqual(['Interrupt me', 'Resume once'])
      expect(harness.engine.current.sessions.get(sessionId)?.followUps).toEqual({ held: false, entries: [] })
      const outcomes = await Promise.all([
        first.waitForDispatch('send-first'),
        second.waitForDispatch('send-second'),
      ])
      expect(outcomes.map(frame => frame?.t).sort()).toEqual(['dispatched', 'rejected'])
    }
    finally {
      first.close()
      second.close()
    }
  })
})

describe('thread wake scheduling', () => {
  it('continues a limited thread when its allowance returns, even after a host restart', async () => {
    const prompts: string[] = []
    const resetsAt = Date.now() + 1500
    const driver: Driver = {
      kind: 'claude',
      probe: async () => ({ status: 'ready' }),
      create: async () => ({
        async *startTurn({ text }: { text: string }) {
          prompts.push(text)
          if (prompts.length === 1) yield { type: 'error', message: 'You have hit your limit.', usageLimit: { resetsAt } }
          else yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
        },
        interrupt: async () => {},
        stop: async () => {},
      }),
    } as unknown as Driver
    const options = { port, databasePath: join(dir, 'test.sqlite'), resolveDriver: () => driver }
    harness = await serve(options)
    const first = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    const { sessionId } = await bootstrap(first)
    first.send({ t: 'dispatch', envelope: { id: 'limited-turn', at: 5, command: { type: 'session.turn.start', sessionId, text: 'Refactor the parser' } } })
    expect(await first.waitFor('session.failed')).toMatchObject({ usageLimit: { resetsAt, resume: false } })
    first.send({ t: 'dispatch', envelope: { id: 'resume-at-reset', at: 6, command: { type: 'session.usage-limit.resume', sessionId, turnId: 1, resume: true } } })
    expect(await first.waitForDispatch('resume-at-reset')).toMatchObject({ t: 'dispatched' })
    first.close()
    harness.stop()

    harness = await serve(options)
    const second = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    second.send({ t: 'subscribe', sessionId })
    expect(await second.waitFor('turn.completed')).toMatchObject({ turnId: 2 })
    expect(Date.now()).toBeGreaterThanOrEqual(resetsAt)
    expect(prompts).toEqual(['Refactor the parser', 'Continue where you left off.'])
    second.close()
  })

  it('replays a snooze and wakes it once after a host restart', async () => {
    const options = { port, databasePath: join(dir, 'test.sqlite') }
    harness = await serve(options)
    const endpoint = `ws://127.0.0.1:${port}/ws`
    const first = await Client.connect(endpoint)
    const { sessionId } = await bootstrap(first)
    const until = Date.now() + 800
    first.send({
      t: 'dispatch',
      envelope: { id: 'restart-snooze', at: 1, command: { type: 'session.organize', sessionId, action: 'snooze', until } },
    })
    expect(await first.waitForDispatch('restart-snooze')).toMatchObject({ t: 'dispatched', replayed: false })
    first.close()
    harness.stop()

    harness = await serve(options)
    const second = await Client.connect(endpoint)
    second.send({ t: 'subscribe', sessionId })
    expect(await second.waitFor('session.navigation-changed', arrival, payload => payload.changes.snoozedUntil === until)).toBeTruthy()
    expect(await second.waitFor('session.navigation-changed', arrival, payload => payload.changes.snoozedUntil === null)).toBeTruthy()
    expect(second.payloads('session.navigation-changed')).toHaveLength(2)
    expect(harness.engine.current.sessions.get(sessionId)?.navigation?.snoozedUntil).toBeNull()
    expect(harness.engine.current.sessions.get(sessionId)?.turns).toHaveLength(0)
    second.close()
  })
})

describe('host settings belong to the host', () => {
  it('checks releases for scoped provider versions only while the host enables it', async () => {
    const { driver } = fakeDriver([])
    driver.probe = async config => ({ status: 'ready', version: config.binaryPath?.endsWith('/newer') ? 'Claude Code 2.2.0' : 'Claude Code 2.0.0' })
    const databasePath = join(dir, 'test.sqlite')
    {
      using db = new Database(databasePath)
      db.exec('CREATE TABLE profiles (id INTEGER PRIMARY KEY, name TEXT NOT NULL)')
      db.exec('CREATE TABLE provider_instances (id INTEGER PRIMARY KEY, profile_id INTEGER, driver_kind TEXT, binary_path TEXT, resolved_home TEXT, config TEXT, status TEXT)')
    }
    const requests: string[] = []
    harness = await serve({
      port,
      databasePath,
      resolveDriver: kind => kind === 'claude' ? driver : null,
      async fetchProviderRelease(url) {
        requests.push(url)
        return Response.json({ name: '@anthropic-ai/claude-code', version: '2.1.0' })
      },
    })
    const url = `http://127.0.0.1:${port}`
    const endpoint = `${url}/drivers?workspace=${derivedId('c_w')}`
    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    const send = (id: string, command: Command) => client.send({ t: 'dispatch', envelope: { id, at: Date.now(), command } })
    try {
      await bootstrap(client)
      const accountId = addSavedProvider(databasePath, derivedId('c_p'), { kind: 'claude', name: 'Newer account', binaryPath: '/fixture/newer' })
      const olderAccountId = addSavedProvider(databasePath, derivedId('c_p'), { kind: 'claude', name: 'Older account', binaryPath: '/fixture/older' })
      expect(await fetch(endpoint).then(response => response.json())).not.toHaveProperty('updates')
      expect(requests).toEqual([])
      const before = await fetch(endpoint + '&updates=1').then(response => response.json()) as { updates: unknown[], accounts: unknown[] }
      expect(before.updates).toEqual([
        { kind: 'claude', installed: '2.0.0', latest: '2.1.0' },
        { kind: 'claude', id: olderAccountId, name: 'Older account', installed: '2.0.0', latest: '2.1.0' },
      ])
      expect(before.accounts).toContainEqual(expect.objectContaining({ id: accountId, version: 'Claude Code 2.2.0' }))
      expect(requests).toEqual(['https://registry.npmjs.org/@anthropic-ai/claude-code/latest'])
      send('updates-project', { type: 'settings.update', workspaceId: derivedId('c_w'), changes: { enableProviderUpdateChecks: false } })
      expect(await client.waitForDispatch('updates-project')).toMatchObject({ t: 'rejected' })
      send('updates-off', { type: 'settings.update', changes: { enableProviderUpdateChecks: false } })
      expect(await client.waitForDispatch('updates-off')).toMatchObject({ t: 'dispatched' })
      expect(await fetch(endpoint + '&updates=1').then(response => response.json())).toMatchObject({
        updates: [], drivers: expect.arrayContaining([expect.objectContaining({ kind: 'claude', status: 'ready' })]),
      })
      client.close()
      harness.stop()
      harness = await serve({ port, databasePath, resolveDriver: () => driver, async fetchProviderRelease(url) {
        requests.push(url)
        return new Response(null, { status: 503 })
      } })
      expect(harness.engine.current.settings.enableProviderUpdateChecks).toBe(false)
      const after = await fetch(endpoint + '&updates=1').then(response => response.json())
      expect(after).toMatchObject({ updates: [] })
      expect(requests).toHaveLength(1)
    }
    finally {
      client.close()
    }
  })

  it('shares one sleep inhibitor and applies a saved host preference to running turns', async () => {
    const gate = Promise.withResolvers<void>()
    const { driver } = fakeDriver([
      { type: 'approval-request', requestId: 'sleep_gate', toolName: 'Read', args: {} },
      { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 },
    ], { gate: gate.promise })
    const assertions: string[] = []
    const options = {
      port,
      databasePath: join(dir, 'test.sqlite'),
      resolveDriver: () => driver,
      launchSleepInhibitor: () => {
        assertions.push('hold')
        const child = Promise.withResolvers<number>()
        return { exited: child.promise, release: () => { assertions.push('release'); child.resolve(0) } }
      },
    }
    harness = await serve(options)
    const url = `ws://127.0.0.1:${port}/ws`
    const client = await Client.connect(url)
    const send = (id: string, command: Command) => client.send({ t: 'dispatch', envelope: { id, at: Date.now(), command } })
    const workspaceId = derivedId('c_w')
    try {
      const { sessionId: first } = await bootstrap(client)
      send('sleep-second-thread', { type: 'session.create', workspaceId, driverKind: 'claude' })
      const second = await client.subscribeCreatedSession('sleep-second-thread')
      expect(assertions).toEqual([])
      send('sleep-project', { type: 'settings.update', workspaceId, changes: { keepAwakeWhileAgentsWork: false } })
      expect(await client.waitForDispatch('sleep-project')).toMatchObject({ t: 'rejected' })
      for (const sessionId of [first, second]) {
        send(`sleep-turn-${sessionId}`, { type: 'session.turn.start', sessionId, text: 'Read fixture' })
        expect(await client.waitForDispatch(`sleep-turn-${sessionId}`)).toMatchObject({ t: 'dispatched' })
      }
      expect(await client.waitFor('approval.requested')).toBeTruthy()
      expect(assertions).toEqual(['hold'])
      send('sleep-off', { type: 'settings.update', changes: { keepAwakeWhileAgentsWork: false } })
      expect(await client.waitFor('settings.updated')).toMatchObject({ changes: { keepAwakeWhileAgentsWork: false } })
      expect(assertions).toEqual(['hold', 'release'])
      send('sleep-on', { type: 'settings.update', changes: { keepAwakeWhileAgentsWork: true } })
      expect(await client.waitFor('settings.updated', arrival, payload => payload.changes.keepAwakeWhileAgentsWork === true)).toBeTruthy()
      expect(assertions).toEqual(['hold', 'release', 'hold'])
      send('sleep-off-persisted', { type: 'settings.update', changes: { keepAwakeWhileAgentsWork: false } })
      expect(await client.waitForDispatch('sleep-off-persisted')).toMatchObject({ t: 'dispatched' })
      harness.stop()
      expect(assertions).toEqual(['hold', 'release', 'hold', 'release'])
      harness = await serve(options)
      expect(harness.engine.current.settings.keepAwakeWhileAgentsWork).toBe(false)
      expect(assertions).toHaveLength(4)
    }
    finally {
      gate.resolve()
      client.close()
    }
  })

  it('reaches a second client and survives a restart, and a second host keeps its own', async () => {
    const database = join(dir, 'test.sqlite')
    const { driver } = fakeDriver([])
    harness = await serve({ port, databasePath: database, resolveDriver: () => driver })

    const endpoint = `ws://127.0.0.1:${port}/ws`
    const first = await Client.connect(endpoint)
    const observer = await Client.connect(endpoint)
    const changes = {
      defaultDriver: 'codex',
      followUpBehavior: 'steer',
      terminalShell: 'den',
      snoozePresets: [{ kind: 'at', day: 'friday', time: '16:15' }, { kind: 'after', minutes: 45 }],
    } as const
    const expected = { ...defaultHostSettings, ...changes }
    first.send({ t: 'dispatch', envelope: { id: 'c_set', at: 1, command: { type: 'settings.update', changes } } })
    expect((await first.waitForDispatch('c_set'))?.t).toBe('dispatched')
    expect(harness.engine.current.settings).toEqual(expected)
    expect(await observer.waitFor('settings.updated')).toEqual({ type: 'settings.updated', changes })
    expect(await observer.readSettings()).toEqual(expected)

    // The page a second client is served carries the same answer. This is the
    // difference from a browser-stored preference: the phone and the laptop
    // pointed at one host no longer disagree.
    //
    // The template resolves from cwd and the resolution is memoized for the
    // process, so this renders from the repo root the way the render-cache
    // test does. Fetching `/` from the package directory would not merely
    // fail here, it would pin "no view" for every later test in the file set.
    const previousCwd = process.cwd()
    process.chdir(join(import.meta.dir, '../../..'))
    let page: string
    try {
      page = await fetch(`http://127.0.0.1:${port}/`).then(response => response.text())
    }
    finally {
      process.chdir(previousCwd)
    }
    expect(page).toMatch(/defaultDriver\\?["']\s*:\s*\\?["']codex/)
    expect(page).toMatch(/terminalShell\\?["']\s*:\s*\\?["']den/)
    observer.close()
    first.close()
    harness.stop()

    // The setting is in the log, so a fresh process over the same database
    // still has it.
    harness = await serve({ port, databasePath: database, resolveDriver: () => driver })
    const reconnected = await Client.connect(endpoint)
    expect(await reconnected.readSettings()).toEqual(expected)
    reconnected.close()
    harness.stop()

    // A different host, which is a different log: independent by construction
    // rather than by a rule someone has to remember.
    const otherDatabase = join(dir, 'other.sqlite')
    prepareDatabase(otherDatabase)
    port = 0
    harness = await serve({ port, databasePath: otherDatabase, resolveDriver: () => driver })
    expect(harness.engine.current.settings).toEqual(defaultHostSettings)
  })

  it('lets a profile answer for itself, under the host and over its projects', async () => {
    const database = join(dir, 'test.sqlite')
    const { driver } = fakeDriver([])
    harness = await serve({ port, databasePath: database, resolveDriver: () => driver })

    const endpoint = `ws://127.0.0.1:${port}/ws`
    const first = await Client.connect(endpoint)
    const observer = await Client.connect(endpoint)
    first.send({ t: 'dispatch', envelope: { id: 'c_client', at: 1, command: { type: 'profile.create', name: 'Client work' } } })
    first.send({ t: 'dispatch', envelope: { id: 'c_personal', at: 2, command: { type: 'profile.create', name: 'Personal' } } })
    const client = derivedId('c_client')
    const personal = derivedId('c_personal')
    first.send({ t: 'dispatch', envelope: { id: 'c_api', at: 3, command: { type: 'workspace.add', profileId: client, path: dir } } })
    const api = derivedId('c_api')
    expect((await first.waitForDispatch('c_api'))?.t).toBe('dispatched')

    const changes = { defaultDriver: 'codex', terminalShell: 'den' } as const
    first.send({ t: 'dispatch', envelope: { id: 'c_profile', at: 4, command: { type: 'settings.update', profileId: client, changes } } })
    expect((await first.waitForDispatch('c_profile'))?.t).toBe('dispatched')
    expect(harness.engine.current.settings).toEqual(defaultHostSettings)
    expect(harness.engine.current.profiles.get(client)?.settings).toEqual(changes)
    expect(harness.engine.current.profiles.get(personal)?.settings).toBeUndefined()

    // A second client of the same host is served the same answer for the same
    // profile, alongside the host's rather than merged into it.
    expect(await observer.waitFor('settings.updated')).toEqual({ type: 'settings.updated', profileId: client, changes })
    expect(await observer.readProfileSettings(client)).toEqual({ settings: defaultHostSettings, profileSettings: changes })
    expect(await observer.readProfileSettings(personal)).toEqual({ settings: defaultHostSettings, profileSettings: {} })

    // The project in that profile follows it until it answers for itself, and
    // handing its answer back falls to the profile rather than to the host.
    expect(workspaceSettings(harness.engine.current, api).defaultDriver).toBe('codex')
    first.send({ t: 'dispatch', envelope: { id: 'c_project', at: 5, command: { type: 'settings.update', workspaceId: api, changes: { defaultDriver: 'claude' } } } })
    expect((await first.waitForDispatch('c_project'))?.t).toBe('dispatched')
    expect(workspaceSettings(harness.engine.current, api).defaultDriver).toBe('claude')
    first.send({
      t: 'dispatch',
      envelope: { id: 'c_inherit', at: 6, command: { type: 'settings.update', workspaceId: api, changes: {}, inherit: ['defaultDriver'] } },
    })
    expect((await first.waitForDispatch('c_inherit'))?.t).toBe('dispatched')
    expect(workspaceSettings(harness.engine.current, api).defaultDriver).toBe('codex')
    observer.close()
    first.close()
    harness.stop()

    // In the log, so a fresh process over the same database still has it.
    harness = await serve({ port, databasePath: database, resolveDriver: () => driver })
    const reconnected = await Client.connect(endpoint)
    expect(await reconnected.readProfileSettings(client)).toEqual({ settings: defaultHostSettings, profileSettings: changes })
    reconnected.close()
  })

  it('refuses a profile this host does not have, and a command naming two scopes', async () => {
    const { driver } = fakeDriver([])
    harness = await serve({ port, databasePath: join(dir, 'test.sqlite'), resolveDriver: () => driver })
    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)

    client.send({
      t: 'dispatch',
      envelope: { id: 'c_ghost_profile', at: 1, command: { type: 'settings.update', profileId: 4242, changes: { defaultDriver: 'codex' } } },
    })
    expect((await client.waitForDispatch('c_ghost_profile'))?.t).toBe('rejected')
    client.send({ t: 'dispatch', envelope: { id: 'c_two', at: 2, command: { type: 'profile.create', name: 'P' } } })
    client.send({
      t: 'dispatch',
      envelope: {
        id: 'c_both',
        at: 3,
        command: { type: 'settings.update', profileId: derivedId('c_two'), workspaceId: 1, changes: { defaultDriver: 'codex' } },
      },
    })
    expect((await client.waitForDispatch('c_both'))?.t).toBe('rejected')
    expect(harness.engine.current.settings).toEqual(defaultHostSettings)
    client.close()
  })

  it('lets one project answer for itself without moving the host or another project', async () => {
    const database = join(dir, 'test.sqlite')
    const { driver } = fakeDriver([])
    harness = await serve({ port, databasePath: database, resolveDriver: () => driver })

    const endpoint = `ws://127.0.0.1:${port}/ws`
    const first = await Client.connect(endpoint)
    const observer = await Client.connect(endpoint)
    first.send({ t: 'dispatch', envelope: { id: 'c_prof', at: 1, command: { type: 'profile.create', name: 'P' } } })
    const profileId = derivedId('c_prof')
    first.send({ t: 'dispatch', envelope: { id: 'c_svc', at: 2, command: { type: 'workspace.add', profileId, path: dir } } })
    first.send({ t: 'dispatch', envelope: { id: 'c_doc', at: 3, command: { type: 'workspace.add', profileId, path: join(dir, 'docs') } } })
    const service = derivedId('c_svc')
    const docs = derivedId('c_doc')
    expect((await first.waitForDispatch('c_doc'))?.t).toBe('dispatched')

    const changes = { defaultDriver: 'codex', terminalShell: 'den' } as const
    first.send({ t: 'dispatch', envelope: { id: 'c_pin', at: 4, command: { type: 'settings.update', workspaceId: service, changes } } })
    expect((await first.waitForDispatch('c_pin'))?.t).toBe('dispatched')

    // The host's own answers do not move, and neither does the other project.
    expect(harness.engine.current.settings).toEqual(defaultHostSettings)
    expect(harness.engine.current.workspaces.get(service)?.settings).toEqual(changes)
    expect(harness.engine.current.workspaces.get(docs)?.settings).toBeUndefined()

    // A second client of the same host is served the same answer for the same
    // project, and the host's own answers alongside it rather than merged in.
    expect(await observer.waitFor('settings.updated')).toEqual({ type: 'settings.updated', workspaceId: service, changes })
    expect(await observer.readProjectSettings(service)).toEqual({ settings: defaultHostSettings, projectSettings: changes })
    expect(await observer.readProjectSettings(docs)).toEqual({ settings: defaultHostSettings, projectSettings: {} })
    observer.close()
    first.close()
    harness.stop()

    // In the log, so a fresh process over the same database still has it.
    harness = await serve({ port, databasePath: database, resolveDriver: () => driver })
    const reconnected = await Client.connect(endpoint)
    expect(await reconnected.readProjectSettings(service)).toEqual({ settings: defaultHostSettings, projectSettings: changes })

    // Handing one key back leaves the other pinned.
    reconnected.send({
      t: 'dispatch',
      envelope: { id: 'c_inherit', at: 5, command: { type: 'settings.update', workspaceId: service, changes: {}, inherit: ['defaultDriver'] } },
    })
    expect((await reconnected.waitForDispatch('c_inherit'))?.t).toBe('dispatched')
    expect(harness.engine.current.workspaces.get(service)?.settings).toEqual({ terminalShell: 'den' })
    reconnected.close()
  })

  it('refuses a project override for a project this host does not have', async () => {
    const { driver } = fakeDriver([])
    harness = await serve({ port, databasePath: join(dir, 'test.sqlite'), resolveDriver: () => driver })
    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)

    client.send({
      t: 'dispatch',
      envelope: { id: 'c_ghost', at: 1, command: { type: 'settings.update', workspaceId: 4242, changes: { defaultDriver: 'codex' } } },
    })
    expect((await client.waitForDispatch('c_ghost'))?.t).toBe('rejected')
    expect(harness.engine.current.settings).toEqual(defaultHostSettings)
    client.close()
  })

  it('rejects a settings command that carries nothing this host accepts', async () => {
    const { driver } = fakeDriver([])
    harness = await serve({ port, databasePath: join(dir, 'test.sqlite'), resolveDriver: () => driver })
    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)

    client.send({ t: 'dispatch', envelope: { id: 'c_bad', at: 1, command: { type: 'settings.update', changes: { defaultDriver: 'emacs' } } } })
    const receipt: any = await client.waitForDispatch('c_bad')
    expect(receipt?.t).toBe('rejected')
    // Recovery is the default, not a stored value no build understands.
    expect(harness.engine.current.settings.defaultDriver).toBe('claude')
    client.close()
  })
})

describe('a restart does not strand a turn', () => {
  it('interrupts a turn that was running when the process stopped', async () => {
    // A turn only runs because a provider instance is running it, and those die
    // with the process. Replay faithfully restores the session as `running`,
    // which is what the log says — but nothing is going to finish it. Left
    // alone the session refuses a new turn ("a turn is already running") and
    // refuses a revert, so the only recovery was for a person to press stop.
    const database = join(dir, 'test.sqlite')

    // A driver that parks forever, standing in for a process that then dies.
    const wedged: Driver = {
      kind: 'claude',
      async probe() { return { status: 'ready' } },
      async create() {
        return {
          async *startTurn() {
            yield { type: 'session-bound', providerSessionId: 'awaiting-approval-native-thread' }
            yield { type: 'assistant-delta', text: 'Waiting for your decision.' }
            yield { type: 'approval-request', requestId: 'apr_1', toolName: 'Write', args: {} }
            await new Promise(() => {})
          },
          async interrupt() {},
          async respondApproval() {},
          async stop() {},
        }
      },
    }

    harness = await serve({ port, databasePath: database, resolveDriver: () => wedged })
    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    const { sessionId } = await bootstrap(client)
    client.send({ t: 'dispatch', envelope: { id: 'c_turn', at: 5, command: { type: 'session.turn.start', sessionId, text: 'hi' } } })
    expect(await client.waitFor('approval.requested')).toBeTruthy()

    // Stranded, exactly as it would be after a crash.
    expect(harness.engine.current.sessions.get(sessionId)!.state).toBe('awaiting-approval')
    client.close()
    harness.stop()

    // A fresh process over the same log.
    port = 0
    harness = await serve({ port, databasePath: database, resolveDriver: () => wedged })

    const session = harness.engine.current.sessions.get(sessionId)!
    expect(session.state).toBe('idle')
    expect(session.turns).toHaveLength(1)
    expect(session.turns.at(-1)!.status).toBe('interrupted')
    // And nothing is still waiting on a decision that can never be answered.
    expect(session.pendingApprovals).toEqual([])
  })

  it.each(['confirmed', 'disabled', 'project override', 'workflow', 'ambiguous', 'resume unavailable', 'interrupted continuation', 'uncertain continuation'] as const)(
    'recovers a stranded turn according to its durable state (%s)',
    async (scenario) => {
      const databasePath = join(dir, 'test.sqlite')
      const { driver } = fakeDriver([])
      const resumed: StartTurnInput[] = []
      const workspaceId = derivedId('c_w')
      harness = await serve({ port, databasePath, resolveDriver: () => driver })
      const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
      const { sessionId } = await bootstrap(client)
      const dispatch = (id: string, command: Command) => harness.engine.dispatchInternal({ id, at: Date.now(), command })
      if (scenario === 'disabled' || scenario === 'project override')
        await dispatch('recovery-disabled', { type: 'settings.update', changes: { continueThreadsAfterRestart: false } })
      if (scenario === 'project override')
        await dispatch('project-recovery-enabled', { type: 'settings.update', workspaceId, changes: { continueThreadsAfterRestart: true } })
      await dispatch(scenario === 'workflow' ? 'workflow_agent_fixture_turn' : 'original-turn', {
        type: 'session.turn.start', sessionId, text: 'An original request with a side effect.',
      })
      const turnId = harness.engine.current.sessions.get(sessionId)!.turns.at(-1)!.id
      // An old binding without this turn's acknowledgment can survive a crash
      // before the provider received the request.
      await dispatch('native-binding', { type: 'thread.session.set', sessionId, providerSessionId: 'native-thread', ...(scenario === 'ambiguous' ? {} : { turnId }) })
      await dispatch('partial-reply', { type: 'thread.message.assistant.delta', sessionId, turnId, text: 'Checking the existing state.' })
      await dispatch('later-message', { type: 'session.queue.add', sessionId, text: 'A later request.' })
      client.close()
      harness.stop()

      const recoveryDriver: Driver = {
        ...driver,
        async create() {
          return {
            ...await driver.create({ workspacePath: dir }),
            async *startTurn(input) {
              resumed.push(input)
              if (scenario === 'resume unavailable') {
                yield { type: 'resume-unavailable' }
                return
              }
              if (scenario === 'interrupted continuation' || scenario === 'uncertain continuation') {
                if (scenario === 'interrupted continuation') yield { type: 'session-bound', providerSessionId: 'native-thread' }
                yield { type: 'assistant-delta', text: 'Continuing.' }
                await new Promise(() => {})
              }
              yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
            },
          }
        },
      }
      port = 0
      harness = await serve({ port, databasePath, resolveDriver: () => recoveryDriver })

      const session = harness.engine.current.sessions.get(sessionId)!
      expect(session.turns[0]?.status).toBe('interrupted')
      expect(session.followUps).toMatchObject({ held: true, entries: [{ id: 'later-message' }] })
      if (scenario === 'ambiguous' || scenario === 'disabled' || scenario === 'workflow') {
        expect(session.turns).toHaveLength(1)
        expect(resumed).toEqual([])
        return
      }

      const recovery = session.turns[1]!
      expect(recovery.restartedFromTurnId).toBe(turnId)
      expect(recovery.attachments).toBeUndefined()
      expect(recovery.prompt).not.toContain(session.turns[0]!.prompt)
      const interruptedAgain = scenario === 'interrupted continuation' || scenario === 'uncertain continuation'
      const expected = scenario === 'resume unavailable' ? 'failed' : interruptedAgain ? 'running' : 'complete'
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline && (recovery.status !== expected || !resumed.length
        || (interruptedAgain && !recovery.response))) await Bun.sleep(10)
      expect(recovery.status).toBe(expected)
      expect(resumed).toEqual([expect.objectContaining({
        providerSessionId: 'native-thread', requireResume: true, restartContinuation: true, text: recovery.prompt,
      })])

      const expectedLaunches = scenario === 'interrupted continuation' ? 3 : 1
      for (let launch = 2; launch <= expectedLaunches; launch++) {
        harness.stop()
        port = 0
        harness = await serve({ port, databasePath, resolveDriver: () => recoveryDriver })
        const restored = harness.engine.current.sessions.get(sessionId)!
        const current = restored.turns.at(-1)!
        expect(current.restartedFromTurnId).toBe(restored.turns.at(-2)?.id)
        const deadline = Date.now() + 10_000
        while (Date.now() < deadline && !current.response) await Bun.sleep(10)
        expect(current.response).toBe('Continuing.')
        expect(restored.followUps.held).toBe(true)
        expect(resumed).toHaveLength(launch)
      }
      if (scenario === 'interrupted continuation') {
        const state = harness.engine.current
        const last = state.sessions.get(sessionId)!.turns.at(-1)!
        const command = { type: 'thread.turn.recover', sessionId, turnId: last.id } as const
        const at = last.restartRequestedAt! + 5 * 60 * 1000 + 1
        expect(reduce(state, command, { id: 'after-quiet-window', at, command }).map(event => event.payload.type))
          .toEqual(['turn.interrupted', 'turn.started', 'queue.held'])
      }
      harness.stop()
      port = 0
      harness = await serve({ port, databasePath, resolveDriver: () => recoveryDriver })
      const restored = harness.engine.current.sessions.get(sessionId)!
      expect(restored.turns).toHaveLength(expectedLaunches + 1)
      expect(restored.turns.at(-1)?.status).toBe(interruptedAgain ? 'interrupted' : expected)
      expect(restored.followUps.held).toBe(true)
      expect(resumed).toHaveLength(expectedLaunches)
    },
    90_000,
  )

  it.each(['prepared', 'claimed', 'disabled', 'untrusted', 'stopped'] as const)(
    'replays a continuation across its launch boundary (%s)',
    async (phase) => {
      const databasePath = join(dir, 'test.sqlite')
      const launches: StartTurnInput[] = []
      const { driver } = fakeDriver([])
      const resolveDriver = () => ({
        ...driver,
        async create(config: DriverConfig) {
          return {
            ...await driver.create(config),
            async *startTurn(input: StartTurnInput): AsyncIterable<ProviderEvent> {
              launches.push(input)
              yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
            },
          }
        },
      })
      harness = await serve({ port, databasePath, resolveDriver })
      const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
      const { sessionId } = await bootstrap(client)
      client.close()
      const dispatch = (id: string, command: Command) => harness.engine.dispatchInternal({ id, at: Date.now(), command })
      await dispatch('prepare-source-turn', { type: 'session.turn.start', sessionId, text: 'Check the workspace.' })
      const turnId = harness.engine.current.sessions.get(sessionId)!.turns.at(-1)!.id
      const providerSessionId = 'native-prepared-thread'
      await dispatch('prepare-source-binding', { type: 'thread.session.set', sessionId, turnId, providerSessionId })
      await dispatch('prepare-source-reply', { type: 'thread.message.assistant.delta', sessionId, turnId, text: 'Checking.' })
      await dispatch('prepare-source-queue', { type: 'session.queue.add', sessionId, text: 'Keep this for later.' })
      await dispatch(`boot_interrupt_${sessionId}_${turnId}`, { type: 'thread.turn.recover', sessionId, turnId })
      const prepared = harness.engine.current.sessions.get(sessionId)!.turns.at(-1)!
      expect(prepared).toMatchObject({ status: 'running', restartedFromTurnId: turnId, recoveryLaunch: 'prepared' })
      if (phase === 'claimed') {
        const claim = { type: 'thread.recovery.claim', sessionId, turnId: prepared.id } as const
        const claimed = await dispatch(`recovery_launch_${sessionId}_${prepared.id}`, claim)
        expect(claimed.events.map(event => event.payload.type)).toEqual(['turn.recovery-claimed'])
        expect((await dispatch(`recovery_launch_${sessionId}_${prepared.id}`, claim)).replayed).toBe(true)
        expect((await dispatch('second-claim', claim)).events).toEqual([])
      }
      if (phase === 'disabled')
        await dispatch('disable-after-prepare', { type: 'settings.update', changes: { continueThreadsAfterRestart: false } })
      if (phase === 'untrusted')
        await dispatch('untrust-after-prepare', { type: 'workspace.trust', workspaceId: derivedId('c_w'), trusted: false })
      if (phase === 'stopped')
        await dispatch('stop-after-prepare', { type: 'session.turn.interrupt', sessionId })

      // Close the database before any provider sees the prepared prompt.
      expect(launches).toEqual([])
      harness.stop()
      port = 0
      harness = await serve({ port, databasePath, resolveDriver })
      const restored = harness.engine.current.sessions.get(sessionId)!
      const continuation = restored.turns.at(-1)!
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline && continuation.status === 'running') await Bun.sleep(10)
      expect(restored.turns).toHaveLength(2)
      expect(restored.turns[0]?.status).toBe('interrupted')
      expect(continuation.id).toBe(prepared.id)
      expect(restored.followUps).toMatchObject({ held: true, entries: [{ id: 'prepare-source-queue' }] })
      if (phase === 'prepared') {
        expect(continuation).toMatchObject({ status: 'complete', recoveryLaunch: 'claimed' })
        expect(launches).toEqual([expect.objectContaining({
          providerSessionId, requireResume: true, restartContinuation: true, text: prepared.prompt,
        })])
      }
      else {
        expect(continuation.status).toBe('interrupted')
        expect(launches).toEqual([])
      }
    },
    30_000,
  )

  it('leaves a session that was already idle alone', async () => {
    const database = join(dir, 'test.sqlite')
    const { driver } = fakeDriver([{ type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }])

    harness = await serve({ port, databasePath: database, resolveDriver: () => driver })
    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    const { sessionId } = await bootstrap(client)
    client.send({ t: 'dispatch', envelope: { id: 'c_turn', at: 5, command: { type: 'session.turn.start', sessionId, text: 'hi' } } })
    await client.waitFor('turn.completed')
    client.close()
    harness.stop()

    port = 0
    harness = await serve({ port, databasePath: database, resolveDriver: () => driver })

    // A completed turn must not be rewritten as interrupted on every boot.
    const session = harness.engine.current.sessions.get(sessionId)!
    expect(session.turns.at(-1)!.status).toBe('complete')
    expect(session.state).toBe('idle')
  })
})

describe('approvals round-trip through the socket', () => {
  it('raises an approval and routes the decision back to the provider', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const { driver, approvals } = fakeDriver([
      { type: 'approval-request', requestId: 'req_a', toolName: 'Bash', args: { command: 'rm -rf /' } },
      { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 },
    ], { gate })

    harness = await serve({ port, databasePath: join(dir, 'test.sqlite'), resolveDriver: () => driver })
    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    const { sessionId } = await bootstrap(client)
    client.send({ t: 'dispatch', envelope: { id: 'c_turn', at: 5, command: { type: 'session.turn.start', sessionId, text: 'hi' } } })

    const requested = await client.waitFor('approval.requested')
    expect(requested.toolName).toBe('Bash')
    expect(harness.engine.current.sessions.get(sessionId)!.state).toBe('awaiting-approval')

    client.send({
      t: 'dispatch',
      envelope: {
        id: 'c_appr',
        at: 6,
        command: {
          type: 'session.approval.respond',
          sessionId,
          approvalId: requested.approvalId,
          decision: 'denied',
          scope: 'once',
        },
      },
    })
    await client.waitFor('approval.resolved')
    release()

    // The decision reached the provider callback that was blocked on it.
    await new Promise(r => setTimeout(r, 100))
    expect(approvals).toEqual([{ requestId: 'req_a', allow: false }])
    client.close()
  })

  it('routes feedback to a single pending approval without starting a second turn', async () => {
    const done = Promise.withResolvers<void>()
    const feedbackDelivered = Promise.withResolvers<void>()
    const replies: Array<{ requestId: string, allow: boolean, reason?: string }> = []
    const driver: Driver = {
      kind: 'claude',
      async probe() { return { status: 'ready' } },
      async create() {
        return {
          async *startTurn() {
            yield { type: 'approval-request', requestId: 'with-feedback', toolName: 'Read', args: {}, supportsFeedback: true }
            yield { type: 'approval-request', requestId: 'plain', toolName: 'Read', args: {} }
            await done.promise
            yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
          },
          async respondApproval(requestId, allow, reason) {
            replies.push({ requestId, allow, reason })
            if (requestId === 'with-feedback') feedbackDelivered.resolve()
            if (requestId === 'plain') done.resolve()
          },
          async interrupt() { done.resolve() },
          async stop() { done.resolve() },
        }
      },
    }
    harness = await serve({ port, databasePath: join(dir, 'test.sqlite'), resolveDriver: () => driver })
    const url = `ws://127.0.0.1:${port}/ws`
    const first = await Client.connect(url)
    const second = await Client.connect(url)
    try {
      const { sessionId } = await bootstrap(first)
      first.send({ t: 'dispatch', envelope: { id: 'feedback-turn', at: 5, command: { type: 'session.turn.start', sessionId, text: 'Review the fixture' } } })
      const feedbackRequest = await first.waitFor('approval.requested', arrival, event => event.requestId === 'with-feedback')
      const plainRequest = await first.waitFor('approval.requested', arrival, event => event.requestId === 'plain')
      expect(feedbackRequest.supportsFeedback).toBe(true)
      expect(plainRequest.supportsFeedback).toBeUndefined()
      second.send({ t: 'subscribe', sessionId })
      expect(await second.waitFor('approval.requested')).toEqual(feedbackRequest)

      const send = (client: Client, id: string, approvalId: number, decision: string, feedback?: unknown) =>
        client.send({ t: 'dispatch', envelope: { id, at: 6, command: {
          type: 'session.approval.respond', sessionId, approvalId, decision, scope: 'once', feedback,
        } } })
      send(first, 'unsupported-feedback', plainRequest.approvalId, 'denied', 'Use another fixture.')
      expect(await first.waitForRejection('unsupported-feedback')).toMatchObject({ message: 'This approval does not accept feedback for that choice.' })
      send(first, 'allow-feedback', feedbackRequest.approvalId, 'allowed', 'Use another fixture.')
      expect(await first.waitForRejection('allow-feedback')).toMatchObject({ message: 'This approval does not accept feedback for that choice.' })
      send(first, 'empty-feedback', feedbackRequest.approvalId, 'denied', '   ')
      expect(await first.waitForRejection('empty-feedback')).toMatchObject({ message: 'Enter feedback of 1 to 16,384 characters.' })
      expect(replies).toHaveLength(0)

      send(second, 'approval-feedback', feedbackRequest.approvalId, 'denied', '  Read the public fixture instead.  ')
      expect(await first.waitFor('approval.resolved')).toMatchObject({
        approvalId: feedbackRequest.approvalId, decision: 'denied', scope: 'once', feedback: 'Read the public fixture instead.',
      })
      await feedbackDelivered.promise
      send(first, 'late-choice', feedbackRequest.approvalId, 'allowed')
      expect(await first.waitForRejection('late-choice')).toMatchObject({ message: 'This approval is no longer pending.' })
      expect(replies).toEqual([{ requestId: 'with-feedback', allow: false, reason: 'Read the public fixture instead.' }])
      const session = harness.engine.current.sessions.get(sessionId)!
      expect(session.pendingApprovals.map(request => request.approvalId)).toEqual([plainRequest.approvalId])
      expect(session.turns).toHaveLength(1)
      send(first, 'plain-denial', plainRequest.approvalId, 'denied')
      expect(await second.waitFor('turn.completed')).toBeTruthy()
      expect(replies).toHaveLength(2)
    }
    finally {
      done.resolve()
      first.close()
      second.close()
    }
  })

  it('replays an outstanding approval to replacement clients and accepts one decision', async () => {
    const gate = Promise.withResolvers<void>()
    const choices = [
      { id: 'session_read', decision: 'allowed', scope: 'session', label: 'Allow for this session' },
      { id: 'deny_read', decision: 'denied', scope: 'once', label: 'Deny' },
    ] as const
    const delivered: Array<ApprovalSelection | undefined> = []
    const { driver, approvals } = fakeDriver([
      { type: 'approval-request', requestId: 'req_race', toolName: 'Read', args: { file_path: 'project/<sample>.txt', custom: 'private provider argument' }, choices: [...choices] },
      { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 },
    ], { gate: gate.promise, onApproval: choice => delivered.push(choice) })
    harness = await serve({ port, databasePath: join(dir, 'test.sqlite'), resolveDriver: () => driver })
    const url = `ws://127.0.0.1:${port}/ws`
    const starter = await Client.connect(url)
    const { sessionId } = await bootstrap(starter)
    starter.send({ t: 'dispatch', envelope: { id: 'c_turn', at: 5, command: { type: 'session.turn.start', sessionId, text: 'start' } } })
    const { approvalId } = await starter.waitFor('approval.requested')
    starter.close()

    const [first, second] = await Promise.all([Client.connect(url), Client.connect(url)])
    try {
      first.send({ t: 'subscribe', sessionId })
      second.send({ t: 'subscribe', sessionId })
      for (const client of [first, second]) {
        const request = await client.waitFor('approval.requested')
        expect(request).toMatchObject({
          approvalId, turnId: harness.engine.current.sessions.get(sessionId)?.lastTurnId,
          detail: 'project/<sample>.txt', choices,
        })
        expect(JSON.stringify(request)).not.toContain('private provider argument')
      }
      first.send({ t: 'dispatch', envelope: { id: 'c_extra', at: 6, command: { type: 'session.turn.start', sessionId, text: 'extra' } } })
      expect(await first.waitForRejection('c_extra')).toMatchObject({ message: 'a turn is already running' })

      const command = { type: 'session.approval.respond', sessionId, approvalId }
      first.send({ t: 'dispatch', envelope: { id: 'c_forged', at: 7, command: { ...command, decision: 'allowed', scope: 'once', choiceId: 'session_read' } } })
      expect(await first.waitForRejection('c_forged')).toMatchObject({ message: 'This tool did not offer that approval choice.' })
      const allow = { decision: 'allowed', scope: 'session', choiceId: 'session_read' }
      const deny = { decision: 'denied', scope: 'once', choiceId: 'deny_read' }
      first.send({ t: 'dispatch', envelope: { id: 'c_allow', at: 8, command: { ...command, ...allow } } })
      second.send({ t: 'dispatch', envelope: { id: 'c_deny', at: 8, command: { ...command, ...deny } } })
      const settled = await first.waitFor('approval.resolved')
      const allowed = settled.decision === 'allowed'
      expect(await (allowed ? second : first).waitForRejection(allowed ? 'c_deny' : 'c_allow'))
        .toMatchObject({ message: 'This approval is no longer pending.' })
      expect(await second.waitFor('approval.resolved')).toEqual(settled)

      gate.resolve()
      expect(await first.waitFor('turn.completed')).toBeTruthy()
      expect(await second.waitFor('turn.completed')).toBeTruthy()
      expect(delivered).toEqual<unknown>([allowed ? allow : deny])
      expect(approvals).toEqual([{ requestId: 'req_race', allow: allowed }])
      expect(first.payloads('approval.resolved')).toHaveLength(1)
      expect(second.payloads('approval.resolved')).toHaveLength(1)
      expect(harness.engine.current.sessions.get(sessionId)?.state).toBe('idle')
    }
    finally {
      gate.resolve()
      first.close()
      second.close()
    }
  })
})

describe('interrupt reaches the provider', () => {
  it('calls interrupt on the running instance', async () => {
    let interrupted = false
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const { driver } = fakeDriver([
      { type: 'approval-request', requestId: 'req_b', toolName: 'Bash', args: {} },
      { type: 'turn-complete', tokensIn: 0, tokensOut: 0, costMicros: 0 },
    ], { gate, onInterrupt: () => { interrupted = true } })

    harness = await serve({ port, databasePath: join(dir, 'test.sqlite'), resolveDriver: () => driver })
    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    const { sessionId } = await bootstrap(client)
    client.send({ t: 'dispatch', envelope: { id: 'c_turn', at: 5, command: { type: 'session.turn.start', sessionId, text: 'hi' } } })
    await client.waitFor('approval.requested')

    client.send({ t: 'dispatch', envelope: { id: 'c_int', at: 6, command: { type: 'session.turn.interrupt', sessionId } } })
    await client.waitFor('turn.interrupted')
    release()

    expect(interrupted).toBe(true)
    client.close()
  })

  it('does not report a stopped turn as a failure', async () => {
    // Providers report an abort as an error — the Claude SDK ends an
    // interrupted turn with `error_during_execution`. Passing that through
    // would overwrite "you stopped this" with "this broke", and the session
    // would read as failed when it did exactly what it was told.
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })

    const instance: ProviderInstance = {
      async *startTurn() {
        yield { type: 'assistant-delta', text: 'working' }
        await gate
        yield { type: 'error', message: 'turn failed: error_during_execution' }
      },
      async interrupt() { release() },
      async respondApproval() {},
      async stop() {},
    }
    const driver: Driver = {
      kind: 'claude',
      async probe() { return { status: 'ready' } },
      async create() { return instance },
    }
    harness = await serve({ port, databasePath: join(dir, 'test.sqlite'), resolveDriver: () => driver })

    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    const { sessionId } = await bootstrap(client)
    client.send({ t: 'dispatch', envelope: { id: 'c_turn', at: 5, command: { type: 'session.turn.start', sessionId, text: 'hi' } } })
    await client.waitFor('assistant.delta')

    client.send({ t: 'dispatch', envelope: { id: 'c_int', at: 6, command: { type: 'session.turn.interrupt', sessionId } } })
    expect(await client.waitFor('turn.interrupted')).toBeTruthy()

    // Long enough for the provider's error to arrive and be dropped.
    await new Promise(r => setTimeout(r, 300))
    expect(client.payloads('session.failed')).toEqual([])
    client.close()
  })

  it('does not let a late completion resurrect an interrupted turn', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const { driver } = fakeDriver([
      { type: 'approval-request', requestId: 'req_c', toolName: 'Bash', args: {} },
      // Arrives after the interrupt — the reducer must refuse it.
      { type: 'turn-complete', tokensIn: 9, tokensOut: 9, costMicros: 99 },
    ], { gate })

    harness = await serve({ port, databasePath: join(dir, 'test.sqlite'), resolveDriver: () => driver })
    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    const { sessionId } = await bootstrap(client)
    client.send({ t: 'dispatch', envelope: { id: 'c_turn', at: 5, command: { type: 'session.turn.start', sessionId, text: 'hi' } } })
    await client.waitFor('approval.requested')

    client.send({ t: 'dispatch', envelope: { id: 'c_int', at: 6, command: { type: 'session.turn.interrupt', sessionId } } })
    await client.waitFor('turn.interrupted')
    release()
    await new Promise(r => setTimeout(r, 150))

    expect(harness.engine.current.sessions.get(sessionId)!.turns[0]!.status).toBe('interrupted')
    client.close()
  })
})

describe('connector consent over the socket', () => {
  it('rejects forged scopes, commits one choice, and clears a provider withdrawal', async () => {
    const decided = Promise.withResolvers<void>()
    const withdraw = Promise.withResolvers<void>()
    const replies: unknown[] = []
    const connector = {
      prompt: 'Allow the fixture connector to read the calendar?',
      choices: [
        { decision: 'cancelled', scope: 'once', label: 'Cancel' },
        { decision: 'denied', scope: 'once', label: 'Decline' },
        { decision: 'allowed', scope: 'session', label: 'Allow this session' },
        { decision: 'allowed', scope: 'once', label: 'Approve' },
      ],
    } satisfies NonNullable<Extract<ProviderEvent, { type: 'approval-request' }>['connector']>
    const driver: Driver = {
      kind: 'claude',
      async probe() { return { status: 'ready' } },
      async create() {
        return {
          async *startTurn() {
            yield { type: 'approval-request', requestId: 'consent', toolName: 'Fixture Calendar', args: { token: 'private fixture token' }, connector }
            await decided.promise
            yield { type: 'approval-request', requestId: 'withdrawn', toolName: 'Fixture Calendar', args: {}, connector }
            await withdraw.promise
            yield { type: 'approval-cancelled', requestId: 'withdrawn' }
            yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
          },
          async respondApproval(requestId, allow, _reason, choice) {
            replies.push({ requestId, allow, choice })
            decided.resolve()
          },
          async interrupt() { decided.resolve(); withdraw.resolve() },
          async stop() { decided.resolve(); withdraw.resolve() },
        }
      },
    }
    const dbPath = join(dir, 'test.sqlite')
    harness = await serve({ port, databasePath: dbPath, resolveDriver: () => driver })
    const endpoint = `ws://127.0.0.1:${port}/ws`
    const first = await Client.connect(endpoint)
    const second = await Client.connect(endpoint)
    try {
      const { sessionId } = await bootstrap(first)
      second.send({ t: 'subscribe', sessionId })
      first.send({ t: 'dispatch', envelope: { id: 'consent_turn', at: 5, command: { type: 'session.turn.start', sessionId, text: 'request consent' } } })
      const request = await first.waitFor('approval.requested')
      expect(request).toMatchObject({ toolName: 'Fixture Calendar', connector })
      expect(JSON.stringify(request)).not.toContain('private fixture token')
      const base = { type: 'session.approval.respond', sessionId, approvalId: request.approvalId }
      first.send({ t: 'dispatch', envelope: { id: 'forged', at: 6, command: { ...base, decision: 'allowed', scope: 'always' } } })
      expect(await first.waitForRejection('forged')).toMatchObject({ message: 'This connector did not offer that approval choice.' })
      first.send({ t: 'dispatch', envelope: { id: 'selected', at: 7, command: { ...base, decision: 'allowed', scope: 'session' } } })
      second.send({ t: 'dispatch', envelope: { id: 'competing', at: 7, command: { ...base, decision: 'cancelled', scope: 'once' } } })
      const resolved = await first.waitFor('approval.resolved')
      const waiting = await first.waitFor('approval.requested', arrival, event => event.requestId === 'withdrawn')
      expect(replies).toEqual([{ requestId: 'consent', allow: resolved.decision === 'allowed', choice: { decision: resolved.decision, scope: resolved.scope } }])
      withdraw.resolve()
      const cancelled = await first.waitFor('approval.resolved', arrival, event => event.approvalId === waiting.approvalId)
      expect(cancelled).toMatchObject({ decision: 'cancelled', scope: 'once' })
      await first.waitFor('turn.completed')
      expect(harness.engine.current.sessions.get(sessionId)?.pendingApprovals).toEqual([])
      expect(replies).toHaveLength(1)
    }
    finally {
      first.close()
      second.close()
    }
  })
})

describe('structured input over the socket', () => {
  const questions: Extract<ProviderEvent, { type: 'input-request' }>['questions'] = [
    { id: 'private', kind: 'text', question: 'Private fixture answer', sensitive: true, options: [] },
    { id: 'choices', kind: 'multiple', question: 'Choose two', minSelections: 2, options: [
      { value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }, { value: 'c', label: 'Gamma' },
    ] },
    { id: 'support', kind: 'text', question: 'Supporting file', optional: true, options: [] },
  ]

  function inputDriver(onAnswer?: (answers: InputAnswer[] | null) => void): Driver {
    const gate = Promise.withResolvers<void>()
    return {
      kind: 'claude',
      async probe() { return { status: 'ready' } },
      async create() {
        return {
          async *startTurn() {
            yield { type: 'input-request', requestId: 'provider-question', questions }
            await gate.promise
            yield { type: 'turn-complete', tokensIn: 0, tokensOut: 0, costMicros: 0 }
          },
          async interrupt() { gate.resolve() },
          async respondApproval() {},
          async respondInput(requestId, answers) {
            if (requestId !== 'provider-question') throw new Error('Incorrect provider request')
            onAnswer?.(answers)
            gate.resolve()
          },
          async stop() { gate.resolve() },
        }
      },
    }
  }

  it('replays questions and accepts one valid answer without storing its values', async () => {
    const callbacks: Array<InputAnswer[] | null> = []
    const dbPath = join(dir, 'test.sqlite')
    harness = await serve({ port, databasePath: dbPath, resolveDriver: () => inputDriver(answers => callbacks.push(answers)) })
    const url = `ws://127.0.0.1:${port}/ws`
    const first = await Client.connect(url)
    const { sessionId } = await bootstrap(first)
    first.send({ t: 'dispatch', envelope: { id: 'q_start', at: 5, command: { type: 'session.turn.start', sessionId, text: 'ask' } } })
    const requested = await first.waitFor('input.requested')
    expect(requested).toMatchObject({ questions })
    expect(harness.engine.current.sessions.get(sessionId)?.state).toBe('awaiting-input')
    const second = await Client.connect(url)
    try {
      second.send({ t: 'subscribe', sessionId })
      expect(await second.waitFor('input.requested')).toEqual(requested)
      const command = { type: 'session.input.respond', requestId: requested.requestId, sessionId }
      second.send({ t: 'dispatch', envelope: { id: 'q_invalid', at: 6, command: { ...command, answers: [] } } })
      expect(await second.waitForRejection('q_invalid')).toMatchObject({ message: 'Complete all required questions with valid answers.' })
      first.send({ t: 'dispatch', envelope: { id: 'q_extra', at: 6, command: { type: 'session.turn.start', sessionId, text: 'extra' } } })
      expect(await first.waitForRejection('q_extra')).toMatchObject({ message: 'a turn is already running' })

      const root = `http://127.0.0.1:${port}/s/${sessionId}/question-attachments`
      const query = new URLSearchParams({ request: requested.requestId, question: 'support', name: 'notes.txt' })
      expect((await fetch(`${root}?${query}`, { method: 'POST', body: 'upload', headers: { Origin: 'https://unrelated.test' } })).status).toBe(403)
      const upload = await fetch(`${root}?${query}`, { method: 'POST', body: 'synthetic attachment bytes' })
      expect(upload.status).toBe(201)
      const file = await upload.json() as { id: string, name: string }
      expect((await fetch(`${root}/${file.id}`)).status).toBe(404)
      const answerWithFile = { questionId: 'support', values: [], attachmentIds: [file.id] }
      const answers = [{ questionId: 'private', values: ['synthetic private marker A'] }, { questionId: 'choices', values: ['b', 'c'] }, answerWithFile]
      const competingAnswers = [{ questionId: 'private', values: ['synthetic private marker B'] }, { questionId: 'choices', values: ['a', 'b'] }, answerWithFile]
      first.send({ t: 'dispatch', envelope: { id: 'q_answer_a', at: 7, command: { ...command, answers } } })
      second.send({ t: 'dispatch', envelope: { id: 'q_answer_b', at: 7, command: { ...command, answers: competingAnswers } } })
      expect(await second.waitFor('input.resolved')).toMatchObject({ requestId: requested.requestId, outcome: 'answered', attachments: [{ id: file.id, name: 'notes.txt' }] })
      expect(await second.waitFor('turn.completed')).toBeTruthy()
      expect(callbacks).toHaveLength(1)
      const firstWon = callbacks[0]?.[0]?.values[0] === 'synthetic private marker A'
      expect(callbacks[0]?.slice(0, 2)).toEqual((firstWon ? answers : competingAnswers).slice(0, 2))
      const delivered = callbacks[0]?.[2]?.values[0]
      expect(delivered).toStartWith('Attached files:\n')
      expect(await Bun.file(JSON.parse(delivered!.split('\n')[1]!)).text()).toBe('synthetic attachment bytes')
      const download = await fetch(`${root}/${file.id}`)
      expect(download.status).toBe(200)
      expect(download.headers.get('content-type')).toBe('application/octet-stream')
      expect(await download.text()).toBe('synthetic attachment bytes')
      expect(await (firstWon ? second : first).waitForRejection(firstWon ? 'q_answer_b' : 'q_answer_a'))
        .toMatchObject({ message: 'This question is no longer pending.' })
      expect(second.payloads('input.resolved')).toHaveLength(1)
      expect(harness.engine.current.sessions.get(sessionId)?.pendingInputs).toEqual([])
      const db = new Database(dbPath, { readonly: true })
      try {
        const events = db.query('SELECT payload FROM events').all()
        expect(JSON.stringify(events)).not.toContain('synthetic private marker')
        expect(JSON.stringify(events)).not.toContain('synthetic attachment bytes')
      }
      finally { db.close() }
    }
    finally {
      first.close()
      second.close()
    }
  })

  it('marks an unanswered question interrupted when the host restarts', async () => {
    const dbPath = join(dir, 'test.sqlite')
    harness = await serve({ port, databasePath: dbPath, resolveDriver: () => inputDriver() })
    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    const { sessionId } = await bootstrap(client)
    client.send({ t: 'dispatch', envelope: { id: 'q_start', at: 5, command: { type: 'session.turn.start', sessionId, text: 'ask' } } })
    expect(await client.waitFor('input.requested')).toBeTruthy()
    client.close()
    harness.stop()
    port = 0
    harness = await serve({ port, databasePath: dbPath, resolveDriver: () => inputDriver() })
    const session = harness.engine.current.sessions.get(sessionId)
    expect(session?.state).toBe('idle')
    expect(session?.pendingInputs).toEqual([])
    expect(session?.turns.at(-1)?.inputRequests?.[0]?.outcome).toBe('interrupted')
  })
})

describe('retries do not start a second agent run', () => {
  it('ignores a replayed turn command', async () => {
    let runs = 0
    const instance: ProviderInstance = {
      async *startTurn() {
        runs++
        yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
      },
      async interrupt() {},
      async respondApproval() {},
      async stop() {},
    }
    const driver: Driver = {
      kind: 'claude',
      async probe() { return { status: 'ready' } },
      async create() { return instance },
    }

    harness = await serve({ port, databasePath: join(dir, 'test.sqlite'), resolveDriver: () => driver })
    const client = await Client.connect(`ws://127.0.0.1:${port}/ws`)
    const { sessionId } = await bootstrap(client)

    const turn = { id: 'c_turn', at: 5, command: { type: 'session.turn.start' as const, sessionId, text: 'hi' } }
    client.send({ t: 'dispatch', envelope: turn })
    await client.waitFor('turn.completed')
    // The client never saw the ack and resent. One agent run, not two.
    client.send({ t: 'dispatch', envelope: turn })
    await new Promise(r => setTimeout(r, 150))

    expect(runs).toBe(1)
    client.close()
  })
})
