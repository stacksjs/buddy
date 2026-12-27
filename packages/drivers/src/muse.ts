/**
 * Muse Code driver, over `muse serve`.
 *
 * Muse has no ACP mode, so this maps its own session protocol to provider
 * events. Three rules shape the code:
 * - Only the turn Harness started ends the Harness turn. Muse can start turns
 *   of its own, for example when a sub-agent finishes, and those are followed
 *   but never treated as ours.
 * - Reported cost is a running total for the session, so a turn is charged the
 *   difference.
 * - Muse does not say whether it is signed in. It lists cached models either
 *   way, so a signed-out account shows up on the first message.
 *
 * Ported from packages/provider-muse/src/server/adapter.ts in T3 Code at
 * 54edf6af83e72fefa86c2977afdd762b9075101c. See T3CODE-LICENSE.md.
 */

import type { ApprovalSelection, InputAnswer, InputQuestion, SteeringOutcome, SubagentStatus, ToolApprovalChoice } from '@harness/contract'
import type { BackgroundSubagentEvent, Driver, DriverConfig, DriverProbeOptions, ProbeResult, ProviderEvent, ProviderInstance, StartTurnInput } from './types'
import type { MuseReply } from './muse-host'
import { readFile, realpath } from 'node:fs/promises'
import process from 'node:process'
import { offeredToolApproval } from '@harness/contract'
import { probeBinary } from './cli-driver'
import { EventQueue } from './event-queue'
import { museEnvironment, museErrorMessage, MuseHost } from './muse-host'
import { museApprovalChoices, museChoiceId, museInputAnswers, museInputQuestions, museMcpServers, museModels } from './muse-protocol'

const LOGIN_HINT = 'Run `muse login` on this host, then try again.'
const CATALOG_TIMEOUT = 12_000
const INTERRUPT_TIMEOUT = 5000
/** Muse's own client limits a line to 10 MB, and base64 adds a third. */
const MAX_INLINE_IMAGE_BYTES = 6_000_000

interface MuseItem {
  itemId: string
  kind: string
  revision?: number
  status?: string
  text?: string
  tool?: string
  args?: string
  commandText?: string
  visibleOutput?: string
  objective?: string
  role?: string
  controlStatus?: string
  subagentId?: string
  finalSummary?: string
  result?: { summary?: string }
  outcome?: string
  failureReason?: string
}

interface TrackedItem {
  kind: string
  revision: number
  /** Characters of an assistant message already shown. */
  shown: number
  began: boolean
  ended: boolean
}

interface MuseTurn {
  id: string
  queue: EventQueue
  started: boolean
  settled: PromiseWithResolvers<void>
  tokensIn: number
  cacheRead: number
  cacheWrite: number
  tokensOut: number
  costAtStart: number | undefined
  /** An earlier message in this turn has text, so the next one needs a gap. */
  needsBreak: boolean
  /** How the turn ended, held back while a sub-agent still waits for an approval. */
  ending?: ProviderEvent
}

interface MuseApprovalRequest {
  /** Identifies one step of an approval. A command with several parts asks once for each. */
  requestId: string
  approvalId: string
  requirement: unknown
  toolName: string
  args: unknown
  offered: any[]
  choices: ToolApprovalChoice[]
  answered: boolean
  /** Put in front of the user. One raised between turns waits for the next turn. */
  shown: boolean
}

function parseObject(text: unknown): Record<string, unknown> | undefined {
  if (typeof text !== 'string') return
  try {
    const value = JSON.parse(text)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
  }
  catch {}
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0
}

function subagentStatus({ status, controlStatus }: MuseItem, done: boolean): SubagentStatus {
  switch (status) {
    case undefined:
    case 'inProgress':
      // The item stays open after the answer is in, so it can be sent more work.
      return done || controlStatus === 'resultReady' ? 'completed' : 'running'
    case 'completed': return 'completed'
    case 'cancelled': return 'stopped'
    default: return 'failed'
  }
}

export class MuseInstance implements ProviderInstance {
  private host: MuseHost | undefined
  private sessionId: string | undefined
  private model: string | undefined
  private sentEffort = false
  private queue: EventQueue | undefined
  private turn: MuseTurn | undefined
  private compaction: EventQueue | undefined
  private interrupting: Promise<void> | undefined
  private background: StartTurnInput['onBackgroundSubagent']
  private continuation: StartTurnInput['onNativeSubagentContinuation']
  /** Sub-agent updates still on their way to the host, which has to know a task before a turn can follow from it. */
  private reports: Promise<unknown> = Promise.resolve()
  /** Finished sub-agents whose result can make Muse start a turn, newest last. */
  private finished: string[] = []
  /** The session's running cost. Undefined until a resumed session first reports it. */
  private cost: number | undefined
  /** Turns Muse started by itself that are still running. */
  private readonly nativeTurns = new Set<string>()
  private readonly items = new Map<string, TrackedItem>()
  private readonly subagents = new Map<string, { taskId?: string, parentCallId?: string }>()
  private readonly approvals = new Map<string, MuseApprovalRequest>()
  private readonly inputs = new Map<string, InputQuestion[]>()

  constructor(private readonly config: DriverConfig) {}

  private get fullAccess(): boolean {
    return this.config.permissionMode === 'full-access'
  }

  /** The older host-wide setting accepts requests here and keeps Muse's own sandbox. */
  private get acceptsEverything(): boolean {
    return this.fullAccess || (this.config.permissionMode === undefined && this.config.autoApprove === true)
  }

  private get permissions(): { approvalMode: string, permissionProfile: string } {
    if (this.fullAccess) return { approvalMode: 'allowAll', permissionProfile: ':unrestricted' }
    return { approvalMode: 'promptUnmatched', permissionProfile: this.config.permissionMode === 'auto' ? ':auto-review' : ':ask-me' }
  }

  private async ensureHost(): Promise<MuseHost> {
    if (this.host) return this.host
    // The host has already asked the user to trust this workspace.
    const host = new MuseHost(this.config, ['--trust-workspace', ...(this.fullAccess ? ['--disable-sandbox'] : [])], {
      onNotification: (method, params) => { if (this.host === host) this.onNotification(method, params) },
      onLost: (message) => { if (this.host === host) this.reset({ type: 'error', message }) },
    })
    this.host = host
    try {
      await host.start(['sessionMcp'])
    }
    catch (error) {
      await host.close()
      if (this.host === host) this.host = undefined
      throw error
    }
    return host
  }

  private command(method: string, params: Record<string, unknown>, commandId: string = Bun.randomUUIDv7()): Promise<MuseReply> {
    return this.host?.request(method, { sessionId: this.sessionId, ...params, commandId }) ?? Promise.resolve({ lost: true })
  }

  startTurn(input: StartTurnInput): AsyncIterable<ProviderEvent> {
    return this.operate(queue => this.run(input, queue))
  }

  compact(providerSessionId: string): AsyncIterable<ProviderEvent> {
    return this.operate(queue => this.runCompaction(providerSessionId, queue))
  }

  private operate(run: (queue: EventQueue) => Promise<void>): AsyncIterable<ProviderEvent> {
    const queue = new EventQueue()
    this.queue = queue
    void Promise.resolve(this.interrupting).then(() => queue.closed ? undefined : run(queue)).catch((error: unknown) => {
      queue.finish({ type: 'error', message: error instanceof Error ? error.message : String(error) })
    })
    return queue
  }

  /** Reopen a saved conversation. False means Muse no longer has it. */
  private async resume(host: MuseHost, sessionId: string): Promise<boolean> {
    const { approvalMode, permissionProfile } = this.permissions
    const reply = await this.command('session/resume', { sessionId, excludeItems: true, permissionProfile, ...this.sessionConfig(host) })
    if (reply.lost) throw new Error('Lost the connection to Muse Code.')
    if (reply.error) {
      if (reply.error.data?.kind === 'sessionNotFound' || reply.error.data?.kind === 'notFound') return false
      throw new Error(museErrorMessage(reply.error))
    }
    if (reply.result?.session?.sessionId !== sessionId) throw new Error('Muse Code opened a different conversation.')
    if (reply.result.history?.noneReason === 'projectionUnavailable')
      throw new Error('Muse Code cannot continue this conversation because its live view is unavailable.')
    // A saved conversation keeps its old mode until it is told otherwise, so a
    // refusal here must not leave it running with more access than was chosen.
    const mode = await this.command('session/setApprovalMode', { sessionId, mode: approvalMode })
    if (mode.error || mode.lost) throw new Error(mode.error ? museErrorMessage(mode.error) : 'Lost the connection to Muse Code.')
    this.sessionId = sessionId
    this.model = reply.result.session.modelId ?? undefined
    this.cost = undefined
    return true
  }

  private sessionConfig(host: MuseHost): { config?: { mcpServers: Record<string, unknown> } } {
    const mcpServers = host.acceptsMcpServers ? museMcpServers(this.config.mcpServers) : undefined
    return mcpServers ? { config: { mcpServers } } : {}
  }

  private async run(input: StartTurnInput, queue: EventQueue): Promise<void> {
    const host = await this.ensureHost()
    if (queue.closed) return
    const selection = input.modelSelection ?? { model: this.config.model, effort: this.config.reasoningEffort }
    const model = selection.model && selection.model !== 'default' ? selection.model : undefined

    const opened = this.sessionId !== undefined
    const resumed = !opened && input.providerSessionId !== undefined && await this.resume(host, input.providerSessionId)
    if (queue.closed) return
    // Never answer from an empty conversation in place of the saved one.
    if ((!opened && !resumed && input.providerSessionId)
      || (input.requireResume && input.providerSessionId && this.sessionId !== input.providerSessionId)
      || (input.restartContinuation && !input.providerSessionId)) {
      queue.finish({ type: 'resume-unavailable' })
      return
    }
    const root = await realpath(this.config.workspacePath)
    if (!opened && !resumed) {
      const sessionId = Bun.randomUUIDv7()
      const reply = await this.command('session/start', {
        sessionId, workspaceRoot: root, providerId: 'meta', ...(model ? { modelId: model } : {}), ...this.permissions, ...this.sessionConfig(host),
      })
      if (queue.closed) return
      if (reply.error || reply.lost) throw new Error(reply.error ? museErrorMessage(reply.error) : 'Lost the connection to Muse Code.')
      this.sessionId = sessionId
      this.model = reply.result?.session?.modelId ?? model
      this.cost = 0
    }
    if ((!opened && !resumed) || input.reportResumedSession || input.restartContinuation)
      queue.push({ type: 'session-bound', providerSessionId: this.sessionId! })

    if (model && model !== this.model) {
      const reply = await this.command('session/setModel', { model: { modelId: model, providerId: 'meta' } })
      if (queue.closed) return
      if (reply.error || reply.lost) throw new Error(reply.error ? museErrorMessage(reply.error) : 'Lost the connection to Muse Code.')
      this.model = model
      this.sentEffort = false
    }
    const reasoningEffort = selection.effort ?? (this.sentEffort ? await this.defaultEffort(host) : undefined)
    const content = await this.turnContent(input)
    if (queue.closed) return
    if (selection.effort) this.sentEffort = true

    // The id of the command that starts a turn becomes the id of the turn, so
    // its notifications can be matched even if they arrive before the reply.
    const turn: MuseTurn = {
      id: Bun.randomUUIDv7(), queue, started: false, settled: Promise.withResolvers<void>(),
      tokensIn: 0, tokensOut: 0, cacheRead: 0, cacheWrite: 0, costAtStart: this.cost, needsBreak: false,
    }
    if (this.turn) this.nativeTurns.add(this.turn.id)
    this.turn = turn
    this.background = input.onBackgroundSubagent
    this.continuation = input.onNativeSubagentContinuation
    this.finished = []
    const reply = await this.command('turn/start', {
      input: content, displayText: input.text, workspaceRoots: [root], ifBusy: 'queue', ...(reasoningEffort ? { reasoningEffort } : {}),
    }, turn.id)
    if (this.turn !== turn || reply.lost) return
    if (reply.error || reply.result?.turnId !== turn.id)
      this.settle(turn, { type: 'error', message: reply.error ? museErrorMessage(reply.error) : 'Muse Code started a different turn.' })
  }

  /** An omitted effort may keep the previous one, so going back to the default names it. */
  private async defaultEffort(host: MuseHost): Promise<string | undefined> {
    const reply = await host.request('model/list', {}, CATALOG_TIMEOUT)
    this.sentEffort = false
    const models = museModels(reply.result)
    return models.find(model => this.model ? model.id === this.model : model.isDefault)?.defaultReasoningEffort
  }

  private async turnContent(input: StartTurnInput): Promise<Array<Record<string, unknown>>> {
    const images: Array<Record<string, unknown>> = []
    const paths: string[] = []
    let size = 0
    for (const { path, mimeType } of input.acpImages ?? []) {
      const bytes = await readFile(path).catch(() => {
        throw new Error('An image attachment is unavailable. Attach it again and resend.')
      })
      if (size + bytes.length > MAX_INLINE_IMAGE_BYTES) {
        paths.push('- ' + JSON.stringify(path))
        continue
      }
      size += bytes.length
      images.push({ type: 'image', base64Data: bytes.toString('base64'), mediaType: mimeType })
    }
    const text = [input.text, paths.length ? 'Attached files (host paths):\n' + paths.join('\n') : ''].filter(Boolean).join('\n\n')
    return [...(text || !images.length ? [{ type: 'text', text }] : []), ...images]
  }

  private async runCompaction(providerSessionId: string, queue: EventQueue): Promise<void> {
    const host = await this.ensureHost()
    if (queue.closed) return
    const available = this.sessionId === undefined ? await this.resume(host, providerSessionId) : this.sessionId === providerSessionId
    if (queue.closed) return
    if (!available) {
      queue.finish({ type: 'resume-unavailable' })
      return
    }
    this.compaction = queue
    const reply = await this.command('session/compact', {})
    if (queue.closed || reply.lost) return
    if (reply.error || reply.result?.status !== 'accepted') {
      this.compaction = undefined
      const reason = typeof reply.result?.reason === 'string' ? ` (${reply.result.reason})` : ''
      queue.finish({ type: 'error', message: reply.error ? museErrorMessage(reply.error) : `Muse Code had nothing to compact${reason}.` })
    }
  }

  private onNotification(method: string, params: any): void {
    if (!this.sessionId || params.sessionId !== this.sessionId) return
    switch (method) {
      case 'turn/started':
        if (params.turnId === this.turn?.id) {
          if (this.turn!.started) return
          this.turn!.started = true
          this.turn!.queue.push({ type: 'steering-ready' })
          for (const approval of this.approvals.values()) if (!approval.shown) this.showApproval(approval)
        }
        else if (!this.followNativeTurn(params.turnId)) this.nativeTurns.add(params.turnId)
        return
      case 'turn/completed':
        this.nativeTurns.delete(params.turnId)
        if (this.turn && params.turnId === this.turn.id) {
          const ending = this.terminal(this.turn, params)
          // A sub-agent can outlive the turn and still be waiting for an answer,
          // which can only be given while the turn is open.
          if (params.terminal === 'completed' && this.awaitingAnswer) this.turn.ending = ending
          else this.settle(this.turn, ending)
        }
        return
      case 'item/started':
      case 'item/updated':
      case 'item/completed':
        if (typeof params.item?.itemId === 'string') this.onItem(params.item, method === 'item/completed')
        return
      case 'item/delta': {
        const item = this.items.get(params.itemId)
        if (item?.kind !== 'agentMessage' || typeof params.delta !== 'string' || (params.field !== undefined && params.field !== 'text')) return
        this.say(item, params.delta)
        return
      }
      case 'session/tokenUsage': this.onUsage(params); return
      case 'session/contextUsage':
        if (count(params.usedTokens)) {
          const maxTokens = count(params.windowTokens)
          this.queue?.push({ type: 'context-usage', usage: { usedTokens: count(params.usedTokens), ...(maxTokens ? { maxTokens } : {}) } })
        }
        return
      case 'approval/requested':
      case 'approval/updated': this.onApproval(params); return
      case 'approval/resolved': {
        const approval = this.approvals.get(params.approvalId)
        this.approvals.delete(params.approvalId)
        if (approval && !approval.answered) this.queue?.push({ type: 'approval-cancelled', requestId: approval.requestId })
        this.finishHeldTurn()
        return
      }
      case 'userInput/requested': this.onInput(params); return
      case 'userInput/settled':
        if (this.inputs.delete(params.userInputId)) this.queue?.push({ type: 'input-cancelled', requestId: params.userInputId })
        return
      case 'view/gap':
        this.fail('Muse Code skipped part of its output, so this turn cannot be shown completely. Send another message to continue.')
        return
      case 'session/closed':
        this.fail('Muse Code closed the conversation.')
    }
  }

  private fail(message: string): void {
    const host = this.host
    this.reset({ type: 'error', message })
    void host?.close()
  }

  private terminal(turn: MuseTurn, params: any): ProviderEvent {
    if (params.terminal !== 'completed' && params.terminal !== 'cancelled') {
      const message = params.error ? museErrorMessage(params.error) : typeof params.reason === 'string' && params.reason || 'Muse Code could not finish the turn.'
      const signedOut = params.error?.kind === 'authRequired'
      const resetsAt = params.error?.quota?.resetsAtMs
      return {
        type: 'error',
        message: signedOut ? `${message.replace(/[.\s]+$/u, '')}. ${LOGIN_HINT}` : message,
        ...(params.error?.quota ? { usageLimit: Number.isSafeInteger(resetsAt) ? { resetsAt } : {} } : {}),
      }
    }
    const spent = this.cost !== undefined && turn.costAtStart !== undefined ? this.cost - turn.costAtStart : 0
    return {
      type: 'turn-complete',
      tokensIn: turn.tokensIn || count(params.usage?.inputTokens),
      tokensOut: turn.tokensOut || count(params.usage?.outputTokens),
      ...(turn.cacheRead ? { cacheRead: turn.cacheRead } : {}),
      ...(turn.cacheWrite ? { cacheWrite: turn.cacheWrite } : {}),
      costMicros: Math.max(0, Math.round(spent * 1_000_000)),
    }
  }

  private settle(turn: MuseTurn, event?: ProviderEvent): void {
    if (this.turn !== turn) return
    this.turn = undefined
    this.inputs.clear()
    for (const approval of this.approvals.values()) {
      if (approval.answered) continue
      // Nobody will answer it now, and Muse would wait for that forever.
      this.refuse(approval)
      this.approvals.delete(approval.approvalId)
    }
    turn.queue.finish(event)
    turn.settled.resolve()
  }

  private get awaitingAnswer(): boolean {
    return [...this.approvals.values()].some(approval => approval.shown && !approval.answered)
  }

  private finishHeldTurn(): void {
    if (this.turn?.ending && !this.awaitingAnswer) this.settle(this.turn, this.turn.ending)
  }

  /** Muse starts a turn of its own when a sub-agent reports back after ours. Show it as a turn of the thread. */
  private followNativeTurn(turnId: string): boolean {
    const { continuation, sessionId } = this
    const taskId = this.finished.at(-1)
    if (!continuation || !sessionId || !taskId || this.turn || this.compaction || (this.queue && !this.queue.closed)) return false
    this.finished = []
    const queue = new EventQueue()
    const turn: MuseTurn = {
      id: turnId, queue, started: true, settled: Promise.withResolvers<void>(),
      tokensIn: 0, tokensOut: 0, cacheRead: 0, cacheWrite: 0, costAtStart: this.cost, needsBreak: false,
    }
    this.queue = queue
    this.turn = turn
    void this.reports.then(() => continuation(sessionId, taskId, queue)).catch(() => false).then((followed) => {
      if (followed || this.turn !== turn) return
      this.nativeTurns.add(turnId)
      this.settle(turn)
    })
    return true
  }

  private onUsage(params: any): void {
    const total = params.cumulative?.cost?.usd
    if (typeof total === 'number' && Number.isFinite(total)) {
      this.cost = total
      // A reopened conversation does not say what it had already cost, so its
      // first request is left out instead of charging the whole history again.
      if (this.turn) this.turn.costAtStart ??= total
    }
    if (!this.turn) return
    this.turn.tokensIn += count(params.usage?.inputTokens ?? params.promptTokens)
    this.turn.tokensOut += count(params.usage?.outputTokens)
    this.turn.cacheRead += count(params.usage?.cacheReadTokens ?? params.usage?.cachedTokens)
    this.turn.cacheWrite += count(params.usage?.cacheWriteTokens)
  }

  private say(item: TrackedItem, text: string): void {
    const turn = this.turn
    const first = item.shown === 0
    item.shown += text.length
    if (!text || !turn) return
    // Each message is its own paragraph.
    turn.queue.push({ type: 'assistant-delta', text: first && turn.needsBreak ? `\n\n${text}` : text })
    turn.needsBreak = false
  }

  private onItem(raw: MuseItem, completed: boolean): void {
    const revision = raw.revision ?? 0
    let item = this.items.get(raw.itemId)
    if (item && revision <= item.revision) return
    if (item) item.revision = revision
    else {
      item = { kind: raw.kind, revision, shown: 0, began: false, ended: false }
      this.items.set(raw.itemId, item)
    }
    const done = completed || (raw.status !== undefined && raw.status !== 'inProgress')
    switch (raw.kind) {
      case 'agentMessage':
        if (typeof raw.text === 'string' && raw.text.length > item.shown) this.say(item, raw.text.slice(item.shown))
        if (done && item.shown && this.turn) this.turn.needsBreak = true
        break
      case 'toolCall':
      case 'userShell':
      case 'workflow': this.onTool(raw, item, done); break
      case 'subagent': this.onSubagent(raw, item, done); break
      case 'compaction':
        if (!done || !this.compaction) break
        if (raw.status === 'completed' && (!raw.outcome || raw.outcome === 'compacted'))
          this.compaction.finish({ type: 'turn-complete', tokensIn: 0, tokensOut: 0, costMicros: 0, contextCompacted: true })
        else this.compaction.finish({ type: 'error', message: raw.failureReason || 'Muse Code could not compact the conversation.' })
        this.compaction = undefined
    }
    if (done) item.ended = true
  }

  private onTool(raw: MuseItem, item: TrackedItem, done: boolean): void {
    const args = parseObject(raw.args) ?? (raw.commandText ? { command: raw.commandText } : undefined)
    if (!item.began) {
      // Arguments can still be streaming, and a call is only shown once.
      if (!args && !done && raw.kind === 'toolCall') return
      item.began = true
      this.queue?.push({ type: 'tool-call-begin', callId: raw.itemId, toolName: raw.tool ?? raw.kind, args: args ?? raw.args ?? {} })
    }
    if (!done || item.ended) return
    this.queue?.push({ type: 'tool-call-end', callId: raw.itemId, ok: raw.status === undefined || raw.status === 'completed' })
    if (raw.tool !== 'subagent_spawn') return
    // Only the result of the call names the sub-agent it started.
    const subagentId = parseObject(raw.visibleOutput)?.subagent_id
    if (typeof subagentId !== 'string') return
    const known = this.subagents.get(subagentId)
    this.subagents.set(subagentId, { ...known, parentCallId: raw.itemId })
    if (known?.taskId)
      this.reportSubagent({ type: 'subagent-update', update: { kind: 'changed', taskId: known.taskId, providerSessionId: this.sessionId!, parentCallId: raw.itemId } })
  }

  private onSubagent(raw: MuseItem, item: TrackedItem, done: boolean): void {
    const known = raw.subagentId ? this.subagents.get(raw.subagentId) : undefined
    if (raw.subagentId) this.subagents.set(raw.subagentId, { ...known, taskId: raw.itemId })
    const title = (raw.objective || raw.role)?.slice(0, 500)
    const summary = raw.result?.summary || raw.finalSummary || (done ? raw.failureReason : undefined)
    const common = {
      taskId: raw.itemId, providerSessionId: this.sessionId!,
      ...(known?.parentCallId ? { parentCallId: known.parentCallId } : {}), ...(title ? { title } : {}), ...(summary ? { summary } : {}),
    }
    if (!item.began) {
      item.began = true
      this.reportSubagent({ type: 'subagent-update', update: { kind: 'started', ...common } })
    }
    const status = subagentStatus(raw, done)
    if (done || item.revision > 1)
      this.reportSubagent({ type: 'subagent-update', update: { kind: 'changed', ...common, status } })
    if (status === 'completed' && !this.finished.includes(raw.itemId)) this.finished.push(raw.itemId)
  }

  /** A sub-agent can outlive the turn that started it. */
  private reportSubagent(event: BackgroundSubagentEvent): void {
    if (this.queue && !this.queue.closed) this.queue.push(event)
    else {
      const { background, sessionId } = this
      if (background) this.reports = this.reports.then(() => background(sessionId!, event)).catch(() => {})
    }
  }

  private onApproval(params: any): void {
    const { approvalId } = params
    if (typeof approvalId !== 'string') return
    const previous = this.approvals.get(approvalId)
    const requirement = params.currentRequirementId ?? previous?.requirement
    const requestId = `${approvalId}:${params.currentRequirementId?.sourceIndex ?? 0}`
    if (previous?.requestId === requestId) return
    // An update for an approval that was never shown has nothing to continue.
    if (!previous && params.toolName === undefined && params.rawArgs === undefined && params.subject === undefined) return
    if (previous && !previous.answered) this.queue?.push({ type: 'approval-cancelled', requestId: previous.requestId })

    const offered = Array.isArray(params.availableChoices) ? params.availableChoices : previous?.offered ?? []
    const approval: MuseApprovalRequest = {
      requestId, approvalId, requirement, offered, choices: museApprovalChoices(offered), answered: false, shown: false,
      toolName: params.toolName ?? previous?.toolName ?? params.subject?.kind ?? 'tool',
      args: parseObject(params.rawArgs) ?? previous?.args ?? params.subject ?? {},
    }
    this.approvals.set(approvalId, approval)
    // Sub-agents ask even in full-access mode, so the choice is applied here.
    const once = approval.choices.find(choice => choice.decision === 'allowed' && choice.scope === 'once')
    if (this.acceptsEverything && once) {
      void this.decide(approval, once).catch(() => {})
      return
    }
    if (this.queue && !this.queue.closed) return this.showApproval(approval)
    // Only a turn can show a request, so this one waits for the next.
    const task = this.subagents.get(params.subagentOrigin?.subagentId)
    if (!approval.choices.length || !task?.taskId || !this.background) return this.refuse(approval)
    this.reportSubagent({ type: 'subagent-update', update: {
      kind: 'changed', taskId: task.taskId, providerSessionId: this.sessionId!,
      summary: `Waiting for approval to use ${approval.toolName}. Send a message in the thread to answer it.`,
    } })
  }

  private refuse(approval: MuseApprovalRequest): void {
    const refusal = approval.choices.find(choice => choice.decision !== 'allowed')
    if (refusal) void this.decide(approval, refusal).catch(() => {})
  }

  private showApproval(approval: MuseApprovalRequest): void {
    if (!approval.choices.length) return this.fail('Muse Code asked for an approval Harness cannot show.')
    approval.shown = true
    this.queue!.push({
      type: 'approval-request', requestId: approval.requestId, toolName: approval.toolName, args: approval.args, choices: approval.choices,
      ...(this.takesFeedback(approval, approval.choices.find(choice => choice.decision === 'denied' && choice.scope === 'once')) ? { supportsFeedback: true } : {}),
    })
  }

  private takesFeedback(approval: MuseApprovalRequest, choice: ToolApprovalChoice | undefined): boolean {
    return choice !== undefined && approval.offered.some(offered => offered?.choiceId === museChoiceId(choice) && offered.acceptsFeedback === true)
  }

  private async decide(approval: MuseApprovalRequest, choice: ToolApprovalChoice, feedback?: string): Promise<void> {
    approval.answered = true
    const reply = await this.command('approval/decide', {
      approvalId: approval.approvalId, requirementId: approval.requirement, choiceId: museChoiceId(choice),
      ...(feedback?.trim() && this.takesFeedback(approval, choice) ? { feedback } : {}),
    })
    // Muse can settle or advance a request at the same moment it is answered.
    if (reply.error && !['approvalAlreadyResolved', 'approvalRequirementStale', 'approvalNotFound'].includes(reply.error.data?.kind ?? ''))
      throw new Error(museErrorMessage(reply.error))
  }

  async respondApproval(requestId: string, allow: boolean, reason?: string, selection?: ApprovalSelection): Promise<void> {
    const approval = [...this.approvals.values()].find(candidate => candidate.requestId === requestId && !candidate.answered)
    if (!approval) return
    const choice = offeredToolApproval(approval.choices, selection ?? { decision: allow ? 'allowed' : 'denied', scope: 'once' })
      // Never widen an answer: anything that was not offered becomes a refusal.
      ?? approval.choices.find(candidate => candidate.decision !== 'allowed')
    if (choice) await this.decide(approval, choice, reason)
    else await this.interrupt()
  }

  private onInput(params: any): void {
    const { userInputId } = params
    if (typeof userInputId !== 'string' || this.inputs.has(userInputId)) return
    const questions = Array.isArray(params.questions) ? museInputQuestions(params.questions) : []
    if (!questions.length || !this.queue || this.queue.closed) {
      void this.command('userInput/cancel', { userInputId })
      return
    }
    this.inputs.set(userInputId, questions)
    this.queue.push({ type: 'input-request', requestId: userInputId, questions })
  }

  async respondInput(requestId: string, answers: InputAnswer[] | null): Promise<void> {
    const questions = this.inputs.get(requestId)
    if (!questions) throw new Error('Muse Code is no longer waiting for this answer.')
    const values = answers === null ? undefined : museInputAnswers(questions, answers)
    this.inputs.delete(requestId)
    const reply = values
      ? await this.command('userInput/answer', { userInputId: requestId, answers: values })
      : await this.command('userInput/cancel', { userInputId: requestId })
    if (reply.error && reply.error.data?.kind !== 'userInputAlreadySettled') throw new Error(museErrorMessage(reply.error))
  }

  async steer(text: string): Promise<SteeringOutcome> {
    const turn = this.turn
    if (!turn?.started || this.interrupting) return 'rejected'
    const reply = await this.command('turn/steer', { expectedTurnId: turn.id, input: [{ type: 'text', text }] })
    if (reply.error) return 'rejected'
    return reply.result?.status === 'accepted' && reply.result.turnId === turn.id ? 'delivered' : 'uncertain'
  }

  async interrupt(): Promise<void> {
    const { queue, turn } = this
    if (!queue || queue.closed) return
    // Compaction and startup have no turn to cancel, so the process is closed.
    // The next message opens the saved conversation again.
    if (!turn || turn.queue !== queue) return this.stop()
    this.interrupting ??= this.interruptTurn(turn).finally(() => { this.interrupting = undefined })
    await this.interrupting
  }

  private async interruptTurn(turn: MuseTurn): Promise<void> {
    // Muse finishes its own turns before ours, so they have to stop as well.
    for (const turnId of [...this.nativeTurns, turn.id]) void this.command('turn/interrupt', { turnId })
    const timer = setTimeout(() => { if (this.turn === turn) void this.stop() }, INTERRUPT_TIMEOUT)
    try {
      await turn.settled.promise
    }
    finally {
      clearTimeout(timer)
    }
  }

  private reset(event?: ProviderEvent): void {
    const { turn, queue } = this
    this.host = undefined
    this.sessionId = undefined
    this.model = undefined
    this.sentEffort = false
    this.compaction = undefined
    this.background = undefined
    this.continuation = undefined
    this.finished = []
    this.nativeTurns.clear()
    this.items.clear()
    this.subagents.clear()
    this.approvals.clear()
    this.inputs.clear()
    if (turn) this.settle(turn, event)
    queue?.finish(event)
  }

  async stop(): Promise<void> {
    const host = this.host
    this.reset()
    await host?.close()
  }
}

async function readModels(config: DriverConfig): Promise<ProbeResult['models']> {
  // No session is created: this only reads the catalog.
  const host = new MuseHost(config, ['--disable-shell', '--disable-write', '--no-session-log'])
  try {
    await host.start()
    const reply = await host.request('model/list', {}, CATALOG_TIMEOUT)
    return reply.result ? museModels(reply.result) : undefined
  }
  catch {}
  finally {
    await host.close()
  }
}

export const MuseDriver: Driver = {
  kind: 'muse',
  async probe(config: DriverConfig, options?: DriverProbeOptions): Promise<ProbeResult> {
    const result = await probeBinary(config.binaryPath ?? 'muse', config.home, museEnvironment(config))
    if (result.status !== 'ready' || !options?.includeModels) return result
    const models = await readModels(config)
    if (!models) return { ...result, status: 'failed', message: 'Muse Code did not list its models. Check that `muse serve` starts on this host.' }
    return models.length ? { ...result, models } : { ...result, status: 'unauthenticated', message: `Muse Code listed no models. ${LOGIN_HINT}` }
  },
  create: config => Promise.resolve(new MuseInstance(config)),
}
