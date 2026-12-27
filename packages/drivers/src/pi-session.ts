import type { ApprovalSelection, InputAnswer, InputQuestion, ProviderCompaction, ProviderContextUsage } from '@harness/contract'
import type { PiRecord } from './pi-rpc'
import type { DriverConfig, ForkInput, ForkResult, ProviderEvent, ProviderInstance, StartTurnInput } from './types'
import { validInputAnswers } from '@harness/contract'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { EventQueue } from './event-queue'
import { HandoffHistoryAccess } from './handoff-history-access'
import { serveHandoffHistory } from './handoff-history-mcp'
import { handoffHistoryTool } from './handoff-history-tool'
import { isPiDialog, piConfirmationChoices, readPiDialog } from './pi-dialog'
import { piBinary, piEnvironment } from './pi-discovery'
import { activePiBranch, lastPiEntryId, piForkBoundary } from './pi-history'
import { PiConnection, piRecord } from './pi-rpc'
import { createPiToolPolicy, piHistoryToolName } from './pi-tool-policy'
import { PREVIEW_THREAD_ENV } from './preview-owner'

interface PiProcess {
  connection: PiConnection
  policy: Awaited<ReturnType<typeof createPiToolPolicy>>
  sessionFile: string
  confirmed: Set<string>
  baselineModel?: string
  baselineThinking?: string
  appliedModel?: string
  appliedThinking?: string
  contextWindow?: number
  forkBoundary?: string
}

type PiTurnOptions = Pick<StartTurnInput, 'readHandoffHistory' | 'restartContinuation' | 'reportResumedSession'>

type PendingDialog = (
  { kind: 'approval', confirmationKey?: string }
  | { kind: 'input', question: InputQuestion }
) & { expiresAt?: number, timer?: ReturnType<typeof setTimeout> }

interface PiTurn {
  events: EventQueue
  dialogs: Map<string, PendingDialog>
  interrupted: boolean
  prompting: boolean
  agentStarted: boolean
  hadDialog: boolean
  bound: boolean
  finalizing: boolean
  modelFailed: boolean
  assistantResponded?: true
  compacting: boolean
  manualCompaction?: true
  compaction?: ProviderCompaction
  compactError?: string
  liveUsage?: { usedTokens: number, at: number }
  tokensIn: number
  cacheRead: number
  cacheWrite: number
  tokensOut: number
  costMicros: number
  completion: PromiseWithResolvers<void>
}

function nonnegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function sessionFile(value: unknown): string | undefined {
  const path = piRecord(value)?.sessionFile
  return typeof path === 'string' && isAbsolute(path) && path.endsWith('.jsonl') ? resolve(path) : undefined
}

function modelId(state: PiRecord | undefined): string | undefined {
  const model = piRecord(state?.model)
  if (typeof model?.provider === 'string' && typeof model.id === 'string') return `${model.provider}/${model.id}`
}

/** A persistent Pi subprocess using its native session file and blocking tool hook. */
export class PiSession implements ProviderInstance {
  private child?: PiProcess
  private forkConnection?: PiConnection
  private closing?: Promise<void>
  private turn?: PiTurn
  private disposed = false
  private readonly history: HandoffHistoryAccess

  constructor(private readonly config: DriverConfig) {
    this.history = new HandoffHistoryAccess(config.autoApprove === true, (waiting) => {
      this.child?.connection.waitForInput(waiting || Boolean(this.turn?.dialogs.size))
    })
  }

  startTurn(input: StartTurnInput): AsyncIterable<ProviderEvent> {
    return this.runTurn(input.providerSessionId, (child, turn) => this.prompt(child, turn, input), input)
  }

  compact(providerSessionId: string, options?: { customInstructions?: string }): AsyncIterable<ProviderEvent> {
    return this.runTurn(providerSessionId, async (child, turn) => {
      turn.manualCompaction = true
      turn.compacting = true
      const result = await child.connection.request('compact', options?.customInstructions
        ? { customInstructions: options.customInstructions } : {}, 120_000, true)
      if (!turn.compaction) this.recordCompaction(turn, result)
      if (!turn.compaction) throw new Error('Pi did not confirm context compaction.')
      await this.settle(turn)
    })
  }

  private async *runTurn(providerSessionId: string | undefined, run: (child: PiProcess, turn: PiTurn) => Promise<void>,
    options?: PiTurnOptions): AsyncGenerator<ProviderEvent> {
    if (this.disposed || this.turn) {
      yield { type: 'error', message: 'The Pi session is closed or already running a turn.' }
      return
    }
    const turn: PiTurn = {
      events: new EventQueue(),
      dialogs: new Map(),
      interrupted: false,
      prompting: false,
      agentStarted: false,
      hadDialog: false,
      bound: Boolean(providerSessionId && !options?.reportResumedSession && !options?.restartContinuation),
      finalizing: false,
      modelFailed: false,
      compacting: false,
      tokensIn: 0,
      cacheRead: 0,
      cacheWrite: 0,
      tokensOut: 0,
      costMicros: 0,
      completion: Promise.withResolvers<void>(),
    }
    this.turn = turn
    try {
      // Open in parallel with the event consumer. Pi may need an approval before
      // a turn settles, including when its prompt response is delayed.
      const operation = this.runInProcess(providerSessionId, turn, run, options)
      yield* turn.events
      await operation
    }
    finally {
      if (!turn.events.closed) await this.interrupt()
      if (this.turn === turn) this.turn = undefined
    }
  }

  async interrupt(): Promise<void> {
    const turn = this.turn
    if (!turn || turn.events.closed || turn.interrupted) return
    turn.interrupted = true
    this.history.end(turn.events)
    const child = this.child
    if (turn.compacting || turn.manualCompaction) {
      // Pi's generic abort leaves a manual compact running. Terminate the
      // process and reopen the saved conversation on the next turn.
      try {
        await this.closeProcess(true)
      }
      finally {
        this.finish(turn)
      }
      return
    }
    if (!child || (!turn.prompting && !turn.dialogs.size)) {
      this.finish(turn)
      return
    }
    let deadline: ReturnType<typeof setTimeout> | undefined
    try {
      for (const id of turn.dialogs.keys()) {
        await child.connection.send({ type: 'extension_ui_response', id, cancelled: true })
      }
      await child.connection.request('abort', {}, 2000)
      await Promise.race([
        turn.completion.promise,
        new Promise<void>((resolve) => {
          deadline = setTimeout(resolve, 2000)
        }),
      ])
    }
    catch {
      // An ambiguous abort closes the connection before any further prompt.
    }
    finally {
      clearTimeout(deadline)
      if (!turn.events.closed && child === this.child) await this.closeProcess()
      this.finish(turn)
    }
  }

  async respondApproval(requestId: string, allow: boolean, _reason?: string, choice?: ApprovalSelection): Promise<void> {
    if (this.history.respond(requestId, allow, choice)) return
    const turn = this.turn
    const child = this.child
    const pending = turn?.dialogs.get(requestId)
    if (!child || !turn || turn.interrupted || pending?.kind !== 'approval') return
    if (this.expireIfLate(turn, child, requestId, pending)) return
    this.removeDialog(turn, requestId)
    const granted = allow && choice?.scope === 'session' ? pending.confirmationKey : undefined
    if (granted) child.confirmed.add(granted)
    try {
      await child.connection.send({ type: 'extension_ui_response', id: requestId, confirmed: allow })
    }
    catch (error) {
      if (granted) child.confirmed.delete(granted)
      throw error
    }
  }

  async respondInput(requestId: string, answers: InputAnswer[] | null): Promise<void> {
    const turn = this.turn
    const child = this.child
    const pending = turn?.dialogs.get(requestId)
    if (!child || !turn || turn.interrupted || pending?.kind !== 'input') return
    if (answers !== null && !validInputAnswers([pending.question], answers)) return
    if (this.expireIfLate(turn, child, requestId, pending)) return
    this.removeDialog(turn, requestId)
    const value = answers?.[0]?.values[0]
    await child.connection.send({
      type: 'extension_ui_response', id: requestId,
      ...(value === undefined ? { cancelled: true } : { value }),
    })
  }

  async fork(input: ForkInput): Promise<ForkResult | null> {
    if (this.disposed || this.turn || this.forkConnection) throw new Error('Pi is already working or has stopped.')
    const { providerSessionId: source, providerTurnId: target } = input
    if (!target || sessionFile({ sessionFile: source }) !== source) return null
    const origin = await this.forkOrigin(source)
    if (!origin) return null
    const cwd = await realpath(this.config.workspacePath)
    if (this.disposed || this.turn || this.forkConnection) throw new Error('Pi stopped while preparing the fork.')
    const copying = origin !== cwd
    const connection = new PiConnection({
      binary: piBinary(this.config),
      args: ['--mode', 'rpc', copying ? '--fork' : '--session', source,
        '--no-tools', '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-context-files'],
      cwd,
      env: piEnvironment(this.config),
    })
    this.forkConnection = connection
    try {
      const opened = sessionFile(await connection.request('get_state'))
      if (!opened || (copying ? opened === source : opened !== source))
        throw new Error('Pi did not open the expected conversation for forking.')
      const branch = activePiBranch(await connection.request('get_entries'))
      const boundary = branch && piForkBoundary(branch, target)
      if (!boundary) return null

      if (boundary.before || !copying) {
        const result = piRecord(boundary.before
          ? await connection.request('fork', { entryId: boundary.before })
          : await connection.request('clone'))
        if (result?.cancelled !== false) throw new Error('Pi did not finish creating the fork.')
      }
      const destination = sessionFile(await connection.request('get_state'))
      const copied = activePiBranch(await connection.request('get_entries'))
      const confirmed = copied && piForkBoundary(copied, target)
      if (!destination || destination === source || !copied || await this.forkOrigin(destination) !== cwd
        || !confirmed || confirmed.before || confirmed.retained.length !== boundary.retained.length
        || confirmed.retained.some((id, index) => id !== boundary.retained[index]))
        throw new Error('Pi did not preserve the selected response in a separate conversation.')
      if (this.disposed) throw new Error('Pi stopped before publishing the fork.')
      const retained = new Set(copied.map(entry => entry.id))
      return {
        providerSessionId: destination,
        copiedProviderTurnIds: Object.fromEntries((input.inheritedProviderTurnIds ?? [target])
          .filter(id => retained.has(id)).map(id => [id, id])),
      }
    }
    finally {
      await connection.close()
      if (this.forkConnection === connection) this.forkConnection = undefined
    }
  }

  private async forkOrigin(path: string): Promise<string | null> {
    try {
      if (!(await stat(path)).isFile()) return null
      const prefix = await Bun.file(path).slice(0, 65536).text()
      const end = prefix.indexOf('\n')
      if (end === -1) return null
      const header = piRecord(JSON.parse(prefix.slice(0, end)))
      if (header?.type !== 'session' || typeof header.cwd !== 'string' || !isAbsolute(header.cwd)) return null
      return await realpath(header.cwd)
    }
    catch { return null }
  }

  async stop(): Promise<void> {
    this.disposed = true
    const turn = this.turn
    if (turn) {
      turn.interrupted = true
      this.finish(turn)
    }
    await Promise.all([this.closeProcess(turn?.manualCompaction || turn?.compacting), this.forkConnection?.close(true)])
  }

  private async runInProcess(providerSessionId: string | undefined, turn: PiTurn, run: (child: PiProcess, turn: PiTurn) => Promise<void>,
    options?: PiTurnOptions): Promise<void> {
    let child: PiProcess
    try {
      if (options?.restartContinuation && (!providerSessionId || !await this.ownsSession(providerSessionId))) {
        this.finish(turn, { type: 'resume-unavailable' })
        return
      }
      child = await this.openProcess(providerSessionId, turn, Boolean(options?.readHandoffHistory))
    }
    catch {
      if (turn.interrupted) this.finish(turn)
      else if (providerSessionId) this.finish(turn, { type: 'resume-unavailable' })
      else this.finish(turn, { type: 'error', message: 'Could not start Pi with the Harness tool policy. Check the Pi installation and workspace trust.' })
      return
    }
    if (turn.interrupted || this.disposed) return
    try {
      this.bindPersistedSession(turn)
      await run(child, turn)
    }
    catch (error) {
      this.finish(turn, turn.interrupted ? undefined : {
        type: 'error',
        message: turn.compactError ?? (error instanceof Error ? error.message : 'Pi could not run the turn.'),
      })
      // A request timeout can be an accepted prompt whose acknowledgment was lost.
      if ((turn.prompting || turn.compacting) && child === this.child) await this.closeProcess(turn.compacting)
    }
  }

  private async prompt(child: PiProcess, turn: PiTurn, input: StartTurnInput): Promise<void> {
    await this.applySelection(child, input)
    if (turn.interrupted || this.disposed) return
    turn.prompting = true
    this.history.begin(input.readHandoffHistory, turn.events)
    const response = piRecord(await child.connection.request('prompt', { message: input.text }, undefined, true))
    if (response?.disposition === 'handled') await this.settle(turn)
    else if (!turn.finalizing && !turn.agentStarted && (turn.hadDialog || input.text.trimStart().startsWith('/'))) {
      // Pi 0.84.3 acknowledges a handled extension command without a disposition.
      const state = piRecord(await child.connection.request('get_state'))
      if (!turn.agentStarted && !turn.dialogs.size && state?.isStreaming === false
        && state.isCompacting === false && state.pendingMessageCount === 0) await this.settle(turn)
    }
  }

  private async applySelection(child: PiProcess, input: StartTurnInput): Promise<void> {
    const model = input.modelSelection?.model ?? this.config.model
    const effort = input.modelSelection ? input.modelSelection.effort : this.config.reasoningEffort
    const inheritsModel = !model || model === 'default'
    // Restore the original selection after an explicit override. Leave Pi free
    // to choose its current model when the user has never overridden it.
    const target = inheritsModel ? child.appliedModel && child.baselineModel : model
    const level = effort ?? (inheritsModel && child.appliedThinking ? child.baselineThinking : undefined)
    const state = piRecord(await child.connection.request('get_state'))
    let selected = piRecord(state?.model)
    if (target && (modelId(state) !== target || (!level && child.appliedThinking))) {
      const separator = target.indexOf('/')
      if (separator <= 0 || separator === target.length - 1) throw new Error('Choose a Pi model with its provider.')
      selected = piRecord(await child.connection.request('set_model', { provider: target.slice(0, separator), modelId: target.slice(separator + 1) }, undefined, true))
    }
    // set_model chooses its own thinking default before an explicit override.
    if (level) await child.connection.request('set_thinking_level', { level })
    child.appliedModel = inheritsModel ? undefined : model
    child.appliedThinking = effort
    child.contextWindow = tokenCount(selected?.contextWindow) || undefined
  }

  private async ownsSession(path: string): Promise<boolean> {
    const env = piEnvironment(this.config)
    const home = env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), '.pi', 'agent')
    const directory = env.PI_CODING_AGENT_SESSION_DIR?.trim() || join(home, 'sessions')
    const [root, file] = await Promise.all([
      realpath(resolve(this.config.workspacePath, directory)).catch(() => undefined),
      realpath(path).catch(() => undefined),
    ])
    if (!root || !file) return false
    const name = relative(root, file)
    return Boolean(name && name !== '..' && !name.startsWith('..' + sep) && !isAbsolute(name))
  }

  private async openProcess(requestedId: string | undefined, turn: PiTurn, needsHistory: boolean): Promise<PiProcess> {
    if (this.child && (requestedId === undefined || requestedId === this.child.sessionFile)) {
      if (!needsHistory || this.child.policy.history) return this.child
      // The preceding native command may have bound a conversation before
      // portable history was delivered. Reopen it with the tool enabled.
      if (existsSync(this.child.sessionFile)) requestedId = this.child.sessionFile
    }
    await this.closeProcess()
    if (this.disposed || turn.interrupted) throw new Error('Pi stopped during startup.')
    if (requestedId && (sessionFile({ sessionFile: requestedId }) !== requestedId || !(await stat(requestedId)).isFile()))
      throw new Error('The saved Pi session file is unavailable.')
    const history = needsHistory ? await serveHandoffHistory((args, signal) => this.history.call(args, signal)) : undefined
    const policy = await createPiToolPolicy(this.config.autoApprove === true, history).catch((error) => {
      history?.close()
      throw error
    })
    let connection: PiConnection | undefined
    let loaded = false
    try {
      if (this.disposed || turn.interrupted) throw new Error('Pi stopped during startup.')
      connection = new PiConnection({
        binary: piBinary(this.config),
        args: ['--mode', 'rpc', ...(requestedId ? ['--session', requestedId] : []), '--extension', policy.path],
        cwd: this.config.workspacePath,
        env: { ...piEnvironment(this.config), [PREVIEW_THREAD_ENV]: this.config.previewOwner },
        onEvent: (event) => {
          if (policy.ready(event)) loaded = true
          else if (connection && connection === this.child?.connection) this.receive(event, this.child)
        },
        onClose: () => {
          if (connection !== this.child?.connection) return
          this.child = undefined
          void policy.dispose().catch(() => {})
          if (this.turn?.prompting && !this.turn.finalizing)
            this.finish(this.turn, { type: 'error', message: 'Pi disconnected while processing the prompt.' })
        },
      })
      const state = piRecord(await connection.request('get_state', {}, 5000))
      const path = sessionFile(state)
      if (!loaded || !path || (requestedId && requestedId !== path) || this.disposed || turn.interrupted)
        throw new Error('Pi did not reopen the expected session with the Harness tool policy.')
      this.child = {
        connection, policy, sessionFile: path, baselineModel: modelId(state), confirmed: new Set(),
        baselineThinking: typeof state?.thinkingLevel === 'string' ? state.thinkingLevel : undefined,
        contextWindow: tokenCount(piRecord(state?.model)?.contextWindow) || undefined,
      }
      return this.child
    }
    catch (error) {
      await connection?.close()
      await policy.dispose()
      throw error
    }
  }

  private receive(event: PiRecord, child: PiProcess): void {
    const turn = this.turn
    if (event.type === 'extension_ui_request') {
      if (turn && !turn.events.closed) this.receiveDialog(event, child, turn)
      else if (isPiDialog(event)) this.cancelDialog(child, event.id)
      return
    }
    if (!turn || (!turn.prompting && !turn.compacting) || turn.events.closed) return
    switch (event.type) {
      case 'agent_start':
        turn.agentStarted = true
        break
      case 'message_update': {
        this.reportLiveUsage(turn, child, tokenCount(piRecord(event.usage)?.totalTokens))
        const update = piRecord(event.assistantMessageEvent)
        if (!turn.interrupted && update?.type === 'text_delta' && typeof update.delta === 'string') {
          if (update.delta.trim()) turn.assistantResponded = true
          turn.events.push({ type: 'assistant-delta', text: update.delta })
        }
        break
      }
      case 'message_end': {
        this.bindPersistedSession(turn)
        const message = piRecord(event.message)
        if (message?.role !== 'assistant') break
        this.addUsage(turn, message.usage)
        turn.modelFailed = message.stopReason === 'error' || message.stopReason === 'aborted'
        break
      }
      case 'tool_execution_start':
        if (!turn.interrupted && typeof event.toolCallId === 'string' && typeof event.toolName === 'string')
          turn.events.push({ type: 'tool-call-begin', callId: event.toolCallId,
            toolName: child.policy.history && event.toolName === piHistoryToolName ? handoffHistoryTool.label : event.toolName,
            args: event.args })
        break
      case 'tool_execution_end':
        if (!turn.interrupted && typeof event.toolCallId === 'string')
          turn.events.push({ type: 'tool-call-end', callId: event.toolCallId, ok: event.isError !== true })
        break
      case 'compaction_start':
        turn.compacting = true
        break
      case 'compaction_end': {
        turn.compacting = false
        if (event.aborted !== true) this.recordCompaction(turn, event.result)
        if (event.willRetry === true && event.result) turn.modelFailed = false
        if (event.reason === 'manual' && typeof event.errorMessage === 'string') {
          if (event.errorMessage.includes('Nothing to compact')) turn.compactError = 'Pi needs more conversation history before it can compact.'
          else if (event.errorMessage.includes('Already compacted')) turn.compactError = 'Pi already compacted this conversation. Send another message before compacting again.'
        }
        this.reportLiveUsage(turn, child, turn.compaction?.estimatedTokensAfter, true)
        break
      }
      case 'agent_settled':
        void this.settle(turn, event.aborted === true)
        break
    }
  }

  private receiveDialog(event: PiRecord, child: PiProcess, turn: PiTurn): void {
    if (!isPiDialog(event) || turn.dialogs.has(event.id)) return
    if (turn.interrupted) {
      this.cancelDialog(child, event.id)
      return
    }
    const policyRequest = child.policy.approval(event)
    if (policyRequest) {
      this.trackDialog(turn, child, event.id, { kind: 'approval' }, event.timeout)
      turn.events.push({ type: 'approval-request', ...policyRequest })
      return
    }
    const dialog = readPiDialog(event)
    if (!dialog || (typeof event.timeout === 'number' && event.timeout < 0)) {
      this.cancelDialog(child, event.id)
      return
    }
    turn.hadDialog = true
    if (dialog.kind === 'input') {
      this.trackDialog(turn, child, event.id, { kind: 'input', question: dialog.question }, event.timeout)
      turn.events.push({ type: 'input-request', requestId: event.id, questions: [dialog.question] })
      return
    }
    const confirmationKey = createHash('sha256').update(JSON.stringify([event.title, event.message])).digest('hex')
    if (child.confirmed.has(confirmationKey)) {
      void child.connection.send({ type: 'extension_ui_response', id: event.id, confirmed: true }).catch(() => {})
      return
    }
    this.trackDialog(turn, child, event.id, { kind: 'approval', confirmationKey }, event.timeout)
    turn.events.push({ type: 'approval-request', requestId: event.id, toolName: dialog.title,
      args: {}, detail: dialog.detail, choices: piConfirmationChoices })
  }

  private trackDialog(turn: PiTurn, child: PiProcess, id: string, pending: PendingDialog, timeout: unknown): void {
    if (typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0) {
      const delay = Math.min(timeout, 2_147_483_647)
      pending.expiresAt = Date.now() + delay
      pending.timer = setTimeout(() => this.expireDialog(turn, child, id), delay)
    }
    turn.dialogs.set(id, pending)
    child.connection.waitForInput(true)
  }

  private removeDialog(turn: PiTurn, id: string): PendingDialog | undefined {
    const pending = turn.dialogs.get(id)
    if (pending) {
      clearTimeout(pending.timer)
      turn.dialogs.delete(id)
      if (!turn.dialogs.size) this.child?.connection.waitForInput(this.history.waiting)
    }
    return pending
  }

  private expireIfLate(turn: PiTurn, child: PiProcess, id: string, pending: PendingDialog): boolean {
    if (pending.expiresAt === undefined || pending.expiresAt > Date.now()) return false
    this.expireDialog(turn, child, id)
    return true
  }

  private expireDialog(turn: PiTurn, child: PiProcess, id: string): void {
    const pending = this.removeDialog(turn, id)
    if (!pending) return
    this.cancelDialog(child, id)
    turn.events.push({ type: pending.kind === 'approval' ? 'approval-cancelled' : 'input-cancelled', requestId: id })
  }

  private cancelDialog(child: PiProcess, id: string): void {
    void child.connection.send({ type: 'extension_ui_response', id, cancelled: true }).catch(() => {})
  }

  private addUsage(turn: PiTurn, raw: unknown): void {
    const usage = piRecord(raw)
    turn.tokensIn += nonnegative(usage?.input) + nonnegative(usage?.cacheRead) + nonnegative(usage?.cacheWrite)
    turn.cacheRead += nonnegative(usage?.cacheRead)
    turn.cacheWrite += nonnegative(usage?.cacheWrite)
    turn.tokensOut += nonnegative(usage?.output)
    turn.costMicros += Math.round(nonnegative(piRecord(usage?.cost)?.total) * 1_000_000)
  }

  private recordCompaction(turn: PiTurn, raw: unknown): void {
    const result = piRecord(raw)
    if (typeof result?.summary !== 'string' || typeof result.firstKeptEntryId !== 'string') return
    const tokensBefore = tokenCount(result.tokensBefore)
    const estimatedTokensAfter = tokenCount(result.estimatedTokensAfter)
    turn.compaction = {
      summary: result.summary,
      ...(tokensBefore === undefined ? {} : { tokensBefore }),
      ...(estimatedTokensAfter === undefined ? {} : { estimatedTokensAfter }),
    }
    this.addUsage(turn, result.usage)
  }

  private reportLiveUsage(turn: PiTurn, child: PiProcess, usedTokens?: number, force = false): void {
    if (turn.interrupted || turn.finalizing || usedTokens === undefined || (!force && !usedTokens) || !child.contextWindow) return
    const now = Date.now()
    if (turn.liveUsage?.usedTokens === usedTokens || (!force && turn.liveUsage && now - turn.liveUsage.at < 250)) return
    turn.liveUsage = { usedTokens, at: now }
    turn.events.push({ type: 'context-usage', usage: { usedTokens, maxTokens: child.contextWindow } })
  }

  private async contextUsage(turn: PiTurn): Promise<ProviderContextUsage | undefined> {
    const stats = await this.child?.connection.request('get_session_stats', {}, 2000).catch(() => undefined)
    const context = piRecord(piRecord(stats)?.contextUsage)
    const usedTokens = tokenCount(context?.tokens) ?? turn.compaction?.estimatedTokensAfter
    const maxTokens = tokenCount(context?.contextWindow) || this.child?.contextWindow
    if (usedTokens !== undefined && maxTokens) return { usedTokens, maxTokens }
  }

  private async settle(turn: PiTurn, aborted = false): Promise<void> {
    if (turn.finalizing) return
    turn.finalizing = true
    this.history.end(turn.events)
    this.bindPersistedSession(turn)
    if (turn.interrupted) this.finish(turn)
    else if (turn.modelFailed || aborted) this.finish(turn, { type: 'error', message: 'Pi could not complete the response. Check its selected model and login.' })
    else {
      const [contextUsage, providerTurnId] = await Promise.all([
        this.contextUsage(turn), turn.assistantResponded ? this.captureForkBoundary() : undefined,
      ])
      this.finish(turn, turn.interrupted ? undefined : {
        type: 'turn-complete', tokensIn: turn.tokensIn, tokensOut: turn.tokensOut,
        ...(turn.cacheRead ? { cacheRead: turn.cacheRead } : {}), ...(turn.cacheWrite ? { cacheWrite: turn.cacheWrite } : {}), costMicros: turn.costMicros,
        ...(turn.compaction ? { contextCompacted: true, contextCompaction: turn.compaction } : {}),
        ...(contextUsage ? { contextUsage } : {}),
        ...(providerTurnId ? { providerTurnId } : {}),
      })
    }
  }

  private async captureForkBoundary(): Promise<string | undefined> {
    const child = this.child
    if (!child) return
    const cursor = await lastPiEntryId(child.sessionFile)
    if (!cursor || cursor === child.forkBoundary) return
    const listing = piRecord(await child.connection.request('get_entries', { since: cursor }, 3000).catch(() => undefined))
    if (listing?.leafId !== cursor || !Array.isArray(listing.entries) || listing.entries.length) return
    child.forkBoundary = cursor
    return cursor
  }

  private bindPersistedSession(turn: PiTurn): void {
    const path = this.child?.sessionFile
    // Pi reserves a filename immediately but can finish an extension command
    // before writing any native history. Such a turn has no file to resume.
    if (turn.bound || !path || !existsSync(path)) return
    turn.bound = true
    turn.events.push({ type: 'session-bound', providerSessionId: path })
  }

  private finish(turn: PiTurn, event?: ProviderEvent): void {
    this.history.end(turn.events)
    for (const requestId of turn.dialogs.keys()) {
      const pending = this.removeDialog(turn, requestId)
      turn.events.push({ type: pending?.kind === 'input' ? 'input-cancelled' : 'approval-cancelled', requestId })
    }
    turn.events.finish(event)
    turn.completion.resolve()
  }

  private async closeProcess(terminate = false): Promise<void> {
    const child = this.child
    this.child = undefined
    if (!child) return this.closing
    const closing = child.connection.close(terminate).then(() => child.policy.dispose())
    this.closing = closing
    try {
      await closing
    }
    finally {
      if (this.closing === closing) this.closing = undefined
    }
  }
}
