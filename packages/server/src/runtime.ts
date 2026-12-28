/**
 * The provider runtime: the reactor that turns intent into a running agent.
 *
 * The engine records that a turn *started*; this is what makes it happen. It
 * consumes the driver's event stream and feeds each event back through
 * `dispatchInternal`, so provider output takes the same ordered path as every
 * other command — one log, one sequence, one audit trail. Nothing here writes
 * state directly.
 *
 * It sits outside the engine on purpose. The engine's reducer must stay pure
 * and replayable; spawning processes is neither.
 */

import type { McpSignIn } from '@harness/drivers'
import { McpSignInError } from '@harness/drivers'
import type { ApprovalSelection, CombinedWorktreeIntent, CommandEnvelope, ComposerAttachment, DriverKind, GitBranchAttempt, HarnessEvent, InputQuestion, InputResponse, PermissionMode, RepositoryCheckpoint, SteeringOutcome } from '@harness/contract'
import type { BackgroundSubagentEvent, ChatGptCredentialStore, Driver, ProviderCommand, ProviderEvent, ProviderInstance, StartTurnInput } from '@harness/drivers'
import type { Engine, HarnessState, SessionState } from '@harness/engine'
import { existsSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { sep } from 'node:path'
import { compactCommand, effectivePermissionMode, inputResponseValues, providerNames, rewindGaps, textWithPromptContext } from '@harness/contract'
import { resolveDriver } from '@harness/drivers'
import { CommandRejected, effectiveClaudeCompaction, InvalidCommand, isolatedRewindScope, providerConversation, threadMcpServers } from '@harness/engine'
import { nestedWorktrees, openCombinedRepository, openCombinedWorktree, planCombinedWorktree, releaseCombinedWorktree } from './combined-worktree'
import type { RepositoryRestoreTarget } from './checkpoint'
import { capture, pruneCheckpoints, restore, restoreRepositories, rewindReference } from './checkpoint'
import { imageContentType } from './composer-attachments'
import { brokenRuntimeRefusal, providerCompatibility } from './provider-compatibility'
import { estimateNativeContext, HandoffCapacityError, handoffHistoryReader, historicalContext } from './handoff'
import { appendReferencedThreadContext } from './referenced-thread-context'
import type { KiroCredentialStore } from './kiro-accounts'
import type { AgentTools } from './agent-tools'
import { agentToolsAddress } from './agent-tools-address'
import { resolveForDriver } from './mcp'
import type { McpAppConnection, McpAppStore } from './mcp-apps'
import type { SavedProviderInstances, SavedProviderLaunch } from './provider-instances'
import { providerLaunchConfig, turnedOffAccount } from './provider-instances'
import { resolveProjectRepository, scanProjectRepositories } from './project-repositories'
import type { ProjectSetupScope } from './project-setup'
import { openScratchWorkspace } from './scratch-workspace'
import * as worktree from './worktree'
import { batchText } from './text-batches'

export interface RuntimeOptions {
  engine: Engine
  /** Injectable so tests bind a fake driver instead of spawning an agent. */
  resolve?: (kind: DriverKind) => Driver | null
  /** Why policy forbids a provider here, checked before every launch. */
  providerRefusal?: (kind: DriverKind) => string | undefined
  savedProviders?: Pick<SavedProviderInstances, 'find' | 'turnedOff'>
  chatGptCredentials?: ChatGptCredentialStore
  kiroCredentials?: KiroCredentialStore
  composerAttachmentPath?: (attachment: ComposerAttachment) => string
  /** Resolve a session's workspace path. Defaults to the projection. */
  workspacePath?: (state: HarnessState, sessionId: number) => string | null
  previewOwner?: (sessionId: number) => string
  agentTools?: Pick<AgentTools, 'connect' | 'disconnect'>
  mcpApps?: Pick<McpAppStore, 'save' | 'notes'>
  combinedWorktreesDirectory: string
  reserveWorktreeSetup?: (scope: ProjectSetupScope, reason?: 'restored') => void
  runWorktreeSetup?: (scope: ProjectSetupScope, signal: AbortSignal) => Promise<string | null>
  now?: () => number
  /** Auto-approve tool calls. Off by default; see PLAN.md §12. */
  autoApprove?: boolean
  permissionCeiling?: PermissionMode
  /**
   * Called with the events each provider dispatch produced.
   *
   * Provider output arrives outside the request path, so nothing in the socket
   * handler would otherwise push it. Without this the transcript only appears
   * once the whole turn ends, which defeats streaming entirely.
   */
  onEvents?: (events: HarnessEvent[]) => void
  onBackgroundSubagentsSettled?: (sessionId: number) => void
}

interface Running {
  instance: ProviderInstance
  /** The MCP servers it was started with. */
  toolsVersion: string
  /** The skills it was started without. */
  hiddenSkills?: string[]
  signInToMcpServer?: (server: string) => Promise<McpSignIn>
  savedLaunch?: SavedProviderLaunch
  kiroCredentialVersion?: string
  claudeAutoCompactAfter?: number
  permissionMode?: PermissionMode
  /** Provider's own session id, so the next turn resumes rather than restarts. */
  providerSessionId?: string
  /** Approval request id → the id the engine assigned, for routing responses. */
  approvals: Map<number, string>
  inputs: Map<string, { providerId: string, questions: InputQuestion[] }>
  turnId?: number
  abandoned: boolean
  /**
   * The user asked to stop the turn that is running.
   *
   * A provider reports an abort as a failure — the Claude SDK ends an
   * interrupted turn with `error_during_execution` — so without this a
   * deliberate stop lands in the log as `session.failed`, and the session reads
   * as broken when it did exactly what it was told.
   */
  interrupted: boolean
}

const unavailableImportedCheckout = 'The imported linked checkout is no longer available. Restore its Git worktree registration to continue.'
let counter = 0
function commandId(prefix: string): string {
  return `${prefix}_${++counter}_${Math.random().toString(36).slice(2, 10)}`
}

/** An agent does not name the skills it was started without, but the thread can still turn them back on. */
function reportedSkills({ instance, hiddenSkills = [] }: Running): string[] {
  const skills = instance.availableSkills?.() ?? []
  return skills.length ? [...new Set([...skills, ...hiddenSkills])] : []
}

/** An agent keeps the skill list its conversation began with, so a change has to be said. */
function hiddenSkillsNote(hidden: string[] = []): string {
  return hidden.length
    ? `The user turned these skills off for this thread. Do not use them or read their files, even if they are listed earlier: ${hidden.join(', ')}. Any other skill is available.`
    : 'The user turned every skill back on for this thread.'
}

export class ProviderRuntime {
  private sessions = new Map<number, Running>()
  private prunedCheckouts = new Set<string>()
  private worktreeCreations = new Map<number, { result: Promise<boolean>, cancel: AbortController }>()

  constructor(private options: RuntimeOptions) {}

  hasBackgroundSubagents(sessionId?: number): boolean {
    if (sessionId !== undefined) return this.sessions.get(sessionId)?.instance.hasBackgroundSubagents?.() === true
    for (const running of this.sessions.values()) {
      if (running.instance.hasBackgroundSubagents?.()) return true
    }
    return false
  }

  canReuseBackgroundQuery(sessionId: number): boolean {
    return this.sessions.get(sessionId)?.instance.canReuseBackgroundQuery?.() === true
  }

  async stopBackgroundSubagents(sessionId: number): Promise<void> {
    if (!this.hasBackgroundSubagents(sessionId)) return
    const turn = this.options.engine.current.sessions.get(sessionId)?.turns.at(-1)
    try {
      await this.stopSession(sessionId)
    }
    finally {
      if (turn?.nativeContinuation && turn.status === 'running')
        await this.emit({ type: 'thread.turn.interrupt', sessionId, turnId: turn.id })
    }
  }

  subagentStopControl(sessionId: number, originTurnId: number, taskId: string) {
    const state = this.options.engine.current
    const session = state.sessions.get(sessionId)
    const running = this.sessions.get(sessionId)
    const turn = session?.turns.at(-1)
    if (session?.driverKind !== 'claude' || session.state === 'stopped' || !running || running.abandoned
      || running.interrupted || !running.instance.stopSubagent || !state.workspaces.get(session.workspaceId)?.trusted
      || !turn?.boundProviderSessionId || turn.boundProviderSessionId !== session.providerSessionId
      || running.providerSessionId !== turn.boundProviderSessionId
      || (turn.status !== 'complete' && (turn.status !== 'running' || running.turnId !== turn.id))) return
    const tasks = session.turns.find(turn => turn.id === originTurnId)?.subagents?.filter(task => task.taskId === taskId)
    const task = tasks?.length === 1 ? tasks[0] : undefined
    if (!task?.parentCallId || task.providerSessionId !== turn.boundProviderSessionId
      || (task.status !== 'running' && task.status !== 'pending')) return

    const launch = { taskId, providerSessionId: task.providerSessionId, parentCallId: task.parentCallId }
    const status = running.instance.subagentStopState?.(launch)
    if (status) return {
      status,
      turnId: turn.id,
      parentCallId: task.parentCallId,
      stop: () => running.instance.stopSubagent!(launch),
    }
  }

  private get now(): () => number {
    return this.options.now ?? (() => Date.now())
  }

  private envelope(command: CommandEnvelope['command']): CommandEnvelope {
    return { id: commandId('prov'), at: this.now(), command }
  }

  private recordSubagentActivity(sessionId: number, turnId: number, event: BackgroundSubagentEvent, backgroundProviderSessionId?: string, retainedQuery?: true): Promise<void> {
    const source = { sessionId, turnId, ...(backgroundProviderSessionId ? { backgroundProviderSessionId } : {}), ...(retainedQuery ? { retainedQuery } : {}) }
    switch (event.type) {
      case 'subagent-update': return this.emit({ ...source, type: 'thread.subagent.update', update: event.update })
      case 'subagent-delta': return this.emit({ ...source, type: 'thread.subagent.delta', parentCallId: event.parentCallId, text: event.text })
      case 'tool-call-begin': return this.emit({ ...source, type: 'thread.tool.call.begin', callId: event.callId,
        toolName: event.toolName, args: event.args, ...(event.parentCallId ? { parentCallId: event.parentCallId } : {}) })
      case 'tool-call-end': return this.emit({ ...source, type: 'thread.tool.call.end', callId: event.callId, ok: event.ok })
    }
  }

  private async record(command: CommandEnvelope['command']): Promise<void> {
    const result = await this.options.engine.dispatchInternal(this.envelope(command))
    if (result.events.length > 0) this.options.onEvents?.(result.events)
  }

  /** Threads with activity the database refused, told once it accepts writes again. */
  private readonly unsaved = new Set<number>()
  private readonly lastCommands = new Map<number, ProviderCommand[]>()
  private readonly lastSkills = new Map<number, string[]>()
  private stopping = false

  /** Dispatch a provider-originated command. A refusal does not stop the agent. */
  private async emit(command: CommandEnvelope['command'] & { sessionId: number }): Promise<void> {
    const { sessionId } = command
    try {
      await this.record(command)
    }
    catch (error) {
      // A reducer that refuses a provider event (a late completion on an
      // interrupted turn, say) is a normal outcome, not a runtime failure.
      // So is one that arrives while the host closes its database.
      if (error instanceof InvalidCommand || error instanceof CommandRejected || this.stopping) return
      // Anything else means part of the thread is missing from its history.
      if (!this.unsaved.has(sessionId)) console.error(`[runtime] could not save ${command.type} for thread ${sessionId}:`, error)
      this.unsaved.add(sessionId)
      return
    }
    if (this.unsaved.delete(sessionId))
      await this.emit({ type: 'thread.notice', sessionId, message: 'Harness could not save some of this thread. Parts of the agent\'s activity may be missing here. The host log has the cause.' })
  }

  private async instanceFor(sessionId: number, driverKind: DriverKind, allowProjectCommands: boolean, restoreMissing = true): Promise<Running | null> {
    const refusedByPolicy = this.options.providerRefusal?.(driverKind)
    if (refusedByPolicy) {
      await this.emit({ type: 'thread.error', sessionId, message: refusedByPolicy })
      return null
    }
    const session = this.options.engine.current.sessions.get(sessionId)
    const workspace = session ? this.options.engine.current.workspaces.get(session.workspaceId) : undefined
    const savedId = session?.providerInstanceId
    const savedLaunch = savedId !== undefined && workspace
      ? this.options.savedProviders?.find(savedId, workspace.profileId, driverKind, workspace.path) ?? undefined
      : undefined
    if (savedId !== undefined && !savedLaunch) {
      const turnedOff = workspace !== undefined
        && (this.options.savedProviders?.turnedOff(savedId, workspace.profileId, driverKind) ?? false)
      await this.emit({
        type: 'thread.error',
        sessionId,
        message: turnedOff ? turnedOffAccount : 'The selected provider account is no longer available. Start a session with another account.',
      })
      return null
    }
    const importedCheckout = session?.importedCheckoutPath
      ? await sessionWorkspacePath(this.options.engine.current, sessionId, this.options.workspacePath) : null
    if (session?.importedCheckoutPath && !importedCheckout) {
      await this.emit({ type: 'thread.error', sessionId, message: unavailableImportedCheckout })
      return null
    }
    if (session?.importedNative && workspace) {
      const { canResumeImportedConversation } = await import('./native-history-scope')
      const project = importedCheckout ?? await sessionWorkspacePath(this.options.engine.current, sessionId, this.options.workspacePath)
      if (!project || !await canResumeImportedConversation(session.importedNative, driverKind, project, savedLaunch)) {
        await this.emit({
          type: 'thread.error',
          sessionId,
          message: 'This imported conversation is unavailable in the selected provider home. Restore the original home or fork the saved history into a new conversation.',
        })
        return null
      }
    }
    const store = this.options.chatGptCredentials
    const clientId = savedLaunch?.chatGptClientId
    if (clientId && (!store || !await store.connected(clientId).catch(() => false))) {
      await this.stopSession(sessionId)
      await this.emit({
        type: 'thread.error',
        sessionId,
        message: 'Reconnect the selected ChatGPT plan on this host before sending another message.',
      })
      return null
    }
    const kiroCredentialId = savedLaunch?.kiroCredentialId
    const kiroConnection = kiroCredentialId
      ? await this.options.kiroCredentials?.connection(kiroCredentialId).catch(() => null) : null
    if (kiroCredentialId && !kiroConnection) {
      await this.stopSession(sessionId)
      await this.emit({
        type: 'thread.error',
        sessionId,
        message: 'Update the Kiro API key for this account on the Harness host.',
      })
      return null
    }

    const claudeAutoCompactAfter = driverKind === 'claude' && session
      ? effectiveClaudeCompaction(this.options.engine.current, session).autoCompactAfter
      : undefined
    if (session?.worktreePath && !await this.ensureWorktree(sessionId, allowProjectCommands, restoreMissing)) return null
    const permissionMode = effectivePermissionMode(driverKind, session?.permissionMode, this.options.permissionCeiling)
    // An agent reads its MCP servers and skills when it starts, so a changed list needs a new process.
    const mcpServerList = session ? threadMcpServers(this.options.engine.current, session).filter(server => server.enabled) : []
    const hiddenSkills = session?.hiddenSkills
    const toolsVersion = JSON.stringify([mcpServerList, hiddenSkills ?? []])
    const existing = this.sessions.get(sessionId)
    if (existing) {
      if (existing.savedLaunch?.binaryPath !== savedLaunch?.binaryPath
        || existing.savedLaunch?.home !== savedLaunch?.home
        || existing.savedLaunch?.codexSharedHome !== savedLaunch?.codexSharedHome
        || existing.savedLaunch?.chatGptClientId !== clientId
        || existing.savedLaunch?.kiroCredentialId !== kiroCredentialId) {
        await this.emit({
          type: 'thread.error',
          sessionId,
          message: 'The provider account settings changed. Start a new session to use the updated account.',
        })
        return null
      }
      if (existing.claudeAutoCompactAfter === claudeAutoCompactAfter
        && existing.kiroCredentialVersion === kiroConnection?.version
        && existing.toolsVersion === toolsVersion
        && existing.permissionMode === permissionMode) return existing
      await this.stopSession(sessionId)
    }

    const resolve = this.options.resolve ?? resolveDriver
    const driver = resolve(driverKind)
    if (!driver) {
      await this.emit({ type: 'thread.error', sessionId, message: `no driver for ${driverKind}` })
      return null
    }

    // Made now rather than at session creation, so a session nobody runs does
    // not leave a checkout behind.
    if (!session?.worktreePath && !await this.ensureWorktree(sessionId, allowProjectCommands, restoreMissing)) return null

    const state = this.options.engine.current
    const workspacePath = importedCheckout ?? await sessionWorkspacePath(state, sessionId, this.options.workspacePath)

    if (!workspacePath) {
      await this.emit({ type: 'thread.error', sessionId, message: 'session has no workspace path' })
      return null
    }

    if (workspace?.scratch) {
      try {
        await openScratchWorkspace(workspacePath)
      }
      catch {
        await this.emit({ type: 'thread.error', sessionId, message: 'Could not open the scratch folder for this session.' })
        return null
      }
    }

    // A workspace can be renamed, unmounted, or cleaned up by the OS between
    // sessions. Agents are spawned with it as their cwd, and a missing cwd
    // surfaces from deep inside the provider as something else entirely — the
    // Claude SDK reports "native binary exists but failed to launch", which
    // sends you to inspect a binary that is perfectly fine.
    if (!existsSync(workspacePath)) {
      await this.emit({
        type: 'thread.error',
        sessionId,
        message: `workspace path no longer exists: ${workspacePath}`,
      })
      return null
    }

    // Probe before creating, so a missing or signed-out CLI surfaces as the fix
    // ("run `codex login`") rather than as an opaque failure part-way through
    // the user's first turn. Probes run once per session, not once per turn.
    let providerConfig
    try {
      providerConfig = store && savedLaunch ? await providerLaunchConfig(store, savedLaunch) : savedLaunch
    }
    catch {
      await this.emit({
        type: 'thread.error',
        sessionId,
        message: 'Could not prepare the private Codex directory for the selected ChatGPT plan.',
      })
      return null
    }
    const launch = {
      ...providerConfig,
      ...(kiroConnection ? { home: kiroConnection.home, kiroApiKey: kiroConnection.apiKey }
        : driverKind === 'kiro' && savedId !== undefined ? { kiroApiKey: null } : {}),
      workspacePath,
      autoApprove: permissionMode === undefined ? this.options.autoApprove : false,
      ...(permissionMode ? { permissionMode } : {}),
      model: session?.model || undefined,
      ...(claudeAutoCompactAfter === undefined ? {} : { claudeAutoCompactAfter }),
      ...(session?.codexTurnOptions ? { codexTurnOptions: session.codexTurnOptions } : {}),
      ...(session?.reasoningEffort ? { reasoningEffort: session.reasoningEffort } : {}),
    }
    const probe = await driver.probe(launch)
    if (probe.status !== 'ready') {
      await this.emit({
        type: 'thread.error',
        sessionId,
        message: probe.message ?? `${driverKind} is ${probe.status}`,
      })
      return null
    }

    // A ready CLI can still be one that cannot run a turn. Codex 0.141.0
    // reported a signed-in account, listed a model, then returned
    // model-not-supported for that model and for the host default (recorded on
    // P11, issue #23). Refusing here, before the process is spawned, is what
    // makes the version the thing the user reads about: let it launch and the
    // same prompt fails from inside the provider naming a model that is not
    // the problem. Only a `broken` rating refuses; an older version Harness
    // merely does not support is reported in Providers and left to the user.
    const refusal = brokenRuntimeRefusal({
      name: providerNames[driverKind] ?? driverKind,
      version: probe.version,
      advisory: providerCompatibility(driverKind, probe.version),
    })
    if (refusal) {
      await this.emit({ type: 'thread.error', sessionId, message: refusal })
      return null
    }

    // A project's tools belong to its profile, so every thread starts with the
    // same ones. A thread can turn one on or off for itself.
    const { servers, unavailable } = await resolveForDriver(mcpServerList)
    for (const server of unavailable) {
      await this.emit({
        type: 'thread.notice',
        sessionId,
        message: `Continuing without the MCP server "${server.name}". Harness could not read ${server.missing.map(ref => ref.raw).join(', ')} on its host.`,
      })
    }

    if (!this.options.engine.current.sessions.has(sessionId)) return null
    // Harness hosts this one, and gives each agent an address and token of its own.
    const mcpServers = servers.flatMap(server => server.type === 'stdio' || server.url !== agentToolsAddress ? [server]
      : this.options.agentTools ? [this.options.agentTools.connect(sessionId, server.name)] : [])
    const config = { ...launch, mcpServers, ...(hiddenSkills ? { hiddenSkills } : {}), previewOwner: this.options.previewOwner?.(sessionId) }
    const instance = await driver.create(config)
    if (!this.options.engine.current.sessions.has(sessionId)) {
      await instance.stop().catch(() => {})
      return null
    }
    const running: Running = {
      instance,
      toolsVersion,
      ...(hiddenSkills ? { hiddenSkills } : {}),
      ...(driver.signInToMcpServer ? { signInToMcpServer: (server: string) => driver.signInToMcpServer!(config, server) } : {}),
      ...(permissionMode ? { permissionMode } : {}),
      ...(savedLaunch ? { savedLaunch } : {}),
      ...(kiroConnection ? { kiroCredentialVersion: kiroConnection.version } : {}),
      ...(claudeAutoCompactAfter === undefined ? {} : { claudeAutoCompactAfter }),
      approvals: new Map(),
      inputs: new Map(),
      abandoned: false,
      interrupted: false,
    }
    this.sessions.set(sessionId, running)
    return running
  }

  /**
   * Run one turn to completion, streaming its events into the log.
   *
   * Returns when the provider's stream ends. Callers that must not block on an
   * agent — the socket handler, notably — should not await this.
   */
  async runTurn(sessionId: number, turnId: number, text: string, allowProjectCommands = false,
    continuation?: { running: Running, events: AsyncIterable<ProviderEvent> }): Promise<void> {
    const session = this.options.engine.current.sessions.get(sessionId)
    const turn = session?.turns.at(-1)
    if (!session || turn?.id !== turnId || turn.status !== 'running') return
    if (turn.recoveryLaunch) {
      const result = await this.options.engine.dispatchInternal({
        id: `recovery_launch_${sessionId}_${turnId}`,
        at: this.now(),
        command: { type: 'thread.recovery.claim', sessionId, turnId },
      })
      if (result.replayed) return
      if (result.events.length) this.options.onEvents?.(result.events)
      if (!result.events.some(event => event.payload.type === 'turn.recovery-claimed') || turn.status !== 'running') return
    }
    const compaction = turn.compaction === true
    const attachments = turn.attachments

    if (!this.options.engine.current.workspaces.get(session.workspaceId)?.trusted) {
      await this.emit({ type: 'thread.error', sessionId, turnId, message: 'Trust this workspace before sending a message.' })
      return
    }

    const promptText = appendReferencedThreadContext(this.options.engine.current, session, text, textWithPromptContext(text, turn.terminalExcerpts))
    // A process keeps the folder it started in.
    if (turn.freshContext || turn.movedToWorktree) await this.stopSession(sessionId)
    const savedHandoff = continuation ? undefined : session.handoff
    const handoff = savedHandoff?.pending ? savedHandoff : undefined
    const recoverable = Boolean(savedHandoff && !savedHandoff.resumeNative && !compaction
      && (this.options.resolve ?? resolveDriver)(session.driverKind)?.supportsHandoffHistory)
    const boundary = handoff || recoverable ? session.turns.findLastIndex(turn => turn.freshContext) : -1
    const historyTurns = boundary < 0 ? session.turns : session.turns.slice(boundary)
    if (compaction && (!session.providerSessionId || handoff)) {
      await this.emit({ type: 'thread.error', sessionId, turnId, message: 'Send a message to start this provider conversation before compacting it.' })
      return
    }
    // A native slash command must open the prompt. A second slash in the
    // first word identifies a path, which still receives inline history.
    const slashCommand = Boolean(handoff && !handoff.resumeNative && /^\s*\/[^\s/]+(?:\s|$)/u.test(text))
    const savedConversation = handoff && providerConversation(session)
    const followsDeferredCommand = handoff?.deferredTurnId !== undefined
      && session.turns.at(-2)?.id === handoff.deferredTurnId
      && (!session.providerSessionId || savedConversation?.providerSessionId === session.providerSessionId)
    let returning = handoff && (!session.providerSessionId || followsDeferredCommand) ? savedConversation : undefined
    let history: ReturnType<typeof historicalContext>
    if (handoff?.resumeNative) {
      try {
        await this.stopSession(sessionId)
      }
      catch {
        await this.emit({ type: 'thread.error', sessionId, turnId, message: 'Could not close the previous Codex connection. Send again to retry.' })
        return
      }
    }
    else if (handoff) {
      try {
        // Codex can attempt structured delivery without changing the command.
        // Inline-only drivers defer before computing a budget for this turn.
        if (!slashCommand || session.driverKind === 'codex') {
          const saved = returning?.context
          const sameModel = saved?.model === session.model && saved?.serviceTier === session.codexTurnOptions?.serviceTier
          const maxTokens = sameModel ? saved?.usage.maxTokens : undefined
          const occupancy = returning ? {
            usedTokens: saved?.usage.usedTokens ?? estimateNativeContext(historyTurns, returning.throughTurnId),
            ...(maxTokens === undefined ? {} : { maxTokens }),
          } : undefined
          const request = { text: promptText, attachments }
          try {
            history = historicalContext(historyTurns, handoff.afterTurnId, request, returning?.throughTurnId, occupancy, recoverable)
          }
          catch (error) {
            if (!(error instanceof HandoffCapacityError)) throw error
            if (!slashCommand) {
              if (!returning) throw error
              // The existing conversation cannot hold the delta. Rebuild it
              // with the same model on a fresh provider conversation.
              history = historicalContext(historyTurns, handoff.afterTurnId, request, 0, { usedTokens: 0, maxTokens }, recoverable)
              returning = undefined
            }
          }
        }
        // Only an immediately preceding, confirmed deferral can reuse the
        // active binding. An uncertain transfer must retry in a fresh session.
        if (!followsDeferredCommand || (session.providerSessionId && !returning)) {
          await this.stopSession(sessionId)
          if (session.providerSessionId) await this.record({ type: 'thread.session.set', sessionId, providerSessionId: '' })
        }
      }
      catch (error) {
        await this.emit({ type: 'thread.error', sessionId, turnId, message: error instanceof Error ? error.message : 'Could not prepare the provider handoff.' })
        return
      }
    }

    if (session.turns.at(-1)?.id !== turnId || session.turns.at(-1)?.status !== 'running') return
    const running = continuation?.running ?? await this.instanceFor(sessionId, session.driverKind, allowProjectCommands)
    if (!running) return

    if (session.turns.at(-1)?.id !== turnId || session.turns.at(-1)?.status !== 'running') return
    running.turnId = turnId
    running.approvals.clear()
    running.inputs.clear()
    running.abandoned = false
    running.interrupted = false

    const rootSettled = Promise.withResolvers<boolean>()

    // Snapshot before the agent touches anything, so this turn can be undone.
    //
    // Awaited rather than fired off: a checkpoint taken *after* the first edit
    // is worse than none, because it looks like a safe point and is not. It
    // costs one `git add -A` against a temporary index, and it is skipped
    // silently for a workspace that is not a repository.
    if (!continuation && !compaction && !session.checkpoints.some(checkpoint => checkpoint.kind === 'turn-start' && checkpoint.turnId === turnId))
      await this.captureCheckpoint(sessionId, turnId, 'turn-start')
    if (running.abandoned || running.interrupted || running.turnId !== turnId) return

    try {
      if (returning && !session.providerSessionId) {
        // Consume the saved binding before any provider can import history. A
        // crash or an uncertain transfer can only retry with a fresh session.
        await this.record({ type: 'thread.handoff.claim', sessionId, turnId, providerSessionId: returning.providerSessionId })
        if (running.abandoned || running.interrupted || running.turnId !== turnId) return
      }
      if (!this.options.engine.current.workspaces.get(session.workspaceId)?.trusted)
        throw new Error('Trust this workspace before sending a message.')
      if (session.importedCheckoutPath && !await sessionWorkspacePath(this.options.engine.current, sessionId))
        throw new Error(unavailableImportedCheckout)
      if (running.abandoned || running.interrupted || running.turnId !== turnId) return
      const nativeHistory = running.instance.acceptsHistoricalContext ? history : undefined
      const providerSessionId = running.providerSessionId ?? (session.providerSessionId || undefined)
      const restartedTurn = turn.restartedFromTurnId === undefined ? undefined : session.turns.at(-2)
      if (turn.restartedFromTurnId !== undefined && (!providerSessionId
        || restartedTurn?.id !== turn.restartedFromTurnId || restartedTurn.boundProviderSessionId !== providerSessionId))
        throw new Error('The original provider conversation is unavailable for restart continuation.')
      const nativeFork = Boolean(providerSessionId && session.fork?.nativeSessionId === providerSessionId)
      const recordedElsewhere = nativeFork || Boolean(providerSessionId && session.movedConversation === providerSessionId)
      const forkResume = recordedElsewhere && session.driverKind === 'claude' && session.worktreePath ? { forkAcrossWorktrees: true as const } : undefined
      const claudeConversation = session.driverKind === 'claude' ? returning ?? providerConversation(session) : undefined
      const resumeSessionAt = providerSessionId && claudeConversation?.providerSessionId === providerSessionId ? claudeConversation.resumeSessionAt : undefined
      const claudeResume = resumeSessionAt ? { ...forkResume, resumeSessionAt } : forkResume
      // These depend on the original conversation, not on what was said in it.
      const requireResume = Boolean(returning || session.importedNative || nativeFork || resumeSessionAt || turn.replacesTurnId !== undefined || restartedTurn
        || (running.savedLaunch?.kiroCredentialId && providerSessionId))
      const nativeImages: string[] = []
      const acpImages: NonNullable<StartTurnInput['acpImages']> = []
      const fileReferences: string[] = []
      for (const file of attachments ?? []) {
        const path = this.options.composerAttachmentPath?.(file)
        if (!path || !existsSync(path)) throw new Error(`Attachment "${file.name}" is unavailable. Attach it again and resend.`)
        if (file.image && session.driverKind === 'codex') nativeImages.push(path)
        else if (file.image && (session.driverKind === 'kiro' || session.driverKind === 'muse')) {
          const mimeType = await imageContentType(Bun.file(path))
          if (!mimeType) throw new Error(`Attachment "${file.name}" is unreadable. Attach it again and resend.`)
          acpImages.push({ path, mimeType })
        }
        else fileReferences.push(JSON.stringify(path))
      }
      if (running.abandoned || running.interrupted || running.turnId !== turnId) return
      const deferInlineHistory = slashCommand && !nativeHistory
      const prompt = nativeHistory || deferInlineHistory ? promptText : history?.inlinePrompt ?? promptText
      const attachmentNote = fileReferences.length ? `Attached files (host paths):\n${fileReferences.map(path => '- ' + path).join('\n')}` : ''
      // A command has to stay the whole message.
      const plainMessage = !slashCommand && !compaction && !continuation
      const appNotes = plainMessage ? this.options.mcpApps?.notes(sessionId) : null
      const skillNote = plainMessage && session.skillsChangedAfterTurn !== undefined && session.turns.at(-2)?.id === session.skillsChangedAfterTurn
        ? hiddenSkillsNote(session.hiddenSkills) : ''
      const { driverKind, providerInstanceId, workspaceId } = session
      const profileId = this.options.engine.current.workspaces.get(workspaceId)?.profileId
      const readHandoffHistory = recoverable && savedHandoff && !deferInlineHistory
        ? handoffHistoryReader(historyTurns, savedHandoff.afterTurnId, () => {
          const state = this.options.engine.current
          const current = state.sessions.get(sessionId)
          const workspace = state.workspaces.get(workspaceId)
          const latest = current?.turns.at(-1)
          return this.sessions.get(sessionId) === running && running.turnId === turnId && !running.abandoned && !running.interrupted
            && workspace?.trusted === true && workspace.profileId === profileId
            && current?.workspaceId === workspaceId && current.driverKind === driverKind && current.providerInstanceId === providerInstanceId
            && current.handoff === savedHandoff && latest?.id === turnId && latest.status === 'running'
        })
        : undefined
      const ownsBackground = async (nativeId: string, retainedQuery?: true): Promise<boolean> => {
        if (!await rootSettled.promise || this.sessions.get(sessionId) !== running || running.abandoned || running.interrupted) return false
        const state = this.options.engine.current
        const current = state.sessions.get(sessionId)
        const workspace = state.workspaces.get(workspaceId)
        const latest = current?.turns.at(-1)
        const source = current?.turns.find(candidate => candidate.id === turnId)
        return workspace?.trusted === true && workspace.profileId === profileId && current?.workspaceId === workspaceId
          && current.driverKind === driverKind && current.providerInstanceId === providerInstanceId
          && running.permissionMode === effectivePermissionMode(driverKind, current.permissionMode, this.options.permissionCeiling)
          && current.providerSessionId === nativeId && source?.status === 'complete' && source.boundProviderSessionId === nativeId
          && (latest?.id === turnId || latest?.nativeContinuation?.sourceTurnId === turnId
            || (retainedQuery === true && latest !== undefined && !latest.freshContext && !latest.compaction && !latest.switchedProvider
              && !latest.modelChanged && !latest.replacesTurnId && !latest.restartedFromTurnId && (!latest.boundProviderSessionId || latest.boundProviderSessionId === nativeId)))
      }
      const events = continuation ? continuation.events : compaction ? running.instance.compact?.(session.providerSessionId, session.driverKind === 'pi'
        ? compactCommand(text, 'pi') : claudeResume) : running.instance.startTurn({
        text: [prompt, attachmentNote, skillNote, appNotes?.text].filter(Boolean).join('\n\n'),
        ...(nativeImages.length ? { localImages: nativeImages } : {}),
        ...(acpImages.length ? { acpImages } : {}),
        ...(turn.replacesTurnId === undefined ? {} : { requireInlineImages: true }),
        ...(nativeHistory ? { historicalContext: nativeHistory, ...(slashCommand ? { deferInlineHistory: true as const } : {}) } : {}),
        ...(readHandoffHistory ? { readHandoffHistory } : {}),
        ...(driverKind === 'claude' || driverKind === 'muse' ? {
          onBackgroundSubagent: async (nativeId: string, event: BackgroundSubagentEvent, retainedQuery?: true) => {
            // A provider may report child activity while the root result is still committing.
            if (!await ownsBackground(nativeId, retainedQuery)) return false
            await this.recordSubagentActivity(sessionId, turnId, event, nativeId, retainedQuery)
            return true
          },
          onNativeSubagentContinuation: async (nativeId: string, taskId: string, events: AsyncIterable<ProviderEvent>, retainedQuery?: true) => {
            if (!await ownsBackground(nativeId, retainedQuery)) return false
            const result = await this.options.engine.dispatchInternal(this.envelope({
              type: 'thread.subagent.continue', sessionId, sourceTurnId: turnId, taskId, providerSessionId: nativeId, ...(retainedQuery ? { retainedQuery } : {}),
            }))
            const started = result.events.find(event => event.payload.type === 'turn.started')?.payload
            if (started?.type !== 'turn.started') return false
            this.options.onEvents?.(result.events)
            void this.runTurn(sessionId, started.turnId, '', allowProjectCommands, { running, events })
              .catch(() => this.emit({
                type: 'thread.error', sessionId, turnId: started.turnId, message: `Could not follow what ${providerNames[driverKind] ?? driverKind} did after its subagent finished.`,
              }))
              .finally(() => this.options.onBackgroundSubagentsSettled?.(sessionId))
              .catch(() => {})
            return true
          },
        } : {}),
        ...(driverKind === 'claude' ? {
          onBackgroundSubagentsSettled: () => this.options.onBackgroundSubagentsSettled?.(sessionId),
          waitForHostSettlement: () => rootSettled.promise,
        } : {}),
        codexSelection: turn.codexSelection,
        ...(turn.modelSelection ? { modelSelection: turn.modelSelection } : {}),
        // The projection stores '' for "not bound yet"; the driver wants
        // undefined, so an empty string must not be passed through as a resume
        // target.
        providerSessionId,
        ...(requireResume ? { requireResume: true } : {}),
        ...(restartedTurn ? { restartContinuation: true } : {}),
        ...(providerSessionId && driverKind !== 'claude' && driverKind !== 'codex' ? { reportResumedSession: true } : {}),
        ...claudeResume,
      })
      if (!events) throw new Error('This provider does not support manual compaction in Harness.')
      for await (const event of batchText(events)) {
        // A stopped session's remaining events are dropped rather than logged:
        // appending to a session the user has torn down writes history nobody
        // asked for, against a projection that has moved on.
        if (running.abandoned || running.turnId !== turnId) break

        switch (event.type) {
          case 'resume-unavailable':
            if (running.interrupted) return
            if (session.importedNative) throw new Error('The provider could not reopen the imported conversation. Check the selected account or fork the saved history.')
            // Resume ended before the provider accepted either history or the
            // request. A fresh attempt can include the entire saved history.
            if (returning) await this.record({ type: 'thread.session.set', sessionId, providerSessionId: '' })
            else if (providerSessionId && !requireResume && !compaction) {
              await this.record({ type: 'thread.conversation.lost', sessionId, turnId, providerSessionId })
              await this.emit({
                type: 'thread.notice',
                sessionId,
                message: `${providerNames[driverKind] ?? driverKind} could not reopen its saved conversation. Harness started a new one and gave it this thread's history.`,
              })
            }
            else throw new Error('The provider could not reopen the conversation.')
            try {
              await this.stopSession(sessionId)
            }
            catch {
              await this.emit({ type: 'thread.error', sessionId, turnId, message: 'Could not close the previous provider connection. Send again to retry.' })
              return
            }
            return this.runTurn(sessionId, turnId, text, allowProjectCommands)

          case 'session-bound':
            if (restartedTurn && event.providerSessionId !== providerSessionId)
              throw new Error('The provider returned a different conversation during restart continuation.')
            if (session.importedNative && event.providerSessionId !== session.importedNative.sessionId)
              throw new Error('The provider returned a different conversation. Check the selected account before sending again.')
            running.providerSessionId = event.providerSessionId
            await this.emit({
              type: 'thread.session.set',
              sessionId,
              providerSessionId: event.providerSessionId,
              turnId,
            })
            break

          case 'steering-ready':
            // Codex emits this after accepting the turn in its confirmed thread.
            if (driverKind === 'codex' && providerSessionId && !turn.boundProviderSessionId && !running.interrupted)
              await this.emit({ type: 'thread.session.set', sessionId, providerSessionId, turnId })
            if (running.instance.steer && !running.interrupted)
              await this.emit({ type: 'thread.steer.ready', sessionId, turnId, ...(event.canReplaceWithImage ? { canReplaceWithImage: true } : {}) })
            break

          case 'assistant-delta':
            await this.emit({
              type: 'thread.message.assistant.delta',
              sessionId,
              turnId,
              text: event.text,
            })
            break

          case 'subagent-update':
          case 'subagent-delta':
          case 'tool-call-begin':
          case 'tool-call-end':
            await this.recordSubagentActivity(sessionId, turnId, event)
            break

          case 'tool-app': {
            const app = this.options.mcpApps?.save(sessionId, event.callId, event.app)
            if (app) await this.emit({ type: 'thread.tool.app', sessionId, turnId, app })
            break
          }

          case 'approval-request': {
            if (running.interrupted) break
            await this.dispatchApproval(sessionId, turnId, event,
              approvalId => running.approvals.set(approvalId, event.requestId))
            break
          }

          case 'approval-cancelled': {
            const approval = [...running.approvals].find(([, requestId]) => requestId === event.requestId)
            if (!approval) break
            running.approvals.delete(approval[0])
            await this.emit({ type: 'thread.approval.cancel', sessionId, approvalId: approval[0] })
            break
          }

          case 'input-request': {
            if (!running.instance.respondInput || running.interrupted) break
            if ([...running.inputs.values()].some(request => request.providerId === event.requestId)) break
            const envelope = this.envelope({ type: 'thread.input.request', sessionId, turnId, questions: event.questions })
            const result = await this.options.engine.dispatchInternal(envelope)
            if (result.events.length === 0) break
            running.inputs.set(envelope.id, { providerId: event.requestId, questions: event.questions })
            this.options.onEvents?.(result.events)
            break
          }

          case 'input-cancelled': {
            const entry = [...running.inputs].find(([, request]) => request.providerId === event.requestId)
            if (!entry) break
            const [requestId] = entry
            running.inputs.delete(requestId)
            await this.emit({ type: 'thread.input.cancel', sessionId, requestId })
            break
          }

          case 'permission-fallback':
            if (!running.interrupted) await this.emit({ type: 'thread.permission-fallback', sessionId, turnId, fallback: event.fallback })
            break

          case 'context-usage':
            if (!running.interrupted) await this.emit({ type: 'thread.turn.context-usage', sessionId, turnId, usage: event.usage })
            break

          case 'mcp-sign-in':
            if (!running.interrupted) await this.emit({
              type: 'thread.notice', sessionId, message: `The MCP server "${event.server}" needs you to sign in.`, mcpSignIn: { server: event.server },
            })
            break

          case 'turn-complete':
            // An isolated session records each turn as a commit on its branch,
            // so the branch is something you can merge rather than an empty
            // pointer beside a dirty worktree.
            if (compaction && !event.contextCompacted)
              throw new Error('The provider finished without confirming compaction.')
            if (!compaction) {
              await this.commitIsolatedTurn(sessionId, turnId)
              if (running.abandoned || running.interrupted || running.turnId !== turnId) break
              const checkpoints = this.options.engine.current.sessions.get(sessionId)?.checkpoints ?? []
              if (checkpoints.some(point => point.turnId === turnId && point.kind === 'turn-start')
                && !checkpoints.some(point => point.turnId === turnId && point.kind === 'turn-end'))
                await this.captureCheckpoint(sessionId, turnId, 'turn-end')
              if (running.abandoned || running.interrupted || running.turnId !== turnId) break
            }
            const handoffDeferred = deferInlineHistory || event.handoffDeferred === true
            const deferredContext = returning?.context
            const contextUsage = event.contextUsage ?? (handoffDeferred && deferredContext
              && deferredContext.model === session.model && deferredContext.serviceTier === session.codexTurnOptions?.serviceTier
              ? deferredContext.usage : undefined)
            await this.emit({
              type: 'thread.turn.complete',
              sessionId,
              turnId,
              tokensIn: event.tokensIn,
              tokensOut: event.tokensOut,
              ...(event.cacheRead ? { cacheRead: event.cacheRead } : {}),
              ...(event.cacheWrite ? { cacheWrite: event.cacheWrite } : {}),
              cost: event.costMicros,
              ...(!compaction && event.finalResponse ? { finalResponse: event.finalResponse } : {}),
              ...(event.providerTurnId ? { providerTurnId: event.providerTurnId } : {}),
              ...(event.contextCompacted ? { contextCompacted: true, ...(event.contextCompaction ? { contextCompaction: event.contextCompaction } : {}) } : {}),
              ...(contextUsage ? { contextUsage } : {}),
              ...(handoffDeferred ? { handoffDeferredThroughTurnId: returning?.throughTurnId ?? 0 } : {}),
            })
            appNotes?.sent()
            rootSettled.resolve(true)
            break

          case 'error':
            // A provider error after an interrupt is the interrupt's own echo.
            // The turn is already settled as interrupted; reporting it again as
            // a failure would overwrite "you stopped this" with "this broke".
            if (running.interrupted) break
            await this.emit({ type: 'thread.error', sessionId, message: event.message, ...(event.usageLimit ? { usageLimit: event.usageLimit } : {}) })
            break
        }
      }
    }
    catch (error) {
      // Same reasoning as the `error` event: a stream that throws because it
      // was aborted is not a failure the user needs told about.
      if (running.interrupted || running.abandoned || running.turnId !== turnId) return
      await this.emit({
        type: 'thread.error',
        sessionId,
        message: error instanceof Error ? error.message : String(error),
      })
    }
    finally {
      rootSettled.resolve(false)
      if (running.turnId === turnId) {
        running.inputs.clear()
        running.approvals.clear()
        delete running.turnId
      }
    }
  }

  /** Make the provider callback reachable before broadcasting the request. */
  private async dispatchApproval(
    sessionId: number,
    turnId: number,
    event: Extract<ProviderEvent, { type: 'approval-request' }>,
    remember: (approvalId: number) => void,
  ): Promise<void> {
    const envelope = this.envelope({ ...event, type: 'thread.approval.request', sessionId, turnId })
    try {
      const result = await this.options.engine.dispatchInternal(envelope)
      const event = result.events.find(e => e.payload.type === 'approval.requested')
      if (event?.payload.type === 'approval.requested') remember(event.payload.approvalId)
      if (result.events.length > 0) this.options.onEvents?.(result.events)
    }
    catch {}
  }

  async forkSession(sessionId: number, allowProjectCommands = false): Promise<void> {
    const session = this.options.engine.current.sessions.get(sessionId)
    const fork = session?.fork
    const turn = session?.turns.at(-1)
    if (!session || fork?.state !== 'pending' || !fork.providerSessionId || !turn) return
    try {
      if (!this.options.engine.current.workspaces.get(session.workspaceId)?.trusted)
        throw new Error('Trust the workspace before creating this fork.')
      const running = await this.instanceFor(sessionId, session.driverKind, allowProjectCommands)
      if (!running?.instance.fork)
        throw new Error('Start the fork again from the source response once its provider account is available.')
      const current = this.options.engine.current.sessions.get(sessionId)
      if (current?.fork?.state !== 'pending' || current.navigation?.archivedAt
        || !this.options.engine.current.workspaces.get(current.workspaceId)?.trusted)
        throw new Error('The fork was interrupted. Return to the source response to try again.')
      const inheritedProviderTurnIds = session.driverKind === 'claude' || session.driverKind === 'pi' ? session.turns.flatMap(turn => (
        turn.nativeFork?.providerSessionId === fork.providerSessionId && turn.providerTurnId ? [turn.providerTurnId] : []
      )) : undefined
      const destination = await running.instance.fork({
        providerSessionId: fork.providerSessionId,
        providerTurnId: turn.providerTurnId,
        ...(inheritedProviderTurnIds?.length ? { inheritedProviderTurnIds } : {}),
        prompt: textWithPromptContext(turn.prompt, turn.terminalExcerpts),
        response: turn.response,
      })
      if (destination && (!destination.providerSessionId || destination.providerSessionId === fork.providerSessionId))
        throw new Error('The provider did not create a separate conversation for this fork.')
      if (running.abandoned) throw new Error('The fork was interrupted. Return to the source response to try again.')
      // A fork is a saved provider conversation. Release the setup process
      // before publishing readiness, since another client can send at once.
      await this.stopSession(sessionId)
      await this.record(destination ? { type: 'thread.fork.finished', sessionId, ...destination }
        : { type: 'thread.fork.portable', sessionId })
    }
    catch (error) {
      await this.emit({
        type: 'thread.fork.failed', sessionId,
        message: error instanceof Error ? error.message : 'The provider could not finish the fork. Try again from the source response.',
      })
      await this.stopSession(sessionId).catch(() => {})
    }
  }

  private worktreeSource(sessionId: number): string | null {
    const state = this.options.engine.current
    const session = state.sessions.get(sessionId)
    const forkCheckout = session?.fork && state.sessions.get(session.fork.sessionId)?.worktreePath
    return forkCheckout || (this.options.workspacePath
      ? this.options.workspacePath(state, sessionId)
      : repositoryPath(state, sessionId))
  }

  /** Recover a completed Git operation before accepting connections. */
  async recoverWorktree(sessionId: number): Promise<void> {
    const state = this.options.engine.current
    const session = state.sessions.get(sessionId)
    const intent = session?.worktreeIntent
    if (!intent || session.worktreePath || session.navigation?.archivedAt || !state.workspaces.get(session.workspaceId)?.trusted) return
    const source = this.worktreeSource(sessionId)
    if (!source || await realpath(source).catch(() => null) !== intent.repository) return
    const completed = 'checkouts' in intent ? await openCombinedWorktree(intent, false)
      : Boolean((await worktree.openReserved(intent, false)).path)
    if (!completed) return
    // No clients are listening yet. This appends the isolated event without
    // using the live event observer, which is initialized later in serve().
    await this.options.engine.dispatchInternal(this.envelope({
      type: 'thread.worktree.set', sessionId, worktreePath: intent.path, branch: intent.branch,
    }))
  }

  async checkProjectWorktree(scope: ProjectSetupScope): Promise<boolean> {
    const state = this.options.engine.current
    const session = state.sessions.get(scope.sessionId)
    return Boolean(session?.workspaceId === scope.workspaceId && session.worktreePath === scope.checkout
      && isolatedRewindScope(state, session) && await this.registeredWorktree(session))
  }

  /** Check the saved path even while its authorized Git branch is changing. */
  async verifyBranchAttempt(session: SessionState, attempt: GitBranchAttempt, branch: string): Promise<boolean> {
    const combined = session.combinedWorktree
    if (combined) {
      const checkout = combined.checkouts.find(entry => entry.key === attempt.repositoryKey && entry.path === attempt.path)
      return Boolean(checkout && await openCombinedRepository(combined, { ...checkout, branch }))
    }
    return !attempt.repositoryKey && attempt.path === session.worktreePath
      && this.registeredWorktree({ ...session, branch, worktreeBranchChanged: true })
  }

  private async registeredWorktree(session: SessionState, mode: false | 'recover' | 'resume' = false, authorize?: () => boolean,
    beforeRestore?: () => void,
  ): Promise<boolean> {
    if (session.combinedWorktree) return openCombinedWorktree(session.combinedWorktree, mode, authorize, undefined, beforeRestore)
    const state = this.options.engine.current
    const repository = this.options.workspacePath ? this.options.workspacePath(state, session.id) : repositoryPath(state, session.id)
    if (!repository || (!session.worktreeBranchChanged && session.branch !== worktree.branchFor(session.id))) return false
    const checkout = { repository, path: session.worktreePath, branch: session.branch, base: '' }
    return Boolean((await worktree.openReserved(checkout, mode, undefined, authorize, beforeRestore)).path)
  }

  private async restoreWorktree(session: SessionState, authorize: () => boolean, allowProjectCommands: boolean,
    mode: 'recover' | 'resume' = 'recover',
  ): Promise<boolean> {
    if (await this.registeredWorktree(session)) return true
    if (!authorize()) return false
    // The old process may still have its cwd set to an unlinked directory.
    await this.stopSession(session.id).catch(() => {})
    let recreating = false
    const available = await this.registeredWorktree(session, mode, authorize, () => {
      if (allowProjectCommands)
        this.options.reserveWorktreeSetup?.({ workspaceId: session.workspaceId, sessionId: session.id, checkout: session.worktreePath }, 'restored')
      recreating = true
    })
    if (available && recreating) await this.emit({ type: 'thread.worktree.restored', sessionId: session.id })
    return available
  }

  async preparePullRequestWorktree(sessionId: number): Promise<boolean> {
    const session = this.options.engine.current.sessions.get(sessionId)
    if (!session?.pullRequest || session.navigation?.archivedAt
      || !this.options.engine.current.workspaces.get(session.workspaceId)?.trusted) return false
    return this.ensureWorktree(sessionId, true, true)
  }

  private async ensureWorktree(sessionId: number, allowProjectCommands: boolean, restoreMissing: boolean): Promise<boolean> {
    const pending = this.worktreeCreations.get(sessionId)
    if (pending) return pending.result
    const session = this.options.engine.current.sessions.get(sessionId)
    if (!session?.isolate && !session?.worktreePath) return true
    const cancel = new AbortController()
    const result = this.prepareWorktree(sessionId, allowProjectCommands, restoreMissing, cancel.signal)
    this.worktreeCreations.set(sessionId, { result, cancel })
    try { return await result }
    finally { this.worktreeCreations.delete(sessionId) }
  }

  private async prepareWorktree(sessionId: number, allowProjectCommands: boolean, restoreMissing: boolean, signal: AbortSignal): Promise<boolean> {
    const session = this.options.engine.current.sessions.get(sessionId)
    if (session?.worktreePath) {
      const authorize = () => {
        const state = this.options.engine.current
        const active = state.sessions.get(sessionId)
        return Boolean(!signal.aborted && active && !active.navigation?.archivedAt && isolatedRewindScope(state, active))
      }
      const available = restoreMissing ? await this.restoreWorktree(session, authorize, allowProjectCommands, 'resume') : await this.registeredWorktree(session)
      if (!available) {
        await this.emit({ type: 'thread.error', sessionId, message: 'The registered worktree is unavailable. Check its branch and checkout folder, then retry.' })
        return false
      }
    }
    else if (!await this.createWorktree(sessionId, allowProjectCommands, signal)) return false
    if (signal.aborted) return false
    const active = this.options.engine.current.sessions.get(sessionId)
    // File and conversation rewind can recover the checkout without launching setup.
    if (!restoreMissing || !active?.worktreePath || !this.options.runWorktreeSetup) return true
    const turnId = active.turns.at(-1)?.id
    const error = await this.options.runWorktreeSetup({ workspaceId: active.workspaceId, sessionId, checkout: active.worktreePath }, signal)
    if (signal.aborted) return false
    if (!error) return true
    await this.emit({ type: 'thread.error', sessionId, turnId, message: error })
    return false
  }

  private async createWorktree(sessionId: number, allowProjectCommands: boolean, signal: AbortSignal): Promise<boolean> {
    const engine = this.options.engine
    const repository = this.worktreeSource(sessionId)
    const scoped = () => {
      const session = engine.current.sessions.get(sessionId)
      return session && !session.navigation?.archivedAt && engine.current.workspaces.get(session.workspaceId)?.trusted
    }
    let intent = engine.current.sessions.get(sessionId)?.worktreeIntent
    try {
      if (!scoped()) throw new Error('Trust this workspace before creating its worktree.')
      if (!intent) {
        const session = engine.current.sessions.get(sessionId)!
        if (!repository || !existsSync(repository)) {
          if (session.worktree) throw new Error('Restore the project folder before starting a worktree.')
          return true
        }
        const fork = session.fork && engine.current.sessions.get(session.fork.sessionId)?.combinedWorktree
        const combined = await planCombinedWorktree(repository, this.options.combinedWorktreesDirectory, sessionId, session.worktree, fork, session.pullRequest)
        if (!combined && session.pullRequest?.repositoryKey)
          throw new Error('The pull request repository is no longer available in this project.')
        const proposed = combined ?? await worktree.plan(repository, sessionId, crypto.randomUUID(), session.worktree?.baseBranch, session.pullRequest?.commit)
        if ('reason' in proposed && session.pullRequest)
          throw new Error('The confirmed pull request commit is unavailable in its project repository.')
        if ('reason' in proposed) {
          if (proposed.reason === 'not-a-repository' || proposed.reason === 'no-commits') {
            if (session.worktree) throw new Error('Create at least one Git commit in the project before starting a worktree.')
            return true
          }
          throw new Error('Could not plan a worktree for this session.')
        }
        await this.record({ type: 'thread.worktree.reserve', sessionId, intent: proposed }).catch(() => {
          throw new Error('Could not save the worktree reservation. Retry the turn.')
        })
        intent = engine.current.sessions.get(sessionId)?.worktreeIntent
      }
      if (!scoped() || !intent || !repository || await realpath(repository).catch(() => null) !== intent.repository)
        throw new Error('The reserved worktree is outside the current trusted checkout. Restore access and retry.')
      const complete = 'checkouts' in intent ? await openCombinedWorktree(intent, true, () => allowProjectCommands && Boolean(scoped()), signal)
        : Boolean((await worktree.openReserved(intent, true)).path)
      if (!complete)
        throw new Error('Could not open the reserved worktree. Check its Git branch and checkout, then retry.')
      if (signal.aborted) return false
      const workspaceId = engine.current.sessions.get(sessionId)?.workspaceId
      if (allowProjectCommands && workspaceId !== undefined && scoped())
        this.options.reserveWorktreeSetup?.({ workspaceId, sessionId, checkout: intent.path })
      await this.record({ type: 'thread.worktree.set', sessionId, worktreePath: intent.path, branch: intent.branch }).catch(() => {
        throw new Error('Could not record the checkout. Retry the turn to recover it.')
      })
      return true
    }
    catch (error) {
      if (signal.aborted) return false
      await this.emit({
        type: 'thread.error',
        sessionId,
        message: error instanceof Error ? error.message : 'Could not isolate this session.',
      })
      return false
    }
  }

  /**
   * Commit an isolated turn's work onto its branch.
   *
   * Best effort and silent: a session that is not isolated has no branch, and a
   * turn that changed nothing has nothing to record. Neither is a failure worth
   * interrupting a completed turn over.
   */
  private async commitIsolatedTurn(sessionId: number, turnId: number): Promise<void> {
    const session = this.options.engine.current.sessions.get(sessionId)
    if (!session?.worktreePath) return
    const combined = session.combinedWorktree
    if (!combined) {
      await worktree.commitTurn(session.worktreePath, `harness: turn ${turnId}`)
      return
    }
    // Each checkout has its own index. Wait for every commit before taking the
    // end checkpoints, including when a repository or its hook fails.
    for (let offset = 0; offset < combined.checkouts.length; offset += 4) {
      await Promise.allSettled(combined.checkouts.slice(offset, offset + 4).map(async (checkout) => {
        const path = await openCombinedRepository(combined, checkout)
        if (path) await worktree.commitTurn(path, `harness: turn ${turnId}`, nestedWorktrees(combined, checkout))
      }))
    }
  }

  /**
   * Snapshot the workspace and record it.
   *
   * A workspace that is not a repository, or a repository with no commits, is an
   * ordinary situation and says nothing. When Git fails, the turn still runs,
   * but the user is told that it cannot be undone.
   */
  private async captureCheckpoint(
    sessionId: number,
    turnId: number,
    kind: 'turn-start' | 'turn-end' | 'manual',
  ): Promise<void> {
    const state = this.options.engine.current
    const session = state.sessions.get(sessionId)
    if (!session || !state.workspaces.get(session.workspaceId)?.trusted) return
    const combined = session.combinedWorktree
    const workspacePath = await sessionWorkspacePath(state, sessionId, this.options.workspacePath)
    if (!workspacePath || !existsSync(workspacePath)) return

    const message = `harness checkpoint: session ${sessionId}, turn ${turnId}`
    const children = combined || session.worktreePath ? [] : await scanProjectRepositories(workspacePath)
    if (!combined && children.length === 0) {
      const result = await this.takeCheckpoint(workspacePath, message)
      if (result.ref) await this.emit({ type: 'thread.checkpoint.capture', sessionId, turnId, kind, vcsRef: result.ref, tree: result.tree })
      else if (result.reason === 'git-failed') await this.noticeMissingCheckpoint(sessionId, kind)
      return
    }

    const scopes = await this.checkpointScopes(session, workspacePath, children)
    const repositories: RepositoryCheckpoint[] = []
    const failed: string[] = []
    for (let offset = 0; offset < scopes.length; offset += 4) {
      const batch = await Promise.all(scopes.slice(offset, offset + 4).map(async ({ key, label, open, excluded }) => {
        const path = await open()
        if (!path) return null
        const result = await this.takeCheckpoint(path, message, excluded).catch(() => null)
        if (!result || result.reason === 'git-failed') failed.push(label)
        return result?.ref ? { key, vcsRef: result.ref, tree: result.tree } : null
      }))
      for (const point of batch) if (point) repositories.push(point)
    }
    const primary = repositories[0]
    if (primary) await this.emit({ type: 'thread.checkpoint.capture', sessionId, turnId, kind, vcsRef: primary.vcsRef, repositories })
    if (failed.length) await this.noticeMissingCheckpoint(sessionId, kind, failed)
  }

  private async noticeMissingCheckpoint(sessionId: number, kind: 'turn-start' | 'turn-end' | 'manual', repositories?: string[]): Promise<void> {
    // The end of a turn only bounds its diff. Undo returns to the start.
    if (kind === 'turn-end') return
    await this.emit({
      type: 'thread.notice',
      sessionId,
      message: `Git could not save an undo point${repositories ? ` in ${repositories.join(', ')}` : ''}, so changes this turn makes there cannot be undone from Harness.`,
    })
  }

  /** Take an undo point Git will keep, and drop expired ones the first time a checkout is used. */
  private async takeCheckpoint(path: string, message: string, excluded?: string[]) {
    if (!this.prunedCheckouts.has(path)) {
      this.prunedCheckouts.add(path)
      void pruneCheckpoints(path).catch(error => console.warn(`[checkpoint] could not prune old undo points in ${path}:`, error))
    }
    return capture(path, message, excluded, { retain: true })
  }

  private async checkpointScopes(session: SessionState, workspacePath: string,
    discovered?: Awaited<ReturnType<typeof scanProjectRepositories>>) {
    const combined = session.combinedWorktree
    if (combined) return combined.checkouts.map(checkout => ({
      key: checkout.key,
      label: checkout.label,
      open: () => openCombinedRepository(combined, checkout),
      excluded: nestedWorktrees(combined, checkout).map(path => path.split(sep).join('/')),
    }))
    const children = discovered ?? (session.worktreePath ? [] : await scanProjectRepositories(workspacePath))
    return [{ key: '', label: 'Project root' }, ...children].map(({ key, label }) => ({
      key,
      label,
      open: () => key ? resolveProjectRepository(workspacePath, key) : Promise.resolve(workspacePath),
      excluded: children.filter(child => !key || child.key.startsWith(`${key}/`))
        .map(child => child.key.slice(key ? key.length + 1 : 0)),
    }))
  }

  /** Report an interrupted rewind without changing files that may have been edited since the crash. */
  async recoverRewind(sessionId: number): Promise<void> {
    const pending = this.options.engine.current.sessions.get(sessionId)?.pendingRewind
    if (!pending) return
    await this.options.engine.dispatchInternal(this.envelope({
      type: 'thread.checkpoint.restore-failed', sessionId, checkpointId: pending.checkpointId,
      message: `The host restarted during rewind. Inspect the working trees. Any retained backups are under ${rewindReference(pending.operation)}.`,
    }))
  }

  private interruptedFileRewind(operation: string): string {
    return `Conversation rewound. Check the working trees and staging before continuing. Any retained recovery objects are under ${rewindReference(operation)}.`
  }

  async recoverConversationRewind(sessionId: number): Promise<void> {
    const pending = this.options.engine.current.sessions.get(sessionId)?.conversationRewind
    if (!pending || pending.status === 'uncertain') return
    const restoringFiles = pending.status === 'restoring-files'
    await this.options.engine.dispatchInternal(this.envelope({
      type: 'thread.turn.rewind-result', sessionId, operation: pending.operation,
      outcome: restoringFiles ? 'rewound' : 'uncertain',
      message: restoringFiles ? this.interruptedFileRewind(pending.operation)
        : 'The host restarted during conversation rewind. Check the provider history before sending.',
    }))
  }

  async rewindConversation(sessionId: number, verifyOnly: boolean, allowProjectCommands = false): Promise<void> {
    const state = this.options.engine.current
    const session = state.sessions.get(sessionId)
    const pending = session?.conversationRewind
    if (!session || pending?.status !== 'running') return
    const { operation, checkpointId } = pending
    const allowed = () => {
      const current = this.options.engine.current
      const thread = current.sessions.get(sessionId)
      return thread?.conversationRewind?.operation === operation && current.workspaces.get(thread.workspaceId)?.trusted === true
        && (!checkpointId || verifyOnly || Boolean(isolatedRewindScope(current, thread)))
    }
    const resultState: { outcome: 'rewound' | 'unchanged' | 'uncertain' } = { outcome: verifyOnly ? 'uncertain' : 'unchanged' }
    let message: string | undefined = 'The provider account or workspace is unavailable for conversation rewind.'
    let restoredFiles: Awaited<ReturnType<typeof restoreRepositories>> | undefined
    let checkedProvider = false
    const rewindProvider = async () => {
      checkedProvider = true
      const running = allowed() ? await this.instanceFor(sessionId, session.driverKind, false, false) : null
      if (!running?.instance.rewind || !allowed()) return false
      resultState.outcome = 'uncertain'
      try {
        const activeResumeSessionAt = session.driverKind === 'claude' ? providerConversation(session)?.resumeSessionAt : undefined
        const result = await running.instance.rewind({ ...pending.point, verifyOnly, ...(activeResumeSessionAt && { activeResumeSessionAt }) })
        if (result.outcome === 'rewound' && session.driverKind === 'claude') await this.stopSession(sessionId)
        resultState.outcome = result.outcome
        message = result.outcome === 'rewound' ? undefined : result.message
        return result.outcome === 'rewound'
      }
      catch {
        message = 'Could not confirm conversation rewind with the provider. Check provider history before retrying.'
        return false
      }
    }
    try {
      if (checkpointId && !verifyOnly) {
        const checkpoint = session.checkpoints.find(point => point.id === checkpointId)
        const workspace = state.workspaces.get(session.workspaceId)
        if (!allowed() || !checkpoint || !workspace || !session.worktreePath) {
          message = 'The isolated worktree or checkpoint is unavailable. The conversation was kept.'
        }
        else {
          if (!await this.restoreWorktree(session, allowed, allowProjectCommands)) throw new Error('The registered worktree is unavailable. Check its branch and checkout folder, then retry.')
          const { targets, skipped } = await this.checkpointTargets(session, checkpoint, session.worktreePath)
          restoredFiles = await restoreRepositories(targets, operation, allowed, async () => {
            if (!await rewindProvider()) return false
            // A restart after this event can settle the transcript without another provider call.
            await this.record({ type: 'thread.turn.rewind-provider-confirmed', sessionId, operation })
            return true
          })
          if (resultState.outcome === 'rewound') {
            message = restoredFiles.ok ? rewindGaps({ skipped, leftOut: restoredFiles.leftOut })
              : `Conversation rewound. File restore stopped. ${restoredFiles.reason ?? ''}`.trim()
          }
          else if (!restoredFiles.ok && !checkedProvider)
            message = `The conversation was kept. ${restoredFiles.reason ?? 'Could not prepare the worktree.'}`
        }
      }
      else if (await rewindProvider() && checkpointId) message = this.interruptedFileRewind(operation)
    }
    catch (error) {
      if (resultState.outcome === 'rewound') message = this.interruptedFileRewind(operation)
      else if (resultState.outcome === 'uncertain') message = 'Could not confirm conversation rewind with the provider. Check provider history before retrying.'
      else message = error instanceof Error ? `The conversation was kept. ${error.message}` : 'Could not prepare the worktree for rewind.'
    }
    await this.record({ type: 'thread.turn.rewind-result', sessionId, operation, outcome: resultState.outcome, message })
    await restoredFiles?.cleanup?.()
  }

  private async checkpointTargets(session: SessionState, checkpoint: SessionState['checkpoints'][number], workspacePath: string) {
    if (!checkpoint.repositories) return {
      targets: [{ path: workspacePath, label: 'Project worktree', ref: checkpoint.vcsRef, excluded: [] }], skipped: [],
    }
    const scopes = await this.checkpointScopes(session, workspacePath)
    const points = new Map(checkpoint.repositories.map(point => [point.key, point.vcsRef]))
    const targets: RepositoryRestoreTarget[] = []
    const skipped: string[] = []
    for (const scope of scopes) {
      const ref = points.get(scope.key)
      if (!ref) {
        if (scope.key) skipped.push(scope.label)
        continue
      }
      const path = await scope.open()
      if (!path) throw new Error(`The recorded repository ${scope.label} is unavailable.`)
      targets.push({ path, label: scope.label, ref, excluded: scope.excluded })
      points.delete(scope.key)
    }
    if (points.size || !targets.length)
      throw new Error(`Recorded repositories are unavailable: ${[...points.keys()].map(key => key || 'Project root').join(', ') || 'no available checkout'}.`)
    return { targets, skipped }
  }

  async revert(sessionId: number, checkpointId: number, operation: string, allowProjectCommands = false): Promise<void> {
    const state = this.options.engine.current
    const session = state.sessions.get(sessionId)
    const checkpoint = session?.checkpoints.find(c => c.id === checkpointId)
    if (!session || !checkpoint || session.pendingRewind?.operation !== operation) return
    const allowed = () => {
      const state = this.options.engine.current
      return state.sessions.get(sessionId)?.pendingRewind?.operation === operation
        && state.workspaces.get(session.workspaceId)?.trusted === true
    }
    const fail = (message: string) => this.record({ type: 'thread.checkpoint.restore-failed', sessionId, checkpointId, message })
    const workspacePath = await sessionWorkspacePath(state, sessionId, this.options.workspacePath)
    if (!allowed() || !workspacePath) {
      await fail('The workspace is unavailable for rewind.')
      return
    }

    let skipped: string[] = []
    let result: Awaited<ReturnType<typeof restore>>
    try {
      if (session.worktreePath) {
        const authorize = () => {
          const current = this.options.engine.current
          const active = current.sessions.get(sessionId)
          return Boolean(allowed() && active && isolatedRewindScope(current, active))
        }
        if (!await this.restoreWorktree(session, authorize, allowProjectCommands)) throw new Error('The registered worktree is unavailable. Check its branch and checkout folder, then retry.')
      }
      else if (!existsSync(workspacePath)) throw new Error('The workspace is unavailable for rewind.')
      if (checkpoint.repositories) {
        const planned = await this.checkpointTargets(session, checkpoint, workspacePath)
        skipped = planned.skipped
        result = await restoreRepositories(planned.targets, operation, allowed)
      }
      else result = await restore(workspacePath, checkpoint.vcsRef)
    }
    catch (error) {
      await fail(error instanceof Error ? error.message : 'Could not prepare the workspace for rewind.')
      return
    }
    if (!result.ok) {
      await fail(result.reason || 'Could not rewind the workspace.')
      return
    }
    // Keep the recovery refs until the outcome is durably recorded.
    await this.record({ type: 'thread.checkpoint.restored', sessionId, checkpointId,
      restored: result.restored, removed: result.removed, ...(skipped.length && { skipped }), ...(result.leftOut && { leftOut: result.leftOut }),
    })
    await result.cleanup?.()
  }

  async steer(sessionId: number, requested: Extract<HarnessEvent['payload'], { type: 'turn.steer.requested' }>): Promise<void> {
    const running = this.sessions.get(sessionId)
    const session = this.options.engine.current.sessions.get(sessionId)
    let outcome: SteeringOutcome = 'rejected'
    if (running?.instance.steer && running.turnId === requested.turnId && !running.interrupted && !running.abandoned
      && session?.state === 'running' && this.options.engine.current.workspaces.get(session.workspaceId)?.trusted) {
      try {
        const prompt = appendReferencedThreadContext(this.options.engine.current, session, requested.text, textWithPromptContext(requested.text, requested.terminalExcerpts))
        outcome = await running.instance.steer(prompt)
      }
      catch {
        outcome = 'uncertain'
      }
    }
    await this.emit({
      type: 'thread.steer.settle', sessionId, id: requested.id, requestId: requested.requestId, outcome,
    })
  }

  async interrupt(sessionId: number, turnId?: number): Promise<void> {
    if (turnId !== undefined && this.options.engine.current.sessions.get(sessionId)?.turns.at(-1)?.id !== turnId) return
    this.worktreeCreations.get(sessionId)?.cancel.abort()
    const running = this.sessions.get(sessionId)
    if (!running) return
    // Marked before asking the provider: the abort can surface as an error on
    // the stream before `interrupt()` resolves.
    running.interrupted = true
    running.inputs.clear()
    await running.instance.interrupt()
  }

  async interruptReplacedTurn(sessionId: number, turnId: number): Promise<void> {
    if (this.sessions.get(sessionId)?.turnId === turnId) await this.interrupt(sessionId)
  }

  /** Route a client's decision back to the provider callback that is blocked. */
  async respondApproval(sessionId: number, approvalId: number, choice: ApprovalSelection, feedback?: string): Promise<void> {
    const running = this.sessions.get(sessionId)
    if (!running) return
    const requestId = running.approvals.get(approvalId)
    if (!requestId) return
    running.approvals.delete(approvalId)
    await running.instance.respondApproval(requestId, choice.decision === 'allowed', feedback, choice)
  }

  async respondInput(sessionId: number, requestId: string, response: InputResponse): Promise<void> {
    const running = this.sessions.get(sessionId)
    const request = running?.inputs.get(requestId)
    if (!running?.instance.respondInput || !request) return
    const answers = inputResponseValues(response, request.questions)
    if (answers === undefined) return
    const turnId = running.turnId
    running.inputs.delete(requestId)
    try {
      await running.instance.respondInput(request.providerId, answers)
    }
    catch {
      if (running.turnId !== turnId || running.abandoned || running.interrupted) return
      running.interrupted = true
      running.inputs.clear()
      await this.emit({ type: 'thread.error', sessionId, message: 'Could not deliver the answer to the agent.' })
      await running.instance.interrupt().catch(() => {})
    }
  }

  private readonly mcpSignIns = new Map<string, { sessionId: number, server: string, signIn: McpSignIn, expiry: ReturnType<typeof setTimeout> }>()

  /** Start signing in to an MCP server the thread's agent reported. Resolves without an address when it needs none. */
  async startMcpSignIn(sessionId: number, server: string): Promise<{ id: string, address: string } | null> {
    if (!this.options.engine.current.sessions.get(sessionId)?.mcpSignIns?.includes(server))
      throw new McpSignInError(`${server} does not need a sign-in in this thread.`)
    const start = this.sessions.get(sessionId)?.signInToMcpServer
    if (!start) throw new McpSignInError('The agent session has ended. Send a message, then sign in again.')
    for (const [id, open] of this.mcpSignIns) {
      if (open.sessionId === sessionId && open.server === server) await this.cancelMcpSignIn(id)
    }
    const signIn = await start(server)
    if (signIn.authorizationUrl === null) {
      await signIn.close()
      await this.mcpSignedIn(sessionId, server)
      return null
    }
    const id = crypto.randomUUID()
    const expiry = setTimeout(() => void this.cancelMcpSignIn(id), 10 * 60_000)
    expiry.unref()
    this.mcpSignIns.set(id, { sessionId, server, signIn, expiry })
    return { id, address: signIn.authorizationUrl }
  }

  /** With an address, finish the sign-in. Without one, see whether a browser on this machine did. */
  async finishMcpSignIn(id: string, address?: string): Promise<boolean> {
    const open = this.mcpSignIns.get(id)
    if (!open) throw new McpSignInError('This sign-in has ended. Start again.')
    if (address !== undefined) await open.signIn.complete(address)
    else if (!await open.signIn.signedIn()) return false
    if (this.mcpSignIns.has(id)) {
      await this.cancelMcpSignIn(id)
      await this.mcpSignedIn(open.sessionId, open.server)
    }
    return true
  }

  async cancelMcpSignIn(id: string): Promise<void> {
    const open = this.mcpSignIns.get(id)
    if (!open) return
    this.mcpSignIns.delete(id)
    clearTimeout(open.expiry)
    await open.signIn.close().catch(() => {})
  }

  private async mcpSignedIn(sessionId: number, server: string): Promise<void> {
    // The next message reopens the agent, which then connects with the new sign-in.
    const running = this.sessions.get(sessionId)
    if (running) running.toolsVersion = ''
    await this.emit({ type: 'thread.notice', sessionId, message: `Signed in to the MCP server "${server}".`, mcpSignIn: { server, done: true } })
  }

  /** How an app in this thread reaches its server, while the agent is open. */
  mcpApps(sessionId: number): McpAppConnection | undefined {
    return this.sessions.get(sessionId)?.instance.mcpApps
  }

  /** Commands the thread's agent announced. The last list outlives an agent that was stopped while idle. */
  availableCommands(sessionId: number): ProviderCommand[] {
    return this.sessions.get(sessionId)?.instance.availableCommands?.() ?? this.lastCommands.get(sessionId) ?? []
  }

  /** Skills the thread's agent last said it can load. Empty until an agent that reports them has run. */
  availableSkills(sessionId: number): string[] {
    const running = this.sessions.get(sessionId)
    const skills = running && reportedSkills(running)
    return skills?.length ? skills : this.lastSkills.get(sessionId) ?? []
  }

  async stopSession(sessionId: number): Promise<void> {
    const running = this.sessions.get(sessionId)
    if (!running) return
    const commands = running.instance.availableCommands?.()
    if (commands?.length) this.lastCommands.set(sessionId, commands)
    else this.lastCommands.delete(sessionId)
    const skills = reportedSkills(running)
    if (skills.length) this.lastSkills.set(sessionId, skills)
    running.abandoned = true
    this.sessions.delete(sessionId)
    this.options.agentTools?.disconnect(sessionId)
    await running.instance.stop()
  }

  async stopRemovedSession(sessionId: number): Promise<void> {
    const creation = this.worktreeCreations.get(sessionId)
    creation?.cancel.abort()
    await creation?.result.catch(() => {})
    await this.stopSession(sessionId).catch(() => {})
    this.lastSkills.delete(sessionId)
  }

  /** Tear every provider down. Called when the server shuts down. */
  async stopAll(): Promise<void> {
    this.stopping = true
    for (const creation of this.worktreeCreations.values()) creation.cancel.abort()
    await Promise.all([...this.sessions.keys()].map(id => this.stopSession(id)))
  }
}

export interface DoomedWorktree {
  sessionId: number
  path: string
  repository: string
  combined?: CombinedWorktreeIntent
}

/**
 * The worktrees a profile's sessions are holding.
 *
 * Read *before* the profile is deleted, because afterwards the sessions are
 * gone from the projection and their worktree paths with them. Collecting the
 * three fields that matter is cheaper and less fragile than snapshotting the
 * whole state to look at it later.
 */
export function worktreesOfProfile(state: HarnessState, profileId: number): DoomedWorktree[] {
  const doomed: DoomedWorktree[] = []
  for (const session of state.sessions.values()) {
    const workspace = state.workspaces.get(session.workspaceId)
    if (!workspace || workspace.profileId !== profileId) continue
    const intent = session.worktreeIntent
    const combined = session.combinedWorktree ?? (intent && 'checkouts' in intent ? intent : undefined)
    if (combined) doomed.push({ sessionId: session.id, path: combined.path, repository: workspace.path, combined })
    else if (session.worktreePath) doomed.push({ sessionId: session.id, path: session.worktreePath, repository: workspace.path })
  }
  return doomed
}

/** Hand those worktrees back, keeping whatever work they hold. */
export async function releaseWorktrees(
  doomed: DoomedWorktree[],
  allowProjectCommands = false,
): Promise<Array<{ sessionId: number, path: string, committed: string | null, removed: boolean }>> {
  const released = []
  for (const entry of doomed) {
    const result = entry.combined ? await releaseCombinedWorktree(entry.combined, allowProjectCommands) : await worktree.release(entry.repository, entry.path)
    released.push({ sessionId: entry.sessionId, path: entry.path, committed: result.committed, removed: result.removed })
  }
  return released
}

/** Validate a borrowed worktree before using it. Owned worktrees have a separate lifecycle. */
export async function sessionWorkspacePath(
  state: HarnessState,
  sessionId: number,
  override?: RuntimeOptions['workspacePath'],
): Promise<string | null> {
  const session = state.sessions.get(sessionId)
  if (!session) return null
  if (session.worktreePath) return session.worktreePath
  const workspace = state.workspaces.get(session.workspaceId)
  const checkout = session.importedCheckoutPath
  if (!checkout) return override ? override(state, sessionId) : workspace?.path ?? null
  if (!workspace?.trusted || await realpath(checkout).catch(() => null) !== checkout) return null
  return await worktree.primaryLinkedCheckout(checkout, 1000) === workspace.path ? checkout : null
}

/** The workspace a session belongs to, ignoring any worktree. */
export function repositoryPath(state: HarnessState, sessionId: number): string | null {
  const session = state.sessions.get(sessionId)
  if (!session) return null
  return state.workspaces.get(session.workspaceId)?.path ?? null
}
