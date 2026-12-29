/**
 * The Claude driver, over `@anthropic-ai/claude-agent-sdk`.
 *
 * The Agent SDK is Claude Code packaged as a library — it brings the harness
 * (agent loop, built-in Read/Write/Edit/Bash/Glob/Grep tools, context
 * management) and we host it. That is deliberately *not* the Messages API or
 * its Tool Runner: harness is a control surface over the coding agents people
 * already have installed, so the driver's job is to drive Claude Code, not to
 * reimplement one.
 *
 * Maps the SDK's message union to provider events. Updates from a child
 * that outlives the root turn are delivered through the host callback.
 */

import type { McpSignIn } from './mcp-sign-in'
import { authorizationPage, McpSignInError, pastedUrl, within } from './mcp-sign-in'
import type { AccountInfo, CanUseTool, ElicitationRequest, ElicitationResult, ModelInfo, Options, PermissionResult, PermissionUpdate, Query, query as sdkQuery, resolveSettings as sdkResolveSettings, SDKMessage, SDKRateLimitInfo, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { ApprovalSelection, InputAnswer, ModelTurnSelection, PermissionMode, ToolApprovalChoice, UsageLimitStop } from '@harness/contract'
import { offeredToolApproval } from '@harness/contract'
import { claudeExecutable } from './claude-executable'
import type { BackgroundSubagentEvent, ConversationRewindInput, ConversationRewindResult, Driver, DriverConfig, DriverProbeOptions, ForkInput, ForkResult, NativeSubagentLaunch, ProbeResult, ProviderEvent, ProviderInstance, ProviderModel, StartTurnInput } from './types'
import { lstat, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { ClaudeHistoryRequest, ClaudeHistoryResult } from './claude-history-worker'
import { claudeEnvironment } from './account-environment'
import { claudePermissionFallback } from './claude-permissions'
import { generateClaudeCommitMessage, generateClaudePullRequestText, generateClaudeReviewGuide } from './commit-message'
import { PREVIEW_THREAD_ENV } from './preview-owner'
import { settledWithin, STOP_TIMEOUT } from './process-exit'
import { providerCommands } from './provider-commands'
import { EventQueue } from './event-queue'
import { handoffHistoryInput, handoffHistoryTool } from './handoff-history-tool'
import { toolInputQuestions } from './input-questions'
import { prepareMcpConsent } from './mcp-consent'

// Adapted from apps/server/src/provider/ClaudeProvider.ts at T3 Code
// 902d369808c5c30ae9b178c6c6f86587b8f4f336. See T3CODE-LICENSE.md.
function hasApiKey(apiKeySource: string | undefined): boolean {
  return Boolean(apiKeySource) && apiKeySource !== 'none'
}

export function claudeAuthStatus(account: AccountInfo): 'authenticated' | 'unauthenticated' {
  if (account.apiProvider !== undefined && account.apiProvider !== 'firstParty') {
    return 'authenticated'
  }
  if (account.tokenSource !== 'none') return 'authenticated'
  return hasApiKey(account.apiKeySource) || account.email || account.subscriptionType
    ? 'authenticated'
    : 'unauthenticated'
}

function waitForAbortSignal(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true })
  })
}

async function forkTranscript(sessionId: string, env: NodeJS.ProcessEnv | undefined): Promise<string> {
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(sessionId))
    throw new Error('Claude Code returned an invalid saved conversation ID.')

  const projects = resolve(env?.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects')
  let transcript: string | undefined
  const projectDirectories = await readdir(projects, { withFileTypes: true }).catch(() => {
    throw new Error('Claude Code could not read the selected account’s saved conversations.')
  })
  for (const project of projectDirectories) {
    if (!project.isDirectory()) continue
    const candidate = join(projects, project.name, `${sessionId}.jsonl`)
    const file = await lstat(candidate).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw new Error('Claude Code could not read a saved conversation in the selected account.')
    })
    if (!file?.isFile()) continue
    if (transcript) throw new Error('Claude Code found more than one file for the fork. Choose a different response to fork.')
    transcript = candidate
  }
  if (!transcript) throw new Error('Claude Code could not find the fork in the selected account. Try again from the source response.')
  return transcript
}

/** USD per token → integer micro-USD, so summing turns can't drift on floats. */
function toMicros(usd: number): number {
  return Math.round(usd * 1_000_000)
}

// Native mode names match T3 Code's Claude adapter. Keep canUseTool and
// onElicitation installed so provider rules and user input remain actionable.
const claudePermissionModes = {
  'approval-required': 'default',
  'auto-accept-edits': 'acceptEdits',
  'auto': 'auto',
  'full-access': 'bypassPermissions',
} satisfies Record<PermissionMode, NonNullable<Options['permissionMode']>>

const claudeApprovalChoices = [
  { id: 'allow', decision: 'allowed', scope: 'once', label: 'Allow' },
  { id: 'deny', decision: 'denied', scope: 'once', label: 'Deny' },
  { id: 'cancel', decision: 'cancelled', scope: 'once', label: 'Cancel' },
] satisfies ToolApprovalChoice[]


type AddPermissionRules = Extract<PermissionUpdate, { type: 'addRules' }>

function claudeSessionRules(toolName: string, options: Parameters<CanUseTool>[2]): AddPermissionRules[] {
  if (('suppressAlwaysAllowRule' in options && options.suppressAlwaysAllowRule === true) || !options.suggestions?.length)
    return []
  const additions = options.suggestions.filter(rule => rule.type === 'addRules')
  if (additions.length !== options.suggestions.length || !additions.every(rule => rule.behavior === 'allow'
    && rule.rules.length > 0 && rule.rules.every(item => item.toolName === toolName)))
    return []
  return additions.map(rule => ({ ...rule, destination: 'session' }))
}

interface PendingPermission {
  kind: 'approval' | 'input'
  queue: EventQueue
  resolve: (result: PermissionResult) => void
  /**
   * The tool's own input, kept so an allow can hand it back.
   *
   * `{ behavior: 'allow' }` alone is rejected by the SDK — `updatedInput` is
   * how a permission callback returns the arguments the tool should run with,
   * and omitting it fails the call. Auto-approve passed it and manual approval
   * did not, so *every* tool a human allowed failed while every
   * auto-approved one worked.
   */
  input: Record<string, unknown>
  toolUseID?: string
  approval?: { choices: ToolApprovalChoice[], sessionRules: PermissionUpdate[] }
}

/** Present in the SDK, not yet in its types. */
type SignInQuery = Query & {
  mcpAuthenticate: (server: string) => Promise<{ authUrl?: string, requiresUserAction?: boolean } | undefined>
  mcpSubmitOAuthCallbackUrl: (server: string, address: string) => Promise<unknown>
}

/** Claude reports a missing sign-in only as a status, which settles after the start. */
async function serversNeedingSignIn(run: Query): Promise<string[]> {
  const statuses = await within(run.mcpServerStatus(), 2000).catch(() => undefined)
  // Every claude.ai connector the user never connected reports this too.
  return (statuses ?? []).filter(({ status, scope }) => status === 'needs-auth' && scope !== 'claudeai').map(({ name }) => name)
}

export class ClaudeInstance implements ProviderInstance {
  private running: Query | null = null
  private historyAbort?: AbortController
  private activeQueue: EventQueue | null = null
  private closeBackground?: () => void
  private backgroundPrompt?: { available: () => boolean, offer: (input: StartTurnInput, queue: EventQueue) => boolean }
  private subagentControls?: Pick<Required<ProviderInstance>, 'subagentStopState' | 'stopSubagent'>
  private pending = new Map<string, PendingPermission>()
  private readonly mcpConsents = new Map<string, { queue: EventQueue, acceptance: ElicitationResult, resolve: (result: ElicitationResult) => void }>()
  private nextRequestId = 0
  private skills: string[] = []

  constructor(
    private config: DriverConfig,
    private readonly queryFactory?: typeof sdkQuery,
    private readonly resolveSettings?: typeof sdkResolveSettings,
  ) {}

  private get legacyAutoApprove(): boolean {
    return this.config.permissionMode === undefined && this.config.autoApprove === true
  }

  /**
   * The SDK asks permission through a callback, but the engine expects an
   * event plus a later response. Bridging the two means parking the callback's
   * promise and resolving it when `respondApproval` arrives.
   */
  private async canUseTool(queue: EventQueue, toolName: string, input: Record<string, unknown>, options: Parameters<CanUseTool>[2], label = toolName): Promise<PermissionResult> {
    if (options.signal.aborted || queue.closed)
      return { behavior: 'deny', message: 'The turn ended.' }
    const asksQuestion = toolName === 'AskUserQuestion'
    if (!asksQuestion && this.legacyAutoApprove)
      return { behavior: 'allow', updatedInput: input }

    const requestId = `req_${++this.nextRequestId}`
    let event: ProviderEvent
    let approval: PendingPermission['approval']
    if (asksQuestion) {
      const questions = toolInputQuestions(input.questions, 'claude')
      if (!questions) return { behavior: 'deny', message: 'Could not display these questions.' }
      event = { type: 'input-request', requestId, questions }
    }
    else {
      const sessionRules = claudeSessionRules(toolName, options)
      const choices: ToolApprovalChoice[] = [...claudeApprovalChoices]
      if (sessionRules.length) {
        const detail = sessionRules.flatMap(update => update.rules.map(rule => rule.ruleContent
          ? `${rule.toolName}(${rule.ruleContent})`
          : `All ${rule.toolName} calls`)).join('\n')
        if (detail.length <= 4096) {
          choices.push({ id: 'allow-session', decision: 'allowed', scope: 'session', label: 'Allow for this session', detail })
        }
      }
      approval = { sessionRules, choices }
      event = { type: 'approval-request', requestId, toolName: label, args: input, choices, supportsFeedback: true }
    }

    return new Promise<PermissionResult>((resolve) => {
      const onAbort = () => {
        this.pending.get(requestId)?.resolve({ behavior: 'deny', message: 'The request was cancelled.' })
        queue.push({ type: asksQuestion ? 'input-cancelled' : 'approval-cancelled', requestId })
      }
      this.pending.set(requestId, {
        kind: asksQuestion ? 'input' : 'approval',
        queue,
        input,
        toolUseID: options.toolUseID,
        approval,
        resolve: (result) => {
          options.signal.removeEventListener('abort', onAbort)
          this.pending.delete(requestId)
          resolve(result)
        },
      })
      options.signal.addEventListener('abort', onAbort, { once: true })
      queue.push(event)
    })
  }

  private async onElicitation(queue: EventQueue, request: ElicitationRequest, signal: AbortSignal): Promise<ElicitationResult> {
    if (queue.closed || signal.aborted) return { action: 'cancel' }
    const consent = prepareMcpConsent({ ...request }, 'claude')
    const approved = consent?.accepted.get('once')
    if (!consent || approved?.action !== 'accept') return { action: 'cancel' }
    const values = Object.entries(approved.content).flatMap(([key, value]) => {
      if (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') return [[key, value] as const]
      return []
    })
    if (values.length !== Object.keys(approved.content).length) return { action: 'cancel' }
    const acceptance: ElicitationResult = { action: 'accept', content: Object.fromEntries(values) }
    if (this.legacyAutoApprove) return acceptance

    const requestId = `mcp_${++this.nextRequestId}`
    return new Promise<ElicitationResult>((resolve) => {
      const onAbort = () => {
        this.mcpConsents.get(requestId)?.resolve({ action: 'cancel' })
        queue.push({ type: 'approval-cancelled', requestId })
      }
      this.mcpConsents.set(requestId, {
        queue,
        acceptance,
        resolve: (result) => {
          signal.removeEventListener('abort', onAbort)
          this.mcpConsents.delete(requestId)
          resolve(result)
        },
      })
      signal.addEventListener('abort', onAbort, { once: true })
      queue.push({ type: 'approval-request', requestId, toolName: consent.name, args: null, connector: consent.connector })
    })
  }

  private options(interaction: () => EventQueue, providerSessionId?: string, selection?: ModelTurnSelection): Options {
    const options: Options = {
      cwd: this.config.workspacePath,
      canUseTool: (toolName, input, options) => this.canUseTool(interaction(), toolName, input, options),
      onElicitation: (request, { signal }) => this.onElicitation(interaction(), request, signal),
      // Deltas are the whole point of a streaming transcript: without this the
      // SDK only reports complete assistant messages and the UI shows nothing
      // until the turn ends.
      includePartialMessages: true,
      // The SDK starts with a blank system prompt unless asked for this one, and
      // the agent then runs without Claude Code's own instructions.
      systemPrompt: { type: 'preset', preset: 'claude_code' },
    }
    // Keyed by name, which is how the provider addresses a server's tools.
    if (this.config.mcpServers?.length) {
      options.mcpServers = Object.fromEntries(this.config.mcpServers.map(server => [
        server.name,
        server.type === 'stdio'
          ? { type: 'stdio' as const, command: server.command, args: server.args, env: server.env }
          : { type: server.type, url: server.url, headers: server.headers },
      ]))
    }
    const { model, effort } = selection ?? { model: this.config.model, effort: this.config.reasoningEffort }
    if (model) options.model = model
    if (effort) options.effort = effort as Options['effort']
    const executable = claudeExecutable(this.config.binaryPath)
    if (executable) options.pathToClaudeCodeExecutable = executable
    // `resume` continues the provider's own conversation. Without it every turn
    // starts a fresh Claude Code session and the agent forgets the last one.
    if (providerSessionId) options.resume = providerSessionId
    options.env = {
      ...claudeEnvironment(this.config),
      ...(this.config.previewOwner ? { [PREVIEW_THREAD_ENV]: this.config.previewOwner } : {}),
    }
    const threshold = this.config.claudeAutoCompactAfter
    const hiddenSkills = this.config.hiddenSkills ?? []
    if (threshold !== undefined || hiddenSkills.length) {
      options.settings = {
        ...(threshold === undefined ? {} : { autoCompactWindow: threshold, env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(threshold) } }),
        // These settings outrank the user's and the project's own files.
        ...(hiddenSkills.length ? { skillOverrides: Object.fromEntries(hiddenSkills.map(name => [name, 'off' as const])) } : {}),
      }
    }
    return options
  }

  availableSkills(): string[] { return this.skills }

  startTurn(input: StartTurnInput): AsyncIterable<ProviderEvent> {
    return this.beginTurn(input, false)
  }

  compact(providerSessionId: string, resume?: Pick<StartTurnInput, 'forkAcrossWorktrees' | 'resumeSessionAt'>): AsyncIterable<ProviderEvent> {
    return this.beginTurn({ text: '/compact', providerSessionId, requireResume: true, ...resume }, true)
  }

  async fork(input: ForkInput): Promise<ForkResult | null> {
    if (!input.providerTurnId) return null
    return this.history({ type: 'fork', input: {
      providerSessionId: input.providerSessionId, providerTurnId: input.providerTurnId,
      inheritedProviderTurnIds: input.inheritedProviderTurnIds,
    } })
  }

  async rewind(input: ConversationRewindInput): Promise<ConversationRewindResult> {
    if (this.activeQueue && !this.activeQueue.closed)
      return { outcome: 'unchanged', message: 'Wait for Claude Code to finish the active turn.' }
    // CLI history stays in place. The host persists the verified head and
    // Claude starts there when the edited prompt is sent.
    try {
      return await this.history({ type: 'rewind', input }) ? { outcome: 'rewound' }
        : { outcome: 'unchanged', message: 'Claude Code could not find the selected boundary in this account’s history.' }
    }
    catch {
      return { outcome: 'unchanged', message: 'Claude Code could not read the selected account’s history. Check the account and retry.' }
    }
  }

  private async history<T extends ClaudeHistoryRequest>(request: T): Promise<ClaudeHistoryResult<T>> {
    if (this.historyAbort) throw new Error('Claude Code is already reading conversation history for this thread.')
    // A worker turns an unset value into the text "undefined", which would be a folder's name here.
    const environment = claudeEnvironment(this.config)
    const env = Object.fromEntries(['CLAUDE_CONFIG_DIR', 'HOME', 'USERPROFILE']
      .flatMap(name => environment[name] === undefined ? [] : [[name, environment[name]]]))
    // SDK history APIs read their caller's environment. Each worker keeps its own account's configuration.
    const worker = new Worker(new URL(`./claude-history-worker${extname(import.meta.path)}`, import.meta.url), {
      env,
    })
    const abort = new AbortController()
    this.historyAbort = abort
    const deadline = setTimeout(() => abort.abort(new Error('Claude Code timed out while reading conversation history.')), 20_000)
    try {
      return await new Promise<ClaudeHistoryResult<T>>((resolve, reject) => {
        const failed = () => reject(new Error('Claude Code could not read the selected account’s conversation history.'))
        abort.signal.addEventListener('abort', () => reject(abort.signal.reason), { once: true })
        worker.once('error', failed)
        worker.once('exit', failed)
        worker.once('message', (message: { result?: ClaudeHistoryResult<T> }) => {
          if (message.result === undefined) failed()
          else resolve(message.result)
        })
        worker.postMessage(request)
      })
    }
    finally {
      clearTimeout(deadline)
      this.historyAbort = undefined
      await worker.terminate()
    }
  }

  hasBackgroundSubagents(): boolean {
    return this.closeBackground !== undefined
  }

  canReuseBackgroundQuery(): boolean {
    return this.backgroundPrompt?.available() === true
  }

  subagentStopState(launch: NativeSubagentLaunch) {
    return this.subagentControls?.subagentStopState(launch)
  }

  async stopSubagent(launch: NativeSubagentLaunch): Promise<boolean> {
    return await this.subagentControls?.stopSubagent(launch) ?? false
  }

  private beginTurn(input: StartTurnInput, compacting: boolean): AsyncIterable<ProviderEvent> {
    const queue = new EventQueue()
    if (!compacting && this.backgroundPrompt?.offer(input, queue)) return queue
    this.closeBackground?.()
    this.activeQueue = queue
    void this.run(input, queue, compacting)
    return queue
  }

  private async run(input: StartTurnInput, queue: EventQueue, compacting: boolean): Promise<void> {
    let run: Query | undefined
    const background = !compacting ? input.onBackgroundSubagent : undefined
    const rootCalls = new Set<string>()
    const rootTasks = new Set<string>()
    const taskOwners = new Map<string, StartTurnInput>()
    const parentOwners = new Map<string, StartTurnInput>()
    const wakeSources = new Map<string, StartTurnInput>()
    let following: { input: StartTurnInput, queue: EventQueue, rootSeen: boolean, buffered?: Array<{ message: SDKMessage, event: ProviderEvent }> } | undefined
    let deferredWake: { taskId: string, owner: StartTurnInput, events: ProviderEvent[] } | undefined
    let wake: EventQueue | undefined
    let wakeTimer: ReturnType<typeof setTimeout> | undefined
    let wakePrepared = false
    let wakeProviderTurnId: string | undefined
    let lastCostMicros = 0
    let nextPrompt = Promise.withResolvers<SDKUserMessage | null>()
    const interactiveQueue = () => wake ?? (following?.buffered ? queue : following?.queue ?? queue)
    const promptMessage = (text: string): SDKUserMessage => ({
      type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null,
    })
    const pendingTasks = new Map<string, string | undefined>()
    const stopRequests = new Map<string, Promise<boolean>>()
    const childCalls = new Map<string, string>()
    let rootFinished = false
    let closed = false
    const close = () => {
      if (closed) return
      closed = true
      clearTimeout(wakeTimer)
      const active = wake ?? following?.queue
      active?.finish({ type: 'error', message: 'Claude Code ended before reporting its continuation result.' })
      if (this.activeQueue === active) this.activeQueue = null
      if (active) this.releasePending(active)
      nextPrompt.resolve(null)
      if (run && this.running === run) this.subagentControls = undefined
      run?.close()
      if (this.closeBackground === close) {
        this.closeBackground = undefined
        this.backgroundPrompt = undefined
        input.onBackgroundSubagentsSettled?.()
      }
    }
    let bound = input.providerSessionId ?? null
    let announcedBinding = false
    let compacted = false
    let providerTurnId: string | undefined
    let occupancy: { model: string, usedTokens: number, promptCacheExpiresAt?: number } | undefined
    let requestedAt = Date.now()
    function readOccupancy(message: Extract<SDKMessage, { type: 'assistant' }>): void {
      const usage = message.message.usage
      if (!usage) return
      const iterations = (usage as typeof usage & { iterations?: Array<typeof usage & { type: string }> }).iterations
      const sample = iterations?.findLast(iteration => iteration.type === 'message') ?? usage
      const { input_tokens, cache_read_input_tokens, cache_creation_input_tokens, output_tokens } = sample
      const inputTokens = (input_tokens ?? 0) + (cache_read_input_tokens ?? 0) + (cache_creation_input_tokens ?? 0)
      const usedTokens = inputTokens + (output_tokens ?? 0)
      if (!Number.isSafeInteger(usedTokens) || inputTokens <= 0) return
      // Only a reported cache write identifies the TTL.
      const cache = usage.cache_creation
      const ttlMinutes = (cache?.ephemeral_1h_input_tokens ?? 0) > 0 ? 60
        : (cache?.ephemeral_5m_input_tokens ?? 0) > 0 ? 5 : 0
      occupancy = {
        model: message.message.model, usedTokens,
        ...(ttlMinutes ? { promptCacheExpiresAt: requestedAt + ttlMinutes * 60_000 } : {}),
      }
    }

    function contextAtResult(message: SDKMessage) {
      if (!occupancy || message.type !== 'result') return undefined
      const maxTokens = message.modelUsage?.[occupancy.model]?.contextWindow
      return {
        usedTokens: occupancy.usedTokens,
        ...(occupancy.promptCacheExpiresAt === undefined ? {} : { promptCacheExpiresAt: occupancy.promptCacheExpiresAt }),
        ...(maxTokens && Number.isSafeInteger(maxTokens) && maxTokens > 0 ? { maxTokens } : {}),
      }
    }

    try {
      const sdk = !this.queryFactory || input.readHandoffHistory ? await import('@anthropic-ai/claude-agent-sdk') : undefined
      const query = this.queryFactory ?? sdk!.query
      const options = this.options(interactiveQueue, input.providerSessionId, input.modelSelection)
      if (input.restartContinuation) {
        const available = input.providerSessionId && (input.forkAcrossWorktrees || await this.history({
          type: 'available', providerSessionId: input.providerSessionId, dir: this.config.workspacePath,
        }))
        if (!available) {
          queue.finish({ type: 'resume-unavailable' })
          return
        }
      }
      if (queue.closed) return
      const requested = this.config.permissionMode
      if (requested) {
        const inspectPolicy = requested === 'auto' || requested === 'full-access'
        const fallback = inspectPolicy ? await claudePermissionFallback(
          requested,
          this.config.workspacePath,
          options.env ?? {},
          this.resolveSettings ?? sdk?.resolveSettings ?? (await import('@anthropic-ai/claude-agent-sdk')).resolveSettings,
        ) : null
        if (queue.closed) return
        if (inspectPolicy) queue.push({ type: 'permission-fallback', fallback })
        options.permissionMode = claudePermissionModes[fallback?.effective ?? requested]
        if (options.permissionMode === 'bypassPermissions') options.allowDangerouslySkipPermissions = true
      }
      const readHistory = input.readHandoffHistory
      let historyToolName: string | undefined
      if (sdk && readHistory) {
        const servers = options.mcpServers ?? {}
        let name = 'harness-handoff-history'
        for (let index = 2; Object.hasOwn(servers, name); index++) name = `harness-handoff-history-${index}`
        historyToolName = `mcp__${name}__${handoffHistoryTool.name}`
        const read = sdk.tool(
          handoffHistoryTool.name,
          handoffHistoryTool.description,
          await handoffHistoryInput(),
          async (args) => {
            const result = queue.closed ? { error: 'This turn has ended.' } : readHistory(args)
            return { content: [{ type: 'text', text: JSON.stringify(result) }], isError: 'error' in result }
          },
          { annotations: { readOnlyHint: true }, alwaysLoad: true },
        )
        options.mcpServers = { ...servers, [name]: sdk.createSdkMcpServer({ name, tools: [read] }) }
        options.canUseTool = (toolName, args, permissions) =>
          this.canUseTool(interactiveQueue(), toolName, args, permissions, toolName === historyToolName ? handoffHistoryTool.label : toolName)
      }
      if (input.forkAcrossWorktrees && input.providerSessionId) {
        // A UUID only reopens sessions recorded for this checkout. Claude
        // also accepts the transcript filename while keeping the new cwd.
        options.resume = await forkTranscript(input.providerSessionId, options.env)
      }
      if (input.resumeSessionAt) {
        if (!input.providerSessionId || !await this.history({ type: 'resume',
          providerSessionId: input.providerSessionId, resumeSessionAt: input.resumeSessionAt,
        })) throw new Error('Claude Code could not find the saved rewind point. Check the selected account before retrying.')
        options.resumeSessionAt = input.resumeSessionAt
      }
      if (queue.closed) return
      requestedAt = Date.now()
      const prompt = readHistory || background ? (async function* (): AsyncGenerator<SDKUserMessage> {
        yield promptMessage(input.text)
        while (background && !closed) {
          const message = await nextPrompt.promise
          nextPrompt = Promise.withResolvers<SDKUserMessage | null>()
          if (!message || closed) return
          yield message
        }
      })() : input.text
      run = query({ prompt, options })
      this.running = run
      if (background && typeof run.stopTask === 'function') {
        const query = run
        const ownsLaunch = (launch: NativeSubagentLaunch) => !closed && this.running === query
          && (!queue.closed || rootFinished) && bound === launch.providerSessionId
          && pendingTasks.get(launch.taskId) === launch.parentCallId
        this.subagentControls = {
          subagentStopState(launch) {
            if (ownsLaunch(launch)) return stopRequests.has(launch.taskId) ? 'requested' : 'available'
          },
          async stopSubagent(launch) {
            if (!ownsLaunch(launch)) return false
            const existing = stopRequests.get(launch.taskId)
            if (existing) return existing
            const request = Promise.resolve().then(async () => {
              if (!ownsLaunch(launch)) return false
              await query.stopTask(launch.taskId)
              return true
            }).catch(() => false)
            stopRequests.set(launch.taskId, request)
            const accepted = await request
            if (!accepted && stopRequests.get(launch.taskId) === request) stopRequests.delete(launch.taskId)
            return accepted
          },
        }
      }
      const trackChild = (owner: StartTurnInput, message: SDKMessage, event: ProviderEvent): void => {
        if (event.type === 'subagent-update') {
          const { taskId, parentCallId } = event.update
          if (event.update.kind === 'started') {
            if (pendingTasks.get(taskId) !== parentCallId) stopRequests.delete(taskId)
            pendingTasks.set(taskId, parentCallId)
            taskOwners.set(taskId, owner)
            if (owner.onNativeSubagentContinuation && message.type === 'system' && message.subtype === 'task_started') {
              const depth = (message as typeof message & { spawn_depth?: number }).spawn_depth
              if (depth === 1 || (depth === undefined && parentCallId && rootCalls.has(parentCallId))) rootTasks.add(taskId)
            }
          }
          if (pendingTasks.has(taskId) && parentCallId) {
            if (!pendingTasks.get(taskId)) pendingTasks.set(taskId, parentCallId)
            parentOwners.set(parentCallId, taskOwners.get(taskId) ?? owner)
          }
          if (message.type === 'system' && message.subtype === 'task_notification') {
            pendingTasks.delete(taskId)
            stopRequests.delete(taskId)
          }
        }
        else if (event.type === 'tool-call-begin') {
          if (event.parentCallId) childCalls.set(event.callId, event.parentCallId)
          else if (owner.onNativeSubagentContinuation && ['Agent', 'Task', 'SendMessage'].includes(event.toolName)) rootCalls.add(event.callId)
        }
      }
      let limit: UsageLimitStop | undefined
      const read = (message: SDKMessage): ProviderEvent[] => {
        const reported = claudeUsageLimit(message)
        if (reported !== undefined) limit = reported ?? undefined
        const refused = message.type === 'result' && (message as { api_error_status?: number | null }).api_error_status === 429
        const usageLimit = limit ?? (refused ? {} : undefined)
        return translate(message).map(event => event.type === 'error' && usageLimit ? { ...event, usageLimit } : event)
      }
      const available = () => !closed && this.running === run && !wake && !following && !deferredWake && pendingTasks.size > 0 && wakeSources.size === 0
      const retainedPrompt = {
        available,
        offer: (next: StartTurnInput, queue: EventQueue): boolean => {
          if (!available() || !bound || next.providerSessionId !== bound || !next.onBackgroundSubagent
            || next.historicalContext || next.readHandoffHistory || next.resumeSessionAt || next.restartContinuation
            || next.forkAcrossWorktrees || next.requireInlineImages
            || next.modelSelection?.model !== input.modelSelection?.model || next.modelSelection?.effort !== input.modelSelection?.effort) return false
          following = { input: next, queue, rootSeen: false }
          occupancy = undefined
          requestedAt = Date.now()
          this.activeQueue = queue
          queue.push({ type: 'session-bound', providerSessionId: bound })
          nextPrompt.resolve(promptMessage(next.text))
          return true
        },
      }
      let checkMcpSignIns = false
      messages: for await (const message of run as AsyncIterable<SDKMessage>) {
        if (closed) return
        if (rootFinished) {
          if (!background || !bound) return
          if (!('session_id' in message)) continue
          if (message.session_id !== bound) return
          if (!wake && !following && wakeSources.size === 1 && message.type === 'system' && message.subtype === 'init') wakePrepared = true
          if (!wake && !following && wakePrepared && wakeSources.size === 1
            && ((message.type === 'stream_event' && message.parent_tool_use_id === null && message.event.type === 'message_start')
              || (message.type === 'assistant' && message.parent_tool_use_id === null))) {
            clearTimeout(wakeTimer)
            wakeTimer = undefined
            wakePrepared = false
            const [taskId, owner] = wakeSources.entries().next().value!
            wakeSources.clear()
            const continuation = new EventQueue()
            wake = continuation
            occupancy = undefined
            requestedAt = Date.now()
            if (!await owner.onNativeSubagentContinuation?.(bound, taskId, continuation, true) || closed) return
            this.activeQueue = continuation
          }
          const active = wake ?? following?.queue
          if (following && !following.rootSeen && (message.type === 'assistant' || message.type === 'stream_event')
            && message.parent_tool_use_id === null) {
            following.rootSeen = true
            if (wakeSources.size) following.buffered = []
          }
          if (active && message.type === 'assistant' && message.parent_tool_use_id === null && !message.error) {
            if (message.uuid) wakeProviderTurnId = message.uuid
            readOccupancy(message)
          }
          const report = async (owner: StartTurnInput, event: BackgroundSubagentEvent) => {
            if (following?.input === owner) {
              following.queue.push(event)
              return true
            }
            return await owner.onBackgroundSubagent?.(bound!, event, true) === true
          }
          for (const event of read(message)) {
            if (event.type === 'subagent-update' && pendingTasks.has(event.update.taskId)) {
              const owner = taskOwners.get(event.update.taskId) ?? input
              trackChild(owner, message, event)
              if (!await report(owner, event)) return
              if (message.type === 'system' && message.subtype === 'task_notification') taskOwners.delete(event.update.taskId)
              if (message.type === 'system' && message.subtype === 'task_notification'
                && owner.onNativeSubagentContinuation && rootTasks.delete(event.update.taskId) && message.status === 'completed') {
                wakeSources.set(event.update.taskId, owner)
                wakeTimer ??= setTimeout(() => {
                  wakeSources.clear()
                  wakePrepared = false
                  wakeTimer = undefined
                  if (!pendingTasks.size && !wake && !following) close()
                  else input.onBackgroundSubagentsSettled?.()
                }, 120_000)
                wakeTimer.unref()
              }
              continue
            }
            if (event.type === 'subagent-delta' || event.type === 'tool-call-begin' || event.type === 'tool-call-end') {
              const parent = event.type === 'tool-call-end' ? childCalls.get(event.callId) : event.parentCallId
              const owner = parent && parentOwners.get(parent)
              if (owner) {
                if (event.type === 'tool-call-end') childCalls.delete(event.callId)
                trackChild(owner, message, event)
                if (!await report(owner, event)) return
                continue
              }
            }
            if (!active) continue
            if (following && !following.buffered) trackChild(following.input, message, event)
            if (event.type === 'turn-complete') {
              const costMicros = Math.max(0, event.costMicros - lastCostMicros)
              lastCostMicros = event.costMicros
              const contextUsage = contextAtResult(message)
              const result = { ...event, costMicros, ...(wakeProviderTurnId ? { providerTurnId: wakeProviderTurnId } : {}), ...(contextUsage ? { contextUsage } : {}) }
              occupancy = undefined
              const origin = (message as SDKMessage & { origin?: { kind?: string } }).origin?.kind
              if (following && origin === 'task-notification') {
                if (following.buffered && wakeSources.size === 1) {
                  const [taskId, owner] = wakeSources.entries().next().value!
                  deferredWake = { taskId, owner, events: [...following.buffered.map(frame => frame.event), result] }
                }
                else if (!following.buffered) {
                  // A result tagged as a native wake cannot finish the user's turn.
                  active.finish({ type: 'error', message: 'Claude reported a background result while the new prompt was starting.' })
                  return
                }
                wakeSources.clear()
                following.rootSeen = false
                following.buffered = undefined
                wakeProviderTurnId = undefined
                continue
              }
              if (following?.buffered) {
                for (const buffered of following.buffered) {
                  trackChild(following.input, buffered.message, buffered.event)
                  active.push(buffered.event)
                }
              }
              active.finish(result)
              if (this.activeQueue === active) this.activeQueue = null
              this.releasePending(active)
              const settled = following?.input.waitForHostSettlement
              wake = undefined
              following = undefined
              wakeProviderTurnId = undefined
              if (settled && !await settled()) return
              if (deferredWake) {
                const { taskId, owner, events } = deferredWake
                const replay = (async function* () { yield* events })()
                if (!await owner.onNativeSubagentContinuation?.(bound, taskId, replay, true)) return
                deferredWake = undefined
              }
            }
            else if (event.type === 'error') {
              active.finish(event)
              return
            }
            else if (following?.buffered) following.buffered.push({ message, event })
            else active.push(event)
          }
          if (!pendingTasks.size && !wake && !following && wakeSources.size !== 1) return
          continue
        }
        if ((input.requireResume || input.resumeSessionAt) && 'session_id' in message && message.session_id !== bound) {
          const message = input.resumeSessionAt ? 'Claude Code opened a different conversation. Check the selected account before retrying the saved rewind point.'
            : 'Claude Code opened a different conversation. Send again to continue in a fresh conversation.'
          queue.finish({ type: 'error', message })
          return
        }
        if (!announcedBinding && 'session_id' in message && message.session_id && (!bound || (!compacting && message.session_id === bound))) {
          bound = message.session_id
          announcedBinding = true
          queue.push({ type: 'session-bound', providerSessionId: bound })
        }

        if (message.type === 'system' && message.subtype === 'init' && Array.isArray(message.skills)) this.skills = message.skills
        if (message.type === 'system' && message.subtype === 'init')
          checkMcpSignIns = !compacting && (message.mcp_servers ?? []).some(({ name, status }) => (status === 'pending' || status === 'needs-auth') && !name.startsWith('claude.ai '))
        if (compacting && message.type === 'system' && message.subtype === 'compact_boundary') compacted = true
        if (!compacting && message.type === 'assistant' && message.session_id === bound
          && message.parent_tool_use_id === null && message.uuid && !message.error)
          providerTurnId = message.uuid
        if (!compacting && message.type === 'assistant' && message.parent_tool_use_id === null) readOccupancy(message)
        for (const event of read(message)) {
          if (background && 'session_id' in message && message.session_id === bound) trackChild(input, message, event)
          if (event.type === 'turn-complete') {
            const contextUsage = contextAtResult(message)
            if (checkMcpSignIns) {
              for (const server of await serversNeedingSignIn(run)) queue.push({ type: 'mcp-sign-in', server })
            }
            queue.finish(!compacting ? { ...event, ...(providerTurnId ? { providerTurnId } : {}), ...(contextUsage ? { contextUsage } : {}) } : compacted
              ? { ...event, contextCompacted: true }
              : { type: 'error', message: 'Claude Code finished without confirming context compaction.' })
            if (background && bound && pendingTasks.size) {
              lastCostMicros = event.costMicros
              rootFinished = true
              this.releasePending(queue)
              this.closeBackground = close
              this.backgroundPrompt = retainedPrompt
              continue messages
            }
            return
          }
          if (event.type === 'error') {
            queue.finish(event)
            return
          }
          if (event.type === 'tool-call-begin' && event.toolName === historyToolName) {
            queue.push({ ...event, toolName: handoffHistoryTool.label })
          }
          else if (!compacting || (event.type !== 'assistant-delta' && event.type !== 'subagent-delta')) queue.push(event)
        }
      }
      queue.finish({ type: 'error', message: 'Claude Code ended before reporting a turn result.' })
    }
    catch (error) {
      queue.finish({ type: 'error', message: error instanceof Error ? error.message : String(error) })
    }
    finally {
      this.releasePending(queue)
      close()
      if (this.running === run) this.running = null
      if (this.activeQueue === queue) this.activeQueue = null
    }
  }

  /** Sign in through a connection of its own, since a turn's connection ends with the turn. */
  async signInToMcpServer(server: string): Promise<McpSignIn> {
    const abort = new AbortController()
    const query = this.queryFactory ?? (await import('@anthropic-ai/claude-agent-sdk')).query
    const { canUseTool: _tools, onElicitation: _elicitation, includePartialMessages: _partial, ...options } = this.options(() => new EventQueue())
    const run = query({
      // Keep the connection open without sending a message.
      // eslint-disable-next-line require-yield
      prompt: (async function* (): AsyncGenerator<SDKUserMessage> {
        await waitForAbortSignal(abort.signal)
      })(),
      options: { ...options, abortController: abort, persistSession: false },
    }) as SignInQuery
    const close = async () => {
      abort.abort()
      run.close()
    }
    const connected = async () => (await within(run.mcpServerStatus(), 5000))?.find(status => status.name === server)?.status === 'connected'
    try {
      const reply = await within(run.mcpAuthenticate(server), 30_000)
      if (!reply) throw new McpSignInError(`Claude Code could not start the sign-in to ${server}.`)
      return {
        authorizationUrl: reply.requiresUserAction && reply.authUrl ? authorizationPage(reply.authUrl, 'Claude Code', server) : null,
        signedIn: () => connected().catch(() => false),
        complete: async (address) => {
          if (await connected().catch(() => false)) return
          let pasted: string
          try { pasted = pastedUrl(address).href }
          catch { throw new McpSignInError('That is not an address. Paste the whole address from your browser.') }
          try { await run.mcpSubmitOAuthCallbackUrl(server, pasted) }
          catch { throw new McpSignInError('Claude Code did not accept that address. Paste the address your browser went to after you approved, or start again.') }
          // Claude Code reconnects after its own callback page, but not after a pasted address.
          await within(run.reconnectMcpServer(server), 30_000).catch(() => {})
          if (!await connected().catch(() => false)) throw new McpSignInError(`Claude Code did not finish the sign-in to ${server}. Start again.`)
        },
        close,
      }
    }
    catch (error) {
      await close()
      throw error instanceof McpSignInError ? error : new McpSignInError(`Claude Code could not start the sign-in to ${server}.`)
    }
  }

  async interrupt(): Promise<void> {
    // Interrupting when nothing runs is a no-op, not an error: the user pressed
    // stop just as the turn finished.
    const queue = this.activeQueue
    if (!queue || queue.closed) return
    const run = this.running
    queue.finish()
    this.releasePending(queue)
    // A rejection means the turn ended between the check and the call. No answer
    // means the process hangs, and it would keep working out of sight.
    if (run && !await settledWithin(run.interrupt(), STOP_TIMEOUT)) run.close()
  }

  async respondApproval(requestId: string, allow: boolean, reason?: string, choice?: ApprovalSelection): Promise<void> {
    const mcp = this.mcpConsents.get(requestId)
    if (mcp) {
      mcp.resolve(allow ? mcp.acceptance : { action: choice?.decision === 'cancelled' ? 'cancel' : 'decline' })
      return
    }
    const waiter = this.pending.get(requestId)
    if (!waiter?.approval) return
    const selected = offeredToolApproval(waiter.approval.choices, choice ?? { decision: allow ? 'allowed' : 'denied', scope: 'once' })
    const scoped = selected?.scope === 'session'
    const cancelled = selected?.decision === 'cancelled' || !selected
    waiter.resolve(selected?.decision === 'allowed'
      ? {
          behavior: 'allow', updatedInput: waiter.input, toolUseID: waiter.toolUseID,
          decisionClassification: scoped ? 'user_permanent' : 'user_temporary',
          ...(scoped ? { updatedPermissions: waiter.approval.sessionRules } : {}),
        }
      : {
          behavior: 'deny', message: reason ?? (cancelled ? 'User cancelled tool execution.' : 'User denied tool execution.'),
          toolUseID: waiter.toolUseID, decisionClassification: 'user_reject',
          ...(cancelled ? { interrupt: true } : {}),
        })
  }

  async respondInput(requestId: string, answers: InputAnswer[] | null): Promise<void> {
    const waiter = this.pending.get(requestId)
    if (waiter?.kind !== 'input') throw new Error('Claude Code is no longer waiting for this answer.')
    waiter.resolve(answers === null
      ? { behavior: 'deny', message: 'The user declined to answer.' }
      : {
          behavior: 'allow',
          updatedInput: {
            questions: waiter.input.questions,
            answers: Object.fromEntries(answers.map(({ questionId, values }) => [questionId, values.join(', ')])),
          },
          toolUseID: waiter.toolUseID,
        })
  }

  private releasePending(queue: EventQueue): void {
    for (const waiter of this.pending.values()) {
      if (waiter.queue === queue) waiter.resolve({ behavior: 'deny', message: 'The turn ended.' })
    }
    for (const waiter of this.mcpConsents.values()) {
      if (waiter.queue === queue) waiter.resolve({ action: 'cancel' })
    }
  }

  async stop(): Promise<void> {
    this.historyAbort?.abort(new Error('The conversation history request was stopped.'))
    if (this.closeBackground) {
      this.closeBackground()
      return
    }
    const run = this.running
    await this.interrupt()
    run?.close()
  }
}

/**
 * SDK message → provider events.
 *
 * Pure and exported so the mapping is testable without spawning Claude Code —
 * which is the difference between a driver bug being reproducible and not.
 */
/**
 * The allowance a Claude account ran out of. Claude reports it beside the
 * failed turn, and repeats it on each reply it refused.
 */
export function claudeUsageLimit(message: SDKMessage): UsageLimitStop | null | undefined {
  const refused = (message as { api_error_params?: { rate_limit_info?: SDKRateLimitInfo } }).api_error_params?.rate_limit_info
  const info = message.type === 'rate_limit_event' ? message.rate_limit_info : refused
  if (!info) return undefined
  if (info.status !== 'rejected' || info.isUsingOverage) return null
  const resetsAt = typeof info.resetsAt === 'number' ? info.resetsAt * 1000 : undefined
  return resetsAt !== undefined && Number.isSafeInteger(resetsAt) && resetsAt > 0 ? { resetsAt } : {}
}

export function translate(message: SDKMessage): ProviderEvent[] {
  switch (message.type) {
    case 'stream_event': {
      // The delta stream. `text_delta` is the only part the transcript needs;
      // thinking and tool-input deltas are surfaced through their own events.
      const event = message.event
      // Claude may omit partial frames for children. Their full assistant
      // messages below are authoritative and avoid duplicating child text.
      if (!message.parent_tool_use_id && event.type === 'content_block_delta' && event.delta.type === 'text_delta')
        return [{ type: 'assistant-delta', text: event.delta.text }]
      return []
    }

    case 'assistant': {
      const out: ProviderEvent[] = []
      for (const block of message.message.content) {
        if (block.type === 'tool_use') {
          out.push({
            type: 'tool-call-begin',
            callId: block.id,
            toolName: block.name,
            args: block.input,
            ...(message.parent_tool_use_id ? { parentCallId: message.parent_tool_use_id } : {}),
          })
        }
      }
      if (message.parent_tool_use_id && !message.error) {
        const text = message.message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n\n')
        if (text.trim()) out.push({ type: 'subagent-delta', parentCallId: message.parent_tool_use_id, text: text + '\n\n' })
      }
      // Root text already arrived through includePartialMessages.
      return out
    }

    case 'user': {
      const out: ProviderEvent[] = []
      const content = message.message.content
      if (Array.isArray(content)) {
        for (const block of content) {
          if (typeof block === 'object' && block !== null && 'type' in block && block.type === 'tool_result') {
            const result = block as { tool_use_id?: string, is_error?: boolean }
            if (result.tool_use_id) {
              out.push({
                type: 'tool-call-end',
                callId: result.tool_use_id,
                ok: result.is_error !== true,
              })
            }
          }
        }
      }
      return out
    }

    case 'system': {
      switch (message.subtype) {
        case 'task_started':
          if (message.skip_transcript || (message.task_type && message.task_type !== 'local_agent')) return []
          return [{ type: 'subagent-update', update: {
            kind: 'started', taskId: message.task_id, providerSessionId: message.session_id,
            parentCallId: message.tool_use_id, title: message.description,
          } }]
        case 'task_progress':
        case 'task_notification':
          return [{ type: 'subagent-update', update: {
            kind: 'changed', taskId: message.task_id, providerSessionId: message.session_id,
            parentCallId: message.tool_use_id, summary: message.summary,
            ...(message.subtype === 'task_progress' ? { title: message.description } : { status: message.status }),
          } }]
        case 'task_updated':
          return [{ type: 'subagent-update', update: {
            kind: 'changed', taskId: message.task_id, providerSessionId: message.session_id,
            title: message.patch.description, status: message.patch.status === 'killed' ? 'stopped' : message.patch.status,
          } }]
        default:
          return []
      }
    }

    case 'result': {
      // `subtype` is not the verdict. A model that does not exist returns
      // `subtype: 'success'` with `is_error: true` and a 404 — reading only the
      // subtype recorded that turn as a completion with zero tokens, so the
      // transcript showed a turn that finished and said nothing.
      const failed = (message as { is_error?: boolean }).is_error === true
      if (message.subtype === 'success' && !failed) {
        // Claude reports cached input beside `input_tokens`, not inside it.
        const cacheRead = message.usage.cache_read_input_tokens ?? 0
        const cacheWrite = message.usage.cache_creation_input_tokens ?? 0
        return [{
          type: 'turn-complete',
          tokensIn: (message.usage.input_tokens ?? 0) + cacheRead + cacheWrite,
          tokensOut: message.usage.output_tokens ?? 0,
          ...(cacheRead ? { cacheRead } : {}),
          ...(cacheWrite ? { cacheWrite } : {}),
          costMicros: toMicros(message.total_cost_usd ?? 0),
          ...(typeof message.result === 'string' && message.result.trim() ? { finalResponse: message.result } : {}),
        }]
      }
      // `result` carries the sentence a user can act on ("it may not exist or
      // you may not have access to it"); the subtype is only a category.
      const detail = typeof (message as { result?: unknown }).result === 'string'
        ? (message as { result: string }).result
        : `turn failed: ${message.subtype}`
      return [{ type: 'error', message: detail }]
    }

    default:
      // The union is wide and grows; anything without a contract event is not
      // an error, it is simply not something the engine models.
      return []
  }
}

/** How long the account check may take before it is reported as a failure. */
export const claudeProbeTimeoutMs = 25_000

/**
 * What a failed account check means, in the words the UI shows.
 *
 * Separate from the probe so each outcome can be verified without waiting out
 * the deadline or arranging a broken SDK: a missing executable, a check that
 * ran out of time, and an initialization that failed for its own reasons are
 * three different things to tell someone, and only the first two are
 * actionable. No path is named, because these reach the client through the
 * provider catalog, which carries no account binary or home paths.
 */
export function claudeProbeFailure(error: unknown, timedOut: boolean): ProbeResult {
  if (timedOut)
    return { status: 'failed', message: `Claude Code did not report account status within ${claudeProbeTimeoutMs / 1000} seconds.` }
  const message = error instanceof Error ? error.message : String(error)
  if (/ENOENT|not found|no such file/i.test(message))
    return { status: 'unavailable', message: 'Claude Code executable was not found.' }
  return { status: 'failed', message: 'Claude Code failed to initialize while checking account status.' }
}

/** Claude names its own default as a model, and does not say which effort a model starts with. */
export function claudeModels(models: ModelInfo[]): ProviderModel[] {
  return models.map(model => ({
    id: model.value,
    name: model.displayName || model.value,
    isDefault: model.value === 'default',
    reasoningEfforts: model.supportsEffort ? model.supportedEffortLevels ?? [] : [],
    speedTiers: [],
  }))
}

export const ClaudeDriver: Driver = {
  supportsHandoffHistory: true,
  kind: 'claude',
  generateCommitMessage: generateClaudeCommitMessage,
  generatePullRequestText: generateClaudePullRequestText,
  generateReviewGuide: generateClaudeReviewGuide,
  signInToMcpServer: (config, server) => new ClaudeInstance(config).signInToMcpServer(server),

  /** Read the same Claude account used by the SDK without sending a prompt. */
  async probe(config: DriverConfig, probeOptions?: DriverProbeOptions): Promise<ProbeResult> {
    const abort = new AbortController()
    const deadline = setTimeout(() => abort.abort(), claudeProbeTimeoutMs)
    let run: Query | undefined
    try {
      const { query } = await import('@anthropic-ai/claude-agent-sdk')
      run = query({
        // Keep IPC open for initialization without yielding a user message.
        // eslint-disable-next-line require-yield
        prompt: (async function* (): AsyncGenerator<SDKUserMessage> {
          await waitForAbortSignal(abort.signal)
        })(),
        options: {
          abortController: abort,
          cwd: config.workspacePath,
          pathToClaudeCodeExecutable: claudeExecutable(config.binaryPath),
          persistSession: false,
          settings: { disableAllHooks: true },
          allowedTools: [],
          strictMcpConfig: true,
          mcpServers: {},
          env: {
            ...claudeEnvironment(config),
            ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
            CLAUDE_CODE_AUTO_CONNECT_IDE: '0',
            CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: '1',
          },
        },
      })

      const { account, models, commands } = await run.initializationResult()
      if (claudeAuthStatus(account) === 'unauthenticated')
        return { status: 'unauthenticated', message: 'Run `claude auth login` on this machine.' }
      return { status: 'ready', ...(probeOptions?.includeModels ? { models: claudeModels(models), commands: providerCommands('/', commands) } : {}) }
    }
    catch (error) {
      return claudeProbeFailure(error, abort.signal.aborted)
    }
    finally {
      clearTimeout(deadline)
      abort.abort()
      run?.close()
    }
  },

  async create(config: DriverConfig): Promise<ProviderInstance> {
    return new ClaudeInstance(config)
  },
}
