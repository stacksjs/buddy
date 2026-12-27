/**
 * The ACP client, and Cursor as its first driver.
 *
 * ACP (Agent Client Protocol) is JSON-RPC v2 over stdio: the client sends
 * `initialize` → `session/new` → `session/prompt`, the agent streams
 * `session/update` notifications while the prompt runs, and the prompt's
 * *response* — not a separate notification — is what ends the turn. Permission
 * requests arrive as agent→client requests that block the agent until answered,
 * which is the same shape harness's approval model already speaks.
 *
 * ACP providers share the protocol here and each supplies a
 * `createAcpDriver` call — cursor (`cursor-agent acp`, a hidden subcommand
 * found by handshaking it directly), opencode (`opencode acp`, documented),
 * and grok (`grok agent stdio`, per Zed's ACP registry for the official
 * Grok Build CLI).
 *
 * Wire facts below were recorded off the live binaries, not guessed: each
 * initialize result, each unauthenticated `session/new` error, and each
 * CLI's model flag and auth-state reporting.
 */

import type { ApprovalSelection, DriverKind, InputAnswer, ModelTurnSelection, SteeringOutcome, ToolApprovalChoice } from '@harness/contract'
import { offeredToolApproval } from '@harness/contract'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { Driver, DriverConfig, ForkInput, ForkResult, ProbeResult, ProviderCommand, ProviderEvent, ProviderInstance, ResolvedMcpServer, StartTurnInput } from './types'
import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { kiroEnvironment } from './account-environment'
import { probeBinary, runQuiet } from './cli-driver'
import { createLineReader } from './codex'
import { EventQueue } from './event-queue'
import { acpInputForm } from './input-questions'
import { PREVIEW_THREAD_ENV } from './preview-owner'
import { endProcess, settledWithin, STOP_TIMEOUT } from './process-exit'
import { providerCommands } from './provider-commands'

/** JSON-RPC frames, only as much of them as this driver reads. */
interface Frame {
  id?: number | string
  method?: string
  params?: any
  result?: any
  error?: { code?: number, message?: string, data?: any }
  transportError?: true
}

/**
 * Parameters for `initialize`.
 *
 * `fs` and `terminal` are declared false deliberately: harness does not proxy
 * the agent's file IO or host its terminals — the agent does its own work in
 * the workspace and asks permission through `session/request_permission`.
 * Declaring a capability we do not serve would hang the agent on a request
 * nothing answers.
 */
export function initializeParams(meta?: Record<string, unknown>): Record<string, unknown> {
  return {
    protocolVersion: 1,
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      elicitation: { form: {} },
      ...(meta ? { _meta: meta } : {}),
    },
  }
}

/**
 * `ResolvedMcpServer[]` → ACP's wire shape.
 *
 * ACP spells env and headers as `{name, value}` lists, not records — a record
 * sent here is silently not an array and the agent sees no variables at all,
 * so the mapping is pinned by a test rather than trusted.
 */
export function mcpServersParam(servers: ResolvedMcpServer[] | undefined): unknown[] {
  if (!servers?.length) return []
  return servers.map(server => server.type === 'stdio'
    ? {
        name: server.name,
        command: server.command,
        args: server.args,
        env: Object.entries(server.env).map(([name, value]) => ({ name, value })),
      }
    : {
        type: server.type,
        name: server.name,
        url: server.url,
        headers: Object.entries(server.headers).map(([name, value]) => ({ name, value })),
      })
}

/**
 * Translate one `session/update` into provider events.
 *
 * Pure, and exported, so every branch is testable from a recorded frame without
 * a live CLI or a live account — the paths hardest to reach live (permission
 * flows, failed tool calls) are exactly the ones that must not be wrong.
 */
export function translateUpdate(update: any): ProviderEvent[] {
  switch (update?.sessionUpdate) {
    case 'agent_message_chunk': {
      const text = update.content?.type === 'text' ? update.content.text : ''
      return typeof text === 'string' && text.length > 0
        ? [{ type: 'assistant-delta', text }]
        : []
    }

    case 'tool_call': {
      const callId = String(update.toolCallId)
      const begin: ProviderEvent = {
        type: 'tool-call-begin',
        callId,
        toolName: toolNameOf(update),
        args: update.rawInput ?? {},
      }
      // A call can arrive already settled — one frame, no later update. Emitting
      // only the begin would leave the transcript showing it running forever.
      return update.status === 'completed' || update.status === 'failed'
        ? [begin, { type: 'tool-call-end', callId, ok: update.status === 'completed' }]
        : [begin]
    }

    case 'tool_call_update': {
      if (update.status === 'completed' || update.status === 'failed')
        return [{ type: 'tool-call-end', callId: String(update.toolCallId), ok: update.status === 'completed' }]
      // `pending` and `in_progress` describe a call the begin already announced.
      return []
    }

    case 'usage_update': {
      const usedTokens = tokenCount(update.used)
      const maxTokens = tokenCount(update.size)
      return usedTokens ? [{ type: 'context-usage', usage: { usedTokens, ...(maxTokens ? { maxTokens } : {}) } }] : []
    }

    default:
      // agent_thought_chunk, user_message_chunk, plan, available_commands_update,
      // current_mode_update — agent-internal, or text the transcript already has.
      // Silence is the correct translation.
      return []
  }
}

/** A tool's display name, from whichever field carries one. */
function toolNameOf(update: any): string {
  if (typeof update?.title === 'string' && update.title.length > 0) return update.title
  if (typeof update?.kind === 'string' && update.kind.length > 0) return update.kind
  return 'tool'
}

/**
 * Pick the option that expresses a decision.
 *
 * ACP's permission response names an option the *agent* offered, not a bare
 * boolean — so an allow chooses the least-privileged allow on offer
 * (`allow_once` before `allow_always`: the user approved this call, not every
 * future one), and a decision with no matching option resolves to null, which
 * the caller answers as `cancelled`.
 */
export function permissionChoice(options: any[] | undefined, allow: boolean): string | null {
  const kinds = allow ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always']
  for (const kind of kinds) {
    const hit = options?.find(option => option?.kind === kind)
    if (hit?.optionId !== undefined) return String(hit.optionId)
  }
  return null
}

interface AcpUsage {
  inputTokens?: unknown
  outputTokens?: unknown
  thoughtTokens?: unknown
  cachedReadTokens?: unknown
  cachedWriteTokens?: unknown
  totalTokens?: unknown
}

/**
 * Agents disagree on whether `inputTokens` already holds the cached part. The
 * total they send with it settles that; without one, the number is left alone.
 */
function turnTokens(usage: AcpUsage | undefined): { tokensIn: number, tokensOut: number, cacheRead?: number, cacheWrite?: number } {
  const input = tokenCount(usage?.inputTokens)
  const tokensOut = tokenCount(usage?.outputTokens)
  const cacheRead = tokenCount(usage?.cachedReadTokens)
  const cacheWrite = tokenCount(usage?.cachedWriteTokens)
  const cached = cacheRead + cacheWrite
  const total = tokenCount(usage?.totalTokens)
  const beside = cached > 0 && (input < cached
    || total === input + cached + tokensOut || total === input + cached + tokensOut + tokenCount(usage?.thoughtTokens))
  return { tokensIn: beside ? input + cached : input, tokensOut, ...(cacheRead ? { cacheRead } : {}), ...(cacheWrite ? { cacheWrite } : {}) }
}

/**
 * The prompt response → the turn's terminal event.
 *
 * `cancelled` completes rather than errors: the user asked for the stop, and an
 * error would blame them for it. Core ACP carries no token usage, but opencode
 * extends the prompt response with a per-turn `usage` object (recorded live:
 * `{inputTokens: 7032, outputTokens: 4, ...}` alongside `stopReason`), so read
 * it when present and report zero when absent — never invented. Cost stays
 * zero: the wire's other candidate, `usage_update`'s `cost`, looks
 * session-cumulative, and a wrong per-turn cost compounds across a session
 * where zero merely undercounts.
 */
export function terminalOf(result: { stopReason?: unknown, usage?: AcpUsage } | undefined): ProviderEvent {
  switch (result?.stopReason) {
    case 'end_turn':
    case 'cancelled':
      return {
        type: 'turn-complete',
        ...turnTokens(result?.usage),
        costMicros: 0,
      }
    case 'max_tokens':
      return { type: 'error', message: 'the turn hit the model\'s token limit' }
    case 'max_turn_requests':
      return { type: 'error', message: 'the turn hit the agent\'s request limit' }
    case 'refusal':
      return { type: 'error', message: 'the agent refused to continue' }
    default:
      return { type: 'error', message: `the turn stopped (${String(result?.stopReason)})` }
  }
}

/** A token count from the wire: a non-negative finite number, else zero. */
function tokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0
}

/**
 * The sentence a user can act on, from whichever field carries it.
 *
 * Recorded live: an unauthenticated `session/new` puts "Authentication
 * required" in `error.message` and the actionable text — run `agent login`,
 * then authenticate — in `error.data.message`. Surfacing only the outer
 * message would tell the user what is wrong but not what to do.
 */
export function readableAcpError(error: { message?: string, data?: any } | undefined): string {
  const detail = error?.data?.message
  if (typeof detail === 'string' && detail.length > 0) return detail
  if (typeof error?.message === 'string' && error.message.length > 0) return error.message
  return 'the agent reported an error'
}

const permissionKinds = {
  allow_once: { decision: 'allowed', scope: 'once', label: 'Allow' },
  reject_once: { decision: 'denied', scope: 'once', label: 'Deny' },
  allow_always: { decision: 'allowed', scope: 'always', label: 'Allow always' },
  reject_always: { decision: 'denied', scope: 'always', label: 'Deny always' },
} satisfies Record<string, Omit<ToolApprovalChoice, 'id'>>

function acpApprovalChoices(options: unknown): Array<ToolApprovalChoice> {
  if (!Array.isArray(options)) return []
  const choices: ToolApprovalChoice[] = []
  const seen = new Set<string>()
  for (const option of options) {
    if (typeof option?.optionId !== 'string' || !option.optionId || typeof option?.kind !== 'string'
      || !Object.hasOwn(permissionKinds, option.kind) || seen.has(option.optionId)) continue
    const kind = permissionKinds[option.kind as keyof typeof permissionKinds]
    const label = typeof option.name === 'string' && option.name.trim() ? option.name.trim().slice(0, 150) : kind.label
    choices.push({ ...kind, label, id: `acp:${option.optionId}` })
    seen.add(option.optionId)
  }
  if (choices.length) choices.push({ id: 'cancel', decision: 'cancelled', scope: 'once', label: 'Cancel' })
  return choices
}

/** The code ACP reserves for a session refused because nobody is signed in. */
const AUTH_REQUIRED = -32000
/** Kiro reports when a prompt starts and answers a cancellation at once. */
const KIRO_BOUNDARY_TIMEOUT = 2000

interface PendingPermission {
  rpcId: number | string
  choices: ToolApprovalChoice[]
}

interface AcpSessionBehavior {
  environment?: (config: DriverConfig) => NodeJS.ProcessEnv
  configure?: (config: DriverConfig) => ReadonlyArray<{ configId: string, value: string }>
  modelConfiguration?: {
    defaultModel: (config: DriverConfig) => Promise<string>
    effortOption: string
    agentOption?: string
  }
  oneTimeAutoApproval?: boolean
  createUpdateFilter?: () => AcpUpdateFilter
  /** Vendor extensions to request in the client capabilities. */
  clientCapabilitiesMeta?: Record<string, unknown>
  /** Which configured MCP servers the agent accepts from a client. */
  acceptsMcpServer?: (server: ResolvedMcpServer) => boolean
  /** Added to an authentication error, which names no way to sign in. */
  loginHint?: string
  /** A prompt error that repeats until the agent process is replaced. */
  needsNewProcess?: (error: NonNullable<Frame['error']>) => boolean
  compaction?: {
    method: string
    advertised: (result: Frame['result']) => boolean
  }
  fork?: {
    advertised: (result: Frame['result']) => boolean
    turnId: (update: AcpUpdate) => string | undefined
    metadata: (turnId: string) => Record<string, unknown>
  }
  steering?: {
    method: string
    available: (result: Frame['result']) => boolean
    started: (update: AcpUpdate) => boolean
    cancelAfterPromptStarts?: true
    notification: (update: AcpUpdate) => { injected?: string, cleared?: string[] } | undefined
    responseFilter: () => { append: (text: string) => string, finish: () => string }
  }
}

interface AcpUpdate {
  sessionUpdate?: string
  rawInput?: unknown
  toolCallId?: string
  status?: string
  _meta?: unknown
}

type AcpUpdateFilter = (params?: {
  sessionId?: string
  update?: AcpUpdate
}, method?: string) => boolean

interface AcpSelectOption {
  id: string
  category?: string
  type: 'select'
  currentValue: string
  options?: Array<{ value?: string, options?: Array<{ value?: string }> }>
}

interface AcpSteeringAttempt {
  messageId?: string
  outcomes: Map<string, SteeringOutcome>
  delivery: PromiseWithResolvers<SteeringOutcome>
}

interface AcpPrompt {
  queue: EventQueue
  providerTurnId?: string
  started: boolean
  /** `started`: the agent began work, so a cancellation will be seen. `settled`: it answered the prompt. */
  cancellation: {
    started: PromiseWithResolvers<boolean>
    settled: PromiseWithResolvers<boolean>
  }
  steering?: {
    settled: PromiseWithResolvers<SteeringOutcome>
    attempt?: AcpSteeringAttempt
    filter?: ReturnType<NonNullable<AcpSessionBehavior['steering']>['responseFilter']>
  }
}

class AcpInstance implements ProviderInstance {
  readonly compact?: ProviderInstance['compact']
  readonly fork?: ProviderInstance['fork']
  readonly steer?: ProviderInstance['steer']
  private child: ChildProcessWithoutNullStreams | null = null
  private nextId = 0
  private readonly pending = new Map<number | string, (frame: Frame) => void>()
  private readonly permissions = new Map<string, PendingPermission>()
  /** Announced tool calls whose arguments have not arrived. */
  private readonly unreadCalls = new Map<string, AcpUpdate>()
  private readonly inputs = new Map<string, { rpcId: number | string, form: NonNullable<ReturnType<typeof acpInputForm>> }>()
  private sessionId: string | null = null
  private sessionConfigured = false
  private configuringModel = false
  private configOptions: AcpSelectOption[] = []
  private configRevision = 0
  private selectedModel: string | undefined
  private defaultModel: Promise<string> | undefined
  private compactionSupported = false
  private compacting = false
  private forkSupported = false
  private steeringSupported = false
  private imagesSupported = false
  private activePrompt?: AcpPrompt
  private queue: EventQueue | null = null
  private interrupting?: Promise<void>
  private stopGeneration = 0
  /**
   * `session/load` replays the whole conversation as `session/update`
   * notifications before its response arrives. They are history the transcript
   * already has — emitting them would duplicate every prior turn on resume.
   */
  private replaying = false
  private commands: ProviderCommand[] = []

  constructor(
    private readonly binary: string,
    private readonly args: string[],
    private readonly config: DriverConfig,
    private readonly behavior: AcpSessionBehavior,
  ) {
    const compaction = behavior.compaction
    if (compaction)
      this.compact = providerSessionId => this.runOperation(queue => this.runCompaction(providerSessionId, compaction.method, queue), true)
    const fork = behavior.fork
    if (fork) this.fork = input => this.forkConversation(input, fork)
    const steering = behavior.steering
    if (steering) this.steer = text => this.steerPrompt(text, steering.method)
  }

  private async ensureProcess(): Promise<void> {
    if (this.child) return

    const environment = this.behavior.environment?.(this.config)
    const key = environment?.KIRO_API_KEY
    const envKey = key && key.length >= 8 ? JSON.stringify(key).slice(1, -1) : ''
    const child = spawn(this.binary, this.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: this.config.workspacePath,
      env: {
        ...(environment ?? process.env),
        ...(this.config.home ? { HOME: this.config.home } : {}),
        ...(this.config.previewOwner ? { [PREVIEW_THREAD_ENV]: this.config.previewOwner } : {}),
      },
    }) as ChildProcessWithoutNullStreams
    this.child = child
    this.configOptions = []
    this.selectedModel = undefined
    this.defaultModel = undefined

    const shouldIgnoreUpdate = this.behavior.createUpdateFilter?.()
    const read = createLineReader((line) => {
      if (this.child === child)
        this.onLine(envKey ? line.replaceAll(envKey, '[redacted]') : line, shouldIgnoreUpdate)
    })
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => read(chunk))
    // stderr is the agent's own tracing, not part of the protocol; it must not
    // fail a turn, but it must be drained or the child blocks on a full pipe.
    child.stderr.resume()

    const processFailed = (message: string): void => {
      if (this.child !== child) return
      this.child = null
      this.sessionId = null
      this.sessionConfigured = false
      this.compactionSupported = false
      this.forkSupported = false
      this.steeringSupported = false
      this.imagesSupported = false
      this.activePrompt?.steering?.settled.resolve('uncertain')
      this.inputs.clear()
      this.permissions.clear()
      const error = { message }
      for (const resolve of this.pending.values()) resolve({ error, transportError: true })
      this.pending.clear()
      this.queue?.finish({ type: 'error', message: error.message })
    }
    child.on('error', () => processFailed(`Could not start ${this.binary}.`))
    child.on('exit', (code, signal) => processFailed(`${this.binary} exited (${code ?? signal})`))
    child.stdin.on('error', () => {
      processFailed(`Lost the connection to ${this.binary}.`)
      void endProcess(child)
    })

    const initialized = await this.request('initialize', initializeParams(this.behavior.clientCapabilitiesMeta))
    if (initialized.error) {
      // Kept, this process would be reused by the next message without ever being initialized.
      if (this.child === child) this.child = null
      await endProcess(child)
      throw new Error(readableAcpError(initialized.error))
    }
    if (this.child === child) {
      this.compactionSupported = this.behavior.compaction?.advertised(initialized.result) ?? false
      this.forkSupported = this.behavior.fork?.advertised(initialized.result) ?? false
      this.steeringSupported = this.behavior.steering?.available(initialized.result) ?? false
      this.imagesSupported = initialized.result?.agentCapabilities?.promptCapabilities?.image === true
    }
  }

  private onLine(line: string, shouldIgnoreUpdate?: AcpUpdateFilter): void {
    let frame: Frame
    try {
      frame = JSON.parse(line)
    }
    catch {
      return
    }

    // A response to something we asked.
    if (frame.id !== undefined && (frame.result !== undefined || frame.error !== undefined)) {
      const resolve = this.pending.get(frame.id)
      this.pending.delete(frame.id)
      resolve?.(frame)
      return
    }

    // A request *from* the agent — permissions arrive this way and block its
    // turn until answered.
    if (frame.id !== undefined && frame.method) {
      this.onServerRequest(frame)
      return
    }

    if (frame.method) this.onNotification(frame, shouldIgnoreUpdate)
  }

  private onServerRequest(frame: Frame): void {
    if (frame.method === 'elicitation/create') {
      const form = acpInputForm(frame.params?.requestedSchema, frame.params?.message)
      if (!this.queue || this.queue.closed || this.interrupting || this.replaying || this.compacting || !form
        || (frame.params?.mode !== undefined && frame.params.mode !== 'form')
        || (frame.params?.sessionId !== undefined && frame.params.sessionId !== this.sessionId)) {
        this.respond(frame.id!, { action: 'decline' })
        return
      }
      const requestId = String(frame.id)
      this.inputs.set(requestId, { rpcId: frame.id!, form })
      this.queue.push({ type: 'input-request', requestId, questions: form.questions })
      return
    }

    if (frame.method !== 'session/request_permission') {
      // fs/* and terminal/* cannot arrive — initialize declared them
      // unsupported — so anything else is a method this client does not serve.
      // It still has to be answered, or the agent waits forever; a JSON-RPC
      // error says so honestly, where an empty result would claim it worked.
      this.send({ id: frame.id, error: { code: -32601, message: `harness does not serve ${frame.method}` } })
      return
    }

    const toolCall = frame.params?.toolCall
    const offered: Array<{ optionId?: string, kind?: string }> = Array.isArray(frame.params?.options) ? frame.params.options : []
    const options = this.behavior.oneTimeAutoApproval && offered.some(option => option?.kind === 'allow_once' && option.optionId?.trim())
      ? offered.filter(option => option?.kind !== 'allow_always')
      : offered
    const requestId = String(frame.id)
    const choices = acpApprovalChoices(options)
    if (!this.queue || this.queue.closed || this.interrupting || this.replaying || this.compacting || !choices.length
      || (frame.params?.sessionId !== undefined && frame.params.sessionId !== this.sessionId)) {
      this.respond(frame.id!, { outcome: { outcome: 'cancelled' } })
      return
    }

    if (this.config.autoApprove) {
      const eligible = this.behavior.oneTimeAutoApproval
        ? options.filter(option => option?.kind === 'allow_once' && option.optionId?.trim())
        : options
      const optionId = permissionChoice(eligible, true)
      if (optionId !== null || !this.behavior.oneTimeAutoApproval) {
        this.respond(frame.id!, { outcome: optionId === null ? { outcome: 'cancelled' } : { outcome: 'selected', optionId } })
        return
      }
    }

    if (toolCall?.toolCallId && this.unreadCalls.has(String(toolCall.toolCallId))) {
      for (const event of this.settledToolCall({ status: 'in_progress', ...toolCall, sessionUpdate: 'tool_call_update' }).flatMap(translateUpdate))
        this.queue.push(event)
    }
    this.permissions.set(requestId, { rpcId: frame.id!, choices })
    this.queue.push({
      type: 'approval-request',
      requestId,
      toolName: toolNameOf(toolCall),
      args: toolCall?.rawInput ?? toolCall ?? {},
      choices,
    })
  }

  availableCommands(): ProviderCommand[] {
    return this.commands
  }

  private onNotification(frame: Frame, shouldIgnoreUpdate?: AcpUpdateFilter): void {
    if (frame.method !== 'session/update') {
      // A vendor notification never reaches the transcript, but it can say who
      // a later update belongs to.
      shouldIgnoreUpdate?.(frame.params, frame.method)
      return
    }
    if (this.sessionId && frame.params?.sessionId && frame.params.sessionId !== this.sessionId) return
    const update = frame.params?.update
    if (update?.sessionUpdate === 'config_option_update') this.updateConfigOptions(update.configOptions)
    if (update?.sessionUpdate === 'available_commands_update' && Array.isArray(update.availableCommands)) {
      this.commands = providerCommands('/', update.availableCommands
        .map((command: any) => ({ name: command?.name, description: command?.description, argumentHint: command?.input?.hint })))
    }
    // Internal tool calls can start during replay and finish during a new turn.
    if (shouldIgnoreUpdate?.(frame.params, frame.method)) return
    if (this.replaying || this.compacting) return
    const prompt = this.activePrompt
    if (prompt && this.queue === prompt.queue && !prompt.queue.closed && frame.params?.sessionId === this.sessionId && update) {
      prompt.providerTurnId ??= this.behavior.fork?.turnId(update)
      this.updatePrompt(prompt, update)
    }
    for (const event of this.settledToolCall(update).flatMap(translateUpdate)) {
      if (event.type === 'assistant-delta' && prompt?.steering?.filter) {
        const text = prompt.steering.filter.append(event.text)
        if (text) this.queue?.push({ ...event, text })
      }
      else this.queue?.push(event)
    }
  }

  /**
   * An agent can announce a call while the model is still writing its
   * arguments. A call is shown once, so it waits until it says what it runs.
   */
  private settledToolCall(update: AcpUpdate | undefined): Array<AcpUpdate | undefined> {
    const id = String(update?.toolCallId)
    const announced = this.unreadCalls.get(id)
    if (update?.sessionUpdate !== 'tool_call' && !(update?.sessionUpdate === 'tool_call_update' && announced)) return [update]
    const stated = Object.fromEntries(Object.entries(update).filter(([, value]) => value !== undefined && value !== null))
    const call: AcpUpdate = { ...announced, ...stated, sessionUpdate: 'tool_call' }
    const input = call.rawInput
    if (call.status === 'pending' && (!input || (typeof input === 'object' && !Object.keys(input).length))) {
      this.unreadCalls.set(id, call)
      return []
    }
    this.unreadCalls.delete(id)
    return [call]
  }

  private updatePrompt(prompt: AcpPrompt, update: AcpUpdate): void {
    const steering = prompt.steering
    const behavior = this.behavior.steering
    if (!behavior) return
    if (!prompt.started && behavior.started(update)) {
      prompt.started = true
      prompt.cancellation.started.resolve(true)
      if (steering) prompt.queue.push({ type: 'steering-ready', ...(this.imagesSupported ? { canReplaceWithImage: true } : {}) })
    }
    const attempt = steering?.attempt
    if (!attempt) return
    const notification = behavior.notification(update)
    if (notification?.injected) {
      attempt.outcomes.set(notification.injected, 'delivered')
      steering.filter ??= behavior.responseFilter()
    }
    for (const id of notification?.cleared ?? []) {
      if (!attempt.outcomes.has(id)) attempt.outcomes.set(id, 'uncertain')
    }
    const outcome = attempt.messageId && attempt.outcomes.get(attempt.messageId)
    if (outcome) attempt.delivery.resolve(outcome)
  }

  private async steerPrompt(text: string, method: string): Promise<SteeringOutcome> {
    const prompt = this.activePrompt
    const steering = prompt?.steering
    const sessionId = this.sessionId
    if (!this.steeringSupported || !sessionId || !prompt?.started || prompt.queue.closed || !steering || steering.attempt)
      return 'rejected'

    const attempt: AcpSteeringAttempt = { outcomes: new Map(), delivery: Promise.withResolvers<SteeringOutcome>() }
    steering.attempt = attempt
    try {
      const reply = await this.request(method, { sessionId, message: text }, { timeout: 10_000 })
      if (reply.error?.code === -32601) this.steeringSupported = false
      if (reply.transportError) return 'uncertain'
      if (reply.error || reply.result?.queued === false) return 'rejected'
      const messageId = reply.result?.messageId
      if (reply.result?.queued !== true || typeof messageId !== 'string' || !messageId) return 'uncertain'
      attempt.messageId = messageId
      const outcome = attempt.outcomes.get(messageId)
      return outcome ?? await Promise.race([attempt.delivery.promise, steering.settled.promise])
    }
    finally {
      steering.attempt = undefined
    }
  }

  private updateConfigOptions(options: unknown): void {
    if (!this.behavior.modelConfiguration || !Array.isArray(options)) return
    this.configOptions = options.filter(option => option?.type === 'select'
      && typeof option?.id === 'string' && typeof option?.currentValue === 'string')
    this.configRevision++
  }

  private async setConfigOption(configId: string, value: string): Promise<Frame> {
    const revision = this.configRevision
    const result = await this.request('session/set_config_option', { sessionId: this.sessionId, configId, value })
    if (!result.error && revision === this.configRevision) this.updateConfigOptions(result.result?.configOptions)
    return result
  }

  private mcpServers(): unknown[] {
    const accepts = this.behavior.acceptsMcpServer
    return mcpServersParam(accepts ? this.config.mcpServers?.filter(accepts) : this.config.mcpServers)
  }

  private send(frame: Record<string, unknown>): void {
    this.child?.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`)
  }

  private notify(method: string, params: unknown): void {
    this.send({ method, params })
  }

  private respond(id: number | string, result: unknown): void {
    this.send({ id, result })
  }

  private request(method: string, params: unknown, options?: { timeout?: number, onReply?: (reply: Frame) => void }): Promise<Frame> {
    const id = ++this.nextId
    return new Promise<Frame>((resolve) => {
      const timer = options?.timeout === undefined ? undefined : setTimeout(() => {
        this.pending.delete(id)
        resolve({ transportError: true })
      }, options.timeout)
      this.pending.set(id, (reply) => {
        if (timer !== undefined) clearTimeout(timer)
        options?.onReply?.(reply)
        resolve(reply)
      })
      this.send({ id, method, params })
    })
  }

  startTurn(input: StartTurnInput): AsyncIterable<ProviderEvent> {
    return this.runOperation(queue => this.run(input, queue))
  }

  private async *afterInterrupt(
    interruption: Promise<void>,
    run: (queue: EventQueue) => Promise<void>,
    compacting: boolean,
    generation: number,
  ): AsyncIterable<ProviderEvent> {
    await interruption
    if (generation === this.stopGeneration) yield* this.runOperation(run, compacting)
  }

  private runOperation(run: (queue: EventQueue) => Promise<void>, compacting = false): AsyncIterable<ProviderEvent> {
    if (this.interrupting) return this.afterInterrupt(this.interrupting, run, compacting, this.stopGeneration)
    this.compacting = compacting
    const queue = new EventQueue()
    this.queue = queue
    this.inputs.clear()

    void run(queue).catch((error: unknown) => {
      queue.finish({ type: 'error', message: error instanceof Error ? error.message : String(error) })
    })

    return queue
  }

  /** Reopen a saved conversation. The refusal is returned when signing in would fix it. */
  private async loadSession(providerSessionId: string, queue: EventQueue): Promise<string | undefined> {
    this.replaying = true
    const revision = this.configRevision
    try {
      const loaded = await this.request('session/load', {
        sessionId: providerSessionId,
        cwd: this.config.workspacePath,
        mcpServers: this.mcpServers(),
      }, { timeout: 15_000 })
      const reportedId = loaded.result?.sessionId
      if (!loaded.error && !loaded.transportError && loaded.result !== undefined
        && (reportedId === undefined || reportedId === providerSessionId) && !queue.closed && this.queue === queue) {
        this.sessionId = providerSessionId
        if (revision === this.configRevision) this.updateConfigOptions(loaded.result?.configOptions)
      }
      if (loaded.error?.code === AUTH_REQUIRED) return this.sessionError(loaded.error)
    }
    finally {
      this.replaying = false
    }
  }

  private sessionError(error: NonNullable<Frame['error']>): string {
    const message = readableAcpError(error)
    const hint = error.code === AUTH_REQUIRED ? this.behavior.loginHint : undefined
    return hint ? `${message.replace(/[.\s]+$/u, '')}. ${hint}` : message
  }

  private modelOption(): AcpSelectOption | undefined {
    return this.configOptions.find(option => option.id === 'model' || option.category === 'model')
  }

  async readConfigTemplate(): Promise<unknown> {
    const timeout = Promise.withResolvers<undefined>()
    const timer = setTimeout(() => timeout.resolve(undefined), 3500)
    try {
      const request = this.ensureProcess().then(() => this.request('_kiro/config/template', {}))
      return (await Promise.race([request, timeout.promise]))?.result
    }
    finally {
      clearTimeout(timer)
      await this.stop()
    }
  }

  private async applyModelSelection(input: StartTurnInput, queue: EventQueue, config: NonNullable<AcpSessionBehavior['modelConfiguration']>): Promise<void> {
    const selection: ModelTurnSelection = input.modelSelection ?? { model: this.config.model ?? 'default', effort: this.config.reasoningEffort }
    const agent = config.agentOption && this.configOptions.find(option => option.id === config.agentOption)
    const switchAgent = Boolean(agent && selection.agent && selection.agent !== agent.currentValue
      && acpOptionOffers(agent, selection.agent))
    if (agent && selection.agent && switchAgent) {
      const result = await this.setConfigOption(agent.id, selection.agent)
      if (queue.closed || this.queue !== queue) return
      if (result.error) throw new Error(readableAcpError(result.error))
      // The agent choice can set its own model. Reapply the thread's model,
      // even if it was already selected before the switch.
      this.selectedModel = undefined
    }
    const option = this.modelOption()
    const currentModel = this.selectedModel ?? option?.currentValue
    const useDefault = selection.model === 'default'
    if (useDefault && currentModel === undefined && !switchAgent) return
    const model = useDefault ? await (this.defaultModel ??= config.defaultModel(this.config)) : selection.model
    if (queue.closed || this.queue !== queue) return
    if (switchAgent || model !== currentModel) {
      const result = await this.setConfigOption(option?.id ?? 'model', model)
      if (queue.closed || this.queue !== queue) return
      if (result.error) throw new Error(readableAcpError(result.error))
      this.selectedModel = model
    }
    if (useDefault || selection.effort === undefined) return

    // Kiro publishes the selected model and its effort choices after acknowledging
    // the write. A previous model's choices do not apply to the new model.
    const deadline = Date.now() + 2000
    while (!queue.closed && this.queue === queue) {
      const option = this.configOptions.find(option => option.id === config.effortOption)
      if (this.modelOption()?.currentValue === model && option) {
        if (acpOptionOffers(option, selection.effort) && option.currentValue !== selection.effort)
          await this.setConfigOption(config.effortOption, selection.effort)
        return
      }
      if (Date.now() >= deadline) return
      await Bun.sleep(25)
    }
  }

  private async runCompaction(providerSessionId: string, method: string, queue: EventQueue): Promise<void> {
    await this.ensureProcess()
    if (queue.closed || this.queue !== queue) return
    if (!this.compactionSupported) {
      queue.finish({ type: 'error', message: 'The agent does not advertise native compaction.' })
      return
    }
    const refusal = providerSessionId && !this.sessionId ? await this.loadSession(providerSessionId, queue) : undefined
    if (queue.closed || this.queue !== queue) return
    if (refusal) {
      queue.finish({ type: 'error', message: refusal })
      return
    }
    if (!this.sessionId || this.sessionId !== providerSessionId) {
      queue.finish({ type: 'resume-unavailable' })
      return
    }

    const compacted = await this.request(method, { sessionId: providerSessionId })
    if (queue.closed || this.queue !== queue) return
    if (compacted.error || compacted.result?.success !== true) {
      queue.finish({ type: 'error', message: compacted.error ? readableAcpError(compacted.error) : 'The agent could not compact the conversation.' })
      return
    }
    queue.finish({ type: 'turn-complete', tokensIn: 0, tokensOut: 0, costMicros: 0, contextCompacted: true })
  }

  private async forkConversation(input: ForkInput, fork: NonNullable<AcpSessionBehavior['fork']>): Promise<ForkResult | null> {
    if (!input.providerTurnId) return null
    await this.ensureProcess()
    if (!this.forkSupported) return null

    const result = await this.request('session/fork', {
      sessionId: input.providerSessionId,
      cwd: this.config.workspacePath,
      mcpServers: this.mcpServers(),
      _meta: fork.metadata(input.providerTurnId),
    })
    if (result.error?.code === -32601) return null
    if (result.error) throw new Error(readableAcpError(result.error))
    const providerSessionId = result.result?.sessionId
    if (typeof providerSessionId !== 'string' || !providerSessionId || providerSessionId === input.providerSessionId)
      throw new Error('The agent did not create a separate conversation for this fork.')
    return { providerSessionId }
  }

  private async run(input: StartTurnInput, queue: EventQueue): Promise<void> {
    await this.ensureProcess()
    if (queue.closed || this.queue !== queue) return
    if (input.requireInlineImages && (!this.imagesSupported || !input.acpImages?.length)) {
      queue.finish({ type: 'error', message: 'This Kiro connection does not accept inline images.' })
      return
    }

    // Resume the provider's own session when we have one, so a restarted server
    // continues the conversation instead of starting a stranger.
    if (input.providerSessionId && !this.sessionId) {
      const refusal = await this.loadSession(input.providerSessionId, queue)
      if (queue.closed || this.queue !== queue) return
      if (refusal) {
        queue.finish({ type: 'error', message: refusal })
        return
      }
      // The host decides what replaces it. Opening an empty conversation here
      // would drop everything said so far without telling anyone.
      if (!this.sessionId) {
        queue.finish({ type: 'resume-unavailable' })
        return
      }
    }
    if ((input.requireResume && input.providerSessionId && this.sessionId !== input.providerSessionId)
      || (input.restartContinuation && !input.providerSessionId)) {
      queue.finish({ type: 'resume-unavailable' })
      return
    }

    const resumed = this.sessionId !== null
    if (!this.sessionId) {
      const revision = this.configRevision
      const created = await this.request('session/new', {
        cwd: this.config.workspacePath,
        mcpServers: this.mcpServers(),
      })
      if (queue.closed || this.queue !== queue) return
      if (created.error) {
        queue.finish({ type: 'error', message: this.sessionError(created.error) })
        return
      }
      this.sessionId = created.result?.sessionId ?? null
      if (!this.sessionId) {
        queue.finish({ type: 'error', message: 'the agent created a session with no id' })
        return
      }
      if (revision === this.configRevision) this.updateConfigOptions(created.result?.configOptions)
    }
    if (!resumed || input.reportResumedSession || input.restartContinuation)
      queue.push({ type: 'session-bound', providerSessionId: this.sessionId })

    if (!this.sessionConfigured) {
      for (const option of this.behavior.configure?.(this.config) ?? []) {
        const result = await this.setConfigOption(option.configId, option.value)
        if (queue.closed || this.queue !== queue) return
        if (result.error) {
          queue.finish({ type: 'error', message: readableAcpError(result.error) })
          return
        }
      }
      this.sessionConfigured = true
    }
    const modelConfiguration = this.behavior.modelConfiguration
    if (modelConfiguration) {
      this.configuringModel = true
      try {
        await this.applyModelSelection(input, queue, modelConfiguration)
      }
      finally {
        if (this.queue === queue) this.configuringModel = false
      }
      if (queue.closed || this.queue !== queue) return
    }
    let text = input.text
    const images: Array<{ type: 'image', data: string, mimeType: string }> = []
    if (input.acpImages?.length) {
      if (this.imagesSupported) {
        for (const { path, mimeType } of input.acpImages) {
          const bytes = await readFile(path).catch(() => {
            throw new Error('An image attachment is unavailable. Attach it again and resend.')
          })
          if (queue.closed || this.queue !== queue) return
          images.push({ type: 'image', data: bytes.toString('base64'), mimeType })
        }
      }
      else {
        const paths = input.acpImages.map(({ path }) => '- ' + JSON.stringify(path)).join('\n')
        text = [text, 'Attached files (host paths):\n' + paths].filter(Boolean).join('\n\n')
      }
    }
    const prompt: AcpPrompt = {
      queue,
      started: false,
      cancellation: {
        started: Promise.withResolvers<boolean>(),
        settled: Promise.withResolvers<boolean>(),
      },
      ...(this.steeringSupported ? { steering: { settled: Promise.withResolvers<SteeringOutcome>() } } : {}),
    }
    this.activePrompt = prompt
    this.unreadCalls.clear()
    const done = await this.request('session/prompt', {
      sessionId: this.sessionId,
      prompt: [...(text || !images.length ? [{ type: 'text', text }] : []), ...images],
    }, {
      onReply: (reply) => {
        if (this.activePrompt === prompt) this.activePrompt = undefined
        prompt.cancellation.started.resolve(false)
        prompt.cancellation.settled.resolve(true)
        const naturalEnd = !reply.error && !reply.transportError && reply.result?.stopReason === 'end_turn'
        prompt.steering?.settled.resolve(naturalEnd ? 'rejected' : 'uncertain')
      },
    })
    // A call the agent announced and never described still belongs in the transcript.
    if (this.queue === queue) {
      for (const call of this.unreadCalls.values()) translateUpdate(call).forEach(event => queue.push(event))
      this.unreadCalls.clear()
    }
    const trailing = prompt.steering?.filter?.finish()
    if (trailing) queue.push({ type: 'assistant-delta', text: trailing })
    this.cancelInputs()
    if (done.error) {
      queue.finish({ type: 'error', message: readableAcpError(done.error) })
      // The next turn starts a process that loads the same conversation.
      if (this.queue === queue && this.behavior.needsNewProcess?.(done.error)) await this.closeProcess()
      return
    }
    const terminal = terminalOf(done.result)
    if (terminal.type === 'turn-complete' && done.result?.stopReason === 'end_turn' && prompt.providerTurnId)
      terminal.providerTurnId = prompt.providerTurnId
    queue.finish(terminal)
  }

  async interrupt(): Promise<void> {
    if (this.interrupting) {
      // A newer turn can already be waiting to send after the old cancellation.
      this.stopGeneration++
      return this.interrupting
    }
    this.interrupting = this.interruptPrompt().finally(() => { this.interrupting = undefined })
    await this.interrupting
  }

  /**
   * Stop the running prompt, and close the process if it does not answer.
   * The next message starts a process that opens the saved conversation.
   */
  private async interruptPrompt(): Promise<void> {
    if (!this.queue || this.queue.closed) return
    const prompt = this.activePrompt
    // Startup, configuration, and compaction have no prompt to cancel.
    if (!prompt) return this.closeProcess()

    const { cancellation } = prompt
    const waitsForStart = this.behavior.steering?.cancelAfterPromptStarts
    if (waitsForStart && !prompt.started) {
      await settledWithin(cancellation.started.promise, KIRO_BOUNDARY_TIMEOUT)
      if (this.activePrompt !== prompt || prompt.queue.closed) return
      if (!prompt.started) return this.closeProcess()
    }
    // A notification, not a request: the answer is the running prompt resolving
    // with `stopReason: 'cancelled'`. An agent waiting for an approval cannot
    // give it until that request is answered too.
    this.notify('session/cancel', { sessionId: this.sessionId })
    this.cancelPermissions()
    this.cancelInputs()
    const settled = await settledWithin(cancellation.settled.promise, waitsForStart ? KIRO_BOUNDARY_TIMEOUT : STOP_TIMEOUT)
    if (!settled && this.activePrompt === prompt) await this.closeProcess()
  }

  async respondApproval(requestId: string, allow: boolean, _reason?: string, choice?: ApprovalSelection): Promise<void> {
    const permission = this.permissions.get(requestId)
    if (!permission) return
    this.permissions.delete(requestId)
    const selected = offeredToolApproval(permission.choices, choice ?? { decision: allow ? 'allowed' : 'denied', scope: 'once' })
    this.respond(permission.rpcId, {
      outcome: selected && selected.decision !== 'cancelled'
        ? { outcome: 'selected', optionId: selected.id.slice('acp:'.length) }
        : { outcome: 'cancelled' },
    })
  }

  async respondInput(requestId: string, answers: InputAnswer[] | null): Promise<void> {
    const request = this.inputs.get(requestId)
    if (!request) throw new Error('The agent is no longer waiting for this answer.')
    this.inputs.delete(requestId)
    this.respond(request.rpcId, answers === null
      ? { action: 'decline' }
      : { action: 'accept', content: request.form.content(answers) })
  }

  private cancelPermissions(): void {
    for (const permission of this.permissions.values())
      this.respond(permission.rpcId, { outcome: { outcome: 'cancelled' } })
    this.permissions.clear()
  }

  private cancelInputs(): void {
    for (const request of this.inputs.values()) this.respond(request.rpcId, { action: 'cancel' })
    this.inputs.clear()
  }

  async stop(): Promise<void> {
    this.stopGeneration++
    await this.closeProcess()
  }

  private async closeProcess(): Promise<void> {
    // Unblock the agent on anything it is still waiting for, so it can exit
    // rather than sit on a pipe we are about to close.
    this.cancelPermissions()
    this.cancelInputs()
    this.queue?.finish()
    const child = this.child
    this.child = null
    this.sessionId = null
    this.sessionConfigured = false
    this.compactionSupported = false
    this.compacting = false
    this.configuringModel = false
    this.forkSupported = false
    this.steeringSupported = false
    this.imagesSupported = false
    this.activePrompt?.steering?.settled.resolve('uncertain')
    this.activePrompt = undefined
    for (const resolve of this.pending.values()) resolve({ error: { message: 'The agent stopped.' }, transportError: true })
    this.pending.clear()
    if (child) await endProcess(child)
  }
}

function acpOptionOffers(option: AcpSelectOption, value: string): boolean {
  return Array.isArray(option.options) && option.options.some(choice =>
    choice?.value === value || (Array.isArray(choice?.options) && choice.options.some(item => item?.value === value)))
}

export function probeKiroConfigTemplate(binary: string, args: string[], config: DriverConfig): Promise<unknown> {
  return new AcpInstance(binary, args, { ...config, workspacePath: process.cwd() }, { environment: kiroEnvironment }).readConfigTemplate()
}

/**
 * An ACP driver for one provider.
 *
 * The protocol is the shared part; what varies per provider is the binary, how
 * to reach its ACP mode, and how its CLI reports auth. Grok, when its CLI is
 * installable, should be one more call to this.
 */
export function createAcpDriver(options: {
  kind: DriverKind
  binary: string
  /** argv that puts the binary in ACP mode, given the session's config. */
  acpArgs: (config: DriverConfig) => string[]
  sessionBehavior?: AcpSessionBehavior
  /**
   * How the CLI reports auth, for providers where login is a precondition.
   * Omitted entirely for one where it is not (opencode runs on free-tier
   * models with zero credentials — verified live) — a probe must not claim a
   * login is required when a turn would succeed without one.
   */
  auth?: {
    /** argv whose output reveals auth state, tested against `loggedOutPattern`. */
    probeArgs: string[]
    loggedOutPattern: RegExp
    loginHint: string
  }
}): Driver {
  return {
    kind: options.kind,

    async probe(config: DriverConfig): Promise<ProbeResult> {
      const result = await probeBinary(config.binaryPath ?? options.binary, config.home)
      if (result.status !== 'ready' || !options.auth) return result

      // Installed is not the same as usable. The status subcommand exits 0
      // either way (verified live), so the *text* is the signal.
      const auth = await runQuiet(config.binaryPath ?? options.binary, options.auth.probeArgs, config.home)
      if (!auth.ok || options.auth.loggedOutPattern.test(auth.output))
        return { ...result, status: 'unauthenticated', message: options.auth.loginHint }
      return result
    },

    async create(config: DriverConfig): Promise<ProviderInstance> {
      return new AcpInstance(config.binaryPath ?? options.binary, options.acpArgs(config), config, options.sessionBehavior ?? {})
    },
  }
}

export const CursorDriver: Driver = createAcpDriver({
  kind: 'cursor',
  binary: 'cursor-agent',
  // `acp` is not in `--help`, but it is real: it answers the initialize
  // handshake (recorded in the module doc). `--model` is accepted alongside it.
  acpArgs: config => config.model ? ['acp', '--model', config.model] : ['acp'],
  auth: {
    probeArgs: ['status'],
    loggedOutPattern: /not logged in/i,
    loginHint: 'run `cursor-agent login`',
  },
})

export const OpenCodeDriver: Driver = createAcpDriver({
  kind: 'opencode',
  binary: 'opencode',
  // `opencode acp` is documented and takes no model flag — the agent applies
  // its own configured default, offered back as a `configOptions` entry on
  // `session/new`. No auth check either: a turn completes on the free tier
  // with `opencode auth list` reporting 0 credentials (verified live), so
  // credentials are optional and the probe must not claim otherwise.
  acpArgs: () => ['acp'],
})

export const GrokDriver: Driver = createAcpDriver({
  kind: 'grok',
  binary: 'grok',
  // The official Grok Build CLI: ACP lives under `agent stdio` (the shape
  // Zed's registry launches), with `-m` between them for the model.
  acpArgs: config => config.model ? ['agent', '-m', config.model, 'stdio'] : ['agent', 'stdio'],
  auth: {
    // There is no `auth status` subcommand; `models` exits 0 either way and
    // prints "You are not authenticated." when logged out (recorded live).
    probeArgs: ['models'],
    loggedOutPattern: /not authenticated/i,
    loginHint: 'run `grok login`',
  },
})
