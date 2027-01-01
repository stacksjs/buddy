import type { AppUpdateView } from './app-update'
import type { BuddyCommandView } from './buddy-command'
import { appRoot, dataRoot } from './app-root'
import type { DesktopTailnetState } from './direct-environment'
/**
 * Server-rendered views.
 *
 * The projection is already in memory — hydrated from the log before the socket
 * opens — so rendering a page is a fold over `engine.current`, not a database
 * round trip. That is what makes the session list paint before anything async
 * has run.
 */

import type { ClaudeAccountCompaction, DriverKind, HostSettings, PermissionMode, ProfileSettings, ProjectSettings, ThreadNavigation } from '@buddy/contract'
import { approvalOutcomeLabel, assistantCitationHref, assistantPromptText, handoffDivider, hideSecretFiles, isPermissionModeAbove, modelSelectionDrivers, modelSelectionLabel, permissionModes, splitAssistantCitations, supportsPermissionMode, terminalExcerptLabel } from '@buddy/contract'
import type { HarnessState, SessionState } from '@buddy/engine'
import { checkpointReviewRepositories, claudeIdleCompaction, conversationRewindPoint, isForkableResponse, isolatedRewindScope, isThreadUnread, providerConversation } from '@buddy/engine'
import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { DiffColorScheme } from './diff-colors'
import type { KeybindingCommand } from './keybindings'
import { ariaKeyshortcuts, formatChord, keybindingCommands, parseChord } from './keybindings'
import { settingsSections } from './settings-location'
import type { SettingsSection } from './settings-location'
import { threadTitle } from './thread-search'
import type { SidebarPreference } from './sidebar-view'
import { renderedSidebar } from './sidebar-view'
import { threadSidebarLayout } from './thread-sidebar'
import { escapeTranscriptText, renderLinkedUserPrompt } from './transcript-markdown'

const permissionLabels = {
  'approval-required': { label: 'Supervised', detail: 'Ask before commands and file changes that need approval.' },
  'auto-accept-edits': { label: 'Auto-accept edits', detail: 'Allow file edits. Other actions can still ask.' },
  'auto': { label: 'Auto', detail: 'Let the provider review routine actions and ask about others.' },
  'full-access': { label: 'Full access', detail: 'Allow commands and file edits without routine approval prompts.' },
} satisfies Record<PermissionMode, { label: string, detail: string }>

/** What an agent from another app may be approved for on this host. */
export function outsideAgentLevels(ceiling?: PermissionMode) {
  return [
    { value: 'read', label: 'Read only', detail: 'List threads, read them, and wait for them to finish.', checked: true },
    ...permissionModes.filter(mode => !isPermissionModeAbove(mode, ceiling)).map(mode => ({
      value: mode, label: `Read and message, up to ${permissionLabels[mode].label}`, checked: false,
      detail: `Also message, rename, and start threads. ${mode === 'approval-required' ? 'Those threads ask before commands and file changes that need approval.'
        : mode === 'full-access' ? 'Those threads can run commands and edit files without asking.' : permissionLabels[mode].detail}`,
    })),
  ]
}

interface ProjectSummary {
  id: number
  name: string
  trusted: boolean
}

export interface ViewProps {
  profiles: Array<{
    id: number
    name: string
    icon?: string
    tint?: string
    workspaces: ProjectSummary[]
    sessions: Array<{ id: number, workspaceId: number, title: string, state: string, navigation?: ThreadNavigation }>
    sidebar: ReturnType<typeof renderedSidebar>
  }>
  activeProfile: string
  /** The address names a profile or thread, so the sidebar opens there rather than where it was left. */
  profileFromAddress: boolean
  providerProfileId: number | null
  claudeCompactionByAccount: Record<number, ClaudeAccountCompaction>
  draftWorkspace: ProjectSummary | null
  draftWithoutProject: boolean
  missingThread: boolean
  freshDraft: boolean
  promptLinkProfile: number | null
  activeSession: {
    turns: ReadonlyArray<{ id: number, response: string, finalResponse?: string, status: string }>
    [key: string]: unknown
  } | null
  /**
   * Paired devices, for the settings sheet's Access section. The token hash
   * stays server-side — the page needs to name a device, never to match one.
   */
  devices: Array<{ id: string, name: string, pairedAt: number }>
  /** Whether this server accepts paired devices, which gates the pairing UI. */
  remoteEnabled: boolean
  canManageDevices: boolean
  environmentLabel: string
  desktopEnvironmentSwitch: boolean
  desktopTailnet?: DesktopTailnetState
  /** Set in the installed app, on the computer it runs on. */
  appUpdate?: AppUpdateView
  /** Set in the installed app, on the computer it runs on. */
  buddyCommand?: BuddyCommandView
  canLaunchWorkspaceEditor: boolean
  canChangePermissions: boolean
  sleepInhibitorAvailable: boolean
  permissionCeiling: PermissionMode | null
  outsideAgentLevels: ReturnType<typeof outsideAgentLevels>
  permissionOptions: Array<{ mode: PermissionMode, label: string, detail: string, restricted: boolean, providers: string[] | null }>
  canInitializeGit: boolean
  workflowsEnabled: boolean
  workflowThreadPane?: boolean
  threadWindow?: boolean
  dictationAllowed?: boolean
  settingsSection: SettingsSection | null
  diffColorScheme: DiffColorScheme
  sidebarPreference: SidebarPreference
  settingsSections: typeof settingsSections
  /**
   * Host settings, rendered rather than read from the browser store: they
   * belong to this host, so the page must not paint one client's idea of them
   * and then correct itself.
   */
  hostSettings: HostSettings
  /** Agents that can change model and effort between turns. */
  modelSelectionDrivers: readonly DriverKind[]
  /**
   * What the project in view answers for itself, where it does not take the
   * host's answer, and which project that is. Only the keys it pins are here:
   * the page layers them over `hostSettings` to show what is in force, and
   * needs them apart to show which of the two a row is following.
   */
  projectSettings: ProjectSettings
  projectSettingsId: number
  /**
   * The same for the profile that project belongs to, which sits between it
   * and the host. Apart from the project's own answers, because a row has to
   * show which of the three scopes it is following.
   */
  profileSettings: ProfileSettings
  profileSettingsId: number
  /**
   * The keyboard registry, rendered into the Keyboard section.
   *
   * Both platform spellings travel with each row because the server cannot
   * know which keyboard is at the other end, and a row that waited for the
   * island to format it would paint as raw `Mod+K`.
   */
  keybindings: Array<{
    id: string
    label: string
    description: string
    chord: string
    scope?: KeybindingCommand['scope']
    apple: string
    other: string
    /** `aria-keyshortcuts` value, for the controls that advertise a chord. */
    aria: string
  }>
  serverUrl: string
  terminalHostIsMac: boolean
  /** URL of the browser CBOR bundle, or '' when it could not be built. */
  codecUrl: string
  /** Browser-only Craft startup probe, served as a classic script. */
  nativeProbeUrl: string
  /**
   * The last sequence this render already contains.
   *
   * The socket resumes from here, so a page load replays only the gap. Without
   * it the client subscribes from 0 and the server replays the whole session on
   * top of a transcript the server already rendered — every delta appended
   * twice.
   */
  sinceSeq: number
}

const STATIC_KEYBINDINGS: ViewProps['keybindings'] = keybindingCommands.map((command) => {
  const chord = parseChord(command.chord)
  const appleChord = parseChord(command.appleChord ?? command.chord)
  return {
    id: command.id,
    label: command.label,
    description: command.description,
    chord: command.chord,
    scope: command.scope,
    apple: command.desktopDefault ? 'Unassigned' : appleChord ? formatChord(appleChord, true) : command.chord,
    other: command.desktopDefault ? 'Unassigned' : chord ? formatChord(chord, false) : command.chord,
    aria: chord && !command.desktopDefault ? ariaKeyshortcuts(chord) : '',
  }
})

export function parseFreshDraftId(value?: string | null): string | null {
  return value && /^web_[a-z0-9]{1,16}_[a-z0-9]{1,6}$/u.test(value) ? value : null
}

/**
 * Shape the read model for the view.
 *
 * Sessions are grouped under the profile that owns their workspace, because
 * that is the unit the sidebar swipes between — a session list that ignored
 * profiles would show every project at once.
 */
export function viewProps(state: HarnessState, options: {
  sessionId?: number
  /** What the user called the agent this thread runs, when they added it themself. */
  agentName?: string
  missingThread?: boolean
  /**
   * Profile to open the sidebar on.
   *
   * Addressable because spaces beyond the active one's neighbours render
   * without their rows: swiping to a distant space navigates here so the
   * server can render it in full, rather than the client rebuilding rows the
   * server already knows how to render.
   */
  profileId?: number
  workspaceId?: number
  withoutProject?: boolean
  freshDraft?: boolean
  promptLinkProfile?: number
  serverUrl: string
  codecUrl?: string
  nativeProbeUrl?: string
  remoteEnabled?: boolean
  canManageDevices?: boolean
  environmentLabel?: string
  desktopEnvironmentSwitch?: boolean
  desktopTailnet?: DesktopTailnetState
  /** Set in the installed app, on the computer it runs on. */
  appUpdate?: AppUpdateView
  /** Set in the installed app, on the computer it runs on. */
  buddyCommand?: BuddyCommandView
  canLaunchWorkspaceEditor?: boolean
  canChangePermissions?: boolean
  sleepInhibitorAvailable?: boolean
  permissionCeiling?: PermissionMode
  workflowsEnabled?: boolean
  workflowThreadPane?: boolean
  /** One thread in a window of its own, without the sidebar. */
  threadWindow?: boolean
  dictationAllowed?: boolean
  workflowOrigin?: { title: string, step: string, href: string } | null
  settingsSection?: SettingsSection
  diffColorScheme?: DiffColorScheme
  sidebar?: SidebarPreference
}): ViewProps {
  const active = options.sessionId ? state.sessions.get(options.sessionId) : undefined
  const activeWorkspace = active && state.workspaces.get(active.workspaceId)
  const requestedWorkspace = !active && options.workspaceId ? state.workspaces.get(options.workspaceId) : undefined

  // Single O(S) pass over sessions grouped by profileId, avoiding O(P * S) scans.
  const sessionsByProfile = new Map<number, SessionState[]>()
  for (const session of state.sessions.values()) {
    const ws = state.workspaces.get(session.workspaceId)
    if (!ws) continue
    let bucket = sessionsByProfile.get(ws.profileId)
    if (!bucket) {
      bucket = []
      sessionsByProfile.set(ws.profileId, bucket)
    }
    bucket.push(session)
  }

  const profileList = [...state.profiles.values()]
  const selectedProfileId = requestedWorkspace?.profileId ?? options.profileId ?? activeWorkspace?.profileId ?? profileList[0]?.id
  const sidebarPreference = options.sidebar ?? { view: 'inbox', toggled: [] }
  const activeSpaceIndex = Math.max(0, profileList.findIndex(p => p.id === selectedProfileId))

  const profiles = profileList.map((profile, index) => {
    const workspaces = profile.workspaceIds
      .map(id => state.workspaces.get(id))
      .filter((w): w is NonNullable<typeof w> => Boolean(w))

    const profileSessions = sessionsByProfile.get(profile.id) ?? []
    const deferred = Math.abs(index - activeSpaceIndex) > 1
    const sessions = profileSessions
      .map(session => ({
        id: session.id,
        workspaceId: session.workspaceId,
        // A session with no title yet is named by its first prompt — the same
        // thing a person would call it. Before that it is simply new: the
        // derived id is a hash, and a hash is not a name.
        title: threadTitle(session),
        state: session.state,
        ...(session.navigation && { navigation: session.navigation }),
      }))

    return {
      id: profile.id,
      name: profile.name,
      // Declared on this type since M1 and never populated, because the
      // projection did not carry them — so every Arc space rendered blue.
      icon: profile.icon || undefined,
      tint: profile.tint || undefined,
      workspaces: workspaces.filter(w => !w.scratch).map(w => ({
        id: w.id,
        // The last path segment reads better in the sidebar than the absolute path.
        name: basename(w.path) || w.path,
        trusted: w.trusted,
      })),
      sessions,
      // Spaces more than one swipe away render empty deferred shells and load on
      // navigation, so skip building their sidebar sections on every SSR pass.
      sidebar: deferred ? [] : renderedSidebar(threadSidebarLayout(profile.id, workspaces, profileSessions), sidebarPreference),
    }
  })

  const checkpointStarts = new Map<number, SessionState['checkpoints'][number]>()
  const checkpointEnds = new Map<number, SessionState['checkpoints'][number]>()
  for (const point of active?.checkpoints ?? []) {
    if (point.kind === 'turn-start' && !checkpointStarts.has(point.turnId)) checkpointStarts.set(point.turnId, point)
    if (point.kind === 'turn-end') checkpointEnds.set(point.turnId, point)
  }
  const activeWorkspaceTrusted = activeWorkspace?.trusted
  const selectedProfile = profiles.find(p => p.id === (requestedWorkspace?.profileId ?? options.profileId))
    ?? profiles.find(p => active && p.sessions.some(session => session.id === active.id))
    ?? profiles[0]
  const draftWithoutProject = !active && options.withoutProject === true
  const draftWorkspace = draftWithoutProject ? null : selectedProfile?.workspaces.find(w => w.id === requestedWorkspace?.id)
    ?? selectedProfile?.workspaces.find(w => w.id === active?.workspaceId)
    ?? selectedProfile?.workspaces.find(w => w.trusted)
    ?? selectedProfile?.workspaces[0]
    ?? null

  const settingsWorkspaceId = active?.workspaceId ?? draftWorkspace?.id
  // The profile the page is looking at: the one that owns the project in
  // view, or the selected profile when no project is open.
  const settingsProfileId = (settingsWorkspaceId === undefined
    ? undefined
    : state.workspaces.get(settingsWorkspaceId)?.profileId) ?? selectedProfile?.id
  const selectedWorkspace = activeWorkspace ?? (draftWorkspace && state.workspaces.get(draftWorkspace.id))
  const providerProfileId = (active ? state.workspaces.get(active.workspaceId)?.profileId : undefined) ?? selectedProfile?.id ?? null
  return {
    profiles,
    providerProfileId,
    claudeCompactionByAccount: providerProfileId === null ? {} : state.profiles.get(providerProfileId)?.claudeCompactionByAccount ?? {},
    devices: (options.canManageDevices ? [...state.devices.values()] : []).map(device => ({
      id: device.id,
      name: device.name,
      pairedAt: device.pairedAt,
    })),
    remoteEnabled: options.remoteEnabled === true,
    canManageDevices: options.canManageDevices === true,
    environmentLabel: options.environmentLabel ?? 'Buddy host',
    desktopEnvironmentSwitch: options.desktopEnvironmentSwitch === true,
    desktopTailnet: options.desktopTailnet,
    appUpdate: options.appUpdate,
    buddyCommand: options.buddyCommand,
    canLaunchWorkspaceEditor: options.canLaunchWorkspaceEditor === true,
    canChangePermissions: options.canChangePermissions === true,
    sleepInhibitorAvailable: options.sleepInhibitorAvailable === true,
    permissionCeiling: options.permissionCeiling ?? null,
    outsideAgentLevels: outsideAgentLevels(options.permissionCeiling),
    permissionOptions: permissionModes.map(mode => ({
      mode,
      ...permissionLabels[mode],
      restricted: isPermissionModeAbove(mode, options.permissionCeiling),
      providers: mode === 'approval-required' ? null : (['claude', 'codex', 'muse'] as const).filter(provider => supportsPermissionMode(provider, mode)),
    })),
    canInitializeGit: Boolean(options.canLaunchWorkspaceEditor && !options.missingThread && selectedWorkspace?.trusted && !selectedWorkspace.scratch
      && !active?.isolate && !active?.worktreePath && !active?.importedCheckoutPath && !active?.navigation?.archivedAt && !existsSync(join(selectedWorkspace.path, '.git'))),
    workflowsEnabled: options.workflowsEnabled === true,
    workflowThreadPane: options.workflowThreadPane === true,
    threadWindow: Boolean(active && options.threadWindow),
    dictationAllowed: options.dictationAllowed !== false,
    settingsSection: options.settingsSection ?? null,
    diffColorScheme: options.diffColorScheme ?? 'red-green',
    sidebarPreference,
    settingsSections,
    hostSettings: { ...state.settings },
    modelSelectionDrivers,
    projectSettingsId: settingsWorkspaceId ?? 0,
    projectSettings: { ...(settingsWorkspaceId === undefined ? undefined : state.workspaces.get(settingsWorkspaceId)?.settings) },
    profileSettingsId: settingsProfileId ?? 0,
    profileSettings: { ...(settingsProfileId === undefined ? undefined : state.profiles.get(settingsProfileId)?.settings) },
    keybindings: STATIC_KEYBINDINGS,
    activeProfile: String(selectedProfile?.id ?? ''),
    profileFromAddress: Boolean(requestedWorkspace ?? options.profileId ?? options.sessionId),
    missingThread: options.missingThread === true,
    draftWorkspace,
    draftWithoutProject,
    promptLinkProfile: options.promptLinkProfile ?? null,
    freshDraft: !active && !options.missingThread && Boolean((draftWorkspace || draftWithoutProject) && options.freshDraft),
    activeSession: active
      ? {
          id: active.id,
          title: threadTitle(active),
          navigation: active.navigation,
          linkedPullRequests: active.linkedPullRequests,
          linkedIssues: active.linkedIssues,
          ...(options.workflowOrigin && { workflowOrigin: options.workflowOrigin }),
          pullRequest: active.pullRequest ? {
            reference: active.pullRequest,
            url: 'https://github.com/' + active.pullRequest.repository + '/pull/' + active.pullRequest.number,
            label: active.pullRequest.repository + '#' + active.pullRequest.number,
          } : undefined,
          fork: active.fork ? {
            sourceSessionId: active.fork.sessionId,
            sourceTurnId: active.fork.turnId,
            state: active.fork.state,
            error: active.fork.error,
          } : undefined,
          state: active.state,
          permissionMode: active.permissionMode ?? null,
          permissionFallback: active.permissionFallback ?? null,
          lastError: active.state === 'failed' ? active.lastError : undefined,
          notices: active.notices ?? [],
          mcpSignIns: active.mcpSignIns ?? [],
          hiddenSkills: active.hiddenSkills ?? [],
          usageLimit: active.state === 'failed' ? active.usageLimit : undefined,
          pendingRewind: active.pendingRewind?.checkpointId ?? 0,
          rewindNotice: active.rewindNotice ?? '',
          conversationRewind: active.conversationRewind ? {
            status: active.conversationRewind.status,
            turnId: active.conversationRewind.turnId,
          } : undefined,
          conversationRewindNotice: active.conversationRewindNotice ?? '',
          isolatedRewindScope: isolatedRewindScope(state, active) ?? '',
          rewoundPrompt: active.rewoundPrompt ? {
            operation: active.rewoundPrompt.operation,
            text: active.rewoundPrompt.text,
            attachments: active.rewoundPrompt.attachments.length,
            terminalExcerpts: active.rewoundPrompt.terminalExcerpts,
          } : undefined,
          worktreeSetup: Boolean(active.worktreeIntent && 'checkouts' in active.worktreeIntent && active.worktreeIntent.layout),
          // Which agent this session runs — shown in the header and preselected
          // in the composer's picker, so switching has a visible ground truth.
          driverKind: active.driverKind,
          agentName: options.agentName,
          model: active.model,
          modelName: active.modelName,
          modelPickerLabelHtml: active.modelName ? escapeTranscriptText(modelSelectionLabel({
            model: active.modelName,
            ...(active.driverKind === 'codex' ? active.codexTurnOptions : { effort: active.reasoningEffort, agent: active.kiroAgent }),
          })) : undefined,
          codexTurnOptions: active.codexTurnOptions,
          reasoningEffort: active.reasoningEffort,
          kiroAgent: active.kiroAgent,
          providerInstanceId: active.providerInstanceId,
          contextUsage: activeContextUsage(active),
          idleCompaction: claudeIdleCompaction(active, Date.now()),
          lastSeq: active.lastSeq,
          unread: isThreadUnread(active),
          // For the terminal: a shell opens in the session's workspace, and
          // the island should not have to reverse-engineer it from the DOM.
          workspaceId: active.workspaceId,
          scratch: state.workspaces.get(active.workspaceId)?.scratch === true,
          followUps: active.followUps,
          pendingInputs: active.pendingInputs,
          // Shown in the header when the session has a checkout of its own, so
          // it is obvious the agent is not editing the workspace directly.
          branch: active.branch,
          importedCheckout: active.importedCheckoutPath ? basename(active.importedCheckoutPath) : undefined,
          omittedImportedTurns: active.omittedImportedTurns ?? 0,
          turns: active.turns.map((turn, index) => {
            const selection = turn.modelSelection ?? turn.codexSelection
            const prompt = splitAssistantCitations(turn.prompt)
            const shownPrompt = hideSecretFiles(prompt.text)
            const promptHtml = renderLinkedUserPrompt(shownPrompt)
            const handoff = turn.switchedProvider ? handoffDivider(turn.switchedProvider, turn.providerHandoff, turn.freshContext) : undefined
            const unresolvedToolState = turn.status === 'interrupted' ? 'interrupted' : 'running'
            return {
              id: turn.id,
              prompt: shownPrompt,
              ...(promptHtml ? { promptHtml } : {}),
              ...(promptHtml || shownPrompt !== prompt.text || prompt.citations.length ? { originalPrompt: encodeURIComponent(JSON.stringify(turn.prompt)) } : {}),
              ...(prompt.citations.length ? { citations: prompt.citations.map(citation => ({ href: assistantCitationHref(citation), text: escapeTranscriptText(citation.text), comment: citation.comment ? escapeTranscriptText(citation.comment) : undefined })) } : {}),
              terminalExcerpts: (turn.terminalExcerpts ?? []).map(excerpt => ({ ...excerpt, label: terminalExcerptLabel(excerpt) })),
              attachments: (turn.attachments ?? []).map(({ id, name, image }) => ({ id, image, nameHtml: escapeTranscriptText(name) })),
              response: turn.response,
              ...(turn.finalResponse ? { finalResponse: turn.finalResponse } : {}),
              status: turn.status,
              ...(turn.contextCompacted ? { contextCompacted: true } : {}),
              ...(turn.contextCompaction ? {
                contextCompaction: turn.contextCompaction,
                compactionSummaryHtml: escapeTranscriptText(turn.contextCompaction.summary),
                compactionCounts: turn.contextCompaction.tokensBefore === undefined || turn.contextCompaction.estimatedTokensAfter === undefined
                  ? '' : `${turn.contextCompaction.tokensBefore.toLocaleString()} to about ${turn.contextCompaction.estimatedTokensAfter.toLocaleString()} tokens`,
              } : {}),
              ...(turn.automaticCompaction ? { automaticCompaction: true } : {}),
              ...(turn.freshContext ? { freshContext: true } : {}),
              ...(turn.movedToWorktree ? { movedToWorktree: true } : {}),
              restartedFromTurnId: turn.restartedFromTurnId,
              ...(turn.nativeContinuation ? {
                nativeContinuationHref: `/s/${active.id}/subagents/${turn.nativeContinuation.sourceTurnId}/${encodeURIComponent(turn.nativeContinuation.taskId.toWellFormed())}`,
              } : {}),
              forkable: isForkableResponse(turn),
              hasNativeRewindCursor: turn.role === 'user' && Boolean(turn.providerTurnId && !turn.compaction
                && (turn.nativeFork?.driverKind === 'claude' || turn.nativeFork?.driverKind === 'codex')),
              canRewindConversation: Boolean(activeWorkspaceTrusted && conversationRewindPoint(active, index)),
              ...(handoff ? { providerSwitch: {
                title: handoff.title, fromHtml: escapeTranscriptText(handoff.from), toHtml: escapeTranscriptText(handoff.to),
              } } : {}),
              modelChangeHtml: turn.modelChanged && selection
                ? escapeTranscriptText(modelSelectionLabel({ ...selection, model: turn.modelName ?? selection.model })) : undefined,
              steerable: turn.steerable === true,
              canReplaceWithImage: turn.canReplaceWithImage === true,
              steered: (turn.steered ?? []).map(message => ({ ...message, text: assistantPromptText(message.text), terminalExcerpts: (message.terminalExcerpts ?? []).map(excerpt => ({ ...excerpt, label: terminalExcerptLabel(excerpt) })) })),
              ...(turn.approvals ? { approvals: turn.approvals.map(({ outcome, ...request }) => ({
                ...request, ...(outcome ? { outcome: approvalOutcomeLabel(outcome) } : {}),
              })) } : {}),
              inputRequests: (turn.inputRequests ?? []).map(request => ({
                requestId: request.requestId,
                outcome: request.outcome,
                title: request.questions[0]?.question,
                attachments: (request.attachments ?? []).map(file => ({ ...file, nameHtml: escapeTranscriptText(file.name) })),
              })),
              // What the agent actually did. A reply without these is a summary
              // of work you cannot review.
              // The snapshot taken before this turn ran, which is what "undo
              // this turn" reverts to. 0 when there is none — a workspace that
              // is not a repository, or a turn from before checkpointing.
              checkpointId: activeWorkspaceTrusted && !checkpointStarts.get(turn.id)?.beforeWorktree ? checkpointStarts.get(turn.id)?.id ?? 0 : 0,
              checkpointResetsStaging: Boolean(checkpointStarts.get(turn.id)?.repositories),
              reviewRepositories: activeWorkspaceTrusted && turn.status === 'complete'
                ? checkpointReviewRepositories(checkpointStarts.get(turn.id), checkpointEnds.get(turn.id)) : [],
              subagents: turn.subagents ?? [],
              subagentReplies: turn.subagentReplies ?? [],
              apps: turn.apps ?? [],
              toolCalls: turn.toolCalls.map(call => ({
                callId: call.callId,
                name: call.name,
                detailHtml: call.detail ? escapeTranscriptText(call.detail) : '',
                // An attribute cannot hold the comment that splits braces in text.
                detailTitle: call.detail ? Bun.escapeHTML(call.detail).replaceAll('{', '&#123;') : '',
                parentCallId: call.parentCallId,
                state: call.ok === null ? unresolvedToolState : call.ok ? 'ok' : 'failed',
              })),
            }
          }),
        }
      : null,
    serverUrl: options.serverUrl,
    terminalHostIsMac: process.platform === 'darwin',
    codecUrl: options.codecUrl ?? '',
    nativeProbeUrl: options.nativeProbeUrl ?? '',
    sinceSeq: active?.lastSeq ?? 0,
  }
}

function activeContextUsage(session: SessionState) {
  const turn = session.turns.at(-1)
  if (turn?.status === 'running' && turn.liveContextUsage) return turn.liveContextUsage
  const conversation = providerConversation(session)
  const context = conversation?.context
  if (conversation?.providerSessionId !== session.providerSessionId || context?.model !== session.model
    || context?.serviceTier !== session.codexTurnOptions?.serviceTier) return undefined
  return context?.usage
}

let viewPath: string | null | undefined

/** Resolve the template once; a missing one is a 404, not a crash. */
function resolveView(): string | null {
  if (viewPath !== undefined) return viewPath
  const candidate = join(appRoot, 'resources/views/buddy.stx')
  viewPath = existsSync(candidate) ? candidate : null
  return viewPath
}

let cachedRenderer: {
  renderView: typeof import('@stacksjs/stx/build-views').renderView
  ui: Record<string, unknown>
  componentsDir: string
} | null = null

let cachedMarkdownRenderer: { render: (source: string) => string, renderFinished: (source: string) => string } | null = null

export async function renderHarnessView(props: ViewProps): Promise<string | null> {
  const path = resolveView()
  if (!path) return null
  // Keep request data in the document and let browsers cache the shared workspace setup.
  const html = await renderHarnessTemplate(path, props as unknown as Record<string, unknown>, { externalizePageSetup: true })
  const responses = props.activeSession?.turns.filter(turn => turn.response)
  if (!responses?.length) return html

  // Inject generated Markdown after stx has processed the template, so its
  // content cannot become a template directive or interpolation.
  if (!cachedMarkdownRenderer) {
    const { renderTranscriptMarkdown } = await import('./transcript-markdown')
    cachedMarkdownRenderer = { render: renderTranscriptMarkdown, renderFinished: keepRenderedMarkdown(renderTranscriptMarkdown) }
  }
  return insertResponses(html, new Map(responses.map(turn => [String(turn.id), turn])), cachedMarkdownRenderer.render, cachedMarkdownRenderer.renderFinished)
}

/** Characters of finished replies and their markup kept for the next visit, those shown last. */
const KEPT_MARKDOWN = 16 * 1024 * 1024

/** Keep what a renderer made of each text, for texts that do not change any more. */
export function keepRenderedMarkdown(render: (source: string) => string, limit: number = KEPT_MARKDOWN): (source: string) => string {
  const kept = new Map<string, string>()
  let size = 0
  return (source) => {
    const known = kept.get(source)
    if (known !== undefined) {
      kept.delete(source)
      kept.set(source, known)
      return known
    }
    const html = render(source)
    kept.set(source, html)
    size += source.length + html.length
    for (const [text, markup] of kept) {
      if (size <= limit) break
      kept.delete(text)
      size -= text.length + markup.length
    }
    return html
  }
}

const RESPONSE_ELEMENT = ' data-ssr-response="'

type RenderedResponse = NonNullable<ViewProps['activeSession']>['turns'][number]

/** Write each response into the empty element the page keeps for it. */
export function insertResponses(
  html: string,
  turns: ReadonlyMap<string, Pick<RenderedResponse, 'response' | 'finalResponse' | 'status'>>,
  renderTranscriptMarkdown: (source: string) => string,
  renderFinished: (source: string) => string = renderTranscriptMarkdown,
): string {
  const chunks: string[] = []
  let copied = 0
  let at = html.indexOf(RESPONSE_ELEMENT)
  while (at !== -1) {
    const idStart = at + RESPONSE_ELEMENT.length
    const idEnd = html.indexOf('"', idStart)
    const tagEnd = html.indexOf('>', idEnd)
    const turn = turns.get(html.slice(idStart, idEnd))
    if (turn?.response && html.startsWith('</div>', tagEnd + 1)) {
      const render = turn.status === 'running' ? renderTranscriptMarkdown : renderFinished
      const isLive = turn.status === 'running' && html.slice(html.lastIndexOf('<', at), tagEnd).includes(' data-live-response')
      const source = isLive ? ` data-response-source="${Bun.escapeHTML(JSON.stringify(turn.response))}"` : ''
      const variant = turn.finalResponse ? ' data-response-variant="full"' : ''
      chunks.push(html.slice(copied, tagEnd), source, variant, '>', render(turn.response), '</div>')
      if (turn.finalResponse)
        chunks.push(`<div class="transcript-markdown" data-response data-response-variant="answer">${render(turn.finalResponse)}</div>`)
      copied = tagEnd + '></div>'.length
    }
    at = html.indexOf(RESPONSE_ELEMENT, idEnd)
  }
  return chunks.length ? chunks.join('') + html.slice(copied) : html
}

export async function renderHarnessTemplate(path: string, props: Record<string, unknown>, options: { autoShell?: boolean, externalizePageSetup?: boolean, pagePlans?: boolean, debug?: boolean } = {}) {
  if (!cachedRenderer) {
    // Socket-only hosts never need the renderer. Web requests load its STX
    // subpath directly so rendering does not also load the other SDK features.
    const { renderView } = await import('@stacksjs/stx/build-views')
    const uiPath = join(appRoot, 'config/ui.ts')
    const ui = existsSync(uiPath) ? (await import(uiPath)).default as Record<string, unknown> : {}
    cachedRenderer = {
      renderView,
      ui,
      componentsDir: join(appRoot, 'node_modules/@stacksjs/components/src/ui'),
    }
  }
  return cachedRenderer.renderView(path, props, {
    ...cachedRenderer.ui,
    // Requests differ in little of a page, so it is compiled once and filled in.
    pagePlans: true,
    // The state directory is beside the database, and as private.
    keepRenderedComponents: true,
    ...options,
    stateDir: join(dataRoot(), 'storage/framework/stx'),
    buildMode: 'serve',
    componentsDir: cachedRenderer.componentsDir,
  })
}
