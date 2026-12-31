/**
 * The default reducer: which events each command causes.
 *
 * Pure by contract. Anything non-deterministic — ids, timestamps — is resolved
 * before dispatch and carried on the envelope, so replaying a log produces the
 * identical state rather than a similar one.
 */

import { acceptedIssueProjects } from '@buddy/contract'
import type { CodexTurnOptions, CodexTurnSelection, Command, ComposerAttachment, CommandEnvelope, DriverKind, EventPayload, InternalCommand, ModelTurnSelection, Subagent, TerminalExcerpt, ThreadNavigation, ThreadUndoRecord, UsageLimitStop } from '@buddy/contract'
import { acceptedClaudeAccountCompaction, acceptedProjectSettingKeys, issueReference, GLOBAL_SESSION_ID, inputResponseValues, isClearCommand, isPermissionMode, isCompactCommand, maximumThreadSnooze, modelSelectionDrivers, snoozeUntilWoken, normalizePullRequestTitle, offeredToolApproval, projectSettingsDelta, sameIssue, samePullRequestIdentity, settingsDelta, supportsPermissionMode, threadPlacementKeys, threadUndoDuration, usageLimitContinuation, usageLimitReset, validInputAnswers, validTerminalExcerpts, providerNames } from '@buddy/contract'
import { activeThreadOrder, checkpointReviewRepositories, conversationRewindPoint, forkResponsePoint, inactivityDeadline, isThreadUnread, isTurnActive, isolatedRewindScope, isVisiblePin, modelFavoriteIndex, profilePinnedThreads, providerConversation, sharesCheckout, threadShelf, usageLimitDeadline, workspaceSettings } from './projections'
import { claudeIdleCompaction, effectiveClaudeCompaction } from './idle-compaction'
import type { AppendableEvent } from './store'
import type { HarnessState, SessionState } from './projections'
import { restoreThreadUndoGroup } from './thread-undo'
import { toolDetail } from './tool-detail'

export class InvalidCommand extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InvalidCommand'
  }
}

/**
 * Ids for rows the command creates.
 *
 * Derived from the command id rather than a counter or a clock, so the same
 * command always yields the same ids and a retry cannot mint a second profile.
 * A real deployment swaps this for the database's own sequence; what matters
 * here is that the reducer never invents one itself.
 */
function derivedId(commandId: string): number {
  let hash = 2166136261
  for (let i = 0; i < commandId.length; i++) {
    hash ^= commandId.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  // Positive, and clear of the reserved global session id.
  return (hash >>> 0) % 2147483647 + 1
}

function followUpText(value: unknown, hasAttachments = false): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text && !hasAttachments) throw new InvalidCommand('Enter a message to queue.')
  return text
}

function selectedPermissionMode(
  driverKind: SessionState['driverKind'],
  requested: SessionState['permissionMode'],
  fallback?: SessionState['permissionMode'] | null,
): { permissionMode?: SessionState['permissionMode'] } {
  if (requested !== undefined) {
    if (!isPermissionMode(requested) || !supportsPermissionMode(driverKind, requested))
      throw new InvalidCommand('Choose a permission mode supported by this provider.')
    return { permissionMode: requested }
  }
  return fallback ? { permissionMode: fallback } : {}
}

function validateReasoningEffort(effort: unknown): void {
  if (effort !== undefined && (typeof effort !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(effort)))
    throw new InvalidCommand('Choose a valid reasoning effort.')
}

function supportsModelSelection(driverKind: unknown): boolean {
  return modelSelectionDrivers.includes(driverKind as DriverKind)
}

function sessionModel(command: { driverKind: unknown, model?: string, codexTurnOptions?: CodexTurnOptions, reasoningEffort?: string, kiroAgent?: string }): {
  model?: string
  codexTurnOptions?: CodexTurnOptions
  reasoningEffort?: string
  kiroAgent?: string
} {
  const { kiroAgent } = command
  if (kiroAgent !== undefined && (command.driverKind !== 'kiro' || typeof kiroAgent !== 'string' || !kiroAgent.trim()
    || kiroAgent.trim() !== kiroAgent || kiroAgent.length > 200 || /[\r\n\0]/u.test(kiroAgent)))
    throw new InvalidCommand('Choose a valid Kiro agent.')
  const model = command.model ? { model: command.model } : kiroAgent ? { model: 'default' } : {}
  if (command.reasoningEffort !== undefined) {
    // Claude lists its default as a model of its own, with effort levels.
    if (!supportsModelSelection(command.driverKind) || typeof command.model !== 'string' || !command.model.trim()
      || (command.model === 'default' && command.driverKind !== 'claude')) {
      const provider = supportsModelSelection(command.driverKind) ? providerNames[command.driverKind as DriverKind] : 'Kiro'
      throw new InvalidCommand(`Choose a specific ${provider} model to set reasoning effort.`)
    }
    validateReasoningEffort(command.reasoningEffort)
  }
  const options = command.codexTurnOptions
  if (options === undefined) return {
    ...model,
    ...(command.reasoningEffort === undefined ? {} : { reasoningEffort: command.reasoningEffort }),
    ...(kiroAgent === undefined ? {} : { kiroAgent }),
  }
  if (command.driverKind !== 'codex' || typeof command.model !== 'string' || !command.model.trim()
    || !options || typeof options !== 'object' || Array.isArray(options)
    || Object.keys(options).some(key => key !== 'effort' && key !== 'serviceTier'))
    throw new InvalidCommand('Model options require a specific Codex model.')

  const { effort, serviceTier } = options
  validateReasoningEffort(effort)
  if (serviceTier !== undefined && (typeof serviceTier !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(serviceTier)))
    throw new InvalidCommand('Choose a valid speed tier.')
  return effort || serviceTier ? { ...model, codexTurnOptions: { ...(effort ? { effort } : {}), ...(serviceTier ? { serviceTier } : {}) } } : model
}

function requestedCodexSelection(session: SessionState, selection: CodexTurnSelection | undefined): CodexTurnSelection | undefined {
  if (selection === undefined) return undefined
  if (session.driverKind !== 'codex' || !selection || typeof selection.model !== 'string'
    || !selection.model.trim() || selection.model.length > 200)
    throw new InvalidCommand('Choose a model for this Codex conversation.')
  const { model, ...options } = selection
  const { codexTurnOptions } = sessionModel({ driverKind: session.driverKind, model, codexTurnOptions: options })
  return { model, ...codexTurnOptions }
}

type TurnSelections = { codexSelection?: CodexTurnSelection, modelSelection?: ModelTurnSelection, modelName?: string }

function requestedTurnSelections(session: SessionState, input: TurnSelections): TurnSelections {
  const codexSelection = requestedCodexSelection(session, input.codexSelection)
  if (input.modelSelection === undefined) return codexSelection ? { codexSelection } : {}

  const selection = input.modelSelection
  if (!supportsModelSelection(session.driverKind) || !selection || typeof selection.model !== 'string'
    || !selection.model.trim() || selection.model.length > 200
    || Object.keys(selection).some(key => key !== 'model' && key !== 'effort' && key !== 'agent'))
    throw new InvalidCommand(`Choose a model for this ${providerNames[session.driverKind]} conversation.`)
  const { reasoningEffort, kiroAgent } = sessionModel({
    driverKind: session.driverKind, model: selection.model, reasoningEffort: selection.effort,
    kiroAgent: selection.agent === undefined ? session.kiroAgent : selection.agent,
  })
  return { modelSelection: {
    model: selection.model, ...(reasoningEffort === undefined ? {} : { effort: reasoningEffort }),
    ...(kiroAgent === undefined ? {} : { agent: kiroAgent }),
  } }
}

function turnStarted(session: SessionState, text: string, selections?: TurnSelections, queuedId?: string, freshContext = false, attachments?: ComposerAttachment[], terminalExcerpts?: TerminalExcerpt[]): Extract<EventPayload, { type: 'turn.started' }> {
  const compaction = isCompactCommand(text, session.driverKind)
  if (freshContext && (typeof text !== 'string' || (!text.trim() && !attachments?.length && !terminalExcerpts?.length) || isClearCommand(text) || compaction))
    throw new InvalidCommand('Write a message to start the fresh provider session.')
  const codexSelection = compaction ? undefined : selections?.codexSelection ?? (session.driverKind === 'codex' && session.model
    ? { model: session.model, ...session.codexTurnOptions } : undefined)
  const requestedModel = compaction ? undefined : selections?.modelSelection ?? (supportsModelSelection(session.driverKind) && session.model
    ? { model: session.model, ...(session.reasoningEffort === undefined ? {} : { effort: session.reasoningEffort }) } : undefined)
  const modelSelection = requestedModel && requestedModel.agent === undefined && session.kiroAgent !== undefined
    ? { ...requestedModel, agent: session.kiroAgent } : requestedModel
  const selectedId = codexSelection?.model ?? modelSelection?.model ?? session.model
  const modelName = selections?.modelName ?? (selectedId === session.model ? session.modelName : undefined)
  const modelChanged = session.turns.length > 0 && (codexSelection
    ? codexSelection.model !== session.model || codexSelection.effort !== session.codexTurnOptions?.effort
      || codexSelection.serviceTier !== session.codexTurnOptions?.serviceTier
    : modelSelection && (modelSelection.model !== session.model || modelSelection.effort !== session.reasoningEffort || modelSelection.agent !== session.kiroAgent))
  return {
    type: 'turn.started', turnId: (session.lastTurnId ?? session.turns.at(-1)?.id ?? 0) + 1, role: 'user', text,
    ...(attachments?.length ? { attachments } : {}),
    ...(terminalExcerpts?.length ? { terminalExcerpts } : {}),
    ...(queuedId ? { queuedId } : {}),
    ...(freshContext ? { freshContext: true } : {}),
    ...(compaction ? { compaction: true } : {}),
    ...(codexSelection ? { codexSelection } : {}),
    ...(modelSelection ? { modelSelection } : {}),
    ...(modelChanged ? { modelChanged: true } : {}),
    ...(!compaction && modelName && (modelChanged || selectedId !== session.model || modelName !== session.modelName) ? { modelName } : {}),
  }
}

/**
 * A thread continues by itself when its settings say so, or when it was already
 * doing that and the agent refused it again with a later reset.
 */
function stoppedByLimit(state: HarnessState, sessionId: number, stop: UsageLimitStop, at: number) {
  const session = state.sessions.get(sessionId)
  const resetsAt = usageLimitReset(stop, at)
  const continuing = session?.turns.at(-1)?.continuesLimitedTurnId !== undefined
  return {
    ...(resetsAt === undefined ? {} : { resetsAt }),
    resume: resetsAt !== undefined && Boolean(session) && (continuing || workspaceSettings(state, session!.workspaceId).resumeAfterUsageLimit),
  }
}

const restartAttemptLimit = 3
const restartAttemptWindow = 5 * 60 * 1000

function restartLimitReached(session: SessionState, at: number): boolean {
  const cutoff = at - restartAttemptWindow
  let expected = session.turns.at(-1)?.id
  for (const turn of session.turns.slice(-restartAttemptLimit).reverse()) {
    if (turn.id !== expected || turn.restartedFromTurnId === undefined || (turn.restartRequestedAt ?? 0) < cutoff) return false
    expected = turn.restartedFromTurnId
  }
  return session.turns.length >= restartAttemptLimit
}

function eligibleForRestart(state: HarnessState, session: SessionState, at: number): boolean {
  return session.state === 'running' && session.pendingApprovals.length === 0 && session.pendingInputs.length === 0
    && !session.handoff?.pending && !session.pendingRewind && !session.conversationRewind && !providerConversation(session)?.resumeSessionAt
    && !session.navigation?.archivedAt && !session.navigation?.settledAt && (session.navigation?.snoozedUntil ?? 0) <= at
    && state.workspaces.get(session.workspaceId)?.trusted === true
    && workspaceSettings(state, session.workspaceId).continueThreadsAfterRestart
}

function checkoutRewindPending(state: HarnessState, session: SessionState, checkingOwnRewind = false): boolean {
  for (const other of state.sessions.values()) {
    if ((other.pendingRewind || (other.conversationRewind?.checkpointId && (!checkingOwnRewind || other.id !== session.id)))
      && sharesCheckout(state, session, other)) return true
  }
  return false
}

function checkoutBranchPending(state: HarnessState, session: SessionState): boolean {
  return [...state.sessions.values()].some(other => other.gitBranchAttempt && sharesCheckout(state, session, other))
}

type OrganizeThreadCommand = Extract<Command, { type: 'session.organize' }>

function organizeThread(state: HarnessState, command: OrganizeThreadCommand, envelope: CommandEnvelope): AppendableEvent[] {
  const session = state.sessions.get(command.sessionId)
  if (!session) throw new InvalidCommand('This thread no longer exists.')
  const profileId = state.workspaces.get(session.workspaceId)?.profileId

  if (command.action === 'undo') {
    if (command.undoScope) {
      const events = restoreThreadUndoGroup(state, profileId, command.undoScope, session.id, command.sourceCommandId, envelope)
      if (!events.length) throw new InvalidCommand('This action can no longer be undone.')
      return events
    }
    const record = profileId === undefined ? undefined : state.profiles.get(profileId)?.threadUndo
    if (!record || record.sourceCommandId !== command.sourceCommandId || record.sessionId !== session.id
      || record.expiresAt <= envelope.at || record.entries.some(entry => {
        const current = state.sessions.get(entry.sessionId)
        return !current || state.workspaces.get(current.workspaceId)?.profileId !== profileId
          || threadPlacementKeys.some(key => key in entry.after && (current.navigation?.[key] ?? null) !== entry.after[key])
      })) throw new InvalidCommand('This action can no longer be undone.')
    return record.entries.map(({ sessionId, before }) => ({
      sessionId, commandId: envelope.id, at: envelope.at, payload: {
        type: 'session.navigation-changed', changes: {
          ...before,
          ...(before.snoozedUntil != null && before.snoozedUntil <= envelope.at && { snoozedUntil: null }),
        },
      },
    }))
  }

  const events = organizeThreadEvents(state, session, command, envelope)
  let action: ThreadUndoRecord['action'] | undefined
  if (command.action === 'archive') action = 'archived'
  else if (command.action === 'snooze') action = 'snoozed'
  else if (command.action === 'settle' || (command.action === 'drop' && command.destination === 'settled')) action = 'settled'
  else if (command.action === 'unpin' || (command.action === 'drop' && command.destination === 'active'
    && session.navigation?.pinnedOrder != null)) action = 'unpinned'
  const last = events.at(-1)?.payload
  if (action && last?.type === 'session.navigation-changed') {
    const entries = events.flatMap(({ sessionId, payload }) => {
      if (payload.type !== 'session.navigation-changed') return []
      const navigation = state.sessions.get(sessionId)?.navigation
      const before: Omit<ThreadNavigation, 'title'> = {}
      const after: Omit<ThreadNavigation, 'title'> = {}
      for (const key of threadPlacementKeys) {
        if (key in payload.changes) {
          before[key] = navigation?.[key] ?? null
          after[key] = payload.changes[key] ?? null
        }
      }
      return [{ sessionId, before, after }]
    })
    const batch = typeof command.undoBatch === 'string' && /^[a-z0-9_-]{1,80}$/.test(command.undoBatch) ? command.undoBatch : undefined
    last.undo = {
      sourceCommandId: envelope.id, sessionId: session.id, action, expiresAt: envelope.at + threadUndoDuration, entries,
      ...(batch ? { batch } : {}),
    }
    if (command.undoScope) {
      for (const event of events) {
        if (event.payload.type === 'session.navigation-changed') event.payload.undoScope = { key: command.undoScope }
      }
    }
  }
  return events
}

function organizeThreadEvents(state: HarnessState, session: SessionState, command: Exclude<OrganizeThreadCommand, { action: 'undo' }>, envelope: CommandEnvelope): AppendableEvent[] {
  const { archivedAt, settledAt, snoozedUntil, pinnedOrder } = session.navigation ?? {}
  const { id: commandId, at } = envelope
  const change = (changes: Partial<ThreadNavigation>, sessionId = session.id): AppendableEvent => ({
    sessionId, commandId, at, payload: { type: 'session.navigation-changed', changes },
  })

  if (archivedAt && command.action !== 'restore')
    throw new InvalidCommand('Restore this thread before changing it.')
  switch (command.action) {
    case 'drop': {
      const { destination, anchor } = command
      if (destination !== 'pinned' && destination !== 'active' && destination !== 'settled')
        throw new InvalidCommand('Choose a thread destination.')
      if (anchor !== undefined && (!anchor || !Number.isSafeInteger(anchor.sessionId)
        || (anchor.placement !== 'before' && anchor.placement !== 'after') || destination === 'settled'))
        throw new InvalidCommand('Choose a valid place for this thread.')
      if (threadShelf(session) === 'working') throw new InvalidCommand('Wait for the thread to leave Working before moving it.')
      if (destination === 'settled') {
        if (isTurnActive(session.state)) throw new InvalidCommand('Wait for the turn to finish before settling.')
        if (threadShelf(session) === 'settled') return []
        return [change({ settledAt: at, activeOrder: null, pinnedOrder: null, snoozedUntil: null })]
      }
      if (session.state === 'stopped' || (destination === 'active' && session.state === 'running'))
        throw new InvalidCommand('This thread cannot move to that section in its current state.')
      const workspace = state.workspaces.get(session.workspaceId)
      if (!workspace) throw new InvalidCommand('This thread has no project on the host.')
      const sameActiveGroup = (candidate: SessionState): boolean => {
        const other = state.workspaces.get(candidate.workspaceId)
        return other?.profileId === workspace.profileId && (workspace.scratch ? other.scratch === true : other.id === workspace.id)
      }

      const pinned = destination === 'pinned' ? profilePinnedThreads(state, workspace.profileId) : []
      const group = destination === 'pinned' ? pinned.filter(isVisiblePin)
        : [...state.sessions.values()].reverse().filter(candidate => sameActiveGroup(candidate)
          && candidate.state !== 'stopped' && !candidate.navigation?.settledAt).sort(activeThreadOrder)
      // A working thread keeps its place in its project, so others can be put beside it.
      const isPlaced = (candidate: SessionState) => threadShelf(candidate) === destination || (destination === 'active' && threadShelf(candidate) === 'working')
      const target = anchor ? group.find(candidate => candidate.id === anchor.sessionId && isPlaced(candidate))
        : group.find(candidate => candidate !== session && threadShelf(candidate) === destination)
      if (anchor && !target) throw new InvalidCommand('Choose a destination thread in this section.')
      if (target === session) return []
      const ordered = group.filter(candidate => candidate !== session)
      ordered.splice(target ? ordered.indexOf(target) + (anchor?.placement === 'after' ? 1 : 0) : 0, 0, session)

      const ranks = group.map(candidate => candidate.navigation?.pinnedOrder ?? 0)
      if (destination === 'pinned' && ordered.length > group.length) ranks.push((pinned.at(-1)?.navigation?.pinnedOrder ?? 0) + 1)
      return ordered.flatMap((candidate, index) => {
        const fields: Partial<ThreadNavigation> = destination === 'pinned'
          ? { pinnedOrder: ranks[index] } : { activeOrder: index + 1 }
        if (candidate === session) {
          if (snoozedUntil) fields.snoozedUntil = null
          if (settledAt) fields.settledAt = null
          if (destination === 'active' && pinnedOrder != null) fields.pinnedOrder = null
        }
        return Object.entries(fields).every(([key, value]) => candidate.navigation?.[key as keyof ThreadNavigation] === value)
          ? [] : [change(fields, candidate.id)]
      })
    }
    case 'rename': {
      const title = typeof command.title === 'string' ? command.title.trim() : ''
      if (!title || title.length > 120) throw new InvalidCommand('Enter a title of 1 to 120 characters.')
      return title === session.navigation?.title ? [] : [change({ title })]
    }
    case 'pin':
    case 'reorder-pin':
    case 'move-pin': {
      if (settledAt || snoozedUntil) throw new InvalidCommand('Bring this thread back to active work before pinning it.')
      const profileId = state.workspaces.get(session.workspaceId)?.profileId
      const pins = profilePinnedThreads(state, profileId)
      if (command.action === 'pin') {
        if (pinnedOrder != null) return []
        const lastPin = pins.at(-1)?.navigation?.pinnedOrder ?? 0
        return [change({ pinnedOrder: lastPin + 1 })]
      }
      const visiblePins = pins.filter(isVisiblePin)
      if (command.action === 'reorder-pin') {
        const { targetSessionId, placement } = command
        const target = visiblePins.find(candidate => candidate.id === targetSessionId)
        if (!target || pinnedOrder == null || (placement !== 'before' && placement !== 'after'))
          throw new InvalidCommand('Choose a visible pin in this profile.')
        if (target === session) return []
        const ordered = visiblePins.filter(candidate => candidate !== session)
        ordered.splice(ordered.indexOf(target) + (placement === 'after' ? 1 : 0), 0, session)
        return ordered.flatMap((pin, index) => {
          const order = visiblePins[index]!.navigation!.pinnedOrder!
          return pin.navigation!.pinnedOrder === order ? [] : [change({ pinnedOrder: order }, pin.id)]
        })
      }
      if (pinnedOrder == null || !('direction' in command) || (command.direction !== 'up' && command.direction !== 'down'))
        throw new InvalidCommand('Choose a direction for a pinned thread.')
      const index = visiblePins.findIndex(candidate => candidate.id === session.id)
      const neighbor = visiblePins[index + (command.direction === 'up' ? -1 : 1)]
      return neighbor ? [change({ pinnedOrder: neighbor.navigation!.pinnedOrder! }), change({ pinnedOrder }, neighbor.id)] : []
    }
    case 'unpin':
      return pinnedOrder == null ? [] : [change({ pinnedOrder: null })]
    case 'settle':
      if (isTurnActive(session.state)) throw new InvalidCommand('Wait for the turn to finish before settling.')
      return settledAt ? [] : [change({ settledAt: at, ...(session.navigation?.activeOrder != null && { activeOrder: null }), pinnedOrder: null, snoozedUntil: null })]
    case 'auto-settle': {
      if (command.mode !== 'never' && command.mode !== 'follow-settings')
        throw new InvalidCommand('Choose whether this thread follows auto-settle settings.')
      const autoSettle = command.mode === 'never' ? 'never' : null
      return autoSettle === (session.navigation?.autoSettle ?? null) ? [] : [change({ autoSettle })]
    }
    case 'unsettle':
      return settledAt ? [change({ settledAt: null })] : []
    case 'archive':
      if (isTurnActive(session.state) || session.conversationRewind)
        throw new InvalidCommand('Wait for the turn or conversation rewind to finish before archiving.')
      return [change({ archivedAt: at })]
    case 'restore':
      return archivedAt ? [change({ archivedAt: null })] : []
    case 'snooze':
      if (command.until !== snoozeUntilWoken
        && (!Number.isSafeInteger(command.until) || command.until <= at || command.until - at > maximumThreadSnooze))
        throw new InvalidCommand('Choose a wake time within the next year.')
      return [change({ snoozedUntil: command.until })]
    case 'wake':
      return snoozedUntil ? [change({ snoozedUntil: null, settledAt: null })] : []
    case 'read':
      return isThreadUnread(session) ? [change({ readTurnId: session.turns.at(-1)!.id })] : []
    case 'unread':
      return session.navigation?.readTurnId === null || isThreadUnread(session) ? [] : [change({ readTurnId: null })]
    default:
      throw new InvalidCommand('Unknown thread action.')
  }
}

// Show the action being authorized without recording the provider's full
// payload. In particular, omit file contents and connector arguments.
function approvalDetail(args: unknown): string | undefined {
  if (typeof args !== 'object' || !args) return
  const { command, file_path, filePath, path } = args as Record<string, unknown>
  const commandText = Array.isArray(command) && command.length && command.every(part => typeof part === 'string')
    ? JSON.stringify(command)
    : command
  const detail = [commandText, file_path, filePath, path].find(
    (value): value is string => typeof value === 'string' && value.trim().length > 0,
  )
  if (detail && detail.length > 4096)
    return detail.slice(0, 4096) + '\n[Preview truncated]'
  return detail
}

export function reduce(state: HarnessState, command: Command, envelope: CommandEnvelope, submission?: Extract<InternalCommand, { type: 'thread.composer.submit' }>): AppendableEvent[] {
  const { attachments, resumeCodexSession, handoffLabels, modelName } = submission ?? {}
  if (command.type === 'thread.composer.submit') {
    return reduce(state, command.intent, envelope, command)
  }
  if ('text' in command && (attachments !== undefined || ('terminalExcerpts' in command && command.terminalExcerpts?.length))) {
    const driverKind = 'driverKind' in command ? command.driverKind : 'sessionId' in command ? state.sessions.get(command.sessionId)?.driverKind : undefined
    if (isClearCommand(command.text) || isCompactCommand(command.text, driverKind))
      throw new InvalidCommand(attachments !== undefined ? 'Remove the attachments before running this command.' : 'Remove terminal excerpts before running this command.')
  }
  const terminalExcerpts = 'terminalExcerpts' in command ? command.terminalExcerpts : undefined
  if (terminalExcerpts !== undefined && !validTerminalExcerpts(terminalExcerpts))
    throw new InvalidCommand('Choose valid terminal excerpts within the message limit.')
  if ('backgroundProviderSessionId' in command && command.backgroundProviderSessionId) {
    const session = state.sessions.get(command.sessionId)
    const turn = session?.turns.at(-1)
    const source = session?.turns.find(candidate => candidate.id === command.turnId)
    const sameQuery = command.retainedQuery === true && turn && session?.driverKind === 'claude'
      && !turn.freshContext && !turn.compaction && !turn.switchedProvider && !turn.modelChanged && !turn.replacesTurnId && !turn.restartedFromTurnId
      && (!turn.boundProviderSessionId || turn.boundProviderSessionId === command.backgroundProviderSessionId)
    if (!session || (turn?.id !== command.turnId && turn?.nativeContinuation?.sourceTurnId !== command.turnId && !sameQuery)
      || source?.status !== 'complete'
      || source.boundProviderSessionId !== command.backgroundProviderSessionId
      || session.providerSessionId !== command.backgroundProviderSessionId
      || !state.workspaces.get(session.workspaceId)?.trusted) return []
  }
  const excerptPayload = terminalExcerpts?.length ? { terminalExcerpts } : {}
  const at = envelope.at
  const commandId = envelope.id

  switch (command.type) {
    case 'settings.update': {
      // Only what actually moves. A client that re-sends the whole settings
      // object on every keystroke would otherwise fill the log with events
      // that changed nothing, and "when did this change?" would stop having
      // an answer.
      if (command.workspaceId !== undefined && command.profileId !== undefined)
        throw new InvalidCommand('Change a setting for a project or for a profile, not both.')

      if (command.workspaceId === undefined && command.profileId === undefined) {
        const changes = settingsDelta(state.settings, command.changes)
        if (Object.keys(changes).length === 0)
          throw new InvalidCommand('settings.update changes nothing')

        return [{ sessionId: GLOBAL_SESSION_ID, commandId, at, payload: { type: 'settings.updated', changes } }]
      }

      // Measured against what this scope itself pins, not against the answer
      // in force: pinning the agent the host currently defaults to is a real
      // change, because it stops following the host.
      const scope = command.workspaceId === undefined
        ? state.profiles.get(command.profileId!)
        : state.workspaces.get(command.workspaceId)
      if (!scope) {
        throw new InvalidCommand(command.workspaceId === undefined
          ? 'That profile is not on this host.'
          : 'That project is not open on this host.')
      }
      const pinned = scope.settings ?? {}
      const changes = projectSettingsDelta(pinned, command.changes)
      const inherit = acceptedProjectSettingKeys(command.inherit).filter(key => pinned[key] !== undefined)
      if (Object.keys(changes).length === 0 && inherit.length === 0)
        throw new InvalidCommand('settings.update changes nothing')

      return [{
        sessionId: GLOBAL_SESSION_ID,
        commandId,
        at,
        payload: {
          type: 'settings.updated',
          changes,
          ...(command.workspaceId === undefined ? { profileId: command.profileId } : { workspaceId: command.workspaceId }),
          ...(inherit.length ? { inherit } : {}),
        },
      }]
    }

    case 'profile.create': {
      if (!command.name.trim()) throw new InvalidCommand('Give the profile a name.')
      const profileId = derivedId(commandId)
      return [{
        sessionId: GLOBAL_SESSION_ID,
        commandId,
        at,
        payload: {
          type: 'profile.created',
          profileId,
          name: command.name,
          // Omitted rather than sent empty, so "no icon given" and "the empty
          // icon" cannot be confused on replay.
          ...(command.icon ? { icon: command.icon } : {}),
          ...(command.tint ? { tint: command.tint } : {}),
        },
      }]
    }

    case 'profile.update': {
      if (!state.profiles.has(command.profileId))
        throw new InvalidCommand(`no such profile: ${command.profileId}`)
      if (command.name !== undefined && !command.name.trim()) throw new InvalidCommand('Give the profile a name.')

      // Only what was actually asked for. Restating unchanged fields would make
      // the log unable to answer "what did this change?".
      const changed = {
        ...(command.name !== undefined ? { name: command.name } : {}),
        ...(command.icon !== undefined ? { icon: command.icon } : {}),
        ...(command.tint !== undefined ? { tint: command.tint } : {}),
        ...(command.position !== undefined ? { position: command.position } : {}),
      }
      if (Object.keys(changed).length === 0)
        throw new InvalidCommand('profile.update changes nothing')

      return [{
        sessionId: GLOBAL_SESSION_ID,
        commandId,
        at,
        payload: { type: 'profile.updated', profileId: command.profileId, ...changed },
      }]
    }

    case 'profile.claude-compaction.update': {
      const profile = state.profiles.get(command.profileId)
      const { providerInstanceId } = command
      if (!profile || !Number.isSafeInteger(providerInstanceId) || providerInstanceId <= 0)
        throw new InvalidCommand('Choose an available Claude account.')
      const changes = acceptedClaudeAccountCompaction(command.changes)
      if (!Object.keys(changes).length) throw new InvalidCommand('Enter valid Claude compaction settings.')
      const previous = profile.claudeCompactionByAccount?.[providerInstanceId]
      if (Object.entries(changes).every(([key, value]) => (previous?.[key as keyof typeof changes] ?? null) === value))
        return []

      return [{ sessionId: GLOBAL_SESSION_ID, commandId, at, payload: {
        type: 'profile.claude-compaction.updated', profileId: profile.id, providerInstanceId, changes,
      } }]
    }

    case 'profile.model-favorite.set': {
      const profile = state.profiles.get(command.profileId)
      if (!profile) throw new InvalidCommand('This profile is unavailable.')
      const { favorite, selected } = command
      if (!favorite || typeof favorite.driverKind !== 'string' || !favorite.driverKind
        || typeof favorite.model !== 'string' || !favorite.model.trim() || favorite.model.length > 200
        || typeof selected !== 'boolean' || (favorite.providerInstanceId !== undefined
          && (!Number.isSafeInteger(favorite.providerInstanceId) || favorite.providerInstanceId <= 0)))
        throw new InvalidCommand('Choose a model to save.')

      const favorites = profile.modelFavorites ?? []
      const exists = modelFavoriteIndex(favorites, favorite) >= 0
      if (exists === selected) return []
      const { driverKind, providerInstanceId, model } = favorite
      return [{
        sessionId: GLOBAL_SESSION_ID,
        commandId,
        at,
        payload: {
          type: 'profile.model-favorite.changed', profileId: profile.id, selected,
          favorite: { driverKind, model, ...(providerInstanceId === undefined ? {} : { providerInstanceId }) },
        },
      }]
    }

    case 'profile.delete': {
      const profile = state.profiles.get(command.profileId)
      if (!profile)
        throw new InvalidCommand(`no such profile: ${command.profileId}`)

      // Everything the profile owned goes with it. Removing only the profile
      // left its workspaces pointing at an id that no longer existed and its
      // sessions reachable by nothing — present in the state, absent from every
      // view, and impossible to delete afterwards because the only handle on
      // them was the profile.
      const workspaceIds = [...profile.workspaceIds]
      const owned = new Set(workspaceIds)
      if ([...state.sessions.values()].some(session => session.gitBranchAttempt && owned.has(session.workspaceId)))
        throw new InvalidCommand('Wait for the Git branch action to finish before deleting this profile.')
      if ([...state.sessions.values()].some(session => (session.pendingRewind || session.conversationRewind) && owned.has(session.workspaceId)))
        throw new InvalidCommand('Wait for the current rewind to finish before deleting this profile.')
      const sessionIds = [...state.sessions.values()]
        .filter(session => owned.has(session.workspaceId))
        .map(session => session.id)

      return [{
        sessionId: GLOBAL_SESSION_ID,
        commandId,
        at,
        payload: { type: 'profile.deleted', profileId: command.profileId, workspaceIds, sessionIds },
      }]
    }

    case 'mcp.add': {
      const profile = state.profiles.get(command.profileId)
      if (!profile)
        throw new InvalidCommand(`no such profile: ${command.profileId}`)
      if (!command.name.trim())
        throw new InvalidCommand('an MCP server needs a name')
      // The name is the key the provider addresses tools by, so two servers
      // sharing one would make which tools an agent gets depend on ordering.
      if (profile.mcpServers.some(server => server.name === command.name))
        throw new InvalidCommand(`${command.name} is already attached to this profile`)
      if (command.transport === 'stdio' ? !command.command : !command.url)
        throw new InvalidCommand(
          command.transport === 'stdio'
            ? 'a stdio server needs a command'
            : `an ${command.transport} server needs a url`,
        )

      return [{
        sessionId: GLOBAL_SESSION_ID,
        commandId,
        at,
        payload: {
          type: 'mcp.added',
          profileId: command.profileId,
          name: command.name,
          transport: command.transport,
          ...(command.command ? { command: command.command } : {}),
          ...(command.args?.length ? { args: command.args } : {}),
          ...(command.env && Object.keys(command.env).length ? { env: command.env } : {}),
          ...(command.url ? { url: command.url } : {}),
          ...(command.headers && Object.keys(command.headers).length ? { headers: command.headers } : {}),
        },
      }]
    }

    case 'mcp.remove': {
      const profile = state.profiles.get(command.profileId)
      if (!profile)
        throw new InvalidCommand(`no such profile: ${command.profileId}`)
      if (!profile.mcpServers.some(server => server.name === command.name))
        throw new InvalidCommand(`no MCP server named ${command.name} on this profile`)

      return [{
        sessionId: GLOBAL_SESSION_ID,
        commandId,
        at,
        payload: { type: 'mcp.removed', profileId: command.profileId, name: command.name },
      }]
    }

    case 'mcp.setEnabled': {
      const profile = state.profiles.get(command.profileId)
      if (!profile)
        throw new InvalidCommand(`no such profile: ${command.profileId}`)
      if (!profile.mcpServers.some(server => server.name === command.name))
        throw new InvalidCommand(`no MCP server named ${command.name} on this profile`)

      return [{
        sessionId: GLOBAL_SESSION_ID,
        commandId,
        at,
        payload: {
          type: 'mcp.enabledChanged',
          profileId: command.profileId,
          name: command.name,
          enabled: command.enabled,
        },
      }]
    }

    case 'workspace.add': {
      if (!state.profiles.has(command.profileId))
        throw new InvalidCommand(`no such profile: ${command.profileId}`)
      const workspaceId = derivedId(commandId)
      return [{
        sessionId: GLOBAL_SESSION_ID,
        commandId,
        at,
        payload: {
          type: 'workspace.added',
          workspaceId,
          profileId: command.profileId,
          path: command.path,
        },
      }]
    }

    case 'workspace.register': {
      const existingProfile = command.profileId ?? state.profiles.keys().next().value
      const profileId = existingProfile ?? derivedId(commandId)
      if (existingProfile !== undefined && !state.profiles.has(profileId))
        throw new InvalidCommand('This profile is no longer available.')
      if ([...state.workspaces.values()].some(w => w.profileId === profileId && w.path === command.path))
        throw new InvalidCommand('This folder is already in the profile.')

      const workspaceId = derivedId(commandId)
      const event = { sessionId: GLOBAL_SESSION_ID, commandId, at }
      const events: AppendableEvent[] = []
      if (existingProfile === undefined)
        events.push({ ...event, payload: { type: 'profile.created', profileId, name: 'Projects' } })
      events.push({ ...event, payload: { type: 'workspace.added', workspaceId, profileId, path: command.path } })
      if (command.trusted === true)
        events.push({ ...event, payload: { type: 'workspace.trust-changed', workspaceId, trusted: true } })
      return events
    }

    case 'device.pair': {
      if (!command.deviceId.trim() || !command.tokenHash.trim())
        throw new InvalidCommand('a paired device needs an id and a token hash')
      // Re-pairing under an existing id would leave two devices answering to
      // one name with only the newer token working, and revoking the visible
      // one would not close the older grant.
      if (state.devices.has(command.deviceId))
        throw new InvalidCommand(`device ${command.deviceId} is already paired`)

      return [{
        sessionId: GLOBAL_SESSION_ID,
        commandId,
        at,
        payload: {
          type: 'device.paired',
          deviceId: command.deviceId,
          name: command.name || 'a device',
          tokenHash: command.tokenHash,
          at,
        },
      }]
    }

    case 'device.renew': {
      const device = state.devices.get(command.deviceId)
      if (!device || device.tokenHash !== command.previousTokenHash)
        throw new InvalidCommand('this device credential changed before renewal')
      if (!command.tokenHash.trim() || command.tokenHash === device.tokenHash)
        throw new InvalidCommand('renewal needs a new credential')
      return [{
        sessionId: GLOBAL_SESSION_ID,
        commandId,
        at,
        payload: { type: 'device.renewed', deviceId: device.id, tokenHash: command.tokenHash },
      }]
    }

    case 'device.revoke': {
      if (!state.devices.has(command.deviceId))
        throw new InvalidCommand(`no such device: ${command.deviceId}`)
      return [{
        sessionId: GLOBAL_SESSION_ID,
        commandId,
        at,
        payload: { type: 'device.revoked', deviceId: command.deviceId },
      }]
    }

    case 'workspace.trust': {
      if (!state.workspaces.has(command.workspaceId))
        throw new InvalidCommand(`no such workspace: ${command.workspaceId}`)
      return [{
        sessionId: GLOBAL_SESSION_ID,
        commandId,
        at,
        payload: {
          type: 'workspace.trust-changed',
          workspaceId: command.workspaceId,
          trusted: command.trusted,
        },
      }]
    }

    case 'workspace.issue-projects': {
      const workspace = state.workspaces.get(command.workspaceId)
      if (!workspace || workspace.scratch) throw new InvalidCommand('This project is no longer available.')
      const projects = acceptedIssueProjects(command.projects)
      if (!projects) throw new InvalidCommand('Choose teams or projects from a connected account.')
      if (JSON.stringify(projects) === JSON.stringify(workspace.issueProjects ?? [])) return []
      return [{
        sessionId: GLOBAL_SESSION_ID, commandId, at,
        payload: { type: 'workspace.issue-projects-changed', workspaceId: workspace.id, projects },
      }]
    }

    case 'workspace.promote': {
      const workspace = state.workspaces.get(command.workspaceId)
      if (!workspace) throw new InvalidCommand('This workspace is no longer available.')
      if (!workspace.scratch) return []
      return [{
        sessionId: GLOBAL_SESSION_ID,
        commandId,
        at,
        payload: { type: 'workspace.promoted', workspaceId: command.workspaceId },
      }]
    }

    case 'session.scratch.create':
      throw new InvalidCommand('A projectless session needs a host scratch folder.')

    case 'thread.scratch.create': {
      const existingProfile = command.profileId ?? state.profiles.keys().next().value
      const sessionId = derivedId(commandId)
      const profileId = existingProfile ?? sessionId
      if (existingProfile !== undefined && !state.profiles.has(existingProfile))
        throw new InvalidCommand('This profile is no longer available.')
      if (state.sessions.has(sessionId) || state.workspaces.has(sessionId))
        throw new InvalidCommand('This session ID is already in use.')

      const event = { sessionId: GLOBAL_SESSION_ID, commandId, at }
      const events: AppendableEvent[] = []
      if (existingProfile === undefined)
        events.push({ ...event, payload: { type: 'profile.created', profileId, name: 'Projects' } })
      events.push(
        { ...event, payload: { type: 'workspace.added', workspaceId: sessionId, profileId, path: command.path, scratch: true } },
        { ...event, payload: { type: 'workspace.trust-changed', workspaceId: sessionId, trusted: true } },
        {
          ...event,
          sessionId,
          payload: {
            type: 'session.created',
            workspaceId: sessionId,
            driverKind: command.driverKind,
            ...selectedPermissionMode(command.driverKind, command.permissionMode, state.settings.defaultPermissionMode),
            ...(command.providerInstanceId === undefined ? {} : { providerInstanceId: command.providerInstanceId }),
            ...sessionModel(command),
            ...(command.model && command.modelName ? { modelName: command.modelName } : {}),
          },
        },
      )
      return events
    }

    case 'thread.pull-request.link': {
      const session = state.sessions.get(command.sessionId)
      const workspace = session && state.workspaces.get(session.workspaceId)
      if (!session || !workspace?.trusted || workspace.scratch || session.navigation?.archivedAt)
        throw new InvalidCommand('This thread cannot link a pull request.')
      const { repository, number, repositoryKey } = command.pullRequest
      const title = normalizePullRequestTitle(command.pullRequest.title)
      const existing = session.linkedPullRequests?.find(link => link.repositoryKey === repositoryKey
        && samePullRequestIdentity(link, command.pullRequest))
      if (existing) {
        if (!title || existing.title === title || at < (existing.titleUpdatedAt ?? 0)) return []
        return [{ sessionId: session.id, commandId, at,
          payload: { type: 'session.pull-request-title-updated', repository, number, title } }]
      }
      const pullRequest = { repository, number, repositoryKey, ...(title && { title, titleUpdatedAt: at }) }
      return [{ sessionId: session.id, commandId, at, payload: { type: 'session.pull-request-linked', pullRequest } }]
    }

    case 'thread.pull-request.title': {
      const session = state.sessions.get(command.sessionId)
      const workspace = session && state.workspaces.get(session.workspaceId)
      const title = normalizePullRequestTitle(command.title)
      if (!session || !workspace?.trusted || session.navigation?.archivedAt || !title) return []
      const links = [session.pullRequest, ...session.linkedPullRequests ?? []]
      if (!links.some(link => link && samePullRequestIdentity(link, command)
        && link.title !== title && at >= (link.titleUpdatedAt ?? 0))) return []
      return [{ sessionId: session.id, commandId, at, payload: {
        type: 'session.pull-request-title-updated', repository: command.repository, number: command.number, title,
      } }]
    }

    case 'thread.issue.set': {
      const session = state.sessions.get(command.sessionId)
      const workspace = session && state.workspaces.get(session.workspaceId)
      const issue = issueReference(command.issue)
      if (!issue || !session || !workspace?.trusted || workspace.scratch || session.navigation?.archivedAt)
        throw new InvalidCommand('Choose an issue and an available thread in a trusted project.')
      const linked = session.linkedIssues?.some(existing => sameIssue(existing, issue)) ?? false
      if (linked === command.linked) return []
      return [{ sessionId: session.id, commandId, at, payload: { type: 'session.issue-link-changed', issue, linked: command.linked } }]
    }

    case 'thread.pull-request.create': {
      const workspace = state.workspaces.get(command.workspaceId)
      if (!workspace?.trusted || workspace.scratch)
        throw new InvalidCommand('Trust the project before checking out this pull request.')
      const sessionId = derivedId(commandId)
      if (state.sessions.has(sessionId)) throw new InvalidCommand('This session ID is already in use.')
      const { pullRequest } = command
      return [{
        sessionId,
        commandId,
        at,
        payload: {
          type: 'session.created',
          workspaceId: workspace.id,
          driverKind: state.settings.defaultDriver,
          ...selectedPermissionMode(state.settings.defaultDriver, undefined, workspaceSettings(state, workspace.id).defaultPermissionMode),
          isolate: true,
          worktree: { repositories: pullRequest.repositoryKey ? [pullRequest.repositoryKey] : [] },
          pullRequest,
        },
      }]
    }

    case 'thread.history.import': {
      const workspace = state.workspaces.get(command.workspaceId)
      if (!workspace?.trusted || workspace.scratch)
        throw new InvalidCommand('Trust the project before importing thread history.')
      const sessionId = derivedId(commandId)
      if (state.sessions.has(sessionId)) throw new InvalidCommand('This imported thread ID is already in use.')
      return [{ sessionId, commandId, at, payload: {
        type: 'session.created', workspaceId: workspace.id, driverKind: command.driverKind, importedHistory: command.history,
        ...(command.providerInstanceId !== undefined && { providerInstanceId: command.providerInstanceId }),
      } }]
    }

    case 'session.create': {
      const workspace = state.workspaces.get(command.workspaceId)
      if (!workspace)
        throw new InvalidCommand(`no such workspace: ${command.workspaceId}`)
      // The trust gate from PLAN.md §12. Refusing here rather than at the
      // driver means an untrusted workspace cannot start a session at all,
      // instead of starting one that fails confusingly later.
      if (!workspace.trusted)
        throw new InvalidCommand(`workspace ${command.workspaceId} is not trusted`)

      const issue = command.issue === undefined ? null : issueReference(command.issue)
      if (command.issue !== undefined && (!issue || workspace.scratch))
        throw new InvalidCommand('Choose a GitHub issue in a trusted project.')

      const selection = command.worktree
      if (selection !== undefined && (!command.isolate || !selection || typeof selection !== 'object'
        || (selection.baseBranch !== undefined && (typeof selection.baseBranch !== 'string' || selection.baseBranch.length > 255))
        || (selection.repositories !== undefined && (!Array.isArray(selection.repositories) || selection.repositories.length > 128
          || selection.repositories.some(key => typeof key !== 'string' || !key || key.length > 4096)))))
        throw new InvalidCommand('Choose valid repositories and a base branch for this worktree.')

      return [{
        sessionId: derivedId(commandId),
        commandId,
        at,
        payload: {
          type: 'session.created',
          workspaceId: command.workspaceId,
          driverKind: command.driverKind,
          ...selectedPermissionMode(command.driverKind, command.permissionMode, workspaceSettings(state, workspace.id).defaultPermissionMode),
          ...(command.providerInstanceId !== undefined ? { providerInstanceId: command.providerInstanceId } : {}),
          ...sessionModel(command),
          ...(command.model && modelName ? { modelName } : {}),
          ...(command.isolate ? { isolate: true } : {}),
          ...(selection && { worktree: selection }),
          ...(issue && { issue }),
        },
      }]
    }

    case 'session.mcp.set': {
      const session = state.sessions.get(command.sessionId)
      if (!session || session.navigation?.archivedAt) throw new InvalidCommand('Choose an available thread.')
      if (command.enabled !== null && typeof command.enabled !== 'boolean') throw new InvalidCommand('Choose whether this thread uses the server.')
      const server = state.profiles.get(state.workspaces.get(session.workspaceId)?.profileId ?? 0)?.mcpServers.find(server => server.name === command.name)
      if (!server) throw new InvalidCommand(`no MCP server named ${command.name} on this profile`)
      // A choice that says what the profile says is not kept, so the thread follows later changes.
      const enabled = command.enabled === server.enabled ? null : command.enabled
      if ((session.mcpServers?.[server.name] ?? null) === enabled) return []
      return [{ sessionId: session.id, commandId, at, payload: { type: 'session.mcp-changed', name: server.name, enabled } }]
    }

    case 'session.skill.set': {
      const session = state.sessions.get(command.sessionId)
      if (!session || session.navigation?.archivedAt) throw new InvalidCommand('Choose an available thread.')
      if (session.driverKind !== 'claude' && session.driverKind !== 'codex') throw new InvalidCommand('Only Claude Code and Codex can hide a skill.')
      if (typeof command.name !== 'string' || !/^[^\s/$]\S{0,99}$/u.test(command.name) || typeof command.enabled !== 'boolean') throw new InvalidCommand('Choose a skill.')
      const hidden = session.hiddenSkills ?? []
      if (hidden.includes(command.name) !== command.enabled) return []
      if (!command.enabled && hidden.length >= 200) throw new InvalidCommand('A thread can hide up to 200 skills.')
      return [{ sessionId: session.id, commandId, at, payload: { type: 'session.skill-changed', name: command.name, enabled: command.enabled } }]
    }

    case 'session.permission.set': {
      const session = state.sessions.get(command.sessionId)
      if (!session || session.navigation?.archivedAt || !state.workspaces.get(session.workspaceId)?.trusted)
        throw new InvalidCommand('Choose an available thread in a trusted project.')
      if (isTurnActive(session.state) || session.conversationRewind || session.fork?.state === 'pending')
        throw new InvalidCommand('Wait for the current operation to finish before changing permissions.')
      if (!isPermissionMode(command.mode) || !supportsPermissionMode(session.driverKind, command.mode))
        throw new InvalidCommand('Choose a permission mode supported by this provider.')
      if (session.permissionMode === command.mode) return []
      return [{ sessionId: session.id, commandId, at, payload: { type: 'session.permission-changed', mode: command.mode } }]
    }

    case 'session.fork': {
      const source = state.sessions.get(command.sessionId)
      const turn = forkResponsePoint(source, command.turnId)
      if (!source || !turn || source.conversationRewind)
        throw new InvalidCommand('Choose a completed response in an available conversation.')
      if (checkoutBranchPending(state, source)) throw new InvalidCommand('Wait for the Git branch action to finish.')
      if (!state.workspaces.get(source.workspaceId)?.trusted)
        throw new InvalidCommand('Trust this workspace before forking a conversation.')

      const sessionId = derivedId(commandId)
      if (state.sessions.has(sessionId)) throw new InvalidCommand('This fork ID is already in use.')
      const native = turn.nativeFork
      const providerSessionId = native?.driverKind === source.driverKind
        && native.providerInstanceId === source.providerInstanceId && !isTurnActive(source.state)
        ? native.providerSessionId : undefined
      return [{
        sessionId,
        commandId,
        at,
        payload: {
          type: 'session.created',
          workspaceId: source.workspaceId,
          driverKind: source.driverKind,
          ...(source.permissionMode ? { permissionMode: source.permissionMode } : {}),
          ...(source.mcpServers ? { mcpServers: source.mcpServers } : {}),
          ...(source.hiddenSkills ? { hiddenSkills: source.hiddenSkills } : {}),
          ...(source.providerInstanceId !== undefined ? { providerInstanceId: source.providerInstanceId } : {}),
          ...sessionModel(source),
          ...(source.modelName ? { modelName: source.modelName } : {}),
          ...(source.isolate ? { isolate: true } : {}),
          forkFrom: { sessionId: source.id, turnId: turn.id, ...(providerSessionId ? { providerSessionId } : {}) },
        },
      }]
    }

    case 'thread.fork.finished':
    case 'thread.fork.portable':
    case 'thread.fork.failed': {
      const session = state.sessions.get(command.sessionId)
      if (session?.fork?.state !== 'pending') return []
      if (command.type === 'thread.fork.failed')
        return [{ sessionId: session.id, commandId, at, payload: { type: 'session.fork-failed', message: command.message } }]
      if (!state.workspaces.get(session.workspaceId)?.trusted || session.navigation?.archivedAt)
        throw new InvalidCommand('The fork was interrupted. Restore access to the thread and retry from the source response.')
      if (command.type === 'thread.fork.portable')
        return [{ sessionId: session.id, commandId, at, payload: { type: 'session.fork-portable' } }]
      if (!command.providerSessionId || command.providerSessionId === session.fork.providerSessionId)
        throw new InvalidCommand('The fork must have a separate provider conversation.')
      return [{ sessionId: session.id, commandId, at, payload: {
        type: 'session.fork-finished', providerSessionId: command.providerSessionId,
        ...(command.copiedProviderTurnIds ? { copiedProviderTurnIds: command.copiedProviderTurnIds } : {}),
      } }]
    }

    case 'thread.worktree.move': {
      const session = state.sessions.get(command.sessionId)
      const workspace = session && state.workspaces.get(session.workspaceId)
      if (!session || !workspace?.trusted || session.navigation?.archivedAt || !isTurnActive(session.state) || session.turns.at(-1)?.id !== command.turnId)
        throw new InvalidCommand('This thread\'s turn has ended.')
      if (session.isolate || session.worktreePath || session.importedCheckoutPath)
        throw new InvalidCommand('This thread already has a checkout of its own.')
      if (workspace.scratch) throw new InvalidCommand('Open a project before moving to a worktree.')
      if (session.importedNative) throw new InvalidCommand('This imported conversation can only continue in its original folder.')
      if (session.followUps.entries.some(entry => entry.worktree))
        throw new InvalidCommand('This thread already moves to a worktree when its turn ends.')
      return [{ sessionId: session.id, commandId, at, payload: { type: 'queue.added', entry: { id: commandId, text: followUpText(command.text, false), worktree: command.worktree } } }]
    }

    case 'thread.worktree.reserve': {
      const session = state.sessions.get(command.sessionId)
      if (!session?.isolate || !state.workspaces.get(session.workspaceId)?.trusted || session.navigation?.archivedAt)
        throw new InvalidCommand('The session must have a trusted workspace to create a worktree.')
      if (session.worktreePath || session.worktreeIntent) return []
      return [{ sessionId: session.id, commandId, at, payload: { type: 'session.worktree-reserved', intent: command.intent } }]
    }

    case 'thread.worktree.set': {
      const session = state.sessions.get(command.sessionId)
      if (!session)
        throw new InvalidCommand(`no such session: ${command.sessionId}`)
      if (session.worktreePath === command.worktreePath && session.branch === command.branch) return []
      const intent = session.worktreeIntent
      if (intent && (intent.path !== command.worktreePath || intent.branch !== command.branch
        || !state.workspaces.get(session.workspaceId)?.trusted || session.navigation?.archivedAt))
        throw new InvalidCommand('This checkout does not match the session’s trusted worktree reservation.')

      return [{
        sessionId: command.sessionId,
        commandId,
        at,
        payload: {
          type: 'session.isolated',
          worktreePath: command.worktreePath,
          branch: command.branch,
          ...(intent && 'checkouts' in intent && { combined: intent }),
        },
      }]
    }

    case 'thread.worktree.restored': {
      const session = state.sessions.get(command.sessionId)
      if (!session?.worktreePath || !state.workspaces.get(session.workspaceId)?.trusted || session.navigation?.archivedAt) return []
      return [{ sessionId: session.id, commandId, at, payload: { type: 'session.worktree-restored' } }]
    }

    case 'thread.git-branch.begin': {
      const session = state.sessions.get(command.sessionId)
      const workspace = session && state.workspaces.get(session.workspaceId)
      if (!session || !workspace?.trusted || workspace.scratch || session.navigation?.archivedAt
        || (session.isolate && !session.worktreePath) || checkoutBranchPending(state, session)
        || checkoutRewindPending(state, session)
        || [...state.sessions.values()].some(other => isTurnActive(other.state) && sharesCheckout(state, session, other)))
        throw new InvalidCommand('Wait for the current checkout action or turn to finish and try again.')
      const { attempt } = command
      if (session.worktreePath) {
        const combined = session.combinedWorktree
        const checkout = combined?.checkouts.find(entry => entry.key === attempt.repositoryKey)
        const path = combined ? checkout?.path : attempt.repositoryKey === '' ? session.worktreePath : undefined
        const branch = combined ? checkout?.branch : session.branch
        if (path !== attempt.path || branch !== attempt.from)
          throw new InvalidCommand('The selected repository does not match the registered worktree.')
      }
      return [{ sessionId: session.id, commandId, at, payload: { type: 'session.git-branch-started', attempt } }]
    }

    case 'thread.git-branch.resolve': {
      const session = state.sessions.get(command.sessionId)
      const attempt = session?.gitBranchAttempt
      if (!session || !attempt || attempt.id !== command.id) return []
      return [{ sessionId: session.id, commandId, at, payload: {
        type: 'session.git-branch-resolved', id: attempt.id, switched: command.switched,
        ...(command.switched && session.worktreePath && !attempt.repositoryKey && { worktreeBranch: attempt.to }),
      } }]
    }

    case 'thread.checkpoint.restored': {
      if (!state.sessions.has(command.sessionId))
        throw new InvalidCommand(`no such session: ${command.sessionId}`)

      return [{
        sessionId: command.sessionId,
        commandId,
        at,
        payload: {
          type: 'checkpoint.restored',
          checkpointId: command.checkpointId,
          restored: command.restored,
          removed: command.removed,
          ...(command.skipped?.length && { skipped: command.skipped }),
          ...(command.leftOut?.length && { leftOut: command.leftOut }),
        },
      }]
    }

    case 'thread.checkpoint.restore-failed': {
      const session = state.sessions.get(command.sessionId)
      if (!session?.checkpoints.some(point => point.id === command.checkpointId)) return []
      return [{ sessionId: command.sessionId, commandId, at, payload: {
        type: 'checkpoint.restore-failed', checkpointId: command.checkpointId, message: command.message,
      } }]
    }

    case 'thread.checkpoint.capture': {
      const session = state.sessions.get(command.sessionId)
      if (!session)
        throw new InvalidCommand(`no such session: ${command.sessionId}`)

      return [{
        sessionId: command.sessionId,
        commandId,
        at,
        payload: {
          type: 'checkpoint.captured',
          checkpointId: derivedId(commandId),
          turnId: command.turnId,
          kind: command.kind,
          vcsRef: command.vcsRef,
          ...(command.tree && { tree: command.tree }),
          ...(command.repositories && { repositories: command.repositories }),
        },
      }]
    }

    case 'session.turn.rewind': {
      const session = state.sessions.get(command.sessionId)
      if (!session || session.state === 'stopped' || session.navigation?.archivedAt || (session.fork && session.fork.state !== 'ready'))
        throw new InvalidCommand('This thread is unavailable for conversation rewind.')
      if (!state.workspaces.get(session.workspaceId)?.trusted)
        throw new InvalidCommand('Trust this workspace before rewinding the conversation.')
      if (isTurnActive(session.state) || session.followUps.entries.length || checkoutBranchPending(state, session)
        || checkoutRewindPending(state, session, command.verifyOnly === true))
        throw new InvalidCommand('Finish the active turn, queued messages, and file rewind before editing an earlier prompt.')
      const existing = session.conversationRewind
      if (command.verifyOnly === true) {
        if (command.restoreFiles || existing?.status !== 'uncertain' || existing.turnId !== command.turnId)
          throw new InvalidCommand('There is no interrupted conversation rewind to check.')
        return [{ sessionId: session.id, commandId, at, payload: {
          type: 'turn.rewind-requested', turnId: existing.turnId, operation: existing.operation, point: existing.point,
          ...(existing.checkpointId && { checkpointId: existing.checkpointId }),
        } }]
      }
      if (existing) throw new InvalidCommand('Check the current conversation rewind before starting another one.')
      const index = session.turns.findIndex(turn => turn.id === command.turnId)
      const point = conversationRewindPoint(session, index)
      if (!point) throw new InvalidCommand('Choose a completed prompt in the current provider conversation.')
      const checkpoint = command.restoreFiles === true
        ? session.checkpoints.find(point => point.kind === 'turn-start' && point.turnId === command.turnId)
        : undefined
      if (command.restoreFiles === true && (!isolatedRewindScope(state, session) || !checkpoint || checkpoint.beforeWorktree))
        throw new InvalidCommand('Reverting files with the conversation requires an isolated worktree and an earlier checkpoint.')
      return [{ sessionId: session.id, commandId, at, payload: {
        type: 'turn.rewind-requested', turnId: command.turnId, operation: commandId, point,
        ...(checkpoint && { checkpointId: checkpoint.id }),
      } }]
    }

    case 'thread.turn.rewind-provider-confirmed': {
      const pending = state.sessions.get(command.sessionId)?.conversationRewind
      if (pending?.operation !== command.operation || pending.status !== 'running' || !pending.checkpointId) return []
      return [{ sessionId: command.sessionId, commandId, at, payload: {
        type: 'turn.rewind-provider-confirmed', operation: command.operation,
      } }]
    }

    case 'thread.turn.rewind-result': {
      const session = state.sessions.get(command.sessionId)
      if (session?.conversationRewind?.operation !== command.operation) return []
      return [{ sessionId: session.id, commandId, at, payload: {
        type: 'turn.rewind-settled', operation: command.operation, outcome: command.outcome,
        ...(command.message && { message: command.message }),
      } }]
    }

    case 'session.checkpoint.revert': {
      const session = state.sessions.get(command.sessionId)
      if (!session)
        throw new InvalidCommand(`no such session: ${command.sessionId}`)

      const checkpoint = session.checkpoints.find(c => c.id === command.checkpointId)
      if (!checkpoint)
        throw new InvalidCommand(`no such checkpoint: ${command.checkpointId}`)
      if (checkpoint.beforeWorktree)
        throw new InvalidCommand('This turn changed the project folder, and the thread has since moved to a worktree. Undo it from the project instead.')
      if (!state.workspaces.get(session.workspaceId)?.trusted)
        throw new InvalidCommand('Trust this workspace before rewinding its files.')
      if (checkoutBranchPending(state, session)) throw new InvalidCommand('Wait for the Git branch action to finish.')
      if (session.conversationRewind || checkoutRewindPending(state, session)) throw new InvalidCommand('Wait for the current rewind to finish.')
      if ([...state.sessions.values()].some(other => isTurnActive(other.state) && sharesCheckout(state, session, other)))
        throw new InvalidCommand('Finish the active turn in this checkout before rewinding its files.')

      return [{
        sessionId: command.sessionId,
        commandId,
        at,
        payload: { type: 'checkpoint.reverted', checkpointId: command.checkpointId, coordinated: true },
      }]
    }

    case 'session.organize':
      return organizeThread(state, command, envelope)

    case 'session.usage-limit.resume': {
      const session = state.sessions.get(command.sessionId)
      if (!session) throw new InvalidCommand(`no such session: ${command.sessionId}`)
      if (typeof command.resume !== 'boolean') throw new InvalidCommand('Choose whether this thread continues by itself.')
      const limit = session.usageLimit
      if (!limit || limit.turnId !== command.turnId || limit.resetsAt === undefined)
        throw new InvalidCommand('This thread is no longer waiting for a usage limit to reset.')
      if (limit.resume === command.resume) return []
      return [{ sessionId: session.id, commandId, at, payload: { type: 'session.usage-limit-resume-changed', turnId: limit.turnId, resume: command.resume } }]
    }

    case 'thread.usage-limit.elapsed': {
      const session = state.sessions.get(command.sessionId)
      if (!session || session.usageLimit?.turnId !== command.turnId) return []
      const deadline = usageLimitDeadline(session, state.workspaces.get(session.workspaceId))
      if (deadline === undefined || deadline > at || checkoutRewindPending(state, session) || checkoutBranchPending(state, session)) return []
      return [{ sessionId: session.id, commandId, at, payload: { ...turnStarted(session, usageLimitContinuation), continuesLimitedTurnId: command.turnId } }]
    }

    case 'thread.snooze.elapsed': {
      const session = state.sessions.get(command.sessionId)
      if (!session?.navigation?.snoozedUntil || session.navigation.snoozedUntil !== command.until || command.until > at) return []
      return [{ sessionId: session.id, commandId, at, payload: { type: 'session.navigation-changed', changes: { snoozedUntil: null, settledAt: null } } }]
    }

    case 'thread.settle.inactive': {
      const session = state.sessions.get(command.sessionId)
      if (!session || !state.workspaces.has(session.workspaceId)) return []
      const deadline = inactivityDeadline(session, workspaceSettings(state, session.workspaceId))
      if (deadline === undefined || deadline > at) return []
      return [{ sessionId: session.id, commandId, at, payload: {
        type: 'session.navigation-changed',
        changes: { settledAt: session.lastActivityAt, settledAutomatically: true, activeOrder: null },
      } }]
    }

    case 'session.handoff': {
      const session = state.sessions.get(command.sessionId)
      if (!session || session.state === 'stopped' || session.navigation?.archivedAt
        || (session.fork && session.fork.state !== 'ready'))
        throw new InvalidCommand('This thread is unavailable for a provider switch.')
      if (!state.workspaces.get(session.workspaceId)?.trusted)
        throw new InvalidCommand('Trust this workspace before switching providers.')
      if (checkoutBranchPending(state, session)) throw new InvalidCommand('Wait for the Git branch action to finish.')
      if (session.conversationRewind || checkoutRewindPending(state, session)) throw new InvalidCommand('Wait for the current rewind to finish.')
      if (isTurnActive(session.state) || session.followUps.entries.length)
        throw new InvalidCommand('Finish the current turn and queued messages before switching providers.')
      if (command.afterTurnId !== (session.turns.at(-1)?.id ?? 0))
        throw new InvalidCommand('This conversation changed on another device. Review the latest turn and send again.')
      if (command.driverKind === session.driverKind && command.providerInstanceId === session.providerInstanceId
        && (command.driverKind === 'codex' || (command.model ?? '') === session.model))
        throw new InvalidCommand('Choose another provider, account, or model.')
      if (typeof command.text !== 'string' || (!command.text.trim() && !attachments?.length && !terminalExcerpts?.length) || isClearCommand(command.text))
        throw new InvalidCommand('Enter a message to switch providers.')
      if (isCompactCommand(command.text, command.driverKind))
        throw new InvalidCommand('Send a message to switch providers before compacting the new conversation.')
      if (command.model !== undefined && (typeof command.model !== 'string' || !command.model.trim() || command.model.length > 200))
        throw new InvalidCommand('Choose a valid model for this conversation.')
      const model = sessionModel(command)
      const resumeNative = resumeCodexSession && !command.freshContext && !session.importedNative
        && session.driverKind === 'codex' && command.driverKind === 'codex' && Boolean(session.providerSessionId)
      const event = { sessionId: session.id, commandId, at }
      return [
        { ...event, payload: {
          type: 'session.provider-switched',
          afterTurnId: command.afterTurnId,
          driverKind: command.driverKind,
          ...(command.providerInstanceId === undefined ? {} : { providerInstanceId: command.providerInstanceId }),
          ...(resumeNative ? { resumeNative: true as const } : {}),
          ...model,
          ...(handoffLabels?.to.modelName ? { modelName: handoffLabels.to.modelName } : {}),
        } },
        { ...event, payload: {
          ...turnStarted({ ...session, driverKind: command.driverKind, model: model.model ?? '', modelName: handoffLabels?.to.modelName, codexTurnOptions: model.codexTurnOptions, reasoningEffort: model.reasoningEffort, kiroAgent: model.kiroAgent }, command.text, undefined, undefined, command.freshContext === true, attachments, terminalExcerpts),
          switchedProvider: command.driverKind,
          providerHandoff: {
            from: { driverKind: session.driverKind, ...handoffLabels?.from, ...(session.model ? { model: session.model } : {}) },
            to: { driverKind: command.driverKind, ...handoffLabels?.to, ...(model.model ? { model: model.model } : {}) },
          },
        } },
      ]
    }

    case 'session.turn.start': {
      const session = state.sessions.get(command.sessionId)
      if (!session)
        throw new InvalidCommand(`no such session: ${command.sessionId}`)
      if (checkoutBranchPending(state, session)) throw new InvalidCommand('Wait for the Git branch action to finish.')
      if (session.conversationRewind || checkoutRewindPending(state, session)) throw new InvalidCommand('Wait for the current rewind to finish.')
      if (session.fork && session.fork.state !== 'ready')
        throw new InvalidCommand('This fork must finish before it can accept messages.')
      if (session.navigation?.archivedAt)
        throw new InvalidCommand('Restore this thread before sending a message.')
      if (isTurnActive(session.state) && command.replacesTurnId === undefined)
        throw new InvalidCommand('a turn is already running')
      if (session.state === 'stopped')
        throw new InvalidCommand('session is stopped')
      if (!state.workspaces.get(session.workspaceId)?.trusted)
        throw new InvalidCommand('Trust this workspace before sending a message.')

      if (isClearCommand(command.text)) throw new InvalidCommand('Use a fresh session with the next message.')
      const freshContext = command.freshContext === true
      if (freshContext && session.followUps.entries.length)
        throw new InvalidCommand('Queue this message after the existing follow-ups.')
      const turn = turnStarted(session, command.text, { ...requestedTurnSelections(session, command), modelName }, undefined, freshContext, attachments, terminalExcerpts)
      const base = { sessionId: session.id, commandId, at }
      if (command.replacesTurnId !== undefined) {
        const active = session.turns.at(-1)
        if (session.driverKind !== 'kiro' || session.state !== 'running' || !session.providerSessionId
          || active?.id !== command.replacesTurnId || !active.canReplaceWithImage)
          throw new InvalidCommand('This turn is no longer available for an image follow-up.')
        if (!attachments?.some(file => file.image) || freshContext || turn.compaction || turn.modelChanged)
          throw new InvalidCommand('Use the same model and attach an image to replace this turn.')
        if (session.followUps.entries.some(entry => entry.steering))
          throw new InvalidCommand('Wait for the agent to confirm the previous steer.')
        return [
          { ...base, payload: { type: 'turn.interrupted', turnId: active.id } },
          { ...base, payload: { ...turn, replacesTurnId: active.id } },
        ]
      }
      if (!freshContext && command.compactAfterTurnId !== undefined && effectiveClaudeCompaction(state, session).idleCompaction !== 'off'
        && !isCompactCommand(command.text, session.driverKind)) {
        const eligible = claudeIdleCompaction(session, at)
        if (eligible && eligible.afterTurnId === command.compactAfterTurnId && eligible.availableAt <= at) {
          return [
            { ...base, payload: { ...turnStarted(session, '/compact'), automaticCompaction: true } },
            { ...base, payload: { type: 'queue.added', entry: { id: commandId, text: followUpText(command.text, Boolean(attachments?.length || terminalExcerpts?.length)), ...(attachments?.length ? { attachments } : {}), ...excerptPayload } } },
          ]
        }
      }
      return [{ ...base, payload: turn }]
    }

    case 'thread.compact.idle': {
      const session = state.sessions.get(command.sessionId)
      if (!session || effectiveClaudeCompaction(state, session).idleCompaction !== 'beforeCacheExpires'
        || !state.workspaces.get(session.workspaceId)?.trusted) return []
      if (session.conversationRewind || checkoutRewindPending(state, session) || checkoutBranchPending(state, session)) return []
      const eligible = claudeIdleCompaction(session, at)
      if (!eligible || eligible.afterTurnId !== command.afterTurnId || eligible.startsAt === undefined
        || at < eligible.startsAt || eligible.expiresAt === undefined || at >= eligible.expiresAt) return []

      return [{ sessionId: session.id, commandId, at, payload: { ...turnStarted(session, '/compact'), automaticCompaction: true } }]
    }

    case 'session.queue.add':
    case 'session.queue.edit':
    case 'session.queue.move':
    case 'session.queue.remove': {
      const session = state.sessions.get(command.sessionId)
      if (!session || session.state === 'stopped')
        throw new InvalidCommand('This session is unavailable.')
      const emit = (payload: EventPayload): AppendableEvent[] => [{ sessionId: session.id, commandId, at, payload }]
      const entries = session.followUps.entries
      if (command.type === 'session.queue.add') {
        if (session.fork && session.fork.state !== 'ready')
          throw new InvalidCommand('This fork must finish before it can accept messages.')
        if (session.navigation?.archivedAt)
          throw new InvalidCommand('Restore this thread before queuing a message.')
        if (!state.workspaces.get(session.workspaceId)?.trusted)
          throw new InvalidCommand('Trust this workspace before queuing a message.')
        const selections = requestedTurnSelections(session, command)
        const text = followUpText(command.text, Boolean(attachments?.length || terminalExcerpts?.length))
        const freshContext = command.freshContext === true
        if (isClearCommand(text) || (freshContext && isCompactCommand(text, session.driverKind)))
          throw new InvalidCommand('Write a message to start the fresh provider session.')
        return emit({ type: 'queue.added', entry: {
          id: commandId, text, ...(attachments?.length ? { attachments } : {}), ...excerptPayload, ...selections, ...(modelName ? { modelName } : {}), ...(freshContext ? { freshContext: true } : {}),
        } })
      }

      const index = entries.findIndex(entry => entry.id === command.id)
      const entry = entries[index]
      if (!entry) throw new InvalidCommand('This message is no longer queued.')
      if (entry.steering) throw new InvalidCommand('Wait for the provider to confirm this message.')

      if (command.type === 'session.queue.remove')
        return emit({ type: 'queue.removed', id: entry.id })
      if (command.type === 'session.queue.edit') {
        if (entry.text !== command.previousText)
          throw new InvalidCommand('This message was edited on another device. Reopen it to make changes.')
        if (terminalExcerpts !== undefined && JSON.stringify(command.previousTerminalExcerptIds) !== JSON.stringify((entry.terminalExcerpts ?? []).map(excerpt => excerpt.id)))
          throw new InvalidCommand('The queued terminal excerpts changed. Reopen the message to make changes.')
        const excerpts = terminalExcerpts ?? entry.terminalExcerpts
        const text = followUpText(command.text, Boolean(entry.attachments?.length || excerpts?.length))
        if (((entry.attachments?.length || excerpts?.length || entry.freshContext || entry.worktree) && isCompactCommand(text, session.driverKind)) || isClearCommand(text))
          throw new InvalidCommand('Write a message to start the fresh provider session.')
        return emit({ type: 'queue.edited', id: entry.id, text, ...(terminalExcerpts !== undefined ? { terminalExcerpts } : {}) })
      }

      if (command.direction !== 'up' && command.direction !== 'down')
        throw new InvalidCommand('Choose a direction to move the queued message.')
      const toIndex = index + (command.direction === 'up' ? -1 : 1)
      return toIndex < 0 || toIndex >= entries.length ? [] : emit({ type: 'queue.moved', id: entry.id, toIndex })
    }

    case 'thread.steer.ready': {
      const session = state.sessions.get(command.sessionId)
      const turn = session?.turns.at(-1)
      if (!session || turn?.id !== command.turnId || turn.status !== 'running' || turn.steerable) return []
      const canReplaceWithImage = session.driverKind === 'kiro' && command.canReplaceWithImage === true
      return [{ sessionId: session.id, commandId, at, payload: { type: 'turn.steering-ready', turnId: turn.id, ...(canReplaceWithImage ? { canReplaceWithImage: true } : {}) } }]
    }

    case 'session.turn.steer': {
      const session = state.sessions.get(command.sessionId)
      const turn = session?.turns.at(-1)
      if (!session || session.state !== 'running' || !turn?.steerable || turn.id !== command.turnId)
        throw new InvalidCommand('This turn is no longer available to steer.')
      if (!state.workspaces.get(session.workspaceId)?.trusted)
        throw new InvalidCommand('Trust this workspace before steering the agent.')
      const entries = session.followUps.entries
      if (entries.some(entry => entry.steering))
        throw new InvalidCommand('Wait for the agent to confirm the previous steer.')

      const event = { sessionId: session.id, commandId, at }
      const entry = 'id' in command
        ? entries.find(entry => entry.id === command.id)
        : { id: commandId, text: followUpText(command.text, Boolean(terminalExcerpts?.length)), ...excerptPayload }
      if (!entry) throw new InvalidCommand('This message is no longer queued.')
      if ('freshContext' in entry && entry.freshContext)
        throw new InvalidCommand('A fresh session must wait for the current turn to finish.')
      if ('worktree' in entry && entry.worktree)
        throw new InvalidCommand('This message moves the thread to a worktree, so it waits for the current turn to finish.')
      if (isClearCommand(entry.text))
        throw new InvalidCommand('Use a fresh session with the next message.')
      if (isCompactCommand(entry.text, session.driverKind))
        throw new InvalidCommand('Compaction must wait for the current turn to finish.')
      const selection = 'codexSelection' in entry ? entry.codexSelection : undefined
      if (selection && (selection.model !== session.model || selection.effort !== session.codexTurnOptions?.effort
        || selection.serviceTier !== session.codexTurnOptions?.serviceTier))
        throw new InvalidCommand('This message is queued for a different model or settings.')
      if ('modelSelection' in entry && entry.modelSelection
        && (entry.modelSelection.model !== session.model || entry.modelSelection.effort !== session.reasoningEffort
          || (entry.modelSelection.agent !== undefined && entry.modelSelection.agent !== session.kiroAgent)))
        throw new InvalidCommand('This message is queued for a different model or settings.')
      if ('attachments' in entry && entry.attachments?.length)
        throw new InvalidCommand('Messages with attachments wait for the current turn to finish.')
      if (entry.steeringIssue === 'uncertain')
        throw new InvalidCommand('Review this message before sending it again.')
      return [
        ...('id' in command ? [] : [{ ...event, payload: { type: 'queue.added' as const, entry } }]),
        { ...event, payload: { type: 'turn.steer.requested', turnId: turn.id, id: entry.id, requestId: commandId, text: entry.text, ...(entry.terminalExcerpts?.length ? { terminalExcerpts: entry.terminalExcerpts } : {}) } },
      ]
    }

    case 'thread.steer.settle': {
      const session = state.sessions.get(command.sessionId)
      const entry = session?.followUps.entries.find(entry => entry.id === command.id)
      if (!session || !entry?.steering || entry.steering.requestId !== command.requestId) return []
      return [{
        sessionId: session.id,
        commandId,
        at,
        payload: { type: 'turn.steer.resolved', turnId: entry.steering.turnId, id: entry.id, outcome: command.outcome, text: entry.text, ...(entry.terminalExcerpts?.length ? { terminalExcerpts: entry.terminalExcerpts } : {}) },
      }]
    }

    case 'thread.queue.hold': {
      const session = state.sessions.get(command.sessionId)
      if (!session?.followUps.entries.length || session.followUps.held) return []
      return [{ sessionId: session.id, commandId, at, payload: { type: 'queue.held' } }]
    }

    case 'session.queue.send':
    case 'thread.queue.advance': {
      const automatic = command.type === 'thread.queue.advance'
      const session = state.sessions.get(command.sessionId)
      if (automatic && (!session || session.followUps.held || !session.followUps.entries.length)) return []
      if (session && checkoutBranchPending(state, session)) {
        if (automatic) return []
        throw new InvalidCommand('Wait for the Git branch action to finish.')
      }
      if (session && (session.conversationRewind || checkoutRewindPending(state, session))) {
        if (automatic) return []
        throw new InvalidCommand('Wait for the current rewind to finish.')
      }
      if (session?.fork && session.fork.state !== 'ready') {
        if (automatic) return []
        throw new InvalidCommand('This fork must finish before it can accept messages.')
      }
      if (session?.navigation?.archivedAt) {
        if (automatic) return []
        throw new InvalidCommand('Restore this thread before sending a message.')
      }
      if (automatic && (session?.navigation?.settledAt || session?.navigation?.snoozedUntil)) return []
      if (!session || session.state === 'stopped' || isTurnActive(session.state)) {
        if (automatic) return []
        throw new InvalidCommand('Wait for the current turn to finish before sending this message.')
      }
      if (!state.workspaces.get(session.workspaceId)?.trusted) {
        if (automatic) return [{ sessionId: session.id, commandId, at, payload: { type: 'queue.held' } }]
        throw new InvalidCommand('Trust this workspace before sending a queued message.')
      }
      if (session.followUps.entries.some(entry => entry.steering)) {
        if (automatic) return []
        throw new InvalidCommand('Wait for the provider to confirm the message being sent.')
      }
      const id = automatic ? undefined : command.id
      const entry = id === undefined ? session.followUps.entries[0] : session.followUps.entries.find(entry => entry.id === id)
      if (!entry) throw new InvalidCommand('This message is no longer queued.')
      if (entry.steeringIssue === 'uncertain') {
        if (automatic) return [{ sessionId: session.id, commandId, at, payload: { type: 'queue.held' } }]
        if (!id || command.confirmResend !== true)
          throw new InvalidCommand('Use Send again on the message whose delivery could not be confirmed.')
      }
      return [{ sessionId: session.id, commandId, at, payload: {
        ...turnStarted(session, entry.text, entry, entry.id, entry.freshContext === true, entry.attachments, entry.terminalExcerpts),
        ...(entry.worktree && !session.isolate && !session.worktreePath ? { worktree: entry.worktree } : {}),
      } }]
    }

    case 'thread.turn.interrupt': {
      const session = state.sessions.get(command.sessionId)
      const turn = session?.turns.at(-1)
      if (turn?.id !== command.turnId || turn.status !== 'running') return []
      return [{ sessionId: command.sessionId, commandId, at, payload: { type: 'turn.interrupted', turnId: turn.id } }]
    }

    case 'thread.turn.recover': {
      const session = state.sessions.get(command.sessionId)
      const turn = session?.turns.at(-1)
      if (!session || turn?.id !== command.turnId || turn.status !== 'running') return []
      const interrupted: AppendableEvent = { sessionId: session.id, commandId, at, payload: { type: 'turn.interrupted', turnId: turn.id } }
      const logout = !turn.attachments?.length && turn.prompt.trim().toLowerCase() === '/logout'
      if (turn.recoveryLaunch === 'prepared') return []
      if (turn.compaction || logout || turn.nativeContinuation || turn.startedByWorkflow || restartLimitReached(session, at)
        || !session.providerSessionId || turn.boundProviderSessionId !== session.providerSessionId
        || (!turn.response.trim() && !turn.toolCalls.length && !turn.steerable)
        || !eligibleForRestart(state, session, at)) return [interrupted]

      const prompt = 'The Buddy host restarted and interrupted the previous turn. Continue the unfinished work in this conversation. Check the current state and verify which previous actions completed before repeating anything that could change files or external systems. If you cannot determine what is safe to continue, explain what remains uncertain.'
      const result: AppendableEvent[] = [interrupted, {
        sessionId: session.id,
        commandId,
        at,
        payload: { ...turnStarted(session, prompt), restartedFromTurnId: turn.id, prepareRecoveryLaunch: true },
      }]
      if (session.followUps.entries.length)
        result.push({ sessionId: session.id, commandId, at, payload: { type: 'queue.held' } })
      return result
    }

    case 'thread.recovery.claim': {
      const session = state.sessions.get(command.sessionId)
      const turn = session?.turns.at(-1)
      if (!session || turn?.id !== command.turnId || turn.status !== 'running' || turn.recoveryLaunch !== 'prepared') return []
      const source = session.turns.at(-2)
      const allowed = eligibleForRestart(state, session, at) && session.providerSessionId
        && source?.id === turn.restartedFromTurnId && source?.boundProviderSessionId === session.providerSessionId
        && source.status === 'interrupted'
      return [{
        sessionId: session.id,
        commandId,
        at,
        payload: { type: allowed ? 'turn.recovery-claimed' : 'turn.interrupted', turnId: turn.id },
      }]
    }

    case 'session.turn.interrupt': {
      const session = state.sessions.get(command.sessionId)
      if (!session)
        throw new InvalidCommand(`no such session: ${command.sessionId}`)
      const running = session.turns.findLast(t => t.status === 'running')
      // Interrupting an idle session is a no-op rather than an error: the user
      // pressed stop just as the turn finished, and telling them off for it
      // would be pedantic.
      if (!running) {
        return session.followUps.entries.length && !session.followUps.held
          ? [{ sessionId: session.id, commandId, at, payload: { type: 'queue.held' } }]
          : []
      }

      return [{
        sessionId: command.sessionId,
        commandId,
        at,
        payload: { type: 'turn.interrupted', turnId: running.id },
      }]
    }

    case 'session.stop': {
      const session = state.sessions.get(command.sessionId)
      if (!session)
        throw new InvalidCommand(`no such session: ${command.sessionId}`)
      if (session.state === 'stopped') return []
      const stopped: AppendableEvent = {
        sessionId: command.sessionId,
        commandId,
        at,
        payload: { type: 'session.stopped' },
      }
      if (session.fork?.state !== 'pending') return [stopped]
      if (state.sessions.get(command.sessionId)?.conversationRewind)
        throw new InvalidCommand('Wait for the current conversation rewind to finish.')

      return [stopped, {
        sessionId: session.id, commandId, at,
        payload: { type: 'session.fork-failed', message: 'The fork was stopped. Return to the source response to try again.' },
      }]
    }

    case 'thread.message.assistant.delta':
      return [{
        sessionId: command.sessionId,
        commandId,
        at,
        payload: { type: 'assistant.delta', turnId: command.turnId, text: command.text },
      }]

    case 'thread.subagent.continue': {
      const { sourceTurnId, taskId, providerSessionId } = command
      const session = state.sessions.get(command.sessionId)
      const latest = session?.turns.at(-1)
      if (!session || (session.driverKind !== 'claude' && session.driverKind !== 'muse') || session.state !== 'idle' || session.navigation?.archivedAt
        || session.handoff?.pending || session.conversationRewind || !state.workspaces.get(session.workspaceId)?.trusted
        || !providerSessionId || session.providerSessionId !== providerSessionId || latest?.status !== 'complete'
        || latest.boundProviderSessionId !== providerSessionId
        || (latest.id !== sourceTurnId && latest.nativeContinuation?.sourceTurnId !== sourceTurnId
          && (!command.retainedQuery || latest.freshContext || latest.compaction || latest.switchedProvider
            || latest.modelChanged || latest.replacesTurnId || latest.restartedFromTurnId))) return []
      const task = session.turns.find(turn => turn.id === sourceTurnId)?.subagents
        ?.find(agent => agent.taskId === taskId && agent.providerSessionId === providerSessionId)
      if (task?.status !== 'completed' || session.turns.some(turn => turn.nativeContinuation?.sourceTurnId === sourceTurnId
        && turn.nativeContinuation.taskId === taskId)) return []
      const turnId = (session.lastTurnId ?? latest.id) + 1
      return [
        { sessionId: session.id, commandId, at,
          payload: { type: 'turn.started', turnId, role: 'assistant', nativeContinuation: { sourceTurnId, taskId } } },
        { sessionId: session.id, commandId, at, payload: { type: 'session.provider-bound', providerSessionId, turnId } },
      ]
    }

    case 'thread.subagent.update': {
      const { update } = command
      const session = state.sessions.get(command.sessionId)
      const active = command.backgroundProviderSessionId ? session?.turns.find(turn => turn.id === command.turnId) : session?.turns.at(-1)
      if (!session || active?.id !== command.turnId || (active.status !== 'running' && !command.backgroundProviderSessionId)
        || !update.taskId || !update.providerSessionId || active.boundProviderSessionId !== update.providerSessionId) return []

      const matches = (task: Subagent) => task.taskId === update.taskId && task.providerSessionId === update.providerSessionId
      const origin = session.turns.find(t => t.subagents?.some(matches))
      const previous = origin?.subagents?.find(matches)
      if (!previous && update.kind !== 'started') return []
      const terminal = previous && previous.status !== 'running' && previous.status !== 'pending'
      // Claude can reuse a task ID after SendMessage. A new launch call may
      // reopen it, but progress for a settled task cannot.
      const reopened = update.kind === 'started' && terminal
        && Boolean(update.parentCallId && update.parentCallId !== previous.parentCallId)
      if (terminal && !reopened && (update.kind !== 'changed' || update.status !== previous.status)) return []

      let status = previous?.status ?? 'running'
      if (update.kind === 'started') status = 'running'
      else if (!terminal && update.status && (update.status !== 'pending' || status !== 'running')) status = update.status
      const subagent: Subagent = {
        taskId: update.taskId,
        providerSessionId: update.providerSessionId,
        status,
        parentCallId: update.kind === 'started' ? update.parentCallId ?? previous?.parentCallId : previous?.parentCallId ?? update.parentCallId,
        title: update.title ?? previous?.title,
        summary: reopened ? update.summary : update.summary ?? previous?.summary,
      }
      if (previous && previous.parentCallId === subagent.parentCallId && previous.status === subagent.status
        && previous.title === subagent.title && previous.summary === subagent.summary) return []
      return [{
        sessionId: command.sessionId, commandId, at,
        payload: { type: 'subagent.updated', turnId: origin?.id ?? command.turnId, subagent },
      }]
    }

    case 'thread.subagent.delta':
      return [{
        sessionId: command.sessionId, commandId, at,
        payload: { type: 'subagent.delta', turnId: command.turnId, parentCallId: command.parentCallId, text: command.text },
      }]

    case 'thread.tool.call.begin': {
      const session = state.sessions.get(command.sessionId)
      const root = session && (session.worktreePath || session.importedCheckoutPath || state.workspaces.get(session.workspaceId)?.path)
      const detail = toolDetail(command.toolName, command.args, root)
      return [{
        sessionId: command.sessionId,
        commandId,
        at,
        payload: {
          type: 'tool.call.began',
          turnId: command.turnId,
          callId: command.callId,
          toolName: command.toolName,
          ...(detail ? { detail } : {}),
          ...(command.parentCallId ? { parentCallId: command.parentCallId } : {}),
        },
      }]
    }

    case 'thread.tool.call.end':
      return [{
        sessionId: command.sessionId,
        commandId,
        at,
        payload: {
          type: 'tool.call.ended',
          turnId: command.turnId,
          callId: command.callId,
          ok: command.ok,
        },
      }]

    case 'thread.tool.app':
      return [{ sessionId: command.sessionId, commandId, at, payload: { type: 'tool.app.shown', turnId: command.turnId, app: command.app } }]

    case 'thread.approval.request': {
      const session = state.sessions.get(command.sessionId)
      if (!session)
        throw new InvalidCommand(`no such session: ${command.sessionId}`)
      const activeTurn = session.turns.at(-1)
      if (activeTurn?.status !== 'running' || (command.turnId !== undefined && command.turnId !== activeTurn.id)) return []
      const detail = command.connector ? undefined : command.detail ?? approvalDetail(command.args)
      return [{
        sessionId: command.sessionId,
        commandId,
        at,
        payload: {
          type: 'approval.requested',
          // Derived from the command id, so a replayed provider event cannot
          // mint a second approval row for the same request.
          approvalId: derivedId(commandId),
          turnId: activeTurn.id,
          requestId: command.requestId,
          toolName: command.toolName,
          ...(detail && detail !== command.toolName ? { detail } : {}),
          ...(command.choices ? { choices: command.choices } : {}),
          ...(command.connector ? { connector: command.connector } : {}),
          ...(command.supportsFeedback === true && !command.connector ? { supportsFeedback: true } : {}),
        },
      }]
    }

    case 'thread.permission-fallback': {
      const session = state.sessions.get(command.sessionId)
      const turn = session?.turns.at(-1)
      if (session?.driverKind !== 'claude' || turn?.id !== command.turnId || turn.status !== 'running') return []
      const previous = session.permissionFallback
      const next = command.fallback
      if (previous?.requested === next?.requested && previous?.effective === next?.effective && previous?.reason === next?.reason) return []
      return [{ sessionId: command.sessionId, commandId, at, payload: { type: 'session.permission-fallback', fallback: next } }]
    }

    case 'thread.turn.context-usage': {
      const turn = state.sessions.get(command.sessionId)?.turns.at(-1)
      if (turn?.id !== command.turnId || turn.status !== 'running') return []
      return [{
        sessionId: command.sessionId, commandId, at,
        payload: { type: 'turn.context-usage', turnId: turn.id, usage: command.usage },
      }]
    }

    case 'thread.turn.complete': {
      const session = state.sessions.get(command.sessionId)
      if (!session)
        throw new InvalidCommand(`no such session: ${command.sessionId}`)
      // A turn that already settled (interrupted, failed) stays settled — a
      // late completion from a provider we already stopped listening to must
      // not resurrect it as complete.
      const turn = session.turns.find(t => t.id === command.turnId)
      if (!turn || turn.status !== 'running') return []
      const start = session.checkpoints.find(point => point.turnId === turn.id && point.kind === 'turn-start')
      const end = session.checkpoints.findLast(point => point.turnId === turn.id && point.kind === 'turn-end')
      const reviewRepositories = checkpointReviewRepositories(start, end)
      // Most agents only report this while they work, so the last report stands.
      const contextUsage = command.contextUsage ?? (command.contextCompacted ? undefined : turn.liveContextUsage)
      const finalResponse = !turn.compaction && command.finalResponse?.trim() && command.finalResponse !== turn.response ? command.finalResponse : undefined
      return [{
        sessionId: command.sessionId,
        commandId,
        at,
        payload: {
          type: 'turn.completed',
          turnId: command.turnId,
          tokensIn: command.tokensIn,
          tokensOut: command.tokensOut,
          ...(command.cacheRead ? { cacheRead: command.cacheRead } : {}),
          ...(command.cacheWrite ? { cacheWrite: command.cacheWrite } : {}),
          cost: command.cost,
          ...(command.providerTurnId ? { providerTurnId: command.providerTurnId } : {}),
          ...(finalResponse ? { finalResponse } : {}),
          ...((turn.response.trim() || finalResponse) && !turn.compaction ? { responseForkable: true } : {}),
          ...(reviewRepositories.length && { reviewRepositories }),
          ...(command.contextCompacted ? {
            contextCompacted: true, ...(command.contextCompaction ? { contextCompaction: command.contextCompaction } : {}),
          } : {}),
          ...(contextUsage ? { contextUsage } : {}),
          ...(command.handoffDeferredThroughTurnId !== undefined && session.handoff?.pending
            ? { handoffDeferredThroughTurnId: command.handoffDeferredThroughTurnId } : {}),
        },
      }]
    }

    case 'thread.input.request': {
      const session = state.sessions.get(command.sessionId)
      const turn = session?.turns.at(-1)
      if (!session || !isTurnActive(session.state) || turn?.id !== command.turnId || turn.status !== 'running') return []
      return [{
        sessionId: command.sessionId,
        commandId,
        at,
        payload: { type: 'input.requested', requestId: commandId, turnId: command.turnId, questions: command.questions },
      }]
    }

    case 'thread.input.cancel':
    case 'thread.input.answer':
    case 'session.input.respond': {
      const session = state.sessions.get(command.sessionId)
      const request = session?.pendingInputs.find(request => request.requestId === command.requestId)
      let outcome: 'answered' | 'declined' | 'interrupted' = 'interrupted'
      if (command.type !== 'thread.input.cancel') {
        if (!request) throw new InvalidCommand('This question is no longer pending.')
        const answers = inputResponseValues(command, request.questions)
        if (answers !== null && !validInputAnswers(request.questions, answers))
          throw new InvalidCommand('Complete all required questions with valid answers.')
        if (command.type === 'session.input.respond' && answers?.some(answer => answer.attachmentIds?.length))
          throw new InvalidCommand('Question attachments must be resolved by the host.')
        outcome = answers === null ? 'declined' : 'answered'
      }
      if (!request) return []
      // The receipt stores that the response was accepted. Only the live
      // provider receives its values, which may include private information.
      return [{
        sessionId: command.sessionId,
        commandId,
        at,
        payload: {
          type: 'input.resolved',
          requestId: request.requestId,
          turnId: request.turnId,
          outcome,
          ...(command.type === 'thread.input.answer' && command.attachments.length ? { attachments: command.attachments } : {}),
        },
      }]
    }

    case 'thread.approval.cancel':
    case 'session.approval.respond': {
      const session = state.sessions.get(command.sessionId)
      const request = session?.pendingApprovals.find(request => request.approvalId === command.approvalId)
      const cancelled = command.type === 'thread.approval.cancel'
      if (!session || session.state !== 'awaiting-approval' || !request) {
        if (cancelled) return []
        if (!session) throw new InvalidCommand(`no such session: ${command.sessionId}`)
        throw new InvalidCommand('This approval is no longer pending.')
      }
      const decision = cancelled ? 'cancelled' : command.decision
      const scope = cancelled ? 'once' : command.scope
      let choiceId: string | undefined
      let feedback: string | undefined
      if (!cancelled) {
        if (request.connector) {
          if (command.choiceId !== undefined || !request.connector.choices.some(choice => choice.decision === decision && choice.scope === scope))
            throw new InvalidCommand('This connector did not offer that approval choice.')
        }
        else if (request.choices) {
          const offered = offeredToolApproval(request.choices, command)
          if (!offered) throw new InvalidCommand('This tool did not offer that approval choice.')
          choiceId = offered.id
        }
        else if (scope !== 'once' || command.choiceId !== undefined || (decision !== 'allowed' && decision !== 'denied')) {
          throw new InvalidCommand('Invalid approval decision.')
        }
      }
      if (!cancelled && command.feedback !== undefined) {
        if (!request.supportsFeedback || decision !== 'denied' || scope !== 'once')
          throw new InvalidCommand('This approval does not accept feedback for that choice.')
        if (typeof command.feedback !== 'string' || !command.feedback.trim() || command.feedback.length > 16_384 || command.feedback.includes('\0'))
          throw new InvalidCommand('Enter feedback of 1 to 16,384 characters.')
        feedback = command.feedback.trim()
      }
      return [{
        sessionId: command.sessionId,
        commandId,
        at,
        payload: {
          type: 'approval.resolved',
          approvalId: command.approvalId,
          decision,
          scope,
          ...(choiceId === undefined ? {} : { choiceId }),
          ...(feedback === undefined ? {} : { feedback }),
        },
      }]
    }

    case 'thread.handoff.claim': {
      const session = state.sessions.get(command.sessionId)
      const turn = session?.turns.at(-1)
      if (!session || !session.handoff?.pending || session.providerSessionId
        || turn?.id !== command.turnId || turn.status !== 'running'
        || providerConversation(session)?.providerSessionId !== command.providerSessionId
        || !state.workspaces.get(session.workspaceId)?.trusted)
        throw new InvalidCommand('The saved provider conversation is no longer available for this turn.')
      return [{
        sessionId: session.id,
        commandId,
        at,
        payload: { type: 'session.provider-bound', providerSessionId: command.providerSessionId },
      }]
    }

    case 'thread.conversation.lost': {
      const session = state.sessions.get(command.sessionId)
      const turn = session?.turns.at(-1)
      if (!session || turn?.id !== command.turnId || turn.status !== 'running' || session.providerSessionId !== command.providerSessionId) return []
      return [{
        sessionId: session.id,
        commandId,
        at,
        payload: { type: 'session.conversation-lost', afterTurnId: session.turns.at(-2)?.id ?? 0 },
      }]
    }

    case 'thread.session.set': {
      const turn = state.sessions.get(command.sessionId)?.turns.at(-1)
      if (command.turnId !== undefined && (turn?.id !== command.turnId || turn.status !== 'running')) return []
      return [{
        sessionId: command.sessionId,
        commandId,
        at,
        payload: { type: 'session.provider-bound', providerSessionId: command.providerSessionId, ...(command.turnId === undefined ? {} : { turnId: command.turnId }) },
      }]
    }

    case 'thread.error': {
      if (command.turnId !== undefined) {
        const turn = state.sessions.get(command.sessionId)?.turns.at(-1)
        if (turn?.id !== command.turnId || turn.status !== 'running') return []
      }
      return [{
        sessionId: command.sessionId,
        commandId,
        at,
        payload: { type: 'session.failed', message: command.message, ...(command.usageLimit ? { usageLimit: stoppedByLimit(state, command.sessionId, command.usageLimit, at) } : {}) },
      }]
    }

    case 'thread.notice':
      return [{
        sessionId: command.sessionId,
        commandId,
        at,
        payload: { type: 'session.noticed', message: command.message, ...(command.mcpSignIn ? { mcpSignIn: command.mcpSignIn } : {}) },
      }]

    default:
      // Not every command has a reducer yet. Producing nothing is correct for
      // an unimplemented one — it leaves no trace in the log, so implementing
      // it later does not have to reckon with half-events already written.
      return []
  }
}

export { derivedId }
