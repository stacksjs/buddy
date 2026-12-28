/**
 * The Codex driver: `codex app-server`, JSON-RPC v2 over stdio.
 *
 * Written against the protocol the CLI generates for itself
 * (`codex app-server generate-json-schema`), not against guesswork — that
 * schema is the same artifact the Codex team ships their own clients from, so
 * a shape change here is a schema change there rather than a silent drift.
 *
 * The app-server is chosen over `codex exec --json` because it is the only
 * surface that carries approvals: `exec` decides tool permission from its
 * sandbox flags and never asks. Harness's whole approval model depends on the
 * agent being able to ask.
 *
 * One process per provider instance, spawned lazily on the first turn. A thread
 * is Codex's session; its id is what we bind as `providerSessionId` and resume
 * from, which is how a harness session survives a server restart.
 */

import type { McpSignIn } from './mcp-sign-in'
import { authorizationPage, loopbackHosts, McpSignInError, oauthCallbackUrl, within } from './mcp-sign-in'
import type { ConversationRewindInput, ConversationRewindResult, Driver, DriverConfig, DriverProbeOptions, ForkInput, ForkResult, ProbeResult, ProviderCommand, ProviderEvent, ProviderInstance, ProviderModel, ProviderUsage, StartTurnInput } from './types'
import type { ApprovalSelection, InputAnswer, PermissionMode, ProviderContextUsage, SteeringOutcome, UsageLimitStop } from '@harness/contract'
import { mcpAppExtension, mcpAppMimeType, readMcpAppPage, readMcpAppResult, readMcpAppTool } from '@harness/contract'
import { codexApproval } from './codex-approval'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { spawn } from 'node:child_process'
import { codexAccountArgs, codexEnvironment } from './account-environment'
import { generateCodexCommitMessage, generateCodexPullRequestText, generateCodexReviewGuide } from './commit-message'
import { CodexHomeLayoutError, prepareCodexHome } from './codex-home-layout'
import { parseCodexModelPage } from './codex-models'
import { codexUsageLimitReset, parseCodexUsage, routesToNativeCodex } from './codex-usage'
import { managedChatGptArgs, openManagedChatGptBroker } from './chatgpt/token-broker'
import { probeBinary } from './cli-driver'
import { EventQueue } from './event-queue'
import { HandoffHistoryAccess } from './handoff-history-access'
import type { HandoffHistoryMcp } from './handoff-history-mcp'
import { handoffHistoryMcpName, serveHandoffHistory } from './handoff-history-mcp'
import { handoffHistoryTool } from './handoff-history-tool'
import { toolInputQuestions } from './input-questions'
import { prepareMcpConsent } from './mcp-consent'
import type { McpConsentResponse } from './mcp-consent'
import { PREVIEW_THREAD_ENV } from './preview-owner'
import { endProcess, settledWithin, STOP_TIMEOUT } from './process-exit'
import { providerCommands } from './provider-commands'

/** JSON-RPC frames, only as much of them as this driver reads. */
interface Frame {
  id?: number | string
  method?: string
  params?: any
  result?: any
  error?: { code?: number, message?: string }
  transportError?: boolean
}

interface CodexAnswerItem {
  phase?: 'commentary' | 'partial_answer' | 'final_answer'
  text?: string
}

interface CodexHistoryTurn {
  id: string
  status?: string
  items?: Array<{ type?: string, text?: string, content?: Array<{ type?: string, text?: string }> }>
}

function historyTurns(value: unknown): value is CodexHistoryTurn[] {
  return Array.isArray(value) && value.every(turn => typeof turn?.id === 'string' && turn.id.length > 0)
}

function matchesResponse(turn: CodexHistoryTurn, input: ForkInput): boolean {
  if (turn.status !== 'completed' || !Array.isArray(turn.items)) return false
  const prompt = turn.items.filter(item => item.type === 'userMessage')
    .flatMap(item => item.content ?? []).filter(item => item.type === 'text').map(item => item.text).join('')
  const response = turn.items.filter(item => item.type === 'agentMessage').map(item => item.text).join('')
  return prompt.trim() === input.prompt.trim() && response.trim() === input.response.trim()
}

/**
 * Split a byte stream into JSON-RPC lines.
 *
 * Exported because line framing is the part most likely to be subtly wrong —
 * a large tool output arrives in several chunks and a split mid-line silently
 * drops a frame. Tested directly rather than only through a live process.
 */
export function createLineReader(onLine: (line: string) => void): (chunk: string) => void {
  let buffer = ''
  return (chunk: string) => {
    buffer += chunk
    let index = buffer.indexOf('\n')
    while (index >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line) onLine(line)
      index = buffer.indexOf('\n')
    }
  }
}

/** The approval methods Codex sends as server→client requests. */
const APPROVAL_METHODS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'applyPatchApproval',
  'execCommandApproval',
])

/** A short label for what is being approved, from whichever field carries it. */
export function approvalLabel(method: string, params: any): string {
  if (typeof params?.command === 'string') return params.command
  if (Array.isArray(params?.command)) return params.command.join(' ')
  if (params?.changes && typeof params.changes === 'object')
    return `edit ${Object.keys(params.changes).join(', ')}`
  return method.split('/').filter(p => p !== 'item' && p !== 'requestApproval').join('/')
}

/**
 * Translate one server notification into provider events.
 *
 * Pure, and exported, so every branch is testable from a recorded frame without
 * a live CLI or a live account — which matters here, because the paths hardest
 * to reach live (usage limits, approvals, mid-turn errors) are exactly the ones
 * that must not be wrong.
 */
export function translateNotification(frame: Frame): ProviderEvent[] {
  const { method, params } = frame
  switch (method) {
    case 'item/agentMessage/delta':
      return typeof params?.delta === 'string' && params.delta.length > 0
        ? [{ type: 'assistant-delta', text: params.delta }]
        : []

    case 'item/started': {
      const item = params?.item
      const call = toolCallOf(item)
      return call ? [{ type: 'tool-call-begin', callId: item.id, toolName: call.name, args: call.args }] : []
    }

    case 'item/completed': {
      const item = params?.item
      // `agentMessage` completing is the full text of a message we already
      // streamed as deltas. Re-emitting it here would double every reply.
      const call = toolCallOf(item)
      if (!call) return []
      return [{ type: 'tool-call-end', callId: item.id, ok: isOk(item) }]
    }

    default:
      // Everything else — thread lifecycle, MCP startup, rate limits, model
      // reroutes, warnings — is Codex-internal. Silence is the correct
      // translation; leaking it upward would put noise in the transcript.
      return []
  }
}

function toolCallOf(item: any): { name: string, args: unknown } | null {
  switch (item?.type) {
    case 'commandExecution':
      return { name: 'shell', args: { command: item.command, cwd: item.cwd } }
    case 'fileChange':
      return { name: 'edit', args: { changes: item.changes } }
    case 'mcpToolCall':
      return { name: `${item.server}/${item.tool}`, args: item.arguments }
    case 'dynamicToolCall':
      return { name: item.tool, args: item.arguments }
    case 'webSearch':
      return { name: 'web_search', args: { query: item.query } }
    default:
      return null
  }
}

function isOk(item: any): boolean {
  if (item?.type === 'commandExecution') return item.exitCode === 0
  if (item?.type === 'dynamicToolCall') return item.success !== false
  if (item?.type === 'mcpToolCall') return !item.error
  return item?.status !== 'failed'
}

/**
 * Unwrap the upstream error Codex nests inside its own.
 *
 * When the model provider rejects a request, Codex puts the provider's entire
 * JSON body into `error.message` as a string. Surfaced raw, the user reads
 * `{"type":"error","status":400,...}` instead of "upgrade Codex" — the one
 * sentence that tells them what to do.
 */
export function readableError(message: unknown): string {
  const text = typeof message === 'string' ? message : String(message ?? 'codex reported an error')
  const trimmed = text.trim()
  if (!trimmed.startsWith('{')) return text
  try {
    const parsed = JSON.parse(trimmed)
    const inner = parsed?.error?.message ?? parsed?.message
    return typeof inner === 'string' && inner.length > 0 ? inner : text
  }
  catch {
    // Not JSON after all — a message that merely begins with a brace.
    return text
  }
}

const codexHandoffHistoryTool = `${handoffHistoryMcpName}/${handoffHistoryTool.name}`

function codexHandoffHistoryConfig(mcp: HandoffHistoryMcp | undefined): Record<string, unknown> | undefined {
  // Override only the reserved server entry, preserving the user's MCP settings.
  return mcp && { [`mcp_servers.${handoffHistoryMcpName}`]: {
    url: mcp.url, http_headers: { Authorization: mcp.authorization }, tool_timeout_sec: 300,
  } }
}

// Wire policies match the MIT-licensed T3 Code Codex adapter at 431da7f4.
// The granular full-access policy keeps MCP elicitation available.
function codexPermissionPolicy(mode: PermissionMode) {
  switch (mode) {
    case 'approval-required':
      return { approvalPolicy: 'untrusted', approvalsReviewer: 'user', sandbox: 'read-only', sandboxPolicy: { type: 'readOnly' } }
    case 'auto-accept-edits':
      return { approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: 'workspace-write', sandboxPolicy: { type: 'workspaceWrite' } }
    case 'auto':
      return { approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandbox: 'workspace-write', sandboxPolicy: { type: 'workspaceWrite' } }
    case 'full-access':
      return {
        approvalPolicy: { granular: { mcp_elicitations: true, request_permissions: false, rules: false, sandbox_approval: false, skill_approval: false } },
        approvalsReviewer: 'user',
        sandbox: 'danger-full-access',
        sandboxPolicy: { type: 'dangerFullAccess' },
      }
  }
}

function codexThreadPermissions(config: DriverConfig): Record<string, unknown> {
  if (config.permissionMode) {
    const { approvalPolicy, approvalsReviewer, sandbox } = codexPermissionPolicy(config.permissionMode)
    return { approvalPolicy, approvalsReviewer, sandbox }
  }
  // Legacy sessions use supervised read-only execution unless the operator
  // enabled approval bypass within the workspace sandbox.
  return { approvalPolicy: config.autoApprove ? 'never' : 'untrusted', sandbox: config.autoApprove ? 'workspace-write' : 'read-only' }
}

function scopedThreadConfig(config: DriverConfig, extra?: Record<string, unknown>): Record<string, unknown> {
  // Scope ownership to commands run by the thread, through Codex's shell policy.
  const overrides = { ...extra }
  if (config.previewOwner) overrides[`shell_environment_policy.set.${PREVIEW_THREAD_ENV}`] = config.previewOwner
  // The thread's own layer sits above the user's config.toml, so a name here hides the skill either way.
  if (config.hiddenSkills?.length) overrides.skills = { config: config.hiddenSkills.map(name => ({ name, enabled: false })) }
  return Object.keys(overrides).length ? { config: overrides } : {}
}

/**
 * Parameters for `thread/start`.
 *
 * Extracted and exported because these are wire enums, spelled exactly as
 * Codex's schema spells them — `on-request`, not `onRequest`. A typo here is
 * rejected with "unknown variant" only once a real thread is started, which is
 * far too late to find out; a test pins the strings instead.
 */
export function threadStartParams(config: DriverConfig, extra?: Record<string, unknown>): Record<string, unknown> {
  return {
    cwd: config.workspacePath,
    ...codexThreadPermissions(config),
    ...(config.model ? { model: config.model } : {}),
    ...scopedThreadConfig(config, extra),
  }
}

export interface CodexUsage { tokensIn: number, tokensOut: number, cacheRead: number, cacheWrite: number }

function usageCounters(raw: any): CodexUsage {
  const read = (value: unknown) => Math.max(0, Number(value ?? 0)) || 0
  return { tokensIn: read(raw?.inputTokens), tokensOut: read(raw?.outputTokens), cacheRead: read(raw?.cachedInputTokens), cacheWrite: read(raw?.cacheWriteInputTokens) }
}

function usageBetween(from: CodexUsage, to: CodexUsage): CodexUsage {
  const change = (key: keyof CodexUsage) => Math.max(0, to[key] - from[key])
  return { tokensIn: change('tokensIn'), tokensOut: change('tokensOut'), cacheRead: change('cacheRead'), cacheWrite: change('cacheWrite') }
}

/**
 * What one turn used. Codex reports the thread's running `total` and its `last`
 * model request; a turn that runs tools makes many requests, so neither is the
 * turn. The total just before the turn's first request is where it started.
 */
export function usageOf(tokenUsage: any, startedAt?: CodexUsage): { used: CodexUsage, startedAt?: CodexUsage } {
  const last = usageCounters(tokenUsage?.last)
  if (typeof tokenUsage?.total?.inputTokens !== 'number') return { used: last, startedAt }
  const total = usageCounters(tokenUsage.total)
  startedAt ??= usageBetween(last, total)
  return { used: usageBetween(startedAt, total), startedAt }
}

/** Whether Codex refused a turn for the account's allowance, or for too many requests at once. */
export function codexRefusal(info: unknown): 'limit' | 'busy' | undefined {
  if (info === 'usageLimitExceeded' || info === 'rateLimitExceeded') return 'limit'
  if (!info || typeof info !== 'object') return undefined
  return Object.values(info).some(detail => detail?.httpStatusCode === 429) ? 'busy' : undefined
}

class CodexInstance implements ProviderInstance {
  readonly acceptsHistoricalContext = true
  private child: ChildProcessWithoutNullStreams | null = null
  private broker: Awaited<ReturnType<typeof openManagedChatGptBroker>> | undefined
  private generation = 0
  private nextId = 0
  private readonly pending = new Map<number | string, (frame: Frame) => void>()
  /** Approval id → the JSON-RPC request id Codex is blocking on. */
  private readonly approvals = new Map<string, { id: number | string, approval: ReturnType<typeof codexApproval> }>()
  /** Servers that need a sign-in, as Codex last reported them. */
  private readonly mcpSignIns = new Set<string>()
  private mcpLogin?: { server: string, done: PromiseWithResolvers<boolean> }
  private readonly appReads = new Set<Promise<void>>()
  private readonly mcpConsents = new Map<string, { id: number | string, consent: NonNullable<ReturnType<typeof prepareMcpConsent>> }>()
  private readonly inputs = new Map<string, number | string>()
  private readonly history: HandoffHistoryAccess
  private historyMcp?: HandoffHistoryMcp
  private threadId: string | null = null
  private turnId: string | null = null
  private readonly answerItems = new Map<string, Map<string, CodexAnswerItem>>()
  private compaction: { confirmed: boolean } | undefined
  private contextUsage: (ProviderContextUsage & { turnId: string }) | undefined
  private queue: EventQueue | null = null
  private usage: ReturnType<typeof usageOf> & { turnId?: string } = { used: usageCounters(undefined) }
  /**
   * Codex sends an `error` notification *and then* a failed `turn/completed`.
   * Holding the error until completion is what keeps the turn to exactly one
   * terminal event — emitting on arrival would produce two.
   */
  private turnError: string | null = null
  private turnRefusal: ReturnType<typeof codexRefusal>
  private handoffDeferred = false

  private get legacyAutoApprove(): boolean {
    return this.config.permissionMode === undefined && this.config.autoApprove === true
  }

  constructor(private readonly config: DriverConfig) {
    this.history = new HandoffHistoryAccess(this.legacyAutoApprove)
  }

  private async ensureProcess(): Promise<ChildProcessWithoutNullStreams> {
    if (this.child) return this.child

    const generation = this.generation
    const plan = this.config.chatGptPlan
    const args = [...codexAccountArgs(this.config), 'app-server']
    if (plan) {
      if (!this.config.home) throw new Error('The managed ChatGPT account has no private Codex directory.')
      const broker = await openManagedChatGptBroker(plan.accessToken)
      if (generation !== this.generation) {
        await broker.close()
        throw new Error('Codex app-server stopped.')
      }
      this.broker = broker
      args.unshift(...managedChatGptArgs(broker.program, broker.args))
    }
    let child: ChildProcessWithoutNullStreams
    try {
      child = spawn(this.config.binaryPath ?? 'codex', args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        cwd: this.config.workspacePath,
        env: codexEnvironment(this.config),
      })
    }
    catch {
      await this.closeBroker()
      throw new Error('Could not start codex app-server.')
    }
    this.child = child

    const read = createLineReader((line) => {
      if (this.child === child) this.onLine(line)
    })
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => read(chunk))
    // stderr is Codex's own tracing. It is not part of the protocol and
    // routinely carries warnings on a healthy run, so it must not fail a turn.
    child.stderr.resume()

    const onFailure = (message: string): void => {
      if (this.child !== child) return
      this.child = null
      this.threadId = null
      this.turnId = null
      this.answerItems.clear()
      this.compaction = undefined
      this.closeHandoffHistory()
      this.inputs.clear()
      this.approvals.clear()
      this.finishRequests(message)
      this.queue?.finish({ type: 'error', message })
      void endProcess(child)
      void this.closeBroker().catch(() => {})
    }
    child.on('exit', code => onFailure(`codex app-server exited (${code})`))
    child.on('error', () => onFailure('Could not start codex app-server.'))
    child.stdin.on('error', () => onFailure('Codex app-server closed its input.'))

    const initialized = await this.request('initialize', {
      clientInfo: { name: 'harness', title: 'Harness', version: '0.1.0' },
      capabilities: { experimentalApi: true, extensions: { [mcpAppExtension]: { mimeTypes: [mcpAppMimeType] } } },
    })
    if (initialized.error) {
      await this.stop()
      throw new Error(plan ? 'Could not initialize Codex for the ChatGPT plan.' : initialized.error.message ?? 'Could not initialize codex app-server.')
    }
    this.notify('initialized', {})
    return child
  }

  private finishRequests(message: string): void {
    for (const resolve of this.pending.values()) resolve({ error: { message }, transportError: true })
    this.pending.clear()
  }

  private async closeBroker(): Promise<void> {
    const broker = this.broker
    this.broker = undefined
    await broker?.close()
  }

  private providerError(message: unknown): string {
    if (this.config.chatGptPlan)
      return 'The ChatGPT plan turn failed. Check the connection and selected model, then try again.'
    return readableError(message)
  }

  private async probeResponse<T>(read: Promise<T>, timeout: number): Promise<T | undefined> {
    let deadline: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        read,
        new Promise<undefined>(resolve => { deadline = setTimeout(() => resolve(undefined), timeout) }),
      ])
    }
    finally {
      clearTimeout(deadline)
    }
  }

  private async readSkills(): Promise<ProviderCommand[]> {
    const { result } = await this.request('skills/list', { cwds: [this.config.workspacePath] })
    const entries = Array.isArray(result?.data) ? result.data : []
    return providerCommands('$', entries.flatMap((entry: any) => Array.isArray(entry?.skills) ? entry.skills : [])
      .filter((skill: any) => skill?.enabled !== false)
      .map((skill: any) => ({ name: skill?.name, description: skill?.interface?.shortDescription ?? skill?.shortDescription ?? skill?.description })))
  }

  private async readModels(): Promise<ProviderModel[]> {
    // Match the upstream app-server pagination. A repeated cursor cannot make
    // forward progress, so abort that read without changing account status.
    const models = new Map<string, ProviderModel>()
    const cursors = new Set<string>()
    let cursor: string | undefined
    do {
      if (cursor && cursors.has(cursor)) throw new Error('Codex repeated a model list cursor.')
      if (cursor) cursors.add(cursor)
      const response = await this.request('model/list', cursor ? { cursor } : {})
      if (response.error) throw new Error('Codex did not return a model catalog.')
      const page = parseCodexModelPage(response.result)
      for (const model of page.models) models.set(model.id, model)
      cursor = page.cursor
    } while (cursor)
    return [...models.values()]
  }

  private async readUsage(account: unknown, requiresOpenaiAuth: boolean): Promise<ProviderUsage> {
    if (!requiresOpenaiAuth || !account || typeof account !== 'object' || !('type' in account) || account.type !== 'chatgpt')
      return { status: 'unavailable' }
    try {
      const routing = await this.request('config/read', { includeLayers: false }, 1500)
      if (routing.error || routing.transportError) return { status: 'failed' }
      if (!routesToNativeCodex(routing.result?.config, codexEnvironment(this.config).OPENAI_BASE_URL))
        return { status: 'unavailable' }
      const response = await this.request('account/rateLimits/read', null, 2500)
      if (response.error?.code === -32601) return { status: 'unavailable' }
      if (response.error || response.transportError) return { status: 'failed' }
      return parseCodexUsage(response.result)
    }
    catch {
      return { status: 'failed' }
    }
  }

  /** Codex refuses the turn without saying when it will accept the next one, so ask. */
  private async usageLimit(refusal: 'limit' | 'busy'): Promise<UsageLimitStop | undefined> {
    const usage = await this.request('account/rateLimits/read', null, 5000).then(reply => parseCodexUsage(reply.result), () => undefined)
    const stop = usage ? codexUsageLimitReset(usage) : {}
    // Too many requests is only the account's limit when one of its windows is used up.
    return refusal === 'limit' || stop.resetsAt !== undefined ? stop : undefined
  }

  async signInToMcpServer(server: string): Promise<McpSignIn> {
    const login = this.mcpLogin = { server, done: Promise.withResolvers<boolean>() }
    let succeeded: boolean | undefined
    void login.done.promise.then((success) => { succeeded = success })
    try {
      await this.ensureProcess()
      const { result } = await this.request('mcpServer/oauth/login', { name: server, timeoutSecs: 600 }, 30_000)
      const authorizationUrl = authorizationPage(result?.authorizationUrl, 'Codex', server)
      const parameters = new URL(authorizationUrl).searchParams
      const redirectUri = parameters.get('redirect_uri')
      const state = parameters.get('state')
      return {
        authorizationUrl,
        signedIn: async () => succeeded === true,
        complete: async (address) => {
          let delivered = true
          if (succeeded === undefined) {
            if (!redirectUri || !state) throw new McpSignInError('Finish this sign-in in a browser on the host.')
            let callback: URL
            try { callback = oauthCallbackUrl(address, redirectUri, state) }
            catch { throw new McpSignInError('That address is not from this sign-in. Paste the address your browser went to after you approved.') }
            if (!loopbackHosts.has(callback.hostname))
              throw new McpSignInError(`Codex takes this sign-in at ${callback.host}. Finish it in a browser that can reach that address.`)
            // The listener closes once a browser reached it, so a refused request can still have won.
            delivered = await fetch(callback, { redirect: 'manual', signal: AbortSignal.timeout(10_000) }).then(() => true, () => false)
          }
          const success = await within(login.done.promise, delivered ? 30_000 : 2000)
          if (success === undefined) throw new McpSignInError(`Codex did not finish the sign-in to ${server}. Start again.`)
          if (!success) throw new McpSignInError(`${server} did not accept the sign-in. Start again.`)
        },
        close: () => this.stop(),
      }
    }
    catch (error) {
      await this.stop()
      throw error instanceof McpSignInError ? error : new McpSignInError(`Codex could not start the sign-in to ${server}.`)
    }
  }

  async readAccount({ includeModels, includeUsage }: DriverProbeOptions): Promise<ProbeResult> {
    try {
      const request = this.ensureProcess().then(() => this.request('account/read', {}))
      const response = await this.probeResponse(request, 5000)
      if (!response) return { status: 'failed', message: 'Codex did not report account status within 5 seconds.' }

      const accountResponse = response.result
      if (response.error || !accountResponse || typeof accountResponse.requiresOpenaiAuth !== 'boolean')
        return { status: 'failed', message: 'Could not read account status from codex app-server.' }

      // Adapted from apps/server/src/provider/CodexProvider.ts at T3 Code
      // 902d369808c5c30ae9b178c6c6f86587b8f4f336. See T3CODE-LICENSE.md.
      if (!accountResponse.account && accountResponse.requiresOpenaiAuth) {
        const message = this.config.codexSharedHome
          ? 'Sign in to the selected Codex home with buddy harness:provider-auth.'
          : 'Run `codex login` on this machine.'
        return { status: 'unauthenticated', message }
      }
      const [models, commands, usage] = await Promise.all([
        includeModels ? this.probeResponse(this.readModels(), 2500).catch(() => undefined) : undefined,
        includeModels ? this.probeResponse(this.readSkills(), 2500).catch(() => undefined) : undefined,
        includeUsage ? this.readUsage(accountResponse.account, accountResponse.requiresOpenaiAuth) : undefined,
      ])
      return { status: 'ready', ...(models ? { models } : {}), ...(commands?.length ? { commands } : {}), ...(usage ? { usage } : {}) }
    }
    catch {
      return { status: 'failed', message: 'Could not initialize codex app-server while checking account status.' }
    }
    finally {
      await this.stop()
    }
  }

  async readManagedModels(): Promise<ProviderModel[] | undefined> {
    try {
      return await this.probeResponse(this.ensureProcess().then(() => this.readModels()), 5000)
    }
    catch {
      return undefined
    }
    finally {
      await this.stop()
    }
  }

  private onLine(line: string): void {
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

    // A request *from* Codex — approvals arrive this way and block its turn
    // until answered.
    if (frame.id !== undefined && frame.method) {
      this.onServerRequest(frame)
      return
    }

    if (frame.method) this.onNotification(frame)
  }

  private onServerRequest(frame: Frame): void {
    if (frame.method === 'mcpServer/elicitation/request') {
      this.onMcpElicitation(frame)
      return
    }
    if (frame.method === 'item/tool/requestUserInput') {
      const questions = toolInputQuestions(frame.params?.questions, 'codex')
      if (!this.queue || this.queue.closed || !questions
        || (this.threadId && frame.params?.threadId && this.threadId !== frame.params.threadId)
        || (this.turnId && frame.params?.turnId && this.turnId !== frame.params.turnId)) {
        this.send({ id: frame.id, error: { code: -32602, message: 'Cannot display this user input request.' } })
        return
      }
      const requestId = String(frame.id)
      this.inputs.set(requestId, frame.id!)
      this.queue.push({ type: 'input-request', requestId, questions })
      return
    }

    if (!APPROVAL_METHODS.has(frame.method!)) {
      // An unknown server request still has to be answered, or Codex waits
      // forever on a client that simply did not recognise it.
      this.respond(frame.id!, {})
      return
    }

    const method = frame.method!
    const id = frame.id!
    const requestId = String(id)
    const approval = codexApproval(method, frame.params)
    if (!this.queue || this.queue.closed || !approval.choices.length
      || (this.threadId && frame.params?.threadId && this.threadId !== frame.params.threadId)
      || (this.turnId && frame.params?.turnId && this.turnId !== frame.params.turnId)) {
      this.respond(id, approval.cancel)
      return
    }
    if (this.legacyAutoApprove) {
      this.respond(id, approval.automatic)
      return
    }

    this.approvals.set(requestId, { id, approval })
    this.queue.push({
      type: 'approval-request',
      requestId,
      toolName: method === 'item/permissions/requestApproval' ? 'Additional permissions' : approvalLabel(method, frame.params),
      args: frame.params,
      detail: approval.detail,
      choices: approval.choices,
    })
  }

  private onMcpElicitation(frame: Frame): void {
    const params = frame.params
    const id = frame.id!
    const consent = params && prepareMcpConsent(params, 'codex')
    if (!consent || !this.queue || this.queue.closed || !this.threadId || params.threadId !== this.threadId
      || (this.turnId && params.turnId != null && params.turnId !== this.turnId)) {
      this.respond(id, { action: 'cancel' })
      return
    }
    if (this.legacyAutoApprove) {
      this.respond(id, consent.accepted.get('once'))
      return
    }
    const requestId = `mcp:${id}`
    this.mcpConsents.set(requestId, { id, consent })
    this.queue.push({ type: 'approval-request', requestId, toolName: consent.name, args: null, connector: consent.connector })
  }

  private closeHandoffHistory(): void {
    this.history.end()
    this.historyMcp?.close()
    this.historyMcp = undefined
  }

  private rememberAnswerItem(turnId: unknown, item: { type?: unknown, id?: unknown, phase?: unknown, text?: unknown } | null | undefined, complete: boolean): void {
    if (!this.queue || this.queue.closed || typeof turnId !== 'string' || !turnId || (this.turnId && turnId !== this.turnId)
      || item?.type !== 'agentMessage' || typeof item.id !== 'string' || !item.id) return
    let items = this.answerItems.get(turnId)
    if (!items) this.answerItems.set(turnId, items = new Map())
    const previous = items.get(item.id)
    const phase = item.phase === 'commentary' || item.phase === 'partial_answer' || item.phase === 'final_answer'
      ? item.phase : previous?.phase
    const text = complete && typeof item.text === 'string' && item.text.trim() ? item.text : previous?.text
    items.set(item.id, { phase, text })
  }

  private finishedAnswer(turnId: unknown, summary: unknown): string | undefined {
    if (typeof turnId !== 'string') return undefined
    if (Array.isArray(summary)) {
      for (const item of summary) this.rememberAnswerItem(turnId, item, true)
    }
    const items = this.answerItems.get(turnId)
    if (!items) return undefined

    const final = new Set<string>()
    let lastMessage: string | undefined
    for (const { phase, text } of items.values()) {
      if (!text) continue
      lastMessage = text
      if (phase === 'final_answer') final.add(text)
    }
    // Explicit final answers to steers remain answers too. Older Codex
    // versions can omit phase, in which case the last message is the reply.
    return final.size ? Array.from(final).join('\n\n') : lastMessage
  }

  private onNotification(frame: Frame): void {
    // Notifications are per-thread and the process may outlive a thread, so
    // frames from a previous one must not land in this turn.
    if (frame.params?.threadId && this.threadId && frame.params.threadId !== this.threadId) return

    if (frame.method === 'mcpServer/startupStatus/updated') {
      const { name, status, error, failureReason } = frame.params ?? {}
      if (typeof name !== 'string' || !name) return
      // Codex names an expired sign-in, but a missing one only in text that says to run `codex mcp login`.
      if (status === 'failed' && (failureReason === 'reauthenticationRequired' || String(error ?? '').includes('mcp login'))) this.mcpSignIns.add(name)
      else if (status !== 'starting') this.mcpSignIns.delete(name)
      return
    }
    if (frame.method === 'mcpServer/oauthLogin/completed') {
      if (frame.params?.name === this.mcpLogin?.server) this.mcpLogin?.done.resolve(frame.params?.success === true)
      return
    }

    if (this.compaction) {
      if (!this.queue || this.queue.closed || frame.params?.threadId !== this.threadId) return
      if (frame.method === 'turn/started') {
        const id = frame.params?.turn?.id
        if (typeof id === 'string' && id && !this.turnId) this.turnId = id
        return
      }
      if (frame.method === 'item/completed') {
        if (this.turnId && frame.params?.turnId === this.turnId && frame.params.item?.type === 'contextCompaction')
          this.compaction.confirmed = true
        return
      }
      if (frame.method === 'turn/completed' && (!this.turnId || frame.params?.turn?.id !== this.turnId)) return
      if (frame.method !== 'turn/completed' && frame.method !== 'thread/tokenUsage/updated' && frame.method !== 'error') return
    }

    switch (frame.method) {
      case 'thread/tokenUsage/updated': {
        const { turnId, tokenUsage } = frame.params ?? {}
        if (this.turnId && this.turnId !== turnId) return
        this.usage = { turnId, ...usageOf(tokenUsage, this.usage.turnId === turnId ? this.usage.startedAt : undefined) }
        const usedTokens = tokenUsage?.last?.totalTokens
        const maxTokens = tokenUsage?.modelContextWindow
        if (typeof turnId === 'string' && Number.isSafeInteger(usedTokens) && usedTokens > 0) {
          this.contextUsage = { turnId, usedTokens, ...(Number.isSafeInteger(maxTokens) && maxTokens > 0 ? { maxTokens } : {}) }
        }
        return
      }

      case 'serverRequest/resolved': {
        const requestId = String(frame.params?.requestId)
        if (this.inputs.delete(requestId))
          this.queue?.push({ type: 'input-cancelled', requestId })
        if (this.approvals.delete(requestId))
          this.queue?.push({ type: 'approval-cancelled', requestId })
        const consentId = `mcp:${requestId}`
        if (this.mcpConsents.delete(consentId))
          this.queue?.push({ type: 'approval-cancelled', requestId: consentId })
        return
      }

      case 'error':
        this.turnError = this.providerError(frame.params?.error?.message)
        this.turnRefusal = codexRefusal(frame.params?.error?.codexErrorInfo)
        return

      case 'turn/completed': {
        if (this.turnId && frame.params?.turn?.id && this.turnId !== frame.params.turn.id) return
        // An app page still being read belongs to this turn. The read has a limit of its own.
        if (this.appReads.size) {
          const { queue } = this
          void Promise.all(this.appReads).then(() => { if (queue && this.queue === queue && !queue.closed) this.onNotification(frame) })
          return
        }
        this.history.end()
        this.inputs.clear()
        this.approvals.clear()
        this.cancelMcpConsents()
        const error = this.turnError ?? frame.params?.turn?.error?.message
        const refusal = error ? codexRefusal(frame.params?.turn?.error?.codexErrorInfo) ?? this.turnRefusal : undefined
        this.turnError = null
        this.turnRefusal = undefined
        const providerTurnId = frame.params?.turn?.id ?? this.turnId
        const compaction = this.compaction
        const finalResponse = !error && !compaction ? this.finishedAnswer(providerTurnId, frame.params?.turn?.items) : undefined
        this.answerItems.clear()
        // A reopened thread first repeats the usage of its previous turn.
        const { cacheRead, cacheWrite, ...counted } = this.usage.turnId === undefined || this.usage.turnId === providerTurnId ? this.usage.used : usageCounters(undefined)
        const turnUsage = { ...counted, ...(cacheRead ? { cacheRead } : {}), ...(cacheWrite ? { cacheWrite } : {}) }
        const context = this.contextUsage?.turnId === providerTurnId ? this.contextUsage : undefined
        this.turnId = null
        this.compaction = undefined
        const failure = error ? this.providerError(error)
          : compaction && (!compaction.confirmed || frame.params?.turn?.status !== 'completed')
            ? 'Codex finished without confirming context compaction.' : undefined
        if (failure && refusal) {
          const queue = this.queue
          void this.usageLimit(refusal).then(usageLimit => queue?.finish({ type: 'error', message: failure, ...(usageLimit ? { usageLimit } : {}) }))
          return
        }
        if (!compaction) {
          for (const server of this.mcpSignIns) this.queue?.push({ type: 'mcp-sign-in', server })
        }
        this.queue?.finish(failure
          ? { type: 'error', message: failure }
          : {
              type: 'turn-complete', ...turnUsage, costMicros: 0,
              ...(finalResponse ? { finalResponse } : {}),
              ...(typeof providerTurnId === 'string' && providerTurnId ? { providerTurnId } : {}),
              ...(compaction ? { contextCompacted: true } : {}),
              ...(this.handoffDeferred ? { handoffDeferred: true } : {}),
              ...(!compaction && context ? {
                contextUsage: {
                  usedTokens: context.usedTokens,
                  ...(context.maxTokens === undefined ? {} : { maxTokens: context.maxTokens }),
                },
              } : {}),
            })
        return
      }

      default:
        if (frame.method === 'item/started' || frame.method === 'item/completed')
          this.rememberAnswerItem(frame.params?.turnId, frame.params?.item, frame.method === 'item/completed')
        for (const event of translateNotification(frame)) {
          this.queue?.push(event.type === 'tool-call-begin' && this.historyMcp && event.toolName === codexHandoffHistoryTool
            ? { ...event, toolName: handoffHistoryTool.label }
            : event)
        }
        if (frame.method === 'item/completed') this.captureApp(frame.params?.item)
    }
  }

  /** Read the page a server supplied for a finished tool call. Without one, the call stays a plain row. */
  private captureApp(item: any): void {
    const uri = item?.mcpAppUi?.resourceUri ?? item?.mcpAppResourceUri
    const { queue, threadId } = this
    if (item?.type !== 'mcpToolCall' || typeof uri !== 'string' || !uri.startsWith('ui://') || uri.length > 4096
      || !item.result || item.error || !queue || !threadId) return
    const read = this.request('mcpServer/resource/read', { threadId, server: item.server, uri }, 5000).then(({ result }) => {
      const page = readMcpAppPage(result?.contents, uri)
      if (page && !queue.closed) {
        const input = typeof item.arguments === 'object' && item.arguments && !Array.isArray(item.arguments) ? item.arguments : {}
        queue.push({ type: 'tool-app', callId: item.id, app: { ...page, server: item.server, tool: item.tool, input,
          result: readMcpAppResult(item.status === 'failed' ? { ...item.result, isError: true } : item.result) } })
      }
    }).catch(() => {}).finally(() => this.appReads.delete(read))
    this.appReads.add(read)
  }

  readonly mcpApps = {
    tool: async (server: string, name: string) => {
      const threadId = this.openThread()
      const cursors = new Set<string>()
      let cursor: string | undefined
      do {
        const { result } = await this.appRequest('mcpServerStatus/list', { threadId, detail: 'toolsAndAuthOnly', ...(cursor ? { cursor } : {}) })
        const found = Array.isArray(result?.data) ? result.data.find((entry: any) => entry?.name === server) : undefined
        if (found) return readMcpAppTool(Object.values(found.tools ?? {}).find((tool: any) => tool?.name === name))
        cursor = typeof result?.nextCursor === 'string' && !cursors.has(result.nextCursor) ? result.nextCursor : undefined
        if (cursor) cursors.add(cursor)
      } while (cursor)
      return null
    },
    call: async (server: string, tool: string, args: Record<string, unknown>) =>
      readMcpAppResult((await this.appRequest('mcpServer/tool/call', { threadId: this.openThread(), server, tool, arguments: args }, 120_000)).result),
    read: async (server: string, uri: string) => {
      const { result } = await this.appRequest('mcpServer/resource/read', { threadId: this.openThread(), server, uri })
      return Array.isArray(result?.contents) ? result.contents as unknown[] : []
    },
  }

  private openThread(): string {
    if (!this.child || !this.threadId) throw new Error('Codex is not running.')
    return this.threadId
  }

  private async appRequest(method: string, params: unknown, timeoutMs = 30_000): Promise<Frame> {
    const frame = await this.request(method, params, timeoutMs)
    if (frame.error || frame.transportError) throw new Error('The MCP server did not answer.')
    return frame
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

  private request(method: string, params: unknown, timeoutMs?: number): Promise<Frame> {
    const id = ++this.nextId
    return new Promise<Frame>((resolve, reject) => {
      const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
        this.pending.delete(id)
        resolve({ transportError: true })
      }, timeoutMs)
      this.pending.set(id, (frame) => {
        clearTimeout(timer)
        resolve(frame)
      })
      try {
        this.send({ id, method, params })
      }
      catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error)
      }
    })
  }

  startTurn(input: StartTurnInput): AsyncIterable<ProviderEvent> {
    return this.beginTurn(input, false)
  }

  compact(providerSessionId: string): AsyncIterable<ProviderEvent> {
    return this.beginTurn({ text: '/compact', providerSessionId }, true)
  }

  private beginTurn(input: StartTurnInput, compacting: boolean): AsyncIterable<ProviderEvent> {
    const queue = new EventQueue()
    this.history.end()
    this.compaction = compacting ? { confirmed: false } : undefined
    this.queue = queue
    this.turnId = null
    this.answerItems.clear()
    this.usage = { used: usageCounters(undefined) }
    this.contextUsage = undefined
    this.turnError = null
    this.turnRefusal = undefined
    this.handoffDeferred = false
    this.inputs.clear()
    this.cancelMcpConsents()

    void this.run(input, queue, compacting).catch((error: unknown) => {
      this.history.end(queue)
      queue.finish({ type: 'error', message: error instanceof Error ? error.message : String(error) })
    })

    return queue
  }

  private async run(input: StartTurnInput, queue: EventQueue, compacting: boolean): Promise<void> {
    if (compacting && (!input.providerSessionId || (this.threadId && this.threadId !== input.providerSessionId)))
      throw new Error('Open a saved Codex conversation before compacting it.')
    if ((input.historicalContext || input.readHandoffHistory) && this.threadId && this.threadId !== input.providerSessionId)
      throw new Error('The saved history belongs to a different Codex conversation.')

    await this.ensureProcess()
    if (queue.closed || this.queue !== queue) return

    const registeringHistory = input.readHandoffHistory !== undefined && !this.historyMcp
    if (registeringHistory) {
      const mcp = await serveHandoffHistory((args, signal) => this.history.call(args, signal))
      if (queue.closed || this.queue !== queue) {
        mcp.close()
        return
      }
      this.historyMcp = mcp
    }

    // Resume the provider's own thread when we have one, so a restarted server
    // continues the conversation instead of starting a stranger.
    const savedThreadId = this.threadId ?? input.providerSessionId
    if (savedThreadId && (!this.threadId || registeringHistory)) {
      const threadId = savedThreadId
      const resume = () => this.request('thread/resume', {
        threadId, excludeTurns: true, ...scopedThreadConfig(this.config, codexHandoffHistoryConfig(this.historyMcp)),
        ...(this.config.permissionMode ? codexThreadPermissions(this.config) : {}),
      }, 15_000)
      let resumed = await resume()
      if (queue.closed || this.queue !== queue) return
      if (!input.restartContinuation && /\bsession \S+ is archived\b|\bcodex unarchive\b/i.test(resumed.error?.message ?? '')) {
        // Some Codex versions can move the archived thread and still fail to
        // read it for the response. Verify the outcome by resuming the same ID.
        await this.request('thread/unarchive', { threadId }, 15_000)
        if (queue.closed || this.queue !== queue) return
        resumed = await resume()
      }
      if (queue.closed || this.queue !== queue) return
      if (resumed.error || resumed.result?.thread?.id !== threadId) {
        if (registeringHistory) this.closeHandoffHistory()
        if (input.requireResume) {
          queue.finish({ type: 'resume-unavailable' })
          return
        }
        const detail = resumed.error && !this.config.chatGptPlan ? ` ${this.providerError(resumed.error.message)}` : ''
        queue.finish({ type: 'error', message: `Codex could not resume this conversation. Check the selected account and retry, or use New thread to start separately.${detail}` })
        return
      }
      this.threadId = threadId
    }

    if (!this.threadId) {
      const started = await this.request('thread/start', threadStartParams(this.config, codexHandoffHistoryConfig(this.historyMcp)))
      if (queue.closed || this.queue !== queue) return
      if (started.error) {
        if (registeringHistory) this.closeHandoffHistory()
        queue.finish({ type: 'error', message: this.providerError(started.error.message ?? 'thread/start failed') })
        return
      }
      this.threadId = started.result?.thread?.id ?? null
      if (!this.threadId) {
        if (registeringHistory) this.closeHandoffHistory()
        queue.finish({ type: 'error', message: 'codex started a thread with no id' })
        return
      }
      queue.push({ type: 'session-bound', providerSessionId: this.threadId })
    }

    if (queue.closed || this.queue !== queue) return
    if (compacting) {
      const started = await this.request('thread/compact/start', { threadId: this.threadId }, 15_000)
      if (queue.closed || this.queue !== queue) return
      if (started.error || started.transportError || started.result === undefined) {
        const message = started.error?.code === -32601
          ? 'This Codex version does not support compaction through its app server.'
          : this.providerError(started.error?.message ?? 'Codex did not acknowledge compaction.')
        queue.finish({ type: 'error', message })
      }
      return
    }
    let text = input.text
    if (input.historicalContext) {
      const injection = await this.request('thread/inject_items', {
        threadId: this.threadId,
        items: input.historicalContext.items,
      }, 15_000)
      if (queue.closed || this.queue !== queue) return
      // Unknown method means the request was never applied. Other errors can
      // leave history partially imported, so retry only in a fresh thread.
      if (injection.error?.code === -32601) {
        if (input.deferInlineHistory) this.handoffDeferred = true
        else text = input.historicalContext.inlinePrompt
      }
      else if (injection.error || injection.transportError || injection.result === undefined) {
        queue.finish({ type: 'error', message: 'Codex could not confirm the history transfer. Send again to retry in a fresh conversation.' })
        return
      }
    }

    const selection = input.codexSelection
    const { effort, serviceTier } = this.config.codexTurnOptions ?? {}
    this.history.begin(input.readHandoffHistory, queue)
    const policy = this.config.permissionMode ? codexPermissionPolicy(this.config.permissionMode) : undefined
    const turn = await this.request('turn/start', {
      threadId: this.threadId,
      ...(policy ? { approvalPolicy: policy.approvalPolicy, approvalsReviewer: policy.approvalsReviewer, sandboxPolicy: policy.sandboxPolicy } : {}),
      input: [
        ...(text || !input.localImages?.length ? [{ type: 'text', text }] : []),
        ...(input.localImages ?? []).map(path => ({ type: 'localImage', path })),
      ],
      ...(selection
        ? { model: selection.model, effort: selection.effort ?? null, serviceTier: selection.serviceTier ?? null }
        : { ...(effort ? { effort } : {}), ...(serviceTier ? { serviceTier } : {}) }),
    })
    if (turn.error) {
      this.history.end(queue)
      queue.finish({ type: 'error', message: this.providerError(turn.error.message ?? 'turn/start failed') })
      return
    }
    if (queue.closed || this.queue !== queue) return
    this.turnId = turn.result?.turn?.id ?? null
    if (this.turnId) queue.push({ type: 'steering-ready' })
  }

  /** Return newest first. Older servers return the full history from thread/read. */
  private async forkHistory(threadId: string, stopAt?: string, mode: 'compatible' | 'paginated' = 'compatible'): Promise<CodexHistoryTurn[]> {
    const turns: CodexHistoryTurn[] = []
    const cursors = new Set<string>()
    let cursor: string | undefined
    do {
      const page = await this.request('thread/turns/list', {
        threadId, limit: 100, sortDirection: 'desc', itemsView: stopAt || mode === 'paginated' ? 'notLoaded' : 'full',
        ...(cursor ? { cursor } : {}),
      }, 10_000)
      if (page.error || !historyTurns(page.result?.data)) {
        if (cursor || mode === 'paginated') throw new Error('Codex could not read the complete conversation history.')
        const read = await this.request('thread/read', { threadId, includeTurns: true }, 15_000)
        if (read.error || read.result?.thread?.id !== threadId || !historyTurns(read.result.thread.turns))
          throw new Error('Codex could not read this conversation history. Check the selected account and retry.')
        return read.result.thread.turns.toReversed()
      }
      turns.push(...page.result.data)
      if (stopAt && turns.some(turn => turn.id === stopAt)) return turns
      cursor = typeof page.result.nextCursor === 'string' ? page.result.nextCursor : undefined
      if (cursor && cursors.has(cursor)) throw new Error('Codex returned a repeated history page.')
      if (cursor) cursors.add(cursor)
    } while (cursor)
    return turns
  }

  async rewind(input: ConversationRewindInput): Promise<ConversationRewindResult> {
    const threadId = input.providerSessionId
    const uncertain = { outcome: 'uncertain' as const, message: 'Codex could not confirm the conversation boundary. Check the rewind before sending another message.' }
    if (this.turnId && !this.queue?.closed)
      return input.verifyOnly ? uncertain : { outcome: 'unchanged', message: 'Wait for Codex to finish the active turn.' }
    if (this.threadId && this.threadId !== threadId)
      return input.verifyOnly ? uncertain : { outcome: 'unchanged', message: 'Open the selected Codex conversation before rewinding.' }
    let mutating = false
    try {
      await this.ensureProcess()
      const result = await this.request('thread/read', { threadId, includeTurns: false }, 15_000)
      const thread = result.result?.thread
      if (result.error || thread?.id !== threadId || thread.historyMode !== 'paginated') {
        return input.verifyOnly ? uncertain : {
          outcome: 'unchanged', message: 'This Codex conversation needs paginated history to rewind. Update Codex or start a new thread.',
        }
      }
      const before = await this.forkHistory(threadId, undefined, 'paginated')
      const retained = input.retainedTurnId
      const head = before[0]?.id
      if (input.verifyOnly) {
        if (head === retained && !before.some(turn => turn.id === input.beforeTurnId)) return { outcome: 'rewound' }
        return head === input.newestTurnId && before.some(turn => turn.id === input.beforeTurnId)
          ? { outcome: 'unchanged', message: 'Codex still has the original conversation. You can retry the edit.' }
          : uncertain
      }
      const index = before.findIndex(turn => turn.id === input.beforeTurnId)
      if (head !== input.newestTurnId || index < 0 || before[index + 1]?.id !== retained)
        return { outcome: 'unchanged', message: 'Codex history changed. Reopen this thread and choose its current edit point.' }
      if (!this.threadId || thread.status?.type === 'notLoaded') {
        const resumed = await this.request('thread/resume', {
          threadId, excludeTurns: true, ...scopedThreadConfig(this.config, codexHandoffHistoryConfig(this.historyMcp)),
          ...(this.config.permissionMode ? codexThreadPermissions(this.config) : {}),
        }, 15_000)
        if (resumed.error || resumed.result?.thread?.id !== threadId)
          return { outcome: 'unchanged', message: 'Codex could not open the selected conversation.' }
      }
      this.threadId = threadId
      mutating = true
      const reverted = await this.request('thread/revert', { threadId, beforeTurnId: input.beforeTurnId }, 20_000)
      // The acknowledgement may be lost after Codex has already rewound. Only
      // a fresh history read settles the operation, including a missing reply.
      const after = await this.forkHistory(threadId, undefined, 'paginated')
      if (after[0]?.id === retained && !after.some(turn => turn.id === input.beforeTurnId)) return { outcome: 'rewound' }
      if (!reverted.transportError && after[0]?.id === input.newestTurnId && after.some(turn => turn.id === input.beforeTurnId))
        return { outcome: 'unchanged', message: 'Codex did not rewind this conversation. Try again.' }
      return uncertain
    }
    catch {
      return mutating || input.verifyOnly ? uncertain : {
        outcome: 'unchanged', message: 'Codex could not read the selected conversation. Check its connection and retry.',
      }
    }
  }

  async fork(input: ForkInput): Promise<ForkResult> {
    if (this.threadId) throw new Error('This Codex instance already owns a conversation.')
    await this.ensureProcess()
    let boundary = input.providerTurnId
    if (!boundary) {
      const matches = (await this.forkHistory(input.providerSessionId)).filter(turn => matchesResponse(turn, input))
      if (matches.length !== 1) throw new Error('Codex could not identify this response in the saved conversation.')
      boundary = matches[0]!.id
    }
    const reply = await this.request('thread/fork', {
      ...threadStartParams(this.config), threadId: input.providerSessionId, lastTurnId: boundary, excludeTurns: true,
    }, 20_000)
    const threadId = reply.result?.thread?.id
    if (reply.error || typeof threadId !== 'string' || !threadId || threadId === input.providerSessionId)
      throw new Error('Codex could not create a separate fork. Check the selected account and retry from the source response.')
    try {
      const history = await this.forkHistory(threadId, boundary)
      const extra = history.findIndex(turn => turn.id === boundary)
      if (extra < 0) throw new Error('The selected response was missing from the Codex fork.')
      if (extra > 0) {
        // Older Codex ignores lastTurnId. Trim only the destination, then
        // prove that its newest native turn is the selected response.
        const trimmed = await this.request('thread/rollback', { threadId, numTurns: extra }, 20_000)
        if (trimmed.error || (await this.forkHistory(threadId, boundary))[0]?.id !== boundary)
          throw new Error('Codex could not verify the fork at the selected response.')
      }
    }
    catch (error) {
      await this.request('thread/archive', { threadId }, 5_000)
      throw error
    }
    this.threadId = threadId
    return { providerSessionId: threadId }
  }

  async steer(text: string): Promise<SteeringOutcome> {
    const threadId = this.threadId
    const expectedTurnId = this.turnId
    if (!this.child || !threadId || !expectedTurnId || this.queue?.closed) return 'rejected'
    const reply = await this.request('turn/steer', {
      threadId, expectedTurnId, input: [{ type: 'text', text }],
    }, 10_000)
    if (reply.transportError) return 'uncertain'
    if (reply.error) return 'rejected'
    return reply.result?.turnId === expectedTurnId ? 'delivered' : 'uncertain'
  }

  async interrupt(): Promise<void> {
    this.history.end()
    if (!this.turnId) {
      // Launch and history import can be in flight before Codex assigns the
      // turn ID. Close the stream before the new request can be sent.
      if (this.queue && !this.queue.closed) await this.stop()
      return
    }
    const queue = this.queue
    if (!this.child || !this.threadId || !queue) return
    void this.request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }, STOP_TIMEOUT)
    this.cancelApprovals()
    this.cancelInputs()
    this.cancelMcpConsents()
    // `turn/completed` ends the turn. Without it the next message would wait forever.
    if (!await settledWithin(queue.finished, STOP_TIMEOUT) && this.queue === queue) await this.stop()
  }

  async respondApproval(requestId: string, allow: boolean, _reason?: string, choice?: ApprovalSelection): Promise<void> {
    if (this.history.respond(requestId, allow, choice)) return
    const mcp = this.mcpConsents.get(requestId)
    if (mcp) {
      this.mcpConsents.delete(requestId)
      const scope = choice?.scope ?? 'once'
      const response: McpConsentResponse | undefined = allow
        ? (scope === 'workspace' ? undefined : mcp.consent.accepted.get(scope))
        : { action: choice?.decision === 'cancelled' ? 'cancel' : 'decline' }
      this.respond(mcp.id, response ?? { action: 'cancel' })
      return
    }
    const pending = this.approvals.get(requestId)
    if (!pending) return
    this.approvals.delete(requestId)
    this.respond(pending.id, pending.approval.response(choice ?? { decision: allow ? 'allowed' : 'denied', scope: 'once' }))
  }

  async respondInput(requestId: string, answers: InputAnswer[] | null): Promise<void> {
    const id = this.inputs.get(requestId)
    if (id === undefined) throw new Error('Codex is no longer waiting for this answer.')
    this.inputs.delete(requestId)
    this.respond(id, { answers: Object.fromEntries((answers ?? []).map(answer => [
      answer.questionId,
      { answers: answer.values },
    ])) })
  }

  private cancelApprovals(): void {
    for (const { id, approval } of this.approvals.values()) this.respond(id, approval.cancel)
    this.approvals.clear()
  }

  private cancelInputs(): void {
    for (const id of this.inputs.values()) this.respond(id, { answers: {} })
    this.inputs.clear()
  }

  private cancelMcpConsents(): void {
    for (const { id } of this.mcpConsents.values()) this.respond(id, { action: 'cancel' })
    this.mcpConsents.clear()
  }

  async stop(): Promise<void> {
    this.generation++
    this.closeHandoffHistory()
    // Unblock Codex on anything it is still waiting for, so it can exit rather
    // than sit on a pipe we are about to close.
    this.cancelApprovals()
    this.cancelMcpConsents()
    this.cancelInputs()
    this.queue?.finish()
    const child = this.child
    this.child = null
    this.threadId = null
    this.turnId = null
    this.answerItems.clear()
    this.compaction = undefined
    this.finishRequests('Codex app-server stopped.')
    if (child) await endProcess(child)
    await this.closeBroker()
  }
}

export const CodexDriver: Driver = {
  kind: 'codex',
  supportsHandoffHistory: true,
  generateCommitMessage: generateCodexCommitMessage,
  generatePullRequestText: generateCodexPullRequestText,
  generateReviewGuide: generateCodexReviewGuide,
  signInToMcpServer: (config, server) => new CodexInstance(config).signInToMcpServer(server),

  async probe(config: DriverConfig, options = {}): Promise<ProbeResult> {
    const result = await probeBinary(config.binaryPath ?? 'codex')
    if (result.status !== 'ready') return result
    if (config.codexSharedHome) {
      try {
        await prepareCodexHome(config)
      }
      catch (error) {
        return { ...result, status: 'failed', message: error instanceof CodexHomeLayoutError ? error.message : 'Could not prepare the shared Codex session home.' }
      }
    }

    if (config.chatGptPlan) {
      if (!await config.chatGptPlan.connected())
        return { ...result, status: 'unauthenticated', message: 'Reconnect the ChatGPT plan on this host.' }
      const models = options.includeModels ? await new CodexInstance(config).readManagedModels() : undefined
      return { ...result, ...(models ? { models } : {}) }
    }

    const account = await new CodexInstance(config).readAccount(options)
    return { ...result, ...account }
  },

  async create(config: DriverConfig): Promise<ProviderInstance> {
    if (config.codexSharedHome) await prepareCodexHome(config)
    return new CodexInstance(config)
  },
}
