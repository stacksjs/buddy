/**
 * The harness server: one HTTP surface, one WebSocket, one engine.
 *
 * The server is the execution boundary. Clients dispatch commands and subscribe
 * to events; they never spawn a process, touch git, or read the filesystem.
 * That is what makes "drive it from your phone" fall out of the architecture
 * rather than being a feature bolted on later.
 */

import type { CommandEnvelope, DriverKind, GitBranchAttempt, HarnessEvent, InternalCommand, PermissionMode } from '@buddy/contract'
import type { Server, ServerWebSocket } from 'bun'
import type { Driver, DriverConfig, DriverProbeOptions, ProbeResult } from '@buddy/drivers'
import { createHash } from 'node:crypto'
import { access as checkAccess, constants, lstat, realpath, stat } from 'node:fs/promises'
import { availableParallelism, homedir, tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { ChatGptTransport } from '@buddy/drivers'
import { ChatGptCredentialStore, driverKinds, providerConfigPath, resolveDriver as resolveRegisteredDriver } from '@buddy/drivers'
import { AgentTools, agentToolsPath } from './agent-tools'
import { dropReleaseKeys } from './host-environment'
import type { DoomedWorktree } from './runtime'
import { buddyEnv, CborError, decode, encode, environmentDescriptorPath, issueReference, issueRepositoryKey, inputResponseValues, isClientCommand, isPermissionMode, isPermissionModeAbove, needsHostPrivileges, normalizePullRequestTitle, questionAllowsAttachments, samePullRequestIdentity, validInputAnswers, providerNames } from '@buddy/contract'
import { findDenShell } from './pty'
import type { EventLogCursor, HarnessState, HostLease, SessionState } from '@buddy/engine'
import { checkpointReviewRepositories, claimDatabase, claudeIdleCompaction, conversationRewindPoint, effectiveClaudeCompaction, Engine, forkResponsePoint, inactivityDeadline, InvalidCommand, isTurnActive, isVisiblePin, profilePinnedThreads, reduce, sharesCheckout, SqliteStore, threadUndoOffer, usageLimitDeadline, workspaceSettings } from '@buddy/engine'
import { AccessControl, isLoopbackHost, matchesLoopbackTlsOrigin, sessionCookie, writeLocalToken } from './access'
import { appRoot, defaultDatabasePath } from './app-root'
import { toSvg } from 'ts-qr-codes'
import type { DesktopTailnetState, EnvironmentRouteFailure } from './direct-environment'
import { type AppUpdater, appUpdatePath, appUpdateView, startAppUpdate } from './app-update'
import { type BuddyCommand, buddyCommandPath } from './buddy-command'
import { desktopEnvironmentSwitchPath, desktopSshSwitchPath, desktopTailnetPath, directOrigin, environmentOpenPath, environmentProbePath, environmentReturnPath, environmentsPath, environmentVerifyPath, isEnvironmentId, tailnetHttpsOrigin } from './direct-environment'
import { describeEnvironment, environmentLabel } from './environment-identity'
import { ASSET_PREFIX, AssetCache, respondStxAsset } from './assets'
import type { WorkspaceReviewTurn } from './diff'
import { diffColorSchemeFromCookie } from './diff-colors'
import { isWorkspaceGitRoot, reviewWorkspaceDiff, summarizeTurnFiles, workspaceDiff, workspaceDiffContext, workspaceDiffRevision, workspaceReviewOptions } from './diff'
import { workspaceGitEnvironment } from './git-environment'
import { AttachmentError, QuestionAttachments } from './question-attachments'
import { openCombinedRepository } from './combined-worktree'
import { submitIssueReaction } from './issue-activity'
import { createIssue, issueCreationProjects, issueTemplates } from './issue-create'
import { submitIssueText } from './issue-text'
import { submitIssueComment } from './issue-comment'
import { updateIssueMetadata } from './issue-metadata'
import { issueThreadUpdate, issueWorkspace, loadAzureIssueActivity, renderIssueActivityMarkdown, renderIssueMarkdown } from './issue-workspace'
import { trustedGitHubRepositories } from './github-workspace-repositories'
import { trustedIssueRepositories } from './issue-repositories'
import { ComposerAttachments } from './composer-attachments'
import { ComposerSecrets } from './composer-secrets'
import { respondMcpApp } from './mcp-apps'
import { respondMcpSignIn } from './mcp-sign-in-http'
import { IssueTrackerAccounts } from './issue-tracker-accounts'
import { EventWebhooks } from './event-webhooks'
import { companionAgents, companionPath, CompanionStreams, respondCompanion } from './companion'
import { MilestoneHub } from './milestones'
import type { PostPublic } from './public-address'
import { connectAgentPath, declineSignIn, isOutsideAgentAccess, outsideAgentsPath, readSignIn, respondAgentSignIn, respondOutsideAgents, signInRequired } from './outside-agents'
import { HOST_SEARCH_CONNECT_PATH, HOST_SEARCH_PATH, respondSearchSettings, respondToSearchingHost, SearchHosts } from './host-search'
import { probeJiraAccount } from './jira-issues'
import { probeLinearAccount } from './linear-issues'
import { respondIssueTrackers } from './issue-tracker-accounts-http'
import { splitCommandLine } from './browser-mcp-servers'
import { buildClientCodec, buildNativeProbe } from './client-bundle'
import { CODE_EDITOR_ASSET, respondCodeEditorAsset } from './code-editor-asset'
import { PreviewBrowser, PreviewBrowserError, previewBrowserDestination } from './preview-browser'
import { parsePreviewBrowserInput, parsePreviewBrowserSize } from './preview-browser-input'
import { PreviewBrowserProfiles, PreviewProfileError } from './preview-browser-profiles'
import { respondBrowserProfiles } from './preview-browser-profiles-http'
import { readPreviewServers } from './preview-servers'
import type { PreviewForwardInventory, PreviewTunnelTarget } from './preview-tunnel'
import { PreviewTunnels, previewTunnelDestination } from './preview-tunnel'
import { ProjectClones } from './project-clones'
import type { ProjectScript } from './project-scripts'
import { ProjectScripts, respondProjectScripts, scriptIdPattern } from './project-scripts'
import type { ProjectSetupScope, SettlementReceipt } from './project-setup'
import { ProjectSetup } from './project-setup'
import { respondTranscriptHighlightWorker, TRANSCRIPT_HIGHLIGHT_WORKER } from './transcript-highlight-asset'
import { projectWorktreeLayout, resolveProjectRepository, scanProjectRepositories } from './project-repositories'
import { hasBranch } from './worktree'
import { findPromptLinkProject, linkedProject, promptLinkProjects } from './prompt-link-projects'
import { parsePullRequest, promptLinkKeys } from './prompt-links'
import { fetchPullRequest, findPullRequestThread } from './pull-request-links'
import { CommitGenerationError, createRepositoryCommit, generatedCommitMessage, prepareRepositoryCommit, readRepositoryBody, readRepositoryInput, readRepositorySubmission, RepositoryCommitError, reviewedCommitPatch, sameRepositoryCommitFiles, verifyRepositoryCommit } from './repository-commit'
import { planRepositoryBranch, reconcileRepositoryBranch, startRepositoryBranch } from './repository-feature-branch'
import type { PublicationReceipt } from './repository-publications'
import { previewCommitPublication, publicationKey, publicationMarker, RepositoryPublications } from './repository-publications'
import type { ProjectRepositoryStatus } from './repository-status'
import { readRepositoryStatus } from './repository-status'
import { generatedPullRequestText, openRepositoryPullRequest, parsePullRequestSubmission, prepareRepositoryPullRequest, readPullRequestPatch, readPullRequestSubmission, readRepositoryPullRequestTitle, RepositoryPullRequestError } from './repository-pull-request'
import { readRepositoryPullRequestChecks } from './repository-pull-request-checks'
import { ReviewGuideError, writeReviewGuide } from './pr-review-guide'
import { watchPullRequests } from './pull-request-watch'
import { featureBranchDestination, RepositorySyncError, repositorySyncPreview, syncRepository } from './repository-sync'
import type { RepositorySyncAction } from './repository-sync'
import { providerCompatibility } from './provider-compatibility'
import { limitConcurrency } from './limit-concurrency'
import { accountThreads, disconnectManagedChatGpt } from './managed-chatgpt'
import { addSavedProvider, chatGptCredentialDirectory, providerLaunchConfig, removeSavedProvider, renameSavedProvider, sameCodexSessionHome, SavedProviderInstances, setSavedProviderEnabled, turnedOffAccount } from './provider-instances'
import type { LaunchSleepInhibitor } from './keep-awake'
import { hostSleepInhibitor, keepAwake } from './keep-awake'
import { ProviderModelNames } from './provider-model-names'
import type { ProviderReleaseFetch } from './provider-releases'
import { providerReleases } from './provider-releases'
import { kiroCredentialDirectory, KiroCredentialStore, respondKiroAccounts } from './kiro-accounts'
import { ProviderRuntime, releaseWorktrees, sessionWorkspacePath, worktreesOfProfile } from './runtime'
import { openScratchWorkspace, scratchWorkspacePath } from './scratch-workspace'
import { licenseCatalogView, nativeLicenseVersions, readLicenseCatalog } from './open-source-licenses'
import { settingsSection, workspaceReturn } from './settings-location'
import { usageWorkspace } from './usage'
import { agentLoginCommand } from './agent-login'
import { renderSubagentAnswers, subagentTranscript } from './subagent-transcript'
import type { HistoryProvider, NativeUsageFeed } from './native-usage'
import { NativeUsageHistory } from './native-usage'
import { recentSearchThreads, searchThreadMentions, searchThreads, threadSearchPickQuery } from './thread-search'
import { sidebarPreferenceFromCookie } from './sidebar-view'
import { renderSharedMessages, SHARED_THREAD_HOURS, SHARED_THREAD_PATH, sharedThreadView } from './shared-threads'
import { exportThread, renderThreadMarkdown, safeExportFilename } from './thread-export'
import { ThreadSearchHistory } from './thread-search-history'
import { organizeThreads, threadsResult, threadsWorkspace, type ThreadsResult } from './threads-workspace'
import { ThreadMessageIndex } from './thread-message-index'
import { respondWorkspaceEditor } from './workspace-editors'
import { createWorkspaceFileSearch } from './workspace-file-search'
import { createWorkspaceFile, respondWorkspaceFile, saveWorkspaceFile } from './workspace-files'
import { threadSidebarLayout } from './thread-sidebar'
import type { ThreadAttention, ThreadAttentionBatch } from './thread-attention'
import { recoverThreadAttention, threadAttention, threadAttentionEventTypes } from './thread-attention'
import { escapeTranscriptText } from './transcript-markdown'
import { open as openTunnel } from './tunnel'
import { outsideAgentLevels, parseFreshDraftId, renderHarnessTemplate, renderHarnessView, viewProps } from './views'
import { PullRequestReplyReceipts } from './pull-request-reply-receipts'
import { loadWorkspaceReviewComments, pullRequestWorkspace, renderPullRequestMarkdown, reviewGuideKey, reviewGuideStillTrusted, reviewGuideTarget, submitWorkspaceInlineReview, submitWorkspaceReviewReply, updateWorkspaceFileViewed, updateWorkspacePullRequestLabels, updateWorkspacePullRequestLifecycle, updateWorkspacePullRequestReviewers, updateWorkspaceReviewConversation } from './pull-request-workspace'
import type { PullRequestLabelDraft, PullRequestLabelEditor, PullRequestLifecycleDraft, PullRequestReplyDraft, PullRequestReviewerDraft, PullRequestReviewerEditor } from './pull-request-workspace'
import { TerminalHistoryStore } from './terminal-history'
import { WorkspaceTerminals } from './workspace-terminals'
import { checkFeaturePolicy, checkProviderPolicy, loadEffectivePolicy } from './managed-policy'
import { BuddiesSseHub, type BuddiesBoardStoreOptions } from './buddies-board'
import { isBuddiesApiRoute, respondBuddiesApi } from './buddies-http'
import { mcpIntegrationRoutes, McpIntegrationStores, respondMcpIntegrations } from './mcp-integrations-http'
import { operationRoutes, OperationStores, respondOperations } from './operations-http'
import { projectInboxRoutes, respondProjectInbox } from './project-inbox'
import { ProjectTools, projectToolRoutes, projectToolsHref, projectToolsView, respondProjectTools } from './project-tools'
import type { ProjectToolsOptions } from './project-tools'
import { requestedDefinitionSource, workflowForm, workflowThreadId, workflowWorkspace } from './workflows/workspace'
import { respondWorkflows, workflowRoutes } from './workflows/http'
import { workflowRunId } from './workflows/signals'
import { respondWorkflowWebhook, workflowHookPrefix } from './workflows/webhooks'
import type { TerminalScope } from './workspace-terminals'

export interface ServeOptions {
  port?: number
  hostname?: string
  /** Executable explicitly selected by the local Craft desktop launcher. */
  craftExecutable?: string
  /** Chromium executable selected by the host for isolated browser previews. */
  previewBrowserExecutable?: string
  /** Lets the installed app replace itself with a newer release. */
  appUpdater?: AppUpdater
  /** Lets the installed app put its `buddy` command on the PATH. */
  buddyCommand?: BuddyCommand
  switchDesktopEnvironment?: (origin: string) => Promise<void>
  switchDesktopSsh?: (input: unknown, signal: AbortSignal) => Promise<void>
  desktopTailnet?: {
    status: () => DesktopTailnetState
    configure: (port?: number) => Promise<void>
  }
  databasePath?: string
  /** Host-owned storage for projectless sessions. */
  scratchDirectory?: string
  /** Buddy's project tools: what a host carries over, and what stands in for the CLI in tests. */
  projectTools?: Pick<ProjectToolsOptions, 'earlier' | 'registered' | 'cli' | 'token'>
  /** Reads a 1Password reference added to a message. Defaults to the `op` command. */
  readOnePassword?: (reference: string) => Promise<string | null>
  chatGptCredentialDirectory?: string
  /** Stand in for OpenAI's endpoints, so renewal and revocation can be exercised offline. */
  chatGptTransport?: ChatGptTransport
  kiroCredentialDirectory?: string
  /** Override the default CLI history homes for an isolated host or fixture. */
  usageHistoryHomes?: Partial<Record<HistoryProvider, string>>
  /** Tests supply a policy. Hosts read the machine's and the user's files. */
  policy?: typeof loadEffectivePolicy
  /** TypeScript definitions supplied by the host operator. */
  workflowDirectory?: string
  /** Disable workflow webhook ingress even when a loaded definition declares a hook. */
  workflowWebhooks?: boolean
  /** Injectable so tests bind a fake driver instead of spawning a real agent. */
  resolveDriver?: (kind: DriverKind) => Driver | null
  /** Stands in for sending an agent's news to a public address, in tests. */
  postWebhook?: PostPublic
  /** Supplies release metadata for an isolated provider fixture. */
  fetchProviderRelease?: ProviderReleaseFetch
  /**
   * Resolve a session's workspace path. Defaults to the projection.
   *
   * The runtime has always accepted this and `serve` never passed it on, so
   * the option existed and did nothing.
   */
  workspacePath?: (state: HarnessState, sessionId: number) => string | null
  /** Auto-approve tool calls. Off by default; see PLAN.md §12. */
  autoApprove?: boolean
  /** Maximum permission mode selected by the host operator. */
  permissionCeiling?: PermissionMode
  /** Replaces the platform assertion for isolated host tests. */
  launchSleepInhibitor?: LaunchSleepInhibitor
  /**
   * Expose this server through a public relay.
   *
   * Requires `remote`. A tunnel in front of an unauthenticated harness is a
   * public shell, and the peer-address check cannot catch it because the tunnel
   * forwards from loopback.
   */
  tunnel?: boolean | { server?: string, subdomain?: string }
  /**
   * Accept connections from devices that are not this machine.
   *
   * Turns on authentication for *every* connection, loopback included — see
   * `access.ts` for why a tunnel makes the peer address meaningless.
   */
  remote?: boolean
  /** Optional overrides for Buddies Board git inspection in isolated tests. */
  buddies?: BuddiesBoardStoreOptions
  /** Where a local client reads the authenticated host token in remote mode. */
  localTokenPath?: string
}

interface SocketData {
  /**
   * The device that authenticated this socket, when remote access is on.
   *
   * Kept so a revoke can find the sockets it has to close. Authentication
   * happens at upgrade, and a WebSocket then stays open for as long as it
   * likes — so without this, revoking a lost phone would stop it reconnecting
   * while leaving the connection it already had free to keep dispatching.
   */
  deviceId: string | null
  previewTunnel?: PreviewTunnelTarget
  canUseHostPrivileges: boolean
  canManageDevices: boolean
  /** Sessions this socket has subscribed to. Empty means "not subscribed". */
  subscriptions: Set<number>
  catchingUp: Map<number, HarnessEvent[]>
  /**
   * Highest sequence delivered per session. Provider events arrive outside the
   * request path, so the drain pass needs to know what each socket already has
   * rather than re-sending a session's whole log.
   */
  cursors: Map<number, number>
  sidebarWatch?: { profileId: number, pinsOnly: boolean }
}

type HarnessSocket = ServerWebSocket<SocketData>

/** A thread id or event sequence as clients send them. Zero is the global stream or its start. */
const isSequence = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0

/** Frames a client may send. */
type ClientFrame =
  | { t: 'dispatch', envelope: CommandEnvelope }
  | { t: 'subscribe', sessionId: number, sinceSeq?: number }
  | { t: 'unsubscribe', sessionId: number }
  | { t: 'watch-pins', profileId: number }
  | { t: 'watch-sidebar', profileId: number }
  | { t: 'watch-thread-attention', enabled: boolean, resume?: EventLogCursor | null, knownSessions?: number[] }
  | { t: 'read-settings', workspaceId?: number, profileId?: number }
  | { t: 'ping' }
  | { t: 'term-open', login: string, cols?: number, rows?: number }
  | { t: 'term-open', login?: undefined, workspaceId: number, sessionId?: number, resumeKey?: string, resumeOnly?: true, cols?: number, rows?: number, projectScriptId?: string }
  | { t: 'term-input', termId: number, data: string }
  | { t: 'term-clear', termId: number }
  | { t: 'term-resize', termId: number, cols: number, rows: number }
  | { t: 'term-detach', termId: number }
  | { t: 'term-close', termId: number }

export interface HarnessServer {
  server: Server<SocketData>
  engine: Engine
  runtime: ProviderRuntime
  /** Null unless remote access is on. */
  access: AccessControl | null
  /** The public URL, when a tunnel was opened. */
  tunnelUrl: string | null
  /** Read every watched pull request now instead of on the next pass. */
  checkPullRequests: () => Promise<void>
  /**
   * Tell the server a native window has just been launched, so it can report
   * cold start when that window's page checks in.
   */
  markWindowSpawned: () => void
  /**
   * Stop answering and release the database at once. The promise resolves when
   * the agents this host started have exited, which a process should wait for
   * before it ends or they are left running with nobody attached.
   */
  stop: () => Promise<void>
}

async function projectDirectory(path: string): Promise<string> {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0'))
    throw new Error('Enter an absolute folder path on the host.')
  try {
    const resolved = await realpath(path)
    if ((await stat(resolved)).isDirectory()) {
      await checkAccess(resolved, constants.R_OK | constants.X_OK)
      return resolved
    }
  }
  catch { /* Missing and unreadable paths get the same actionable message. */ }
  throw new Error('The host could not open that folder.')
}

/** Start a host. It owns its database until `stop()`, and refuses one another host owns. */
export async function serve(options: ServeOptions = {}): Promise<HarnessServer> {
  dropReleaseKeys()
  let lease: HostLease | undefined
  try {
    return await startHost(options, path => lease = claimDatabase(path))
  }
  catch (error) {
    lease?.release()
    throw error
  }
}

async function startHost(options: ServeOptions, claim: (databasePath: string) => HostLease): Promise<HarnessServer> {
  const port = options.port ?? 3789
  const hostname = options.hostname ?? '127.0.0.1'
  const remote = options.remote === true
  const ceilingSetting = options.permissionCeiling ?? buddyEnv('PERMISSION_CEILING')
  if (ceilingSetting !== undefined && !isPermissionMode(ceilingSetting))
    throw new Error('HARNESS_PERMISSION_CEILING must be approval-required, auto-accept-edits, auto, or full-access.')
  const permissionCeiling = ceilingSetting
  const launchSleepInhibitor = options.launchSleepInhibitor ?? hostSleepInhibitor()
  const updateSleepInhibitor = keepAwake(launchSleepInhibitor)

  // Fail closed. Binding a socket that starts agents to a public interface with
  // no authentication is not a configuration to warn about and continue past —
  // by the time a warning is read, the port is open.
  if (!remote && !isLoopbackHost(hostname)) {
    throw new Error(
      `refusing to bind ${hostname} without authentication: pass remote: true (\`--remote\`) to accept devices, `
      + 'or bind 127.0.0.1 to stay local',
    )
  }

  // Checked here rather than where the tunnel is opened, which happens after
  // the socket is listening: refusing there would leave a bound port and an
  // open database behind for a mistake we can see before binding anything.
  if (options.tunnel && !remote) {
    throw new Error(
      'refusing to open a tunnel on a server without authentication: a public URL in front of '
      + 'Buddy is a public shell. Pass remote: true (`--remote`) and pair your devices first.',
    )
  }

  const loadPolicy = options.policy ?? loadEffectivePolicy
  const startPolicy = loadPolicy()
  if (remote) {
    const decision = checkFeaturePolicy(startPolicy, 'allowRemoteAccess')
    if (!decision.allowed) throw new Error(decision.reason)
  }
  /** Why this host may not run a provider, read fresh so a new policy applies to the next launch. */
  function dictationAllowed(): boolean {
    try { return checkFeaturePolicy(loadPolicy(), 'allowVoiceDictation').allowed }
    catch { return false }
  }

  function providerRefusal(kind: DriverKind): string | undefined {
    try {
      const decision = checkProviderPolicy(loadPolicy(), kind)
      return decision.allowed ? undefined : decision.reason
    }
    catch (error) { return error instanceof Error ? error.message : String(error) }
  }

  // After the bind check, so a refused start leaves no database behind.
  const databasePath = options.databasePath ?? defaultDatabasePath()
  const lease = claim(databasePath)
  const attachments = new QuestionAttachments(resolve(databasePath + '.harness-attachments'))
  const composerAttachments = new ComposerAttachments(resolve(databasePath + '.harness-composer-files'), () => engine.current)
  const composerSecrets = new ComposerSecrets(resolve(databasePath + '.harness-secrets'), { readOnePassword: options.readOnePassword })
  const issueTrackerAccounts = new IssueTrackerAccounts(resolve(databasePath + '.harness-secrets', 'trackers'), { linear: probeLinearAccount, jira: probeJiraAccount })
  const attachmentOwners = new WeakMap<CommandEnvelope, string>()
  const hostSettlements = new WeakSet<CommandEnvelope>()
  const hostMessages = new WeakSet<CommandEnvelope>()
  const deletionWorktrees = new WeakMap<CommandEnvelope, DoomedWorktree[]>()
  const scratchDirectory = resolve(options.scratchDirectory ?? join(homedir(), '.harness', 'scratch'))
  const store = new SqliteStore(databasePath)
  const threadSearchHistory = new ThreadSearchHistory(databasePath)
  const threadMessageIndex = new ThreadMessageIndex()
  const reviewReplies = new PullRequestReplyReceipts(databasePath)
  const publications = new RepositoryPublications(databasePath)
  const previewDatabase = await realpath(databasePath).catch(() => resolve(databasePath))
  const previewOwner = (sessionId: number) => createHash('sha256').update(previewDatabase).update('\0').update(String(sessionId)).digest('hex')
  const savedProviders = new SavedProviderInstances(databasePath)
  const providerModelNames = new ProviderModelNames()
  const projectScripts = new ProjectScripts(databasePath)
  const projectSetup = new ProjectSetup(databasePath)
  const mcpIntegrations = new McpIntegrationStores(databasePath)
  const operationStores = new OperationStores(databasePath, { buddies: options.buddies })
  const buddiesGitHubPollMs = options.buddies?.githubPollIntervalMs
    ?? (port !== 0 && process.env.BUDDY_DISABLE_GITHUB !== '1' ? 60_000 : 0)
  let buddiesGitHubTimer: ReturnType<typeof setInterval> | null = null
  let buddiesGitHubSyncedAt = 0
  // Only a board shows these, so GitHub is asked while one is open.
  const syncBuddiesGitHub = () => {
    if (buddiesGitHubPollMs <= 0 || buddiesHub.clientCount() === 0 || Date.now() - buddiesGitHubSyncedAt < buddiesGitHubPollMs / 2) return
    buddiesGitHubSyncedAt = Date.now()
    void operationStores.buddies.syncGitHubCommitsToday().then((snapshot) => {
      if (snapshot && !closing)
        buddiesHub.broadcast(profileId => operationStores.buddies.buildBoardState(engine.current, { profileId }))
    }).catch(() => {})
  }
  const buddiesHub = new BuddiesSseHub(undefined, syncBuddiesGitHub)
  if (buddiesGitHubPollMs > 0) {
    buddiesGitHubTimer = setInterval(syncBuddiesGitHub, buddiesGitHubPollMs)
    if (typeof buddiesGitHubTimer === 'object' && 'unref' in buddiesGitHubTimer)
      buddiesGitHubTimer.unref()
  }
  const projectTools = new ProjectTools({ directory: resolve(databasePath + '.harness-runs'), state: () => engine.current, ...options.projectTools })
  const searchHosts = new SearchHosts(resolve(databasePath + '.harness-secrets', 'search-hosts'))
  const settlementAbort = new AbortController()
  const chatGptCredentials = new ChatGptCredentialStore(options.chatGptCredentialDirectory ?? chatGptCredentialDirectory(), options.chatGptTransport)
  const kiroCredentials = new KiroCredentialStore(options.kiroCredentialDirectory ?? kiroCredentialDirectory())
  const engine = new Engine({
    store,
    reducer: reduce,
    onApplied(events) {
      try { threadMessageIndex.observe(events) }
      catch { threadMessageIndex.close() }
      try {
        if (operationStores.buddies.observeEngineEvents(engine.current, events))
          buddiesHub.broadcast(profileId => operationStores.buddies.buildBoardState(engine.current, { profileId }))
      }
      catch {
        // Keep engine state progression isolated from board observers
      }
    },
    commitCommand(envelope, events) {
      const identity = { commandId: envelope.id, at: envelope.at }
      if (hostMessages.has(envelope)) {
        return store.commitCommand(identity, events, (writer, committed) => {
          for (const event of committed) {
            const session = event.payload.type === 'queue.added' && engine.current.sessions.get(event.sessionId)
            if (session) projectSetup.rememberHostMessage(writer, session.workspaceId, session.id, envelope.id)
          }
        })
      }
      if (!hostSettlements.has(envelope) && envelope.command.type !== 'thread.settle.inactive')
        return store.commitCommand(identity, events)
      return store.commitCommand(identity, events, (writer, committed) => {
        for (const event of committed) {
          if (event.payload.type !== 'session.navigation-changed' || typeof event.payload.changes.settledAt !== 'number') continue
          const session = engine.current.sessions.get(event.sessionId)
          if (!session?.isolate || !session.worktreePath) continue
          const workspace = engine.current.workspaces.get(session.workspaceId)
          if (!workspace?.trusted || workspace.scratch) continue
          const script = projectScripts.list(workspace.id).find(script => script.runOnSettle)
          if (!script) continue
          projectSetup.reserveSettlement(writer, { workspaceId: workspace.id, sessionId: session.id, checkout: session.worktreePath },
            event.seq, event.payload.changes.settledAt, script, settlementFingerprint(script))
        }
      })
    },
    async prepareClientCommand(command, envelope) {
      const requestedPermission = command.type === 'session.permission.set' ? command.mode
        : (command.type === 'session.create' || command.type === 'session.scratch.create') ? command.permissionMode
          : command.type === 'settings.update' ? command.changes?.defaultPermissionMode : undefined
      if (isPermissionMode(requestedPermission) && isPermissionModeAbove(requestedPermission, permissionCeiling))
        throw new Error('This permission mode is restricted by the Buddy host.')

      if (command.type === 'session.create' || command.type === 'session.scratch.create' || command.type === 'session.handoff') {
        const refusal = providerRefusal(command.driverKind)
        if (refusal) throw new Error(refusal)
      }

      if (command.type === 'profile.delete')
        deletionWorktrees.set(envelope, worktreesOfProfile(engine.current, command.profileId))
      // Settings for a turned-off account stay editable, so `has` rather than
      // `find`: this command changes how the account would run, not whether it
      // runs now.
      if (command.type === 'profile.claude-compaction.update'
        && !savedProviders.has(command.providerInstanceId, command.profileId, 'claude'))
        throw new Error('This Claude account is unavailable in the selected profile.')
      if (command.type === 'session.input.respond') {
        const pending = engine.current.sessions.get(command.sessionId)?.pendingInputs.find(input => input.requestId === command.requestId)
        const answers = pending && inputResponseValues(command, pending.questions)
        if (pending && validInputAnswers(pending.questions, answers) && answers.some(answer => answer.attachmentIds?.length)) {
          const stored = await attachments.resolve(command.sessionId, command.requestId, answers, attachmentOwners.get(envelope) ?? 'local')
          return { ...command, type: 'thread.input.answer', answers, attachments: stored }
        }
      }
      if (command.type === 'session.scratch.create') {
        if (!driverKinds().includes(command.driverKind)) throw new Error('Choose an available agent to start this session.')
        if (command.providerInstanceId !== undefined && (command.profileId === undefined
          || !savedProviders.find(command.providerInstanceId, command.profileId, command.driverKind)))
          throw new Error(command.profileId !== undefined && savedProviders.turnedOff(command.providerInstanceId, command.profileId, command.driverKind)
            ? turnedOffAccount
            : 'Choose a saved account in this profile with paths that work without a project.')
        const profileId = command.profileId ?? engine.current.profiles.keys().next().value ?? 0
        const launch = command.providerInstanceId === undefined ? {} : savedProviders.find(command.providerInstanceId, profileId, command.driverKind)
        const modelName = providerModelNames.name({ id: 0, profileId, path: tmpdir() }, command.driverKind, command.providerInstanceId, launch, command.model)
        return {
          type: 'thread.scratch.create',
          profileId: command.profileId,
          driverKind: command.driverKind,
          ...(command.permissionMode === undefined ? {} : { permissionMode: command.permissionMode }),
          path: scratchWorkspacePath(scratchDirectory, envelope.id, command.label),
          ...(command.providerInstanceId === undefined ? {} : { providerInstanceId: command.providerInstanceId }),
          ...(command.model ? { model: command.model } : {}),
          ...(modelName ? { modelName } : {}),
          ...(command.codexTurnOptions === undefined ? {} : { codexTurnOptions: command.codexTurnOptions }),
          ...(command.reasoningEffort === undefined ? {} : { reasoningEffort: command.reasoningEffort }),
          ...(command.kiroAgent === undefined ? {} : { kiroAgent: command.kiroAgent }),
        }
      }
      if (command.type === 'session.handoff' && !driverKinds().includes(command.driverKind))
        throw new Error('Choose an available provider.')
      if ((command.type === 'session.create' || command.type === 'session.handoff') && command.providerInstanceId !== undefined) {
        const workspaceId = command.type === 'session.create' ? command.workspaceId : engine.current.sessions.get(command.sessionId)?.workspaceId
        const workspace = workspaceId === undefined ? undefined : engine.current.workspaces.get(workspaceId)
        if (!workspace || !savedProviders.find(command.providerInstanceId, workspace.profileId, command.driverKind, workspace.path))
          throw new Error(workspace && savedProviders.turnedOff(command.providerInstanceId, workspace.profileId, command.driverKind)
            ? turnedOffAccount
            : 'The selected provider account is unavailable for this project.')
      }
      if (command.type === 'session.create') {
        const workspace = engine.current.workspaces.get(command.workspaceId)
        let intent = command
        if (command.issue !== undefined) {
          const issue = issueReference(command.issue)
          if (!issue || !workspace?.trusted || workspace.scratch)
            throw new Error('This issue needs a matching trusted project. Remove the issue link to continue without it.')
          const signal = AbortSignal.timeout(10_000)
          const repositories = issue.tracker === 'github' ? await trustedGitHubRepositories([workspace], workspace.profileId, signal)
            : await trustedIssueRepositories([workspace], workspace.profileId, signal)
          if (!repositories.has(issueRepositoryKey(issue)))
            throw new Error('This issue belongs to a different repository. Remove the issue link to continue without it.')
          intent = { ...command, issue }
        }
        const launch = workspace && command.providerInstanceId !== undefined
          ? savedProviders.find(command.providerInstanceId, workspace.profileId, command.driverKind, workspace.path) : {}
        const modelName = workspace?.trusted && providerModelNames.name(workspace, command.driverKind, command.providerInstanceId, launch, command.model)
        return modelName ? { type: 'thread.composer.submit', intent, modelName } : intent
      }
      if (command.type === 'session.fork') {
        const source = engine.current.sessions.get(command.sessionId)
        if (source?.providerInstanceId !== undefined) {
          const workspace = engine.current.workspaces.get(source.workspaceId)
          if (!workspace || !savedProviders.find(source.providerInstanceId, workspace.profileId, source.driverKind, workspace.path))
            throw new Error(workspace && savedProviders.turnedOff(source.providerInstanceId, workspace.profileId, source.driverKind)
              ? turnedOffAccount
              : 'The provider account selected for this fork is unavailable.')
        }
      }
      if (command.type === 'workspace.promote') {
        const workspace = engine.current.workspaces.get(command.workspaceId)
        if (workspace?.scratch) await openScratchWorkspace(workspace.path)
      }
      if (command.type === 'session.turn.start' || command.type === 'session.queue.add' || command.type === 'session.handoff') {
        let resumeCodexSession = false
        let modelName: string | undefined
        let handoffLabels: Extract<InternalCommand, { type: 'thread.composer.submit' }>['handoffLabels']
        const session = engine.current.sessions.get(command.sessionId)
        const workspace = session && engine.current.workspaces.get(session.workspaceId)
        if (command.type === 'session.handoff') {
          if (session && workspace?.trusted) {
            const launch = (kind: DriverKind, id?: number) => id === undefined ? {} : savedProviders.find(id, workspace.profileId, kind, workspace.path)
            const source = launch(session.driverKind, session.providerInstanceId)
            const target = launch(command.driverKind, command.providerInstanceId)
            const labels = (kind: DriverKind, id: number | undefined, model: string | undefined, config: typeof source) => {
              const account = savedProviders.name(id, workspace.profileId, kind)
              const modelName = providerModelNames.name(workspace, kind, id, config, model)
              return { ...(account ? { account } : {}), ...(modelName ? { modelName } : {}) }
            }
            const from = labels(session.driverKind, session.providerInstanceId, session.model, source)
            if (!from.modelName && session.modelName) from.modelName = session.modelName
            const to = labels(command.driverKind, command.providerInstanceId, command.model, target)
            if (from.account || from.modelName || to.account || to.modelName) handoffLabels = { from, to }
            if (command.driverKind === 'codex' && session.driverKind === 'codex' && session.providerSessionId && !command.freshContext && source && target)
              resumeCodexSession = await sameCodexSessionHome(source, target, workspace.path)
          }
        }
        else if (session && workspace?.trusted) {
          const { driverKind, providerInstanceId } = session
          const launch = providerInstanceId === undefined ? {} : savedProviders.find(providerInstanceId, workspace.profileId, driverKind, workspace.path)
          const model = command.codexSelection?.model ?? command.modelSelection?.model
            ?? (command.type === 'session.turn.start' ? session.model : undefined)
          modelName = providerModelNames.name(workspace, driverKind, providerInstanceId, launch, model)
        }
        if (command.uploads !== undefined || resumeCodexSession || handoffLabels || modelName) {
          const files = command.uploads === undefined ? undefined
            : await composerAttachments.resolve(command.uploads, command.sessionId, attachmentOwners.get(envelope) ?? 'local')
          return {
            type: 'thread.composer.submit', intent: command, attachments: files,
            ...(resumeCodexSession ? { resumeCodexSession: true } : {}),
            ...(handoffLabels ? { handoffLabels } : {}),
            ...(modelName ? { modelName } : {}),
          }
        }
      }
      if (command.type !== 'workspace.register') return command
      if (typeof command.trusted !== 'boolean')
        throw new Error('Choose whether to trust the folder.')
      const path = await projectDirectory(command.path)
      return { ...command, path }
    },
  })
  let workflowTurnChanged: (() => void) | undefined
  const milestones = new MilestoneHub(threadId => engine.current.workspaces.get(engine.current.sessions.get(threadId)?.workspaceId ?? 0)?.profileId)
  const companionStreams = new CompanionStreams(() => engine.current)
  const webhooks = new EventWebhooks(milestones, options.postWebhook)
  operationStores.outsideAgents.ended = id => webhooks.endAgent(id)
  const agentTools = new AgentTools({
    milestones,
    webhooks,
    state: () => engine.current,
    origin: () => 'http://' + (hostname === '0.0.0.0' ? '127.0.0.1' : hostname === '::' ? '[::1]' : hostname.includes(':') ? `[${hostname}]` : hostname) + ':' + server.port,
    ceiling: permissionCeiling,
    async dispatch(command) {
      const { events } = await engine.dispatch({ id: 'agent_tool_' + crypto.randomUUID(), at: Date.now(), command })
      broadcast(events)
      return events
    },
    launch: events => startAcceptedTurn(events),
    advance: sessionId => advanceFollowUps(sessionId),
    async ask(sessionId, turnId, questions) {
      const id = 'agent_tool_' + crypto.randomUUID()
      const { events } = await engine.dispatchInternal({ id, at: Date.now(), command: { type: 'thread.input.request', sessionId, turnId, questions } })
      broadcast(events)
      return events.length ? id : undefined
    },
    keepSecret: value => composerSecrets.keep(value),
    outsideActive: id => operationStores.outsideAgents.active(id),
    async moveToWorktree(sessionId, turnId, text, baseBranch) {
      const project = engine.current.workspaces.get(engine.current.sessions.get(sessionId)?.workspaceId ?? 0)
      if (!project) return
      if (!project.scratch) {
        const repository = await isWorkspaceGitRoot(project.path)
        if (!repository && !(await scanProjectRepositories(project.path)).length)
          throw new InvalidCommand('This project is not a Git repository, so it cannot have worktrees.')
        if (repository && baseBranch && !await hasBranch(project.path, baseBranch))
          throw new InvalidCommand(`This project has no branch named ${baseBranch}.`)
      }
      const { events } = await engine.dispatchInternal({ id: 'agent_tool_' + crypto.randomUUID(), at: Date.now(),
        command: { type: 'thread.worktree.move', sessionId, turnId, text, worktree: { baseBranch: baseBranch ?? 'HEAD' } } })
      broadcast(events)
    },
  })
  const runtime = new ProviderRuntime({
    agentTools,
    mcpApps: operationStores.mcpApps,
    engine,
    resolve: options.resolveDriver,
    providerRefusal,
    savedProviders,
    chatGptCredentials,
    kiroCredentials,
    composerAttachmentPath: attachment => composerAttachments.path(attachment),
    workspacePath: options.workspacePath,
    previewOwner,
    combinedWorktreesDirectory: resolve(databasePath + '.harness-worktrees'),
    reserveWorktreeSetup(scope, reason) {
      const script = projectScripts.list(scope.workspaceId).find(script => script.runOnWorktreeCreate)
      if (reason === 'restored') {
        const previous = projectSetup.reserveRestored(scope, script)
        if (previous?.status === 'running') terminals.stopProjectJob({ ...scope, resumeKey: previous.resumeKey })
      }
      else if (script) projectSetup.reserve(scope, script)
    },
    runWorktreeSetup(scope, signal) {
      return projectSetup.run(scope, signal, async (receipt) => {
        const script = projectScripts.get(scope.workspaceId, receipt.scriptId)
        return script?.runOnWorktreeCreate
          ? openProjectWorktreeTerminal(scope, receipt.resumeKey, script, signal)
          : null
      })
    },
    autoApprove: options.autoApprove,
    permissionCeiling,
    onBackgroundSubagentsSettled(sessionId) {
      syncSleepInhibitor()
      advanceFollowUps(sessionId)
      scheduleIdleCompaction(sessionId)
    },
    // Push provider output the moment it lands, so a transcript streams rather
    // than appearing all at once when the turn ends.
    onEvents(events) {
      broadcast(events)
      if (events.some(event => ['turn.completed', 'turn.failed', 'turn.interrupted'].includes(event.payload.type))) workflowTurnChanged?.()
      for (const event of events) {
        if (event.payload.type === 'turn.steer.resolved') advanceFollowUps(event.sessionId)
        if (event.payload.type === 'input.resolved' || event.payload.type === 'turn.interrupted'
          || event.payload.type === 'turn.failed' || event.payload.type === 'turn.completed') pruneQuestionAttachments(event.sessionId)
      }
    },
  })

  function settlementFingerprint(script: ProjectScript): string {
    return createHash('sha256').update(JSON.stringify(script)).digest('hex')
  }

  function projectWorktreeIsTrusted(scope: ProjectSetupScope): boolean {
    const session = engine.current.sessions.get(scope.sessionId)
    const workspace = engine.current.workspaces.get(scope.workspaceId)
    return !closing && session?.workspaceId === scope.workspaceId && session.worktreePath === scope.checkout
      && !session.navigation?.archivedAt && workspace?.trusted === true && !workspace.scratch
  }

  function openProjectWorktreeTerminal(scope: ProjectSetupScope, resumeKey: string, script: ProjectScript, signal: AbortSignal,
    settlement?: SettlementReceipt,
  ): Promise<number | null> {
    const authorized = () => !signal.aborted && projectWorktreeIsTrusted(scope)
      && (!settlement || Boolean(activeSettlementScript(settlement)))
    const workspace = engine.current.workspaces.get(scope.workspaceId)
    const shellKind = workspaceSettings(engine.current, scope.workspaceId).terminalShell
    const shell = shellKind === 'den' ? findDenShell() : undefined
    if (!workspace || shell === null || !authorized()) return Promise.resolve(null)
    const env = { T3CODE_PROJECT_ROOT: workspace.path, T3CODE_WORKTREE_PATH: scope.checkout }
    return terminals.runProjectJob({ workspaceId: scope.workspaceId, sessionId: scope.sessionId, resumeKey }, shellKind, {
      cwd: scope.checkout, cols: 80, rows: 24, shell, command: script.command, env, authorized, denIntegration: shellKind === 'den',
    }, script, signal, settlement !== undefined)
  }

  function activeSettlementScript(receipt: SettlementReceipt): ProjectScript | undefined {
    if (!projectWorktreeIsTrusted(receipt) || engine.current.sessions.get(receipt.sessionId)?.settledSeq !== receipt.seq) return
    const script = projectScripts.get(receipt.workspaceId, receipt.scriptId)
    if (script?.runOnSettle && settlementFingerprint(script) === receipt.fingerprint) return script
  }

  function runPendingSettlements(sessionId?: number): void {
    if (closing) return
    try {
      for (const receipt of projectSetup.pendingSettlements(sessionId)) {
        projectSetup.runSettlement(receipt, async () => {
          if (!activeSettlementScript(receipt) || !await runtime.checkProjectWorktree(receipt)) return 'skipped'
          const script = activeSettlementScript(receipt)
          if (!script) return 'skipped'
          return openProjectWorktreeTerminal(receipt, receipt.resumeKey, script, settlementAbort.signal, receipt)
        })
      }
    }
    catch {
      // The settlement was already accepted. A busy writer cannot un-settle it.
      settlementRetry ??= setTimeout(() => {
        settlementRetry = undefined
        runPendingSettlements()
      }, 1000)
    }
  }

  function runSettlementEffects(events: readonly HarnessEvent[]): void {
    for (const event of events) {
      if (event.payload.type !== 'session.navigation-changed' || typeof event.payload.changes.settledAt !== 'number') continue
      terminals.stopScriptJobs(event.sessionId)
      runPendingSettlements(event.sessionId)
    }
  }

  function pruneQuestionAttachments(sessionId: number): void {
    void attachments.prune(sessionId, () => {
      const session = engine.current.sessions.get(sessionId)
      const keep = new Map<string, ReadonlySet<string> | null>()
      for (const turn of session?.turns ?? []) {
        for (const request of turn.inputRequests ?? []) {
          if (request.outcome === 'pending') keep.set(request.requestId, null)
          else if (request.attachments?.length) keep.set(request.requestId, new Set(request.attachments.map(file => file.id)))
        }
      }
      return keep
    }).catch(() => {})
  }
  const resolveDriver = options.resolveDriver ?? resolveRegisteredDriver
  const fetchProviderRelease = options.fetchProviderRelease ?? (options.resolveDriver ? undefined : fetch)
  const checkProviderRelease = fetchProviderRelease && providerReleases(fetchProviderRelease)
  // `message` is the driver's own sentence about why a check did not come back
  // ready, which is the only actionable part of a missing runtime or a check
  // that ran out of time. Every driver writes these without naming a path, so
  // forwarding them keeps the catalog's no-paths guarantee.
  type PublicProbe = Pick<ProbeResult, 'status' | 'version' | 'message' | 'models' | 'commands' | 'agents' | 'usage' | 'authentication'>
    & { compatibility?: ReturnType<typeof providerCompatibility> }
  const driverProbes = new Map<string, { at: number, refreshed: boolean, result: Promise<PublicProbe> }>()
  // Asking about every agent starts dozens of programs. All at once, they slow
  // each other past the seconds each is given, and a working account looks failed.
  const probeInTurn = limitConcurrency(Math.max(2, availableParallelism()))

  function probeDriver(kind: DriverKind, config: DriverConfig, { includeModels, includeUsage }: DriverProbeOptions, refresh = false, credentialVersion?: string): Promise<PublicProbe> {
    const key = JSON.stringify([kind, config.workspacePath, config.binaryPath, config.home, config.codexSharedHome, includeModels, includeUsage,
      config.kiroApiKey === null, credentialVersion])
    const now = Date.now()
    for (const [key, value] of driverProbes) {
      // A refresh retires every older answer for this agent, whatever detail it asked for.
      if (now - value.at >= 30_000 || (refresh && !value.refreshed && JSON.parse(key)[0] === kind)) driverProbes.delete(key)
    }
    const cached = config.chatGptPlan ? undefined : driverProbes.get(key)
    if (cached && (!refresh || (cached.refreshed && now - cached.at < 2000))) return cached.result

    const result = (async (): Promise<PublicProbe> => {
      const refusal = providerRefusal(kind)
      if (refusal) return { status: 'unavailable', message: refusal }
      const driver = resolveDriver(kind)
      if (!driver) return { status: 'unavailable' }
      try {
        const { status, version, message, models, commands, agents, usage, authentication } = await probeInTurn(() => driver.probe(config, { includeModels, includeUsage }))
        // A ready CLI can still be a version that refuses every send, so the
        // rating rides along with the status rather than replacing it.
        const compatibility = providerCompatibility(kind, version)
        return { status, version, ...(compatibility ? { compatibility } : {}),
          ...(message && status !== 'ready' ? { message } : {}), ...(authentication ? { authentication } : {}), ...(includeModels && models ? { models } : {}),
          ...(includeModels && commands ? { commands } : {}), ...(includeModels && agents ? { agents } : {}), ...(includeUsage && usage ? { usage } : {}) }
      }
      catch {
        return { status: 'failed' }
      }
    })()
    if (!config.chatGptPlan) {
      const entry = { at: now, refreshed: refresh, result }
      driverProbes.set(key, entry)
      // Usage checks are explicit. Coalesce concurrent reads and let a check
      // after completion retry immediately when the account has changed.
      if (includeUsage) {
        void result.then(() => {
          if (driverProbes.get(key) === entry) driverProbes.delete(key)
        })
      }
    }
    return result
  }

  // Hydrate before listening, not after. A socket that connects into a
  // half-built read model would be served a projection missing everything the
  // log has not replayed yet, and it has no way to tell.
  await engine.hydrate()
  const projectClones = new ProjectClones(databasePath, async (id, path, profileId) => {
    const result = await engine.dispatch({
      id, at: Date.now(),
      command: { type: 'workspace.register', path, trusted: false, ...(profileId === null ? {} : { profileId }) },
    })
    const added = result.events.find(event => event.payload.type === 'workspace.added')?.payload
    if (added?.type !== 'workspace.added' || added.path !== path || (profileId !== null && added.profileId !== profileId))
      throw new Error('The cloned folder could not be registered.')
    if (!result.replayed) broadcast(result.events)
    return { workspace: added.workspaceId, profile: added.profileId }
  })

  // A prepared continuation can survive a second boot. Once its launch
  // was claimed, another boot requires a fresh acknowledgment from the provider.
  const restartContinuations: Array<{ sessionId: number, turnId: number, text: string }> = []
  for (const session of engine.current.sessions.values()) {
    if (session.gitBranchAttempt) await resolveRepositoryBranch(session, session.gitBranchAttempt, false).catch(() => {})
    if (session.worktreeIntent) await runtime.recoverWorktree(session.id)
    if (session.pendingRewind) await runtime.recoverRewind(session.id)
    if (session.conversationRewind) await runtime.recoverConversationRewind(session.id)
    if (session.fork?.state === 'pending') {
      await engine.dispatchInternal({
        id: `boot_fork_${session.id}`,
        at: Date.now(),
        command: { type: 'thread.fork.failed', sessionId: session.id, message: 'The host restarted while creating this fork. Return to the source response to try again.' },
      })
    }
    for (const entry of session.followUps.entries) {
      if (!entry.steering) continue
      await engine.dispatchInternal({
        id: `boot_steer_${crypto.randomUUID()}`,
        at: Date.now(),
        command: { type: 'thread.steer.settle', sessionId: session.id, id: entry.id, requestId: entry.steering.requestId, outcome: 'uncertain' },
      })
    }
    const turn = session.turns.at(-1)
    if (isTurnActive(session.state) && turn?.status === 'running') {
      if (turn.recoveryLaunch !== 'prepared') {
        await engine.dispatchInternal({
          id: `boot_interrupt_${session.id}_${turn.id}`,
          at: Date.now(),
          command: { type: 'thread.turn.recover', sessionId: session.id, turnId: turn.id },
        })
      }
      const continuation = session.turns.at(-1)
      if (continuation?.status === 'running' && continuation.recoveryLaunch === 'prepared')
        restartContinuations.push({ sessionId: session.id, turnId: continuation.id, text: continuation.prompt })
    }
    else if (session.followUps.entries.length && !session.followUps.held) {
      await engine.dispatchInternal({
        id: `boot_queue_hold_${session.id}_${session.lastSeq}`,
        at: Date.now(),
        command: { type: 'thread.queue.hold', sessionId: session.id },
      })
    }
  }
  for (const id of await attachments.sessionIds().catch(() => [])) pruneQuestionAttachments(id)

  // Built after hydrate so the paired-device list it reads is the real one.
  const access = remote
    ? new AccessControl({
        remote: true,
        devices: () => engine.current.devices.values(),
        onPair: async (device) => {
          await engine.dispatchInternal({
            id: `pair_${device.id}`,
            at: Date.now(),
            command: { type: 'device.pair', deviceId: device.id, name: device.name, tokenHash: device.tokenHash },
          })
          invalidateRenders()
        },
        onRenew: async (device, tokenHash) => {
          try {
            const result = await engine.dispatchInternal({
              id: `renew_${crypto.randomUUID()}`,
              at: Date.now(),
              command: { type: 'device.renew', deviceId: device.id, previousTokenHash: device.tokenHash, tokenHash },
            })
            broadcast(result.events)
          }
          catch (error) {
            if (error instanceof InvalidCommand) return false
            throw error
          }
          return true
        },
      })
    : null

  // Written before listening: a desktop app that autostarts alongside the
  // server would otherwise race the file and fail its first connection.
  if (access) await writeLocalToken(access.localToken, options.localTokenPath)

  function canUseHostPrivileges(request: Request, url: URL): boolean {
    const origin = request.headers.get('origin')
    return isLoopbackHost(url.hostname)
      && (origin === null || origin === url.origin)
      && (!access || access.authenticate(request).deviceId === 'local')
  }

  function customAgentName(session: SessionState | undefined): string | undefined {
    if (session?.driverKind !== 'acp') return
    const workspace = engine.current.workspaces.get(session.workspaceId)
    return workspace && savedProviders.name(session.providerInstanceId, workspace.profileId, 'acp')
  }

  function canManageDevices(request: Request, url: URL, peer: string): boolean {
    const site = request.headers.get('sec-fetch-site')
    return site !== 'cross-site' && site !== 'same-site' && isLoopbackHost(peer) && canUseHostPrivileges(request, url)
  }

  let environment: ReturnType<typeof describeEnvironment> | undefined
  function getEnvironment(): ReturnType<typeof describeEnvironment> {
    environment ??= describeEnvironment(previewDatabase, access !== null).catch((error) => {
      environment = undefined
      throw error
    })
    return environment
  }

  const machineName = environmentLabel()
  const hostLabel = () => engine.current.settings.hostName ?? machineName

  const searchIdentity = async () => ({ environmentId: (await getEnvironment()).environmentId, label: hostLabel() })
  const searchProfile = (profileId: number, query: string) => query.trim() && engine.current.profiles.has(profileId)
    ? searchThreads(engine.current, profileId, query, threadSearchHistory.read(profileId), Date.now(), true,
        terms => threadMessageIndex.candidates(engine.current, terms))
    : []

  const nativeUsage = new NativeUsageHistory()

  function defaultHistoryHome(provider: HistoryProvider): string {
    const variable = provider === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME'
    const home = options.usageHistoryHomes?.[provider] ?? process.env[variable]?.trim()
    return home ? providerConfigPath(process.cwd(), home) : join(homedir(), '.' + provider)
  }

  function* savedHistoryHomes() {
    for (const profile of engine.current.profiles.values()) {
      const projects = profile.workspaceIds.flatMap(id => {
        const workspace = engine.current.workspaces.get(id)
        return workspace?.trusted && !workspace.scratch ? [workspace.path] : []
      })
      for (const workspacePath of projects.length ? projects : [tmpdir()]) {
        for (const { kind, launch } of savedProviders.list(profile.id, workspacePath)) {
          const home = launch.codexSharedHome ?? launch.home
          if (home && !launch.chatGptClientId) yield { kind, home, profile: profile.id }
        }
      }
    }
  }

  function projectHistorySources(profileId?: number) {
    const codex = defaultHistoryHome('codex')
    const piHome = process.env.PI_CODING_AGENT_DIR?.trim()
    const piSessions = process.env.PI_CODING_AGENT_SESSION_DIR?.trim()
    const claudeDirectories = new Set([join(defaultHistoryHome('claude'), 'projects')])
    const codexDirectories = new Set([join(codex, 'sessions'), join(codex, 'archived_sessions')])
    const piDirectories = new Set([piSessions
      ? providerConfigPath(process.cwd(), piSessions)
      : join(piHome ? providerConfigPath(process.cwd(), piHome) : join(homedir(), '.pi', 'agent'), 'sessions')])
    for (const { kind, home, profile } of savedHistoryHomes()) {
      if (profileId !== undefined && profile !== profileId) continue
      if (kind === 'claude') claudeDirectories.add(join(home, 'projects'))
      else if (kind === 'codex') {
        codexDirectories.add(join(home, 'sessions'))
        codexDirectories.add(join(home, 'archived_sessions'))
      }
      else if (kind === 'pi' && !piSessions) piDirectories.add(join(home, 'sessions'))
    }
    return [
      { provider: 'claude' as const, directories: [...claudeDirectories] },
      { provider: 'codex' as const, directories: [...codexDirectories] },
      { provider: 'pi' as const, directories: [...piDirectories] },
    ]
  }

  async function scanProjectHistory() {
    const { recentProjects } = await import('./recent-projects')
    const registered = new Set([...engine.current.workspaces.values()].map(workspace => workspace.path))
    return recentProjects(projectHistorySources(), registered)
  }

  async function importProjectHistory(workspace: { id: number, path: string, profileId: number }) {
    const { scanProjectThreadImport } = await import('./project-history-import')
    const { nativeHistoryScope, nativeImportedConversation } = await import('./native-history-scope')
    const { threads, skipped, incomplete } = await scanProjectThreadImport(
      projectHistorySources(workspace.profileId), workspace.path, AbortSignal.timeout(10_000),
    )
    const saved = savedProviders.list(workspace.profileId, workspace.path)
    type HistoryAccounts = Parameters<typeof nativeImportedConversation>[2]
    const historyAccounts = new Map<string, HistoryAccounts>()
    const sessions: number[] = []
    for (const thread of threads) {
      const checkout = thread.history.checkoutPath ?? workspace.path
      const key = thread.provider + '\0' + checkout
      let accounts = historyAccounts.get(key)
      if (!accounts) {
        // A turned-off account does not become the owner of a newly imported
        // thread: the thread would be unable to run its first turn.
        const configured = [{ id: undefined, launch: undefined }, ...saved.filter(account => account.enabled && account.kind === thread.provider)]
        accounts = await Promise.all(configured.map(async ({ id, launch }) => ({
          providerInstanceId: id, scope: await nativeHistoryScope(thread.provider, checkout, launch),
        })))
        historyAccounts.set(key, accounts)
      }
      const binding = await nativeImportedConversation(thread.candidate, checkout, accounts)
      const current = engine.current.workspaces.get(workspace.id)
      if (closing || !current?.trusted || current.path !== workspace.path || current.profileId !== workspace.profileId)
        throw new InvalidCommand('The project changed during import. Check its trust settings and try again.')
      const existing = binding && [...engine.current.sessions.values()].find(session => session.workspaceId === workspace.id
        && session.driverKind === thread.provider && session.providerInstanceId === binding.providerInstanceId
        && session.providerSessionId === binding.native.sessionId)
      if (existing) {
        sessions.push(existing.id)
        continue
      }
      const digest = new Bun.CryptoHasher('sha256').update(JSON.stringify([workspace.id, thread.provider, thread.id])).digest('hex')
      const result = await engine.dispatchInternal({
        id: 'history_import_' + digest, at: Date.now(),
        command: {
          type: 'thread.history.import', workspaceId: workspace.id, driverKind: thread.provider,
          providerInstanceId: binding?.providerInstanceId,
          history: { ...thread.history, ...(binding && { native: binding.native }) },
        },
      })
      if (!result.replayed) broadcast(result.events)
      const created = result.events.find(event => event.payload.type === 'session.created')
      if (created && engine.current.sessions.has(created.sessionId)) sessions.push(created.sessionId)
    }
    return { sessions, skipped, incomplete }
  }

  const projectHistoryImports = new Map<number, ReturnType<typeof importProjectHistory>>()
  let projectHistory: ReturnType<typeof scanProjectHistory> | undefined

  async function readUsageHistory(params: URLSearchParams, now: number): Promise<NativeUsageFeed[]> {
    if (params.get('metric') === 'limits') return []
    const requestedProvider = params.get('provider')
    const historyProviders = (['claude', 'codex'] as const).filter(provider => operationStores.consent.hasConsent(provider, 'usage-history'))
    const candidates: Array<{ provider: HistoryProvider, home: string, profile?: number }> = []
    function add(provider: HistoryProvider, home: string, profile?: number) {
      if (requestedProvider && driverKinds().includes(requestedProvider as DriverKind) && requestedProvider !== provider) return
      candidates.push({ provider, home, profile })
    }
    for (const provider of historyProviders) {
      add(provider, defaultHistoryHome(provider))
    }
    for (const { kind, home, profile } of savedHistoryHomes()) {
      if ((kind === 'claude' || kind === 'codex') && historyProviders.includes(kind)) add(kind, home, profile)
    }
    const homes = new Map<string, { provider: HistoryProvider, home: string, shared: boolean, profiles: Set<number> }>()
    await Promise.all(candidates.map(async ({ provider, home, profile }) => {
      const directory = await realpath(home).catch(() => home)
      const key = JSON.stringify([provider, directory])
      let source = homes.get(key)
      if (!source) {
        source = { provider, home: directory, shared: false, profiles: new Set() }
        homes.set(key, source)
      }
      if (profile === undefined) source.shared = true
      else source.profiles.add(profile)
    }))
    const refresh = params.get('refresh') === '1'
    return Promise.all([...homes.values()].map(async ({ provider, home, profiles, shared }) => ({
      provider, profiles: shared ? [] : [...profiles], ...await nativeUsage.read(provider, home, now, refresh),
    })))
  }

  async function workspaceFileRoot(params: URLSearchParams): Promise<string | null> {
    const sessionId = params.get('session')
    const session = sessionId === null ? undefined : engine.current.sessions.get(Number(sessionId))
    const workspaceId = sessionId === null ? Number(params.get('workspace')) : session?.workspaceId
    const workspace = workspaceId === undefined ? undefined : engine.current.workspaces.get(workspaceId)
    if (!workspace?.trusted || workspace.scratch) return null
    return session ? sessionWorkspacePath(engine.current, session.id) : workspace.path
  }

  async function reviewRepositoryPath(root: string, session: SessionState | undefined, repository: string): Promise<string | null> {
    const combined = session?.combinedWorktree
    if (!combined) return repository ? resolveProjectRepository(root, repository) : root
    const checkout = combined.checkouts.find(entry => entry.key === repository)
    return checkout ? openCombinedRepository(combined, checkout) : repository ? null : root
  }

  const repositoryActions = new Set<string>()
  type RepositoryAction = 'init' | 'commit' | 'pull-request' | 'pull-request-checks' | RepositorySyncAction
  type RepositoryScope = { sessionId: number } | { workspaceId: number }

  async function initializeRepository(scope: RepositoryScope, respond: (body: object, status?: number) => Response): Promise<Response> {
    function writableProject() {
      if ('workspaceId' in scope) return engine.current.workspaces.get(scope.workspaceId)
      const session = engine.current.sessions.get(scope.sessionId)
      if (!session || session.isolate || session.worktreePath || session.importedCheckoutPath || session.navigation?.archivedAt) return undefined
      return engine.current.workspaces.get(session.workspaceId)
    }

    const workspace = writableProject()
    if (!workspace?.trusted || workspace.scratch) return respond({ error: 'Open a trusted project folder to initialize Git.' }, 404)
    const root = await projectDirectory(workspace.path).catch(() => null)
    // macOS scratch paths can retain the system /var alias after promotion.
    if (!root || (root !== workspace.path && !(process.platform === 'darwin'
      && workspace.path.startsWith('/var/') && root === '/private' + workspace.path)))
      return respond({ error: 'The registered project folder is unavailable.' }, 404)
    if (repositoryActions.has(root)) return respond({ error: 'A Git action is already running in this project.' }, 409)

    repositoryActions.add(root)
    try {
      const metadata = await lstat(join(root, '.git')).catch((error) => {
        if (error.code !== 'ENOENT') throw error
        return null
      })
      if (metadata) {
        if (!metadata.isSymbolicLink() && await isWorkspaceGitRoot(root)) {
          invalidateRenders()
          return respond({ created: false })
        }
        return respond({ error: 'The project already contains Git metadata that Buddy cannot use.' }, 409)
      }

      const state = engine.current
      const project = writableProject()
      if (project?.id !== workspace.id || project.path !== workspace.path || !project.trusted || project.scratch)
        return respond({ error: 'The trusted project folder is no longer available.' }, 409)
      if ([...state.sessions.values()].some(thread => sharesCheckout(state, { workspaceId: workspace.id, worktreePath: '' }, thread)
        && (isTurnActive(thread.state) || thread.gitBranchAttempt)))
        return respond({ error: 'Wait for the active turn or Git action to finish.' }, 409)

      const git = Bun.spawn(['git', 'init', '--quiet'], {
        cwd: root,
        env: workspaceGitEnvironment(),
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'ignore',
        signal: AbortSignal.timeout(10000),
      })
      if (await git.exited !== 0) return respond({ error: 'Git could not initialize this project folder.' }, 500)
      invalidateRenders()
      return respond({ created: true }, 201)
    }
    catch {
      return respond({ error: 'Could not initialize Git. Check that Git is installed and the project folder is writable.' }, 500)
    }
    finally {
      repositoryActions.delete(root)
    }
  }

  function repositoryTextProfile(session: SessionState, profileId: number, root: string) {
    const driver = resolveDriver(session.driverKind)
    if (!driver?.generateCommitMessage && !driver?.generatePullRequestText) return null
    const launch = session.providerInstanceId === undefined ? {}
      : savedProviders.find(session.providerInstanceId, profileId, session.driverKind, root)
    if (!launch) return null
    const key = createHash('sha256').update(JSON.stringify([session.driverKind, session.providerInstanceId, session.model, launch])).digest('hex')
    return { key, launch, driver }
  }

  function commitGenerator(session: SessionState, profileId: number, root: string) {
    const profile = repositoryTextProfile(session, profileId, root)
    return profile?.driver.generateCommitMessage && { ...profile, run: profile.driver.generateCommitMessage }
  }

  function pullRequestGenerator(session: SessionState, profileId: number, root: string) {
    const profile = repositoryTextProfile(session, profileId, root)
    return profile?.driver.generatePullRequestText && { ...profile, run: profile.driver.generatePullRequestText }
  }

  /** Agents that can read a checkout without changing it: this host's own sign-in, then the profile's accounts. */
  function reviewGuideAgents(profileId: number, path?: string) {
    return (['claude', 'codex'] as const).flatMap((kind) => {
      const run = resolveDriver(kind)?.generateReviewGuide
      if (!run) return []
      const label = providerNames[kind]
      return [{ value: kind, label, kind, run, launch: {} },
        ...savedProviders.list(profileId, path).filter(account => account.kind === kind && account.enabled)
          .map(account => ({ value: kind + ':' + account.id, label: label + ' (' + account.name + ')', kind, run, launch: account.launch }))]
    })
  }

  async function startReviewGuide(query: URLSearchParams, request: Request, signal: AbortSignal): Promise<{ status: number, error?: string, location?: string }> {
    const profile = Number(query.get('profile'))
    const address = (query.get('selectedUrl') ?? '').slice(0, 512)
    const values = new URLSearchParams(await readRepositoryBody(request, 16_384) ?? '')
    const instructions = values.get('instructions') ?? ''
    if (!engine.current.profiles.has(profile) || instructions.length > 4000) return { status: 400, error: 'Check the guide request and try again.' }
    try {
      const target = await reviewGuideTarget(engine.current, profile, address, signal)
      if (!target) return { status: 409, error: 'Choose a pull request in a trusted project in this profile.' }
      const agent = reviewGuideAgents(profile, target.source.path).find(item => item.value === values.get('agent'))
      if (!agent) return { status: 409, error: 'Choose an agent that is turned on in this profile.' }
      const pull = await target.read(signal)
      if (pull.head !== values.get('head')) return { status: 409, error: 'The pull request changed. Refresh to see its latest commit, then write the guide.' }
      const trusted = () => {
        if (!reviewGuideStillTrusted(engine.current, target)) throw new ReviewGuideError('This project is no longer trusted.')
      }
      operationStores.reviewGuides.start(reviewGuideKey(profile, address), pull.head, agent.label, async (signal) => {
        trusted()
        const config = await providerLaunchConfig(chatGptCredentials, agent.launch)
        const stops = await writeReviewGuide(target.source, { ...pull, instructions }, signal, (input) => {
          trusted()
          return agent.run({ ...config, workspacePath: input.cwd }, input)
        })
        trusted()
        return stops
      })
      const location = new URLSearchParams(query)
      location.set('tab', 'guide')
      return { status: 303, location: '/pull-requests?' + location }
    }
    catch (error) {
      return { status: 503, error: error instanceof RepositoryPullRequestError ? error.message : 'Could not start the guide. Try again.' }
    }
  }

  async function resolveRepositoryBranch(session: SessionState, attempt: GitBranchAttempt, live: boolean): Promise<boolean> {
    const trusted = () => engine.current.workspaces.get(session.workspaceId)?.trusted === true
    if (!trusted()) throw new RepositoryCommitError('Trust this workspace to recover the Git branch action.')
    const workspace = engine.current.workspaces.get(session.workspaceId)!
    const root = session.worktreePath ? null : await sessionWorkspacePath(engine.current, session.id)
    const localPath = root
      ? await reviewRepositoryPath(root, session, attempt.repositoryKey).then(path => path && realpath(path)).catch(() => null) : null
    const verify = (branch: string) => session.worktreePath ? runtime.verifyBranchAttempt(session, attempt, branch)
      : Promise.resolve(localPath === attempt.path)
    const switched = (localPath === attempt.path || (session.worktreePath
      && (await verify(attempt.from) || await verify(attempt.to))))
      ? await reconcileRepositoryBranch(attempt, verify, trusted) : false
    const result = await engine.dispatchInternal({
      id: 'git_branch_resolved_' + attempt.id, at: Date.now(),
      command: { type: 'thread.git-branch.resolve', sessionId: session.id, id: attempt.id, switched },
    })
    if (live && !result.replayed) {
      broadcast(result.events)
      for (const thread of engine.current.sessions.values()) {
        if (!sharesCheckout(engine.current, session, thread)) continue
        advanceFollowUps(thread.id)
        scheduleIdleCompaction(thread.id)
      }
    }
    return switched
  }

  async function respondRepositoryAction(request: Request, url: URL, target: RepositoryScope, action: RepositoryAction, extendTimeout: (seconds?: number) => void): Promise<Response> {
    const headers = { 'cache-control': 'private, no-store' }
    const respond = (body: object, status = 200) => Response.json(body, { headers, status })
    const site = request.headers.get('sec-fetch-site')
    if (site === 'cross-site' || site === 'same-site' || !canUseHostPrivileges(request, url))
      return new Response(null, { status: 403, headers })
    if (action === 'init') {
      if (request.method !== 'POST') return new Response(null, { status: 405, headers })
      extendTimeout(15)
      return initializeRepository(target, respond)
    }
    if (!('sessionId' in target)) return new Response(null, { status: 405, headers })
    const { sessionId } = target
    const readingChecks = action === 'pull-request-checks'
    if (request.method !== 'GET' && (readingChecks || request.method !== 'POST'))
      return new Response(null, { status: 405, headers })
    const key = url.searchParams.get('repository') ?? ''
    const scope = action === 'commit' ? url.searchParams.get('scope') ?? 'staged' : 'staged'
    if (scope !== 'staged' && scope !== 'working') return respond({ error: 'Choose a valid commit scope.' }, 400)
    const publicationMode = action === 'commit' && url.searchParams.get('publish')
    const stacking = publicationMode === 'pr'
    const publishing = stacking || publicationMode === '1'
    const retryPublication = url.searchParams.get('publication')
    if (retryPublication !== null && ((action !== 'push' && action !== 'pull-request') || !/^[0-9a-f-]{36}$/u.test(retryPublication)))
      return respond({ error: 'Reopen the publication to retry.' }, 400)
    if (publishing && scope !== 'working') return respond({ error: 'Choose working-tree changes to commit and push.' }, 400)
    const submitted = request.method === 'POST'
    const pullInput = submitted && action === 'pull-request' ? await readPullRequestSubmission(request) : null
    const input = submitted && action !== 'pull-request' ? await readRepositorySubmission(request, action === 'commit') : null
    if (submitted && (!input && !pullInput || action === 'commit' && !input?.message && !input?.generate))
      return respond({ error: action === 'commit' ? 'Enter a commit message and reopen the review if needed.' : 'Reopen the Git action to confirm it.' }, 400)
    if (submitted && publishing !== Boolean(input?.publication))
      return respond({ error: 'Review the publishing destination before committing.' }, 400)
    const stackedInput = input?.pullRequest ? parsePullRequestSubmission(input.pullRequest) : null
    if (submitted && (stacking !== Boolean(stackedInput) || (input?.pullRequest && !stackedInput) || (stacking && input?.newBranch)))
      return respond({ error: 'Review the current branch and pull request destination before committing.' }, 400)
    if (input?.newBranch && scope !== 'working') return respond({ error: 'Choose working-tree changes to commit on a new branch.' }, 400)

    const session = engine.current.sessions.get(sessionId)
    const workspace = session && engine.current.workspaces.get(session.workspaceId)
    if (!session || !workspace?.trusted || workspace.scratch || (!readingChecks && session.navigation?.archivedAt)
      || (session.isolate && !session.worktreePath))
      return respond({ error: 'This thread needs an available, trusted checkout.' }, 404)
    const pending = [...engine.current.sessions.values()].find(thread => thread.gitBranchAttempt && sharesCheckout(engine.current, session, thread))
    const attempt = pending?.gitBranchAttempt
    if (pending && attempt) {
      if (repositoryActions.has(attempt.path)) return respond({ error: 'A Git branch action is already running in this checkout.' }, 409)
      repositoryActions.add(attempt.path)
      extendTimeout()
      try { await resolveRepositoryBranch(pending, attempt, true) }
      catch { return respond({ error: 'Could not recover the previous Git branch action. Check the checkout and try again.' }, 503) }
      finally { repositoryActions.delete(attempt.path) }
      if (submitted) return respond({ error: 'The previous Git branch action was recovered. Refresh the review before continuing.' }, 409)
    }
    const worktree = session.worktreePath
    const root = await sessionWorkspacePath(engine.current, sessionId)
    if (!root) return respond({ error: 'The thread’s checkout is unavailable.' }, 404)
    if (worktree && !await runtime.checkProjectWorktree({ workspaceId: workspace.id, sessionId, checkout: root }))
      return respond({ error: 'The thread’s worktree is unavailable.' }, 404)
    const repository = await reviewRepositoryPath(root, session, key).then(path => path && realpath(path)).catch(() => null)
    if (!repository || !await isWorkspaceGitRoot(repository))
      return respond({ error: 'This repository is unavailable in the thread’s checkout.' }, 404)
    if (!readingChecks && repositoryActions.has(repository)) return respond({ error: 'A Git action is already running in this repository.' }, 409)
    if (submitted) repositoryActions.add(repository)
    if (submitted || action === 'pull-request' || readingChecks || scope === 'working') extendTimeout(publishing ? 240 : 150)

    const authorize = () => {
      const current = engine.current.sessions.get(sessionId)
      return !closing && current?.worktreePath === worktree && current.workspaceId === workspace.id
        && current.importedCheckoutPath === session.importedCheckoutPath
        && !current.navigation?.archivedAt && engine.current.workspaces.get(workspace.id)?.trusted === true
        && ![...engine.current.sessions.values()].some(thread => isTurnActive(thread.state) && sharesCheckout(engine.current, current, thread))
    }

    const canPublish = () => authorize() && !request.signal.aborted
    const linkPullRequest = async (pull: { repository: string, number: number, title?: string }, id: string = crypto.randomUUID()) =>
      authorize() && await engine.dispatchInternal({
        id: 'pull_request_link_' + id, at: Date.now(),
        command: { type: 'thread.pull-request.link', sessionId,
          pullRequest: { repository: pull.repository, number: pull.number, title: pull.title, repositoryKey: key } },
      }).then((result) => {
        if (!result.replayed) broadcast(result.events)
        return true
      }, () => false)

    const reviewStackedPullRequest = async (receipt: PublicationReceipt) => {
      const prepared = await prepareRepositoryPullRequest(repository, receipt.pullRequest?.baseRef)
      if (prepared.targetKey !== receipt.pullRequest?.targetKey || prepared.push.head !== receipt.commit
        || prepared.push.branch !== receipt.branch || prepared.push.ref !== receipt.ref)
        throw new RepositoryPullRequestError('The branch, base, remote, or GitHub account changed. Open a new pull request review to continue.')
      if (prepared.preview.problem) throw new RepositoryPullRequestError(prepared.preview.problem)
      return prepared
    }

    const resumeStackedPullRequest = async (receipt: PublicationReceipt) => {
      let intent = receipt.pullRequest!
      if (intent.result?.linked) return intent.result
      let prepared = await reviewStackedPullRequest(receipt)
      if (!receipt.outcome) {
        const outcome = await publications.push(receipt, canPublish)
        receipt = { ...receipt, outcome }
        prepared = await reviewStackedPullRequest(receipt)
      }
      if (!prepared.preview.existing && intent.generate && !intent.title) {
        const currentGenerator = () => {
          const current = engine.current.sessions.get(sessionId)
          return current && pullRequestGenerator(current, workspace.profileId, root)
        }
        const generator = currentGenerator()
        if (!generator || generator.key !== intent.generate || !canPublish())
          throw new RepositoryPullRequestError('The thread’s provider changed. Enter a pull request title to continue.')
        const signal = AbortSignal.any([request.signal, AbortSignal.timeout(60_000)])
        let output: unknown
        try {
          const patch = await readPullRequestPatch(repository, prepared.baseCommit!, receipt.commit!)
          const config = await providerLaunchConfig(chatGptCredentials, generator.launch)
          signal.throwIfAborted()
          output = await generator.run({ ...config, workspacePath: root, model: session.model || undefined }, {
            patch, base: prepared.preview.baseRef, head: prepared.preview.headRef, signal,
          })
          signal.throwIfAborted()
        }
        catch {
          throw new RepositoryPullRequestError('Could not generate pull request text. Check the selected provider or enter a title to continue.')
        }
        if (!canPublish() || currentGenerator()?.key !== intent.generate)
          throw new RepositoryPullRequestError('The checkout or provider changed during generation. Review the pull request again.')
        const generated = generatedPullRequestText(output)
        intent = { ...intent, title: generated.title, body: intent.body || generated.body, generate: undefined }
        publications.save({ ...receipt, pullRequest: intent })
        prepared = await reviewStackedPullRequest(receipt)
      }
      const result = await openRepositoryPullRequest(repository, prepared, intent, canPublish, true)
      if (result.headChanged) throw new RepositoryPullRequestError('GitHub reports a different pull request head. Refresh the review and try again.')
      const linked = await linkPullRequest(result.pullRequest, receipt.id)
      const linkedResult = { ...result, linked }
      publications.save({ ...receipt, pullRequest: { ...intent, result: linkedResult } })
      return linkedResult
    }

    function publicationResult(receipt: PublicationReceipt, error?: string) {
      const { id, outcome, pullRequest } = receipt
      const result = pullRequest?.result
      return { id, pushed: Boolean(outcome), retryable: !pullRequest && !outcome,
        retryPullRequest: Boolean(pullRequest && !result?.linked), ...(result && { pullRequest: result }),
        message: [outcome, error].filter(Boolean).join(' ')
          || (pullRequest ? 'The commit is ready. Continue the pull request to finish publishing.'
            : 'The local commit is ready. Retry Push to continue.') }
    }

    try {
      if (retryPublication) {
        const saved = publications.read(retryPublication)
        if (!saved || saved.sessionId !== sessionId || saved.path !== repository) return respond({ error: 'This publication is unavailable.' }, 404)
        const receipt = await publications.recover(saved)
        if (action === 'pull-request') {
          if (!receipt.pullRequest || !receipt.commit) return respond({ error: 'This pull request publication is unavailable.' }, 404)
          const { preview } = await reviewStackedPullRequest(receipt)
          if (!pullInput) {
            const { title, body, draft, generate } = receipt.pullRequest
            return respond({ ...preview, title, body, draft, canGenerate: Boolean(generate) })
          }
          if (preview.revision !== pullInput.revision || preview.baseRef !== pullInput.baseRef)
            return respond({ error: 'The branch, remote, or pull request changed. Refresh the review before continuing.' }, 409)
          const intent = { ...receipt.pullRequest, title: pullInput.title || receipt.pullRequest.title, body: pullInput.body, draft: pullInput.draft,
            generate: pullInput.title ? undefined : receipt.pullRequest.generate }
          if (canPublish() && !intent.result?.linked) publications.save({ ...receipt, pullRequest: intent })
          return respond(await resumeStackedPullRequest({ ...receipt, pullRequest: intent }))
        }
        if (receipt.pullRequest) return respond({ error: 'Continue the pull request to finish publishing this commit.' }, 409)
        const preview = await publications.pushReview(receipt)
        if (!submitted) return respond(preview)
        if (receipt.outcome) return respond({ message: receipt.outcome })
        if (preview.problem || preview.revision !== input?.revision)
          return respond({ error: preview.problem || 'The branch or remote changed. Review the Git action again.' }, 409)
        return respond({ message: await publications.push(receipt, () => authorize() && !request.signal.aborted) })
      }
      const publicationRequest = input?.publication
      const requestKey = publicationRequest ? publicationKey([sessionId, repository, input]) : ''
      const existingPublication = publicationRequest && publications.read(publicationRequest.id)
      if (existingPublication) {
        if (existingPublication.requestKey !== requestKey) return respond({ error: 'Reopen the review to start a new publication.' }, 409)
        const receipt = await publications.recover(existingPublication)
        if (!receipt.commit) return respond({ error: 'Git could not confirm the earlier commit. Review the checkout before starting another publication.' }, 409)
        return respond({ commit: receipt.commit, branch: receipt.branch, publication: publicationResult(receipt) }, 201)
      }
      if (readingChecks) {
        const link = (thread: SessionState) => thread.linkedPullRequests?.findLast(pull => pull.repositoryKey === key)
          ?? (thread.pullRequest?.repositoryKey === key ? thread.pullRequest : undefined)
        const pull = link(session)
        if (!pull) return respond({ error: 'There is no pull request linked to this repository.' }, 404)
        const checks = await readRepositoryPullRequestChecks(repository, pull, request.signal)
        const current = engine.current.sessions.get(sessionId)
        if (closing || current?.worktreePath !== worktree || current.workspaceId !== workspace.id || link(current) !== pull
          || !engine.current.workspaces.get(workspace.id)?.trusted)
          return respond({ error: 'The linked checkout changed. Open its checks again.' }, 409)
        return respond({ ...checks, watching: operationStores.pullRequestWatches.has(sessionId, pull) })
      }
      if (action === 'pull-request') {
        const base = pullInput?.baseRef ?? url.searchParams.get('base') ?? undefined
        if (base !== undefined && Buffer.byteLength(base) > 1024) return respond({ error: 'The base branch name is too long.' }, 400)
        const prepared = await prepareRepositoryPullRequest(repository, base)
        const { preview } = prepared
        if (!pullInput) return respond(preview)
        if (preview.revision !== pullInput.revision)
          return respond({ error: 'The branch, remote, or pull request changed. Refresh the review before continuing.' }, 409)
        if (preview.problem) return respond({ error: preview.problem }, 409)
        if (!preview.existing && !pullInput.title) return respond({ error: 'Enter a pull request title.' }, 400)
        const result = await openRepositoryPullRequest(repository, prepared, pullInput, authorize)
        const linked = await linkPullRequest(result.pullRequest)
        return respond({ ...result, linked }, result.existing ? 200 : 201)
      }
      const review = action === 'commit'
        ? { kind: 'commit' as const, ...await prepareRepositoryCommit(repository, scope, !submitted) }
        : { kind: 'sync' as const, action, preview: await repositorySyncPreview(repository, action) }
      const { preview } = review
      if (!input) {
        const generator = review.kind === 'commit' ? commitGenerator(session, workspace.profileId, root) : null
        if (publishing && review.kind === 'commit') {
          const [{ current, feature }, saved] = await Promise.all([
            previewCommitPublication(repository, review.preview.canCreateBranch),
            publications.latest(sessionId, repository),
          ])
          const pending = saved ? await publications.recover(saved) : null
          const pullRequestGeneration = stacking && pullRequestGenerator(session, workspace.profileId, root)
          const pullRequest = stacking ? await prepareRepositoryPullRequest(repository, undefined, true)
            .then(result => ({ ...result.preview, generation: pullRequestGeneration ? pullRequestGeneration.key : null }), (error) => ({ problem: error instanceof RepositoryPullRequestError ? error.message : 'Could not review the GitHub destination.' })) : null
          return respond({ ...preview, ...(generator && { generation: generator.key }), publish: { current, feature }, ...(pullRequest && { pullRequest }),
            ...(pending?.commit && pending.commit === review.head && { pendingPublication: { id: pending.id, commit: pending.commit, ...(pending.pullRequest && { pullRequest: true }) } }),
          })
        }
        if (review.kind === 'sync' && review.action === 'push' && !review.preview.problem) {
          const saved = publications.latest(sessionId, repository)
          const pending = saved ? await publications.recover(saved) : null
          if (!pending?.pullRequest && pending?.commit && pending.commit === review.preview.head && pending.branch === review.preview.branch
            && pending.destinationKey === review.preview.destinationKey && pending.ref === review.preview.ref)
            return respond({ ...preview, publication: pending.id })
        }
        return respond(generator ? { ...preview, generation: generator.key } : preview)
      }
      if (preview.problem) return respond({ error: preview.problem }, 409)
      if (preview.revision !== input.revision)
        return respond({ error: action === 'commit' ? (scope === 'staged' ? 'The branch or staged files changed. Review the updated files before committing.'
          : 'The branch, working tree, or staged files changed. Refresh the review before committing.')
          : 'The branch or remote changed. Review the Git action again.' }, 409)
      if (!authorize())
        return respond({ error: 'The checkout changed or a turn is still active. Wait for it to finish and try again.' }, 409)
      if (review.kind === 'commit') {
        const { head, preview: { branch } } = review
        if (input.newBranch && (!head || !branch))
          return respond({ error: 'Create the first commit before starting a new branch.' }, 409)
        if (input.excluded.some(index => index >= review.entries.length) || new Set(input.excluded).size === review.entries.length)
          return respond({ error: 'Refresh the review and include at least one file.' }, 409)
        const confirmed = publicationRequest ? await previewCommitPublication(repository, review.preview.canCreateBranch) : null
        const destination = confirmed && (input.newBranch ? confirmed.feature : confirmed.current)
        if (publicationRequest && (!head || !branch || !destination || destination.problem || destination.revision !== publicationRequest.revision))
          return respond({ error: destination?.problem || 'The publication destination changed. Refresh the review before committing.' }, 409)
        const pullRequest = stackedInput ? await prepareRepositoryPullRequest(repository, stackedInput.baseRef, true) : null
        if (pullRequest && (pullRequest.preview.problem || pullRequest.preview.revision !== stackedInput?.revision))
          return respond({ error: pullRequest.preview.problem ?? 'The pull request destination changed. Refresh the review before committing.' }, 409)
        if (stackedInput?.generate && pullRequestGenerator(session, workspace.profileId, root)?.key !== stackedInput.generate)
          return respond({ error: 'The thread’s provider changed. Refresh the review or enter a pull request title.' }, 409)
        let message = input.message
        let branchSuggestion: string | undefined
        const signal = AbortSignal.any([request.signal, AbortSignal.timeout(60_000)])
        const generationCurrent = () => {
          const current = engine.current.sessions.get(sessionId)
          return Boolean(current && commitGenerator(current, workspace.profileId, root)?.key === input.generate)
        }
        const canCommit = () => authorize() && (!input.generate || (!signal.aborted && generationCurrent()))
        if (input.generate) {
          const generator = commitGenerator(session, workspace.profileId, root)
          if (!generator || generator.key !== input.generate)
            return respond({ error: 'The thread’s provider changed. Refresh the review before generating a message.' }, 409)
          const patch = await reviewedCommitPatch(repository, review, input.excluded)
          await verifyRepositoryCommit(repository, review, canCommit)
          let output: unknown
          try {
            const config = await providerLaunchConfig(chatGptCredentials, generator.launch)
            signal.throwIfAborted()
            output = await generator.run({ ...config, workspacePath: root, model: session.model || undefined },
              { patch, includeBranch: input.newBranch, signal })
            signal.throwIfAborted()
          }
          catch {
            throw new CommitGenerationError(signal.aborted ? 'Commit message generation timed out or was interrupted. Try again or enter a message.'
              : 'Could not generate a commit message. Check the thread’s provider connection, try again, or enter a message.')
          }
          const generated = generatedCommitMessage(output, input.newBranch)
          message = generated.message
          branchSuggestion = generated.branch
          await verifyRepositoryCommit(repository, review, canCommit)
        }
        const newBranch = input.newBranch && head && branch
          ? await planRepositoryBranch(repository, key, branch, head, message, branchSuggestion) : null
        let receipt: PublicationReceipt | undefined
        if (publicationRequest && confirmed && head && branch) {
          const target = newBranch ? await featureBranchDestination(repository, newBranch.to) : await repositorySyncPreview(repository, 'push')
          const ref = newBranch ? 'refs/heads/' + newBranch.to : confirmed.currentTarget.ref
          const reviewedKey = newBranch ? confirmed.featureTarget?.destinationKey : confirmed.currentTarget.destinationKey
          if (!target.destinationKey || target.destinationKey !== reviewedKey
            || ('revision' in target && target.revision !== confirmed.current.revision))
            return respond({ error: 'The publication destination changed. Refresh the review before committing.' }, 409)
          await verifyRepositoryCommit(repository, review, canCommit)
          receipt = {
            id: publicationRequest.id, requestKey, path: repository, sessionId, base: head, branch: newBranch?.to ?? branch,
            newBranch: Boolean(newBranch), remote: target.remote, destinationKey: target.destinationKey, ref,
            ...(pullRequest && stackedInput && { pullRequest: {
              targetKey: pullRequest.targetKey, baseRef: pullRequest.preview.baseRef, draft: stackedInput.draft, body: stackedInput.body,
              title: stackedInput.generate ? '' : stackedInput.title || [...message.split(/\r?\n/u)[0]!.trim()].slice(0, 256).join(''),
              ...(stackedInput.generate && { generate: stackedInput.generate }),
            } }),
          }
          publications.begin(receipt)
        }
        const commitReviewed = (prepared: typeof review) =>
          createRepositoryCommit(repository, message, prepared, input.excluded, canCommit, receipt && publicationMarker(receipt))
        const finishCommit = async (commit: Awaited<ReturnType<typeof createRepositoryCommit>>, switched = true) => {
          const branchWarning = switched ? '' : 'Refresh the checkout to confirm the active branch.'
          const warning = [commit.warning, branchWarning].filter(Boolean).join(' ')
          const resultBranch = newBranch?.to ?? receipt?.branch
          const result = { commit: commit.commit, ...(resultBranch && { branch: resultBranch }), ...(warning && { warning }) }
          if (!receipt) return respond(result, 201)
          if (receipt.pullRequest) {
            let error: string | undefined
            const recorded = await publications.recover(receipt)
            if (!recorded.commit)
              return respond({ ...result, publication: { id: receipt.id, message: 'Review the local commit before continuing.', pushed: false } }, 201)
            try { await resumeStackedPullRequest(recorded) }
            catch (failure) {
              error = failure instanceof RepositorySyncError || failure instanceof RepositoryPullRequestError
                ? failure.message : 'Could not finish publishing. Continue the pull request to retry.'
            }
            return respond({ ...result, publication: publicationResult(publications.read(receipt.id) ?? recorded, error) }, 201)
          }
          let message = 'Could not confirm publication. Review the local commit before pushing.'
          let pushed = false
          let retryable = false
          try {
            const recorded = await publications.recover(receipt)
            retryable = recorded.commit === commit.commit
            if (switched && retryable) {
              message = await publications.push(recorded, () => authorize() && !request.signal.aborted)
              pushed = true
            }
          }
          catch (error) {
            message = error instanceof RepositorySyncError ? error.message : 'The commit is local. Check the remote and retry Push.'
          }
          return respond({ ...result, publication: { id: receipt.id, message, pushed, retryable: retryable && !pushed } }, 201)
        }
        if (!newBranch) return await finishCommit(await commitReviewed(review))
        const started = await engine.dispatchInternal({
          id: 'git_branch_started_' + newBranch.id, at: Date.now(),
          command: { type: 'thread.git-branch.begin', sessionId, attempt: newBranch },
        })
        if (!started.replayed) broadcast(started.events)
        let commit: Awaited<ReturnType<typeof createRepositoryCommit>> | undefined
        let switched = false
        try {
          await startRepositoryBranch(newBranch, canCommit)
          const onBranch = await prepareRepositoryCommit(repository, scope)
          if (onBranch.preview.branch !== newBranch.to || onBranch.preview.problem || !sameRepositoryCommitFiles(review, onBranch))
            throw new RepositoryCommitError('The checkout or selected files changed. Refresh the review before committing.')
          commit = await commitReviewed({ kind: 'commit', ...onBranch })
        }
        finally {
          switched = await resolveRepositoryBranch(session, newBranch, true).catch(() => false)
        }
        return await finishCommit(commit, switched)
      }
      return respond(await syncRepository(repository, review.action, review.preview, authorize))
    }
    catch (error) {
      if (error instanceof CommitGenerationError) return respond({ error: error.message, generationFailed: true }, 503)
      if (error instanceof RepositorySyncError || error instanceof RepositoryPullRequestError
        || error instanceof RepositoryCommitError || error instanceof InvalidCommand)
        return respond({ error: error.message }, 409)
      if (readingChecks) return respond({ error: 'Could not read checks from GitHub. Try again.' }, 503)
      return respond({ error: action === 'commit' ? (input
        ? 'Git could not confirm the commit. Check the repository, hooks, and signing before retrying.'
        : scope === 'staged' ? 'Git could not read the staged changes.' : 'Git could not read the working-tree changes.')
        : 'Git could not complete this action. Check the remote, connection, and Git credentials, then review the branch.' }, 503)
    }
    finally { if (submitted) repositoryActions.delete(repository) }
  }

  async function renderWorkspaceReview(root: string | null, url: URL, operation: string | undefined,
    session: SessionState | undefined, trusted: boolean, local: boolean): Promise<Response> {
    const headers = { 'cache-control': 'private, no-store' }
    const errorDiff = (error: string) => ({ isRepository: false, scope: 'working-tree', files: [], patch: '', error })
    const repository = url.searchParams.get('repository')
    const mode = url.searchParams.get('comparison')
    const target = url.searchParams.get('target') || undefined
    if ((operation || mode || repository) && !trusted)
      return Response.json({ error: 'Git review is unavailable for this workspace.' }, { status: 404, headers })
    if (operation === 'turn-files') {
      const turn = session?.turns.find(entry => String(entry.id) === target && entry.status === 'complete')
      if (!root || !session || !turn) return Response.json({ error: 'This recorded turn is unavailable.' }, { status: 404, headers })
      const start = session.checkpoints.find(point => point.turnId === turn.id && point.kind === 'turn-start')
      const end = session.checkpoints.findLast(point => point.turnId === turn.id && point.kind === 'turn-end')
      const keys = checkpointReviewRepositories(start, end)
      const repositories = []
      for (let offset = 0; offset < keys.length; offset += 4) {
        repositories.push(...await Promise.all(keys.slice(offset, offset + 4).map(async (key) => {
          const label = session.combinedWorktree?.checkouts.find(checkout => checkout.key === key)?.label || key || 'Project root'
          const before = checkpointRef(start, key)
          const after = checkpointRef(end, key)
          const path = await reviewRepositoryPath(root, session, key).catch(() => null)
          const summary = path && before && after && await isWorkspaceGitRoot(path)
            ? await summarizeTurnFiles(path, { before, after }).catch(() => null) : null
          return { key, label, summary }
        })))
      }
      return Response.json({ repositories }, { headers })
    }
    if (!root) return Response.json(errorDiff('session has no workspace'), { headers })
    const combined = session?.combinedWorktree
    const projectRepositories = async () => combined
      ? combined.checkouts.filter(entry => entry.key).map(({ key, label }) => ({ key, label }))
      : await scanProjectRepositories(root)
    if (operation === 'repositories') {
      const covered = [{ key: '', label: 'Project root' }, ...await projectRepositories()]
      const repositories: ProjectRepositoryStatus[] = []
      for (let offset = 0; offset < covered.length; offset += 4) {
        const batch = await Promise.all(covered.slice(offset, offset + 4).map(async ({ key, label }) => {
          const path = await reviewRepositoryPath(root, session, key).catch(() => null)
          const isRepository = path !== null && await isWorkspaceGitRoot(path)
          // A plain project folder is not one of its own repositories.
          if (!key && !isRepository) return []
          return [{ key, label, status: isRepository ? await readRepositoryStatus(path) : null }]
        }))
        repositories.push(...batch.flat())
      }
      return Response.json({ repositories }, { headers })
    }
    const path = await reviewRepositoryPath(root, session, repository || '')
    if (!path) return Response.json({ error: 'This project repository is unavailable.' }, { status: 404, headers })

    if (operation === 'status') {
      const status = await isWorkspaceGitRoot(path) ? await readRepositoryStatus(path) : null
      const saved = local && trusted && status?.head && session
        ? await realpath(path).then(path => publications.latest(session.id, path)).catch(() => null) : null
      const pending = saved?.pullRequest && (!saved.commit || saved.commit === status?.head)
        ? await publications.recover(saved).catch(() => null) : null
      const pendingPullRequest = pending?.commit === status?.head ? pending?.id : undefined
      return Response.json({ status: pendingPullRequest ? { ...status, pendingPullRequest } : status }, { headers })
    }
    const turns = reviewTurns(session, repository || '')
    try {
      if (operation === 'options') {
        const [options, repositories, rootIsGit] = await Promise.all([
          workspaceReviewOptions(path, turns, target),
          projectRepositories(),
          repository ? isWorkspaceGitRoot(root) : null,
        ])
        return Response.json({ ...options, repositories, hasProjectRepository: rootIsGit ?? options.isRepository }, { headers })
      }

      const baseline = checkpointRef(session?.checkpoints.find(point => !point.beforeWorktree), repository || '')
      const context = operation === 'context'
      const ignoreWhitespace = url.searchParams.get('ignoreWhitespace') === '1'
      const readContext = (diff: NonNullable<Awaited<ReturnType<typeof reviewWorkspaceDiff>>>) =>
        workspaceDiffContext(path, diff, url.searchParams.get('file') ?? '', url.searchParams.get('object') ?? '')
      if (mode) {
        if (mode !== 'uncommitted' && mode !== 'branch' && mode !== 'commit' && mode !== 'turn')
          return Response.json({ error: 'Unknown Git comparison.' }, { status: 400, headers })
        if (repository && mode === 'turn' && !turns.length)
          return Response.json({ error: 'There are no recorded turns for this repository.' }, { status: 404, headers })
        const diff = await reviewWorkspaceDiff(path, mode, target, turns, context ? undefined : url.searchParams.get('knownRevision') ?? undefined, ignoreWhitespace)
        if (!diff) return new Response(null, { status: 204, headers })
        return context ? await readContext(diff) : Response.json(diff, { headers })
      }
      if (context) return await readContext(await workspaceDiff(path, baseline, ignoreWhitespace))

      // Preserve the first-checkpoint comparison for older clients.
      const revision = await workspaceDiffRevision(path, baseline, ignoreWhitespace)
      if (url.searchParams.get('knownRevision') === revision) return new Response(null, { status: 204, headers })
      return Response.json({ ...await workspaceDiff(path, baseline, ignoreWhitespace), revision }, { headers })
    }
    catch {
      if (operation) return Response.json({ error: operation === 'options' ? 'Could not load Git review options.' : 'Could not load unchanged lines.' }, { status: 503, headers })
      return Response.json(errorDiff('could not read the workspace'), { headers })
    }
  }

  function checkpointRef(point: SessionState['checkpoints'][number] | undefined, repository: string): string | undefined {
    if (point?.repositories) return point.repositories.find(entry => entry.key === repository)?.vcsRef
    return repository ? undefined : point?.vcsRef
  }

  function reviewTurns(session: SessionState | undefined, repository: string): WorkspaceReviewTurn[] {
    if (!session) return []
    const starts = new Map<number, string>()
    const ends = new Map<number, string>()
    for (const point of session.checkpoints) {
      const ref = checkpointRef(point, repository)
      if (!ref) continue
      if (point.kind === 'turn-start' && !starts.has(point.turnId)) starts.set(point.turnId, ref)
      if (point.kind === 'turn-end') ends.set(point.turnId, ref)
    }
    return session.turns.flatMap((turn, index) => {
      const before = starts.get(turn.id)
      const after = ends.get(turn.id)
      return before && after ? [{ id: turn.id, number: index + 1, before, after }] : []
    })
  }

  const searchWorkspaceFiles = createWorkspaceFileSearch()
  const sockets = new Set<HarnessSocket>()
  const attentionSockets = new Set<HarnessSocket>()
  const resumableAttentionSockets = new Map<HarnessSocket, number>()
  const terminals = new WorkspaceTerminals<HarnessSocket>(send, new TerminalHistoryStore(databasePath))
  const previewScans = new Map<string, ReturnType<typeof readPreviewServers>>()
  const previewTunnels = new PreviewTunnels<HarnessSocket>()
  const previewExecutable = options.previewBrowserExecutable ?? buddyEnv('PREVIEW_CHROMIUM')
  const previewProfiles = new PreviewBrowserProfiles(resolve(databasePath + '.harness-secrets', 'browser-profiles'))
  const previewBrowser = previewExecutable && isAbsolute(previewExecutable) ? new PreviewBrowser(previewExecutable, previewProfiles) : null

  function previewScopeAvailable(workspaceId: number, sessionId: number): boolean {
    const session = engine.current.sessions.get(sessionId)
    return Boolean(session && session.workspaceId === workspaceId && session.state !== 'stopped'
      && !session.navigation?.archivedAt && engine.current.workspaces.get(workspaceId)?.trusted)
  }

  async function threadPreviewServers(workspaceId: number, sessionId: number) {
    const scope = { workspaceId, sessionId }
    const roots = terminals.processIds(scope)
    const rootKey = roots.join(',')
    const key = `${sessionId}:${rootKey}`
    let scan = previewScans.get(key)
    if (!scan) {
      scan = readPreviewServers(roots, previewOwner(sessionId)).finally(() => previewScans.delete(key))
      previewScans.set(key, scan)
    }
    const result = await scan
    const servers = rootKey === terminals.processIds(scope).join(',') ? result.servers : []
    return { ...result, servers }
  }

  const terminalScopeExists = (scope: TerminalScope) => scope.login !== undefined || (engine.current.workspaces.has(scope.workspaceId)
    && (scope.sessionId === undefined || engine.current.sessions.get(scope.sessionId)?.workspaceId === scope.workspaceId))
  terminals.prune(terminalScopeExists)
  projectSetup.prune(terminalScopeExists)
  const assetCache = new AssetCache()
  let browserAssets: Promise<{ codecUrl: string, nativeProbeUrl: string }> | undefined

  function loadBrowserAssets() {
    // WebSocket-only hosts never compile a browser bundle. Concurrent first
    // navigations share the build and see URLs only after publication.
    return browserAssets ??= Promise.all([buildClientCodec(), buildNativeProbe()]).then(([codec, probe]) => {
      if (codec) assetCache.remember([codec])
      if (probe) assetCache.remember([probe])
      return {
        codecUrl: codec ? `${ASSET_PREFIX}/${codec.filename}` : '',
        nativeProbeUrl: probe ? `${ASSET_PREFIX}/${probe.filename}` : '',
      }
    }).catch((error) => {
      browserAssets = undefined
      throw error
    })
  }

  // Set by a host that launches a native window, so cold start can be reported
  // against the budget in PLAN.md §11 rather than estimated from outside.
  let windowSpawnedAt: number | null = null
  let nativeColdStartMs: number | undefined
  let nativeProbe: Record<string, unknown> | null = null

  /**
   * The one page an unpaired device may see.
   *
   * Deliberately hand-written rather than rendered through stx: it has to work
   * before the client bundle, the asset cache or the projection are reachable,
   * and it is the only surface an unauthenticated caller can reach at all.
   */
  function pairingReturn(value: unknown): string {
    if (typeof value !== 'string' || value.length > 96_000 || !value.startsWith('/') || value.startsWith('//')) return '/'
    const link = new URL(value, 'http://buddy.local')
    if (link.origin !== 'http://buddy.local' || (!['/new', '/new/'].includes(link.pathname) && !/^\/s\/[1-9]\d*\/?$/u.test(link.pathname))) return '/'
    const params = new URLSearchParams()
    for (const key of promptLinkKeys) {
      const item = link.searchParams.get(key)
      if (item !== null) params.set(key, item)
    }
    const hash = /^#turn-[1-9]\d*$/u.test(link.hash) ? link.hash : ''
    return link.pathname + (params.size ? '?' + params : '') + hash
  }

  const pairingHeaders = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }

  /** The address this request was made to. A tunnel ends HTTPS before it gets here. */
  function requestOrigin(url: URL): string {
    return tunnel && new URL(tunnel.url).host === url.host ? new URL(tunnel.url).origin : url.origin
  }

  /** Where someone decides whether an agent from another app may use their threads. */
  async function connectAgentPage(request: Request, url: URL, onHost: boolean): Promise<Response> {
    // The one script allowed here is the one that applies the light or dark setting.
    const nonce = crypto.randomUUID()
    const headers = {
      'cache-control': 'private, no-store', 'content-type': 'text/html; charset=utf-8', 'x-frame-options': 'DENY',
      'content-security-policy': `script-src 'nonce-${nonce}'; connect-src 'none'; base-uri 'none'; frame-ancestors 'none'`, 'referrer-policy': 'same-origin', 'x-robots-tag': 'noindex',
    }
    if (request.method !== 'GET' && request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, POST' } })
    const origin = requestOrigin(url)
    const read = readSignIn(url.searchParams, origin)
    const leave = (location: string) => new Response(null, { status: 303, headers: { location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } })
    if ('redirect' in read) return leave(read.redirect)
    const levels = outsideAgentLevels(permissionCeiling)
    const page = async (status: number, view: { problem?: string, error?: string }) => {
      const html = await renderHarnessTemplate(join(appRoot, 'resources/views/buddy-connect-agent.stx'), {
        problem: '', error: '', ...view, onHost, levels, profiles: onHost ? [...engine.current.profiles.values()].map(({ id, name }) => ({ id, name })) : [],
      }).catch(() => null)
      if (html === null) return new Response('Could not load this page.', { status: 503, headers })
      const name = 'signIn' in read ? read.signIn.name : ''
      // Put in after the template has run, so an app's name is never read as template code.
      return new Response(new HTMLRewriter()
        .on('title', { element(element) { element.setInnerContent('Connect an agent') } })
        .on('script[data-stx-color-mode-boot]', { element(element) { element.setAttribute('nonce', nonce) } })
        .on('[data-agent-name]', { element(element) { element.setInnerContent(name) } })
        .transform(html), { status, headers })
    }
    if ('problem' in read) return page(400, { problem: read.problem })
    if (request.method === 'GET') return page(200, {})

    const form = new URLSearchParams(await readRepositoryBody(request, 4096) ?? '')
    if (form.get('decision') === 'deny') return leave(declineSignIn(read.signIn, origin))
    if (form.get('decision') !== 'approve') return page(400, { error: 'Choose whether to allow this agent.' })
    const agents = operationStores.outsideAgents
    if (!onHost) {
      const approval = agents.redeemApproval((form.get('code') ?? '').slice(0, 40))
      return approval
        ? leave(agents.approve(read.signIn, approval, origin))
        : page(403, { error: 'That code is wrong, was already used, or has expired. A few wrong tries end it. Create another on the host if you need to.' })
    }
    // One click is enough here, so it has to come from this page.
    if (request.headers.get('origin') !== url.origin) return page(403, { error: 'Approve the agent from this page.' })
    const [profileId, access] = [Number(form.get('profile')), form.get('access')]
    if (!engine.current.profiles.has(profileId)) return page(400, { error: 'Choose a profile.' })
    if (!isOutsideAgentAccess(access) || !levels.some(level => level.value === access)) return page(400, { error: 'Choose what the agent may do.' })
    return leave(agents.approve(read.signIn, { profileId, access, webhooks: form.get('webhooks') === 'on' }, origin))
  }

  function foundThread(params: URLSearchParams): { thread: string, turn: string | null } | null {
    const [thread, turn] = [params.get('thread'), params.get('turn')].map(id => id && /^[1-9]\d{0,14}$/u.test(id) ? id : null)
    return thread ? { thread, turn: turn ?? null } : null
  }

  function environmentEntryPage(destination: string, keepFragment = false): Response {
    return new Response(`<!doctype html><meta charset="utf-8"><title>Open Buddy</title><a href="${destination}">Open Buddy</a>
<script>location.replace('${destination}'${keepFragment ? ' + location.hash' : ''})</script>`, { headers: pairingHeaders })
  }

  function environmentOpenError(message: string, status: number, failure?: EnvironmentRouteFailure): Response {
    return new Response(`<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Could not open environment</title>
<style>
  :root { color-scheme: light dark; font: 16px system-ui, sans-serif }
  body { margin: 0; padding: 24px; min-height: calc(100dvh - 48px); display: grid; place-items: center }
  main { width: min(100%, 340px) }
  h1 { font-size: 1.15rem }
  button, a { font: inherit; padding: 0.65rem 1rem; min-height: 44px; border: 0; border-radius: 10px; background: #3b6ef5; color: white }
  a { box-sizing: border-box; display: inline-grid; place-items: center; text-decoration: none }
  a:not([hidden]) + button { background: transparent; color: inherit; border: 1px solid color-mix(in srgb, currentColor 25%, transparent) }
  [hidden] { display: none }
  .actions { display: flex; gap: 8px; flex-wrap: wrap }
</style>
<main><h1>Could not open environment</h1><p>${escapeTranscriptText(message)}</p>
<p id="environment-return-address" hidden></p>
<div class="actions">
  <a id="environment-return" hidden>Try other routes</a>
  <button type="button" id="environment-back" hidden>Go back</button>
</div></main>
<script>
  if (history.length > 1) {
    const back = document.getElementById('environment-back')
    back.hidden = false
    back.addEventListener('click', () => history.back())
  }
  const failure = ${JSON.stringify(failure ?? '')}
  if (failure && location.hash) {
    const fields = new URLSearchParams(location.hash.slice(1))
    const state = fields.get('routeAttempt')
    const returnOrigin = fields.get('returnOrigin')
    history.replaceState(null, '', location.pathname + location.search)
    let origin
    try { origin = new URL(returnOrigin) }
    catch { origin = null }
    if (origin && ['http:', 'https:'].includes(origin.protocol) && origin.origin === returnOrigin
      && /^[0-9a-f-]{36}$/.test(state)) {
      const destination = new URL('${environmentReturnPath}', origin)
      destination.hash = new URLSearchParams({ routeAttempt: state, routeFailure: failure }).toString()
      const link = document.getElementById('environment-return')
      link.href = destination.href
      link.hidden = false
      const address = document.getElementById('environment-return-address')
      address.textContent = 'Continue in ' + origin.origin + ' to check the remaining saved routes.'
      address.hidden = false
    }
  }
</script></html>`, { status, headers: pairingHeaders })
  }

  function pairingPage(error: string | null, destination = '/', renewing = false): string {
    const action = renewing ? 'Renew this device' : 'Pair this device'
    const message = error
      ? `<p class="err">${error.replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c] ?? c))}</p>`
      : '<p class="hint">Enter the code shown in Buddy Settings or in the host terminal.</p>'
    return `<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pair with Buddy</title>
<style>
  :root { color-scheme: light dark; font-family: ui-sans-serif, -apple-system, system-ui, sans-serif }
  body { box-sizing: border-box; margin: 0; min-height: 100dvh; display: grid; place-items: center; padding: 24px }
  main { width: 100%; max-width: 320px }
  form { display: grid; gap: 12px }
  details { margin-top: 8px; font-size: 13px }
  summary { box-sizing: border-box; min-height: 44px; width: fit-content; padding-block: 13px; cursor: pointer }
  [data-pair-link-form] { margin-top: 12px; gap: 8px }
  [data-pair-link-input] { font-size: 16px; letter-spacing: normal; text-align: start; text-transform: none }
  h1 { font-size: 17px; margin: 0 0 4px; font-weight: 600 }
  .hint, .err { font-size: 13px; margin: 0; opacity: .7; overflow-wrap: anywhere }
  .err { color: #d1453b; opacity: 1 }
  input { min-width: 0; font: inherit; font-size: 17px; letter-spacing: .12em; text-align: center; text-transform: uppercase;
    padding: 12px; border-radius: 10px; border: 1px solid color-mix(in srgb, currentColor 22%, transparent);
    background: transparent; color: inherit }
  button { min-height: 44px; font: inherit; font-weight: 560; padding: 12px; border: 0; border-radius: 10px;
    background: #3b6ef5; color: #fff }
</style>
<main>
<form data-pair-confirm method="post" action="/pair">
  <h1>Pair with Buddy</h1>
  ${message}
  <p class="hint" hidden data-pair-link-confirmation data-renewal="${renewing}"></p>
  <p class="hint" hidden data-pair-return-confirmation></p>
  <input name="code" aria-label="Pairing code" autocomplete="one-time-code" autocapitalize="characters" autocorrect="off"
        spellcheck="false" placeholder="XXXX-XXXX" required>
  <input type="hidden" name="environment" value="">
  <input type="hidden" name="returnOrigin" value="">
  <input type="hidden" name="returnState" value="">
  <input type="hidden" name="name" value="">
  <input type="hidden" name="renewal" value="${renewing ? '1' : ''}">
  <input type="hidden" name="next" value="${escapeTranscriptText(destination)}">
  <button type="submit">${action}</button>
</form>
<details data-pair-link-entry hidden>
  <summary>Use a pairing link</summary>
  <form data-pair-link-form>
    <label for="pairing-link">Pairing link from the host</label>
    <input id="pairing-link" data-pair-link-input type="url" inputmode="url" autocomplete="off" autocapitalize="none"
          autocorrect="off" spellcheck="false" maxlength="4096" required>
    <button type="submit">Review link</button>
    <p role="alert" class="err" data-pair-link-error hidden></p>
  </form>
</details>
</main>
<script>
  // Named after the device rather than "a device", without asking: the phone
  // already knows what it is, and one fewer field is one fewer reason to give up.
  document.querySelector('input[name=name]').value =
    (navigator.userAgentData?.platform || navigator.platform || 'a device') + ' browser'
  const next = document.querySelector('input[name=next]')
  if (next.value.startsWith('/s/') && /^#turn-[1-9][0-9]*$/.test(location.hash))
    next.value = next.value.split('#')[0] + location.hash

  const linkEntry = document.querySelector('[data-pair-link-entry]')
  const linkForm = document.querySelector('[data-pair-link-form]')
  const linkInput = document.querySelector('[data-pair-link-input]')
  const linkError = document.querySelector('[data-pair-link-error]')

  function readPairingFields(fragment) {
    const supplied = new URLSearchParams(fragment.slice(1))
    const code = supplied.get('code')
    const environment = supplied.get('environment')
    if (!/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code) || !/^[a-f0-9-]{36}$/.test(environment)) return null
    return { code, environment, returnOrigin: supplied.get('returnOrigin'), returnState: supplied.get('returnState') }
  }

  function showPairingConfirmation(fields) {
    document.querySelector('input[name=code]').value = fields.code
    document.querySelector('input[name=environment]').value = fields.environment
    const confirmation = document.querySelector('[data-pair-link-confirmation]')
    const message = confirmation.dataset.renewal === 'true' ? 'Renew this device’s access to ' : 'Pair this device with '
    confirmation.textContent = message + location.host + '?'
    confirmation.hidden = false
    const returning = document.querySelector('[data-pair-return-confirmation]')
    let back
    try { back = new URL(fields.returnOrigin) }
    catch { back = null }
    const willReturn = back && ['http:', 'https:'].includes(back.protocol) && back.origin === fields.returnOrigin
      && /^[0-9a-f-]{36}$/.test(fields.returnState)
    document.querySelector('input[name=returnOrigin]').value = willReturn ? back.origin : ''
    document.querySelector('input[name=returnState]').value = willReturn ? fields.returnState : ''
    returning.textContent = willReturn ? 'After confirmation, return to ' + back.host + ' to save this environment.' : ''
    returning.hidden = !willReturn
    document.querySelector('p.hint:not([data-pair-link-confirmation])')?.setAttribute('hidden', '')
    document.querySelector('[data-pair-confirm] button').focus()
  }

  function reviewPastedLink(event) {
    event.preventDefault()
    let address
    try { address = new URL(linkInput.value.trim()) }
    catch { address = null }
    const fields = address?.pathname === '/pair' && !address.search && !address.username && !address.password
      ? readPairingFields(address.hash)
      : null
    if (!fields || address.origin !== location.origin) {
      linkError.textContent = fields ? 'This link points to a different host. Open it on that host first.' : 'Enter a complete Buddy pairing link.'
      linkError.hidden = false
      return
    }
    linkInput.value = ''
    linkError.hidden = true
    linkEntry.open = false
    showPairingConfirmation(fields)
  }

  linkForm.addEventListener('submit', reviewPastedLink)
  linkEntry.hidden = false
  function reviewLinkFragment() {
    if (location.pathname !== '/pair' || !location.hash) return
    const fields = readPairingFields(location.hash)
    history.replaceState(null, '', location.pathname + location.search)
    if (fields) showPairingConfirmation(fields)
  }
  globalThis.addEventListener('hashchange', reviewLinkFragment)
  reviewLinkFragment()
</script>`
  }

  async function pairingResponse(request: Request, url: URL): Promise<Response> {
    if (!access) return new Response('not found', { status: 404 })

    const deviceId = access.authenticate(request).deviceId
    const isPaired = Boolean(deviceId && deviceId !== 'local')
    if (request.method !== 'POST') {
      return new Response(pairingPage(null, '/', isPaired), { headers: pairingHeaders })
    }

    // Anyone who can reach the host can post here, so read only what a code needs.
    const body = await readRepositoryBody(request, 16 * 1024)
    const form = body === null ? null : await new Response(body, {
      headers: { 'content-type': request.headers.get('content-type') ?? '' },
    }).formData().catch(() => null)
    if (!form) return new Response(pairingPage('that form did not arrive intact'), { status: 400, headers: pairingHeaders })

    const destination = pairingReturn(form.get('next'))
    const renewing = isPaired || form.get('renewal') === '1'
    const suppliedEnvironment = form.get('environment')
    const returnOrigin = form.get('returnOrigin')
    const returnState = form.get('returnState')
    let returnTo: URL | undefined
    if (returnOrigin || returnState) {
      const origin = directOrigin(returnOrigin)
      if (!origin || !isEnvironmentId(returnState) || !isEnvironmentId(suppliedEnvironment))
        return new Response(pairingPage('The environment return information is invalid.', destination, renewing), { status: 400, headers: pairingHeaders })
      returnTo = new URL(environmentReturnPath, origin)
    }
    if (suppliedEnvironment) {
      const descriptor = await getEnvironment().catch(() => null)
      if (!descriptor) {
        return new Response(pairingPage('Environment identity unavailable. Try again from the original link.', destination, renewing), { status: 503, headers: pairingHeaders })
      }
      if (suppliedEnvironment !== descriptor.environmentId) {
        return new Response(pairingPage('This link was created for a different Buddy environment.', destination, renewing), { status: 400, headers: pairingHeaders })
      }
      if (returnTo && isEnvironmentId(returnState)) {
        returnTo.hash = new URLSearchParams({
          environmentState: returnState, environment: descriptor.environmentId, label: hostLabel(),
        }).toString()
      }
    }
    const result = await access.redeem(String(form.get('code') ?? ''), String(form.get('name') ?? ''), renewing ? request : undefined)
    if (!result.ok) {
      return new Response(pairingPage(result.reason, destination, isPaired), { status: 401, headers: pairingHeaders })
    }

    console.warn(`[access] ${renewing ? 'renewed a device' : 'paired a new device'} from ${url.host}`)
    // The recipient keeps its session cookie. The caller receives only a
    // correlated environment descriptor when its user chose to save a host.
    return new Response(null, {
      status: 303,
      headers: {
        'location': returnTo?.href ?? destination,
        'set-cookie': sessionCookie(result.token, url.protocol === 'https:'),
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      },
    })
  }

  /** Unsent bytes a replay may queue before it waits for the client to catch up. */
  const replayWindow = 1024 * 1024
  const drains = new Map<HarnessSocket, PromiseWithResolvers<void>>()

  async function roomToSend(socket: HarnessSocket): Promise<void> {
    if (!sockets.has(socket) || socket.getBufferedAmount() < replayWindow) return
    const drained = drains.get(socket) ?? Promise.withResolvers<void>()
    drains.set(socket, drained)
    await drained.promise
  }

  function drained(socket: HarnessSocket): void {
    drains.get(socket)?.resolve()
    drains.delete(socket)
  }

  function send(socket: HarnessSocket, payload: unknown): void {
    try {
      // Bun drops a message that does not fit in the send buffer. The client
      // would move its cursor past the gap and never ask for it, so end the
      // connection: it reconnects and resumes from the last event it applied.
      if (socket.sendBinary(encode(payload)) === 0) socket.close(1013, 'The connection fell behind.')
    }
    catch {
      // A send to a socket that closed between the broadcast and here is
      // normal, not an error worth surfacing.
    }
  }

  function rewindableTurnIds(sessionId: number): number[] {
    const state = engine.current
    const session = state.sessions.get(sessionId)
    if (!session || !state.workspaces.get(session.workspaceId)?.trusted
      || (session.driverKind !== 'claude' && session.driverKind !== 'codex')) return []
    return session.turns.flatMap((turn, index) => conversationRewindPoint(session, index) ? [turn.id] : [])
  }

  function attentionNotices(after: number, through: number) {
    return recoverThreadAttention(store.readEventWindow(after, through, threadAttentionEventTypes), engine.current.sessions)
  }

  function sendAttentionBatch(socket: HarnessSocket, cursor: EventLogCursor, notices: ThreadAttention[]) {
    const batch: ThreadAttentionBatch = { t: 'thread-attention-batch', cursor, notices }
    send(socket, batch)
    resumableAttentionSockets.set(socket, cursor.position)
  }

  function publishResumableAttention() {
    const cursor = store.eventLogCursor()
    const byPosition = new Map<number, ThreadAttention[]>()
    for (const [socket, position] of resumableAttentionSockets) {
      if (position === cursor.position) continue
      let notices = byPosition.get(position)
      if (!notices) {
        notices = attentionNotices(position, cursor.position)
        byPosition.set(position, notices)
      }
      sendAttentionBatch(socket, cursor, notices)
    }
  }

  /**
   * Rendered pages, keyed by URL and state revision.
   *
   * SSR of an unchanged projection re-does megabytes of allocator churn per
   * render for byte-identical output (issue #11) — a control surface polling
   * `/` should pay the render exactly once per state change. The revision
   * advances in `broadcast`. In-flight renders may finish for their original
   * requests, but neither they nor their output belong to the next revision.
   */
  let stateRev = 0
  let licenseCatalog: ReturnType<typeof readLicenseCatalog> | undefined
  // As sent: a thread's page is most of a megabyte to encode for every visit.
  const renderCache = new Map<string, Uint8Array<ArrayBuffer>>()
  const pageEncoder = new TextEncoder()
  const pendingRenders = new Map<string, Promise<Uint8Array<ArrayBuffer> | null>>()
  const RENDER_CACHE_CAP = 16

  function invalidateRenders(): void {
    stateRev++
    renderCache.clear()
    pendingRenders.clear()
  }

  function sidebarSnapshot(profileId: number, pinsOnly: boolean) {
    if (pinsOnly)
      return { t: 'pin-order', profileId, sessionIds: profilePinnedThreads(engine.current, profileId).filter(isVisiblePin).map(session => session.id) }
    const profile = engine.current.profiles.get(profileId)
    const workspaces = (profile?.workspaceIds ?? []).flatMap((id) => {
      const workspace = engine.current.workspaces.get(id)
      return workspace ? [workspace] : []
    })
    const workspaceIds = new Set(workspaces.map(workspace => workspace.id))
    const sessions = [...engine.current.sessions.values()].filter(session => workspaceIds.has(session.workspaceId))
    return { t: 'sidebar-order', profileId, sections: threadSidebarLayout(profileId, workspaces, sessions) }
  }

  /**
   * Push events to everyone subscribed to their session.
   *
   * Global events (session id 0) go to every socket: a new profile is
   * relevant to every open client, and none of them subscribe to it.
   */
  function broadcast(events: Awaited<ReturnType<Engine['dispatch']>>['events']): void {
    if (events.length > 0) {
      invalidateRenders()
      previewTunnels.endMatching(target => !previewScopeAvailable(target.workspaceId, target.sessionId), 'Preview scope closed.')
      previewBrowser?.endMatching(target => !previewScopeAvailable(target.workspaceId, target.sessionId))
    }
    const changedProfiles = new Set<number>()
    let reschedule = false
    for (const event of events) {
      milestones.handle(event)
      companionStreams.handle(event)
      if (event.payload.type === 'queue.removed' || (event.payload.type === 'turn.steer.resolved' && event.payload.outcome === 'delivered'))
        projectSetup.takeHostMessage(event.payload.id)
      if (event.payload.type === 'profile.deleted') {
        terminals.prune(terminalScopeExists)
        projectSetup.prune(terminalScopeExists)
        try { threadSearchHistory.clearProfile(event.payload.profileId) }
        catch { console.warn('Could not clear thread search history for a deleted profile.') }
        const owner = event.payload.profileId
        void (previewBrowser?.discardProfile(owner) ?? Promise.resolve()).then(() => previewProfiles.forget(owner))
          .catch(() => console.warn('Could not clear the browser profiles of a deleted profile.'))
        changedProfiles.add(event.payload.profileId)
      }
      if (event.payload.type === 'session.permission-changed')
        void runtime.stopBackgroundSubagents(event.sessionId).catch(() => {})
      if (event.payload.type === 'workspace.trust-changed' && !event.payload.trusted) {
        for (const thread of engine.current.sessions.values()) {
          if (thread.workspaceId === event.payload.workspaceId) void runtime.stopBackgroundSubagents(thread.id).catch(() => {})
        }
      }
      if (event.payload.type === 'workspace.added' && !event.payload.scratch) changedProfiles.add(event.payload.profileId)
      if (event.payload.type === 'workspace.promoted') {
        const profile = engine.current.workspaces.get(event.payload.workspaceId)?.profileId
        if (profile !== undefined) changedProfiles.add(profile)
      }
      // Close existing connections before publishing the credential change.
      if (event.payload.type === 'device.revoked' || event.payload.type === 'device.renewed') {
        const { deviceId } = event.payload
        const reason = event.payload.type === 'device.revoked' ? 'access revoked' : 'access renewed'
        previewTunnels.endMatching(target => target.deviceId === deviceId, reason)
        previewBrowser?.endMatching(target => target.deviceId === deviceId)
        for (const socket of sockets) {
          if (socket.data.deviceId !== deviceId) continue
          attentionSockets.delete(socket)
          resumableAttentionSockets.delete(socket)
          // 4001: application-defined. The client treats it as terminal rather
          // than reconnecting into a rejection loop.
          try {
            socket.close(4001, reason)
          }
          catch {
            // Already gone, which is the outcome we wanted.
          }
        }
      }

      switch (event.payload.type) {
        case 'settings.updated':
          if ('autoSettleAfterDays' in event.payload.changes) reschedule = true
          if (event.payload.workspaceId === undefined && 'keepAwakeWhileAgentsWork' in event.payload.changes)
            syncSleepInhibitor()
          break
        case 'profile.deleted':
        case 'session.navigation-changed':
        case 'session.usage-limit-resume-changed':
        case 'workspace.trust-changed':
        case 'session.created':
        case 'session.fork-finished':
        case 'session.fork-portable':
        case 'session.fork-failed':
        case 'session.failed':
        case 'session.stopped':
        case 'turn.started':
        case 'turn.completed':
        case 'turn.failed':
        case 'turn.interrupted':
        case 'turn.rewind-requested':
        case 'turn.rewind-settled':
        case 'checkpoint.reverted':
        case 'checkpoint.restored':
        case 'checkpoint.restore-failed':
        case 'queue.added':
        case 'queue.removed':
        case 'input.resolved':
        case 'approval.resolved':
          reschedule = true
      }
      if (event.payload.type === 'session.navigation-changed' || event.payload.type === 'session.created' || event.payload.type === 'turn.started'
        || event.payload.type === 'turn.completed' || event.payload.type === 'turn.failed' || event.payload.type === 'turn.interrupted'
        || event.payload.type === 'turn.rewind-requested' || event.payload.type === 'turn.rewind-settled'
        || event.payload.type === 'session.fork-finished' || event.payload.type === 'session.fork-portable' || event.payload.type === 'session.fork-failed'
        || event.payload.type === 'session.failed' || event.payload.type === 'session.stopped'
        || event.payload.type === 'approval.requested' || event.payload.type === 'approval.resolved'
        || event.payload.type === 'input.requested' || event.payload.type === 'input.resolved'
        || event.payload.type === 'session.issue-link-changed' || event.payload.type === 'session.pull-request-linked'
        || event.payload.type === 'session.worktree-reserved') {
        const session = engine.current.sessions.get(event.sessionId)
        const profile = session && engine.current.workspaces.get(session.workspaceId)?.profileId
        if (profile !== undefined) changedProfiles.add(profile)
      }

      const updateRewind = event.payload.type === 'turn.completed' || event.payload.type === 'turn.interrupted'
        || event.payload.type === 'turn.failed' || event.payload.type === 'session.failed' || event.payload.type === 'session.stopped'
      const frame = updateRewind ? { t: 'event', event, rewindableTurnIds: rewindableTurnIds(event.sessionId) } : { t: 'event', event }
      for (const socket of sockets) {
        if (event.sessionId !== 0 && !socket.data.subscriptions.has(event.sessionId)) continue
        const buffered = socket.data.catchingUp.get(event.sessionId)
        if (buffered) {
          buffered.push(event)
          continue
        }
        const seen = socket.data.cursors.get(event.sessionId) ?? 0
        if (event.seq <= seen) continue
        send(socket, frame)
        socket.data.cursors.set(event.sessionId, event.seq)
      }
      if (attentionSockets.size && event.sessionId) {
        const thread = engine.current.sessions.get(event.sessionId)
        if (thread) {
          const notice = threadAttention(event, thread)
          if (notice) {
            for (const socket of attentionSockets) send(socket, notice)
          }
        }
      }
    }
    if (resumableAttentionSockets.size && events.some(event => threadAttentionEventTypes.includes(event.payload.type)))
      publishResumableAttention()
    if (reschedule) scheduleThreadMaintenance()
    for (const profileId of changedProfiles) {
      let pins: ReturnType<typeof sidebarSnapshot> | undefined
      let sidebar: ReturnType<typeof sidebarSnapshot> | undefined
      for (const socket of sockets) {
        const watch = socket.data.sidebarWatch
        if (watch?.profileId !== profileId) continue
        send(socket, watch.pinsOnly ? pins ??= sidebarSnapshot(profileId, true) : sidebar ??= sidebarSnapshot(profileId, false))
      }
    }
  }

  let closing = false
  /** Work nobody awaits still has to say when it fails. A closing database is expected to refuse. */
  const reportUnlessClosing = (task: string) => (error: unknown) => {
    if (!closing) console.error(`[harness] could not ${task}:`, error)
  }
  const pullRequestCheckouts = new Set<string>()

  const linkedPullRequest = (session: SessionState, pull: { repository: string, number: number }) =>
    [session.pullRequest, ...session.linkedPullRequests ?? []].find(link => link && samePullRequestIdentity(link, pull))

  const pullRequestWatcher = watchPullRequests({
    store: operationStores.pullRequestWatches,
    target: (watch) => {
      const session = engine.current.sessions.get(watch.sessionId)
      const workspace = session && engine.current.workspaces.get(session.workspaceId)
      const pull = session && linkedPullRequest(session, watch)
      if (!workspace || !pull) return undefined
      // A thread that cannot take a message keeps its watch and hears the news once it can.
      if (!workspace.trusted || session.state === 'stopped' || session.navigation?.archivedAt || session.usageLimit
        || (session.fork && session.fork.state !== 'ready')) return null
      return { path: session.worktreePath || workspace.path, pull }
    },
    deliver: async (sessionId, text, { repository, number, ended }) => {
      const session = engine.current.sessions.get(sessionId)
      // The queue leaves failed and put-away threads alone, and a watch exists to wake them.
      const wake = session && !isTurnActive(session.state) && !session.followUps.entries.length
        && (session.state === 'failed' || session.navigation?.settledAt || session.navigation?.snoozedUntil)
      const result = await engine.dispatch({ id: `pull-request-watch_${crypto.randomUUID()}`, at: Date.now(),
        command: { type: wake ? 'session.turn.start' : 'session.queue.add', sessionId, text } })
      if (closing) return
      broadcast(result.events)
      milestones.publish('pr.watch_wake', sessionId, { repository, number, watch_ended: ended })
      if (wake) startAcceptedTurn(result.events)
      else advanceFollowUps(sessionId)
    },
  })

  async function rememberPullRequestTitle(profileId: number, pull: { repository: string, number: number, title: string }, at: number) {
    const title = normalizePullRequestTitle(pull.title)
    if (!title || closing) return
    for (const session of engine.current.sessions.values()) {
      const workspace = engine.current.workspaces.get(session.workspaceId)
      if (workspace?.profileId !== profileId || !workspace.trusted || session.navigation?.archivedAt) continue
      const links = [session.pullRequest, ...session.linkedPullRequests ?? []]
      if (!links.some(link => link && samePullRequestIdentity(link, pull)
        && link.title !== title && at >= (link.titleUpdatedAt ?? 0))) continue
      const result = await engine.dispatchInternal({
        id: 'pull-request-title_' + crypto.randomUUID(), at,
        command: { type: 'thread.pull-request.title', sessionId: session.id, repository: pull.repository, number: pull.number, title },
      }).catch(() => null)
      if (result && !closing) broadcast(result.events)
    }
  }

  let settlementRetry: ReturnType<typeof setTimeout> | undefined
  let maintenanceTimer: ReturnType<typeof setTimeout> | undefined
  let maintainingThreads = false

  function scheduleThreadMaintenance(minimumDelay = 0): void {
    if (maintainingThreads || closing) return
    clearTimeout(maintenanceTimer)
    let earliest = Infinity
    const { sessions, workspaces } = engine.current
    for (const session of sessions.values())
      earliest = Math.min(earliest, session.navigation?.snoozedUntil ?? Infinity,
        usageLimitDeadline(session, workspaces.get(session.workspaceId)) ?? Infinity,
        workspaces.has(session.workspaceId)
          ? inactivityDeadline(session, workspaceSettings(engine.current, session.workspaceId)) ?? Infinity
          : Infinity)
    if (!Number.isFinite(earliest)) return
    maintenanceTimer = setTimeout(() => void maintainThreads(), Math.max(minimumDelay, Math.min(2_147_483_647, earliest - Date.now())))
    maintenanceTimer.unref()
  }

  async function respondPullRequestLink(request: Request, url: URL, isLocalPeer: boolean, extendTimeout: () => void): Promise<Response> {
    const headers = { 'cache-control': 'no-store' }
    const respond = (value: object, status = 200) => Response.json(value, { headers, status })
    const site = request.headers.get('sec-fetch-site')
    const local = canUseHostPrivileges(request, url) && isLocalPeer
    if (site === 'cross-site' || site === 'same-site' || (!access && !local))
      return new Response(null, { status: 403, headers })
    const pull = parsePullRequest(url.searchParams.get('pr') ?? '')
    if (!pull) return respond({ error: 'Invalid GitHub pull request.' }, 400)
    const profileId = url.searchParams.has('profile') ? Number(url.searchParams.get('profile')) : undefined
    if (profileId !== undefined && !engine.current.profiles.has(profileId)) return respond({ error: 'This profile is unavailable.' }, 404)
    const existing = findPullRequestThread(engine.current, pull, profileId)
    if (request.method === 'GET') {
      if (existing) return respond({ sessionId: existing.id })
      const match = await findPromptLinkProject(engine.current, pull.repository, { pullRequest: true, profileId })
      return respond({ project: match ? linkedProject(match.workspace) : null, canCheckOut: local })
    }
    if (request.method !== 'POST') return new Response(null, { status: 405, headers })
    if (!local || request.headers.get('content-type') !== 'application/json')
      return new Response(null, { status: 403, headers })
    const workspaceId = Number(url.searchParams.get('workspace'))
    if (!Number.isSafeInteger(workspaceId) || workspaceId <= 0)
      return respond({ error: 'Select a trusted project for this checkout.' }, 400)
    const retry = url.searchParams.get('session')
    if (retry !== null) {
      if (!existing || String(existing.id) !== retry || existing.workspaceId !== workspaceId)
        return respond({ error: 'This pull request thread is no longer available for checkout.' }, 409)
    }
    if (existing) {
      if (existing.workspaceId === workspaceId && !existing.worktreePath)
        void runtime.preparePullRequestWorktree(existing.id).catch(() => {})
      return respond({ sessionId: existing.id })
    }

    const key = pull.repository.toLowerCase() + '#' + pull.number
    if (pullRequestCheckouts.has(key)) return respond({ error: 'This pull request checkout is already starting. Try again shortly.' }, 409)
    pullRequestCheckouts.add(key)
    extendTimeout()
    try {
      const match = await findPromptLinkProject(engine.current, pull.repository, { pullRequest: true, workspaceId, profileId })
      if (!match) return respond({ error: 'The matching project is unavailable or needs trust.' }, 409)
      const at = Date.now()
      const [commit, title] = await Promise.all([
        fetchPullRequest(match.path, match.remote, pull),
        readRepositoryPullRequestTitle(match.path, pull.repository, pull.number,
          AbortSignal.any([request.signal, AbortSignal.timeout(2500)])).catch(() => undefined),
      ])
      if (!commit) return respond({ error: 'Git could not fetch this pull request. Check the number, network, and Git credentials.' }, 502)
      const workspace = engine.current.workspaces.get(workspaceId)
      if (closing || !workspace?.trusted || workspace.path !== match.workspace.path
        || (profileId !== undefined && workspace.profileId !== profileId))
        return respond({ error: 'The project changed during checkout. Check its trust settings and try again.' }, 409)
      const result = await engine.dispatchInternal({
        id: 'pull-request_' + crypto.randomUUID(),
        at: Date.now(),
        command: {
          type: 'thread.pull-request.create',
          workspaceId,
          pullRequest: { repository: pull.repository, number: pull.number, repositoryKey: match.repositoryKey, commit,
            ...(title && { title, titleUpdatedAt: at }) },
        },
      })
      const created = result.events.find(event => event.payload.type === 'session.created')
      if (!created) return respond({ error: 'Could not record the pull request thread.' }, 503)
      if (!closing) {
        broadcast(result.events)
        void runtime.preparePullRequestWorktree(created.sessionId).catch(() => {})
      }
      return respond({ sessionId: created.sessionId }, 201)
    }
    catch { return respond({ error: 'Could not start the pull request checkout. Try again.' }, 503) }
    finally { pullRequestCheckouts.delete(key) }
  }

  async function maintainThreads(): Promise<void> {
    if (closing) return
    maintainingThreads = true
    let retryDelay = 0
    try {
      const at = Date.now()
      for (const session of engine.current.sessions.values()) {
        const until = session.navigation?.snoozedUntil
        if (closing) break
        if (until != null && until <= at) {
          const result = await engine.dispatchInternal({
            id: `thread-wake_${crypto.randomUUID()}`, at,
            command: { type: 'thread.snooze.elapsed', sessionId: session.id, until },
          })
          if (!closing) broadcast(result.events)
        }
        const limitResets = usageLimitDeadline(session, engine.current.workspaces.get(session.workspaceId))
        if (limitResets !== undefined && limitResets <= at && !closing) {
          const turnId = session.usageLimit!.turnId
          const result = await engine.dispatchInternal({
            id: `usage-limit_${crypto.randomUUID()}`, at,
            command: { type: 'thread.usage-limit.elapsed', sessionId: session.id, turnId },
          })
          // Another thread is rewinding or switching this checkout. Ask again shortly.
          if (!result.events.length) retryDelay = 5000
          if (closing) break
          broadcast(result.events)
          startAcceptedTurn(result.events)
          continue
        }
        const deadline = inactivityDeadline(session, workspaceSettings(engine.current, session.workspaceId))
        if (deadline === undefined || deadline > at || closing) continue
        const result = await engine.dispatchInternal({
          id: `thread-auto-settle_${crypto.randomUUID()}`, at,
          command: { type: 'thread.settle.inactive', sessionId: session.id },
        })
        if (!closing && !result.replayed) {
          broadcast(result.events)
          runSettlementEffects(result.events)
        }
      }
    }
    catch (error) {
      if (!closing) console.warn('[thread maintenance] Could not update scheduled threads.', error)
      retryDelay = 1000
    }
    finally {
      maintainingThreads = false
      scheduleThreadMaintenance(retryDelay)
    }
  }

  const turnExecutions = new Map<number, Promise<void>>()

  function syncSleepInhibitor(): void {
    updateSleepInhibitor(!closing && engine.current.settings.keepAwakeWhileAgentsWork,
      turnExecutions.size > 0 || runtime.hasBackgroundSubagents())
  }
  const compactTimers = new Map<number, ReturnType<typeof setTimeout>>()

  function cancelIdleCompaction(sessionId: number): void {
    clearTimeout(compactTimers.get(sessionId))
    compactTimers.delete(sessionId)
  }

  function scheduleIdleCompaction(sessionId: number): void {
    cancelIdleCompaction(sessionId)
    if (closing || runtime.hasBackgroundSubagents(sessionId)) return
    const session = engine.current.sessions.get(sessionId)
    if (!session || !engine.current.workspaces.get(session.workspaceId)?.trusted
      || effectiveClaudeCompaction(engine.current, session).idleCompaction !== 'beforeCacheExpires') return
    const now = Date.now()
    const eligible = claudeIdleCompaction(session, now)
    if (!eligible || eligible.startsAt === undefined || eligible.expiresAt === undefined || eligible.expiresAt <= now) return

    const startsAt = eligible.startsAt
    const timer = setTimeout(() => {
      compactTimers.delete(sessionId)
      if (closing || runtime.hasBackgroundSubagents(sessionId)) return
      const at = Date.now()
      if (at < startsAt) {
        scheduleIdleCompaction(sessionId)
        return
      }
      void engine.dispatchInternal({
        id: `idle_compact_${sessionId}_${eligible.afterTurnId}`, at,
        command: { type: 'thread.compact.idle', sessionId, afterTurnId: eligible.afterTurnId },
      }).then((result) => {
        if (closing || result.replayed) return
        broadcast(result.events)
        startAcceptedTurn(result.events)
      }).catch((error) => {
        if (!closing) console.warn('[idle compaction] Could not compact the thread.', error)
      })
    }, Math.max(0, startsAt - now))
    timer.unref()
    compactTimers.set(sessionId, timer)
  }

  function startAcceptedTurn(events: HarnessEvent[], allowProjectCommands = false): void {
    const event = events.find(item => item.payload.type === 'turn.started')
    const payload = event?.payload
    if (!event || payload?.type !== 'turn.started') return
    // A queued message keeps the permission it was sent with.
    const sentByHost = payload.queuedId !== undefined && projectSetup.takeHostMessage(payload.queuedId)
    startTurn(event.sessionId, payload, allowProjectCommands || sentByHost)
  }

  function startTurn(sessionId: number, payload: { turnId: number, text?: string, replacesTurnId?: number }, allowProjectCommands = false): void {
    if (closing) return
    cancelIdleCompaction(sessionId)
    const previous = turnExecutions.get(sessionId)
    const interruption = payload.replacesTurnId === undefined ? undefined
      : runtime.interruptReplacedTurn(sessionId, payload.replacesTurnId)

    const execution = Promise.all([previous, interruption]).then(async () => {
      if (closing) return
      const turn = engine.current.sessions.get(sessionId)?.turns.at(-1)
      if (turn?.id !== payload.turnId || turn.status !== 'running') return
      await runtime.runTurn(sessionId, payload.turnId, payload.text ?? '', allowProjectCommands)
    }).catch(async () => {
      if (closing) return
      const result = await engine.dispatchInternal({
        id: `launch_failure_${sessionId}_${payload.turnId}`, at: Date.now(),
        command: { type: 'thread.error', sessionId, turnId: payload.turnId, message: 'The provider could not start. Check its connection before sending another message.' },
      })
      broadcast(result.events)
    }).finally(() => {
      if (turnExecutions.get(sessionId) !== execution) return
      turnExecutions.delete(sessionId)
      syncSleepInhibitor()
      advanceFollowUps(sessionId)
      scheduleIdleCompaction(sessionId)
    })

    turnExecutions.set(sessionId, execution)
    syncSleepInhibitor()
    void execution.catch(reportUnlessClosing('start a turn'))
  }

  function advanceFollowUps(sessionId: number): void {
    if (closing || turnExecutions.has(sessionId)) return
    const session = engine.current.sessions.get(sessionId)
    const next = session?.followUps.entries[0]
    if (!session || session.state !== 'idle' || session.followUps.held || !next
      || session.followUps.entries.some(entry => entry.steering)) return
    if (runtime.hasBackgroundSubagents(sessionId) && (!runtime.canReuseBackgroundQuery(sessionId) || next.freshContext || next.worktree
      || (next.modelSelection && (next.modelSelection.model !== session.model || next.modelSelection.effort !== session.reasoningEffort)))) return
    void engine.dispatchInternal({
      id: `queue_advance_${crypto.randomUUID()}`, at: Date.now(),
      command: { type: 'thread.queue.advance', sessionId },
    }).then((result) => {
      if (result.replayed || closing) return
      broadcast(result.events)
      startAcceptedTurn(result.events)
    }).catch(reportUnlessClosing('send the next queued message'))
  }

  /**
   * Drive the provider in response to a command the engine accepted.
   *
   * Deliberately fire-and-forget for a turn: an agent run takes minutes, and
   * awaiting it here would block the socket handler and every command queued
   * behind it. Its output reaches clients through the same broadcast path as
   * everything else, so nothing is lost by not waiting.
   */
  async function react(
    envelope: CommandEnvelope,
    result: Awaited<ReturnType<Engine['dispatch']>>,
    doomed: DoomedWorktree[] | undefined,
    allowProjectCommands: boolean,
  ): Promise<void> {
    const command = envelope.command

    if (command.type === 'session.organize' && (command.action === 'settle' || command.action === 'drop')) {
      runSettlementEffects(result.events)
      return
    }

    // A worktree is a directory on disk and the log does not own it, so
    // deleting a profile used to leave a full checkout behind per isolated
    // session. The event carries the sessions it removed precisely so this can
    // find them after they are gone from the projection.
    if (command.type === 'profile.delete') {
      const deleted = result.events.find(event => event.payload.type === 'profile.deleted')
      if (!deleted) return
      if (deleted.payload.type === 'profile.deleted') {
        const removedSessions = deleted.payload.sessionIds ?? []
        await Promise.all(removedSessions.map(id => runtime.stopRemovedSession(id)))
        for (const id of removedSessions) operationStores.mcpApps.forget(id)
        for (const id of removedSessions) pruneQuestionAttachments(id)
        await Promise.allSettled(savedProviders.list(deleted.payload.profileId, process.cwd())
          .flatMap(({ launch }) => launch.kiroCredentialId ? [kiroCredentials.remove(launch.kiroCredentialId)] : []))
      }
      const released = await releaseWorktrees(doomed ?? [], allowProjectCommands)
      for (const entry of released) {
        console.warn(
          `[worktree] ${entry.removed ? 'released' : 'retained'} ${entry.path}`
          + (entry.committed ? ` (committed leftovers as ${entry.committed.slice(0, 8)})` : ''),
        )
      }
      return
    }

    if (command.type === 'session.fork') {
      const created = result.events.find(event => event.payload.type === 'session.created')
      if (created) void runtime.forkSession(created.sessionId, allowProjectCommands)
      return
    }
    if (command.type === 'session.turn.start' || command.type === 'session.handoff' || command.type === 'session.queue.send') {
      startAcceptedTurn(result.events, allowProjectCommands)
      return
    }
    if (command.type === 'session.turn.steer') {
      const requested = result.events.find(event => event.payload.type === 'turn.steer.requested')?.payload
      if (requested?.type === 'turn.steer.requested') await runtime.steer(command.sessionId, requested)
      return
    }
    if (command.type === 'session.queue.add') {
      advanceFollowUps(command.sessionId)
      return
    }

    if (command.type === 'session.turn.rewind') {
      await runtime.rewindConversation(command.sessionId, command.verifyOnly === true, allowProjectCommands)
      return
    }

    if (command.type === 'session.checkpoint.revert') {
      await runtime.revert(command.sessionId, command.checkpointId, envelope.id, allowProjectCommands)
      return
    }

    if (command.type === 'session.turn.interrupt') {
      if (result.events.some(event => event.payload.type === 'turn.interrupted')) await runtime.interrupt(command.sessionId)
      return
    }

    if (command.type === 'session.approval.respond') {
      const resolution = result.events.find(event => event.payload.type === 'approval.resolved')?.payload
      if (resolution?.type === 'approval.resolved') {
        const { decision, scope, choiceId } = resolution
        await runtime.respondApproval(command.sessionId, command.approvalId, {
          decision, scope, ...(choiceId === undefined ? {} : { choiceId }),
        }, resolution.feedback)
      }
      return
    }

    if (command.type === 'session.input.respond') {
      const resolution = result.events.find(event => event.payload.type === 'input.resolved')?.payload
      const submitted = resolution?.type === 'input.resolved' ? resolution.attachments : undefined
      const answers = 'answers' in command ? command.answers : null
      if (resolution && agentTools.answer(command.requestId, command)) return
      if (submitted?.length && answers) {
        await runtime.respondInput(command.sessionId, command.requestId, {
          answers: answers.map(({ questionId, values }) => {
            const files = submitted.filter(file => file.questionId === questionId)
            if (!files.length) return { questionId, values }
            const paths = files.map(file => JSON.stringify(attachments.path(command.sessionId, command.requestId, file)))
            return { questionId, values: [[...values, 'Attached files:', ...paths].join('\n')] }
          }),
        })
      }
      else await runtime.respondInput(command.sessionId, command.requestId, command)
      pruneQuestionAttachments(command.sessionId)
      return
    }

    if (command.type === 'session.stop')
      await runtime.stopSession(command.sessionId)
  }

  async function onFrame(socket: HarnessSocket, raw: Uint8Array): Promise<void> {
    let frame: ClientFrame
    try {
      frame = decode(raw) as ClientFrame
    }
    catch (error) {
      // A frame we cannot parse is a protocol error, not a command failure —
      // name it as such so a client bug is not mistaken for a rejected command.
      send(socket, {
        t: 'protocol-error',
        message: error instanceof CborError ? error.message : 'undecodable frame',
      })
      return
    }
    try {
      await handleFrame(socket, frame)
    }
    catch (error) {
      // Nothing awaits a frame, so an error past this point would end the host
      // and every agent it runs.
      console.error(`[socket] could not handle a ${String(frame?.t)} frame:`, error)
      send(socket, frame?.t === 'term-open'
        ? { t: 'term-error', message: 'Could not open the terminal. Try again.' }
        : { t: 'protocol-error', message: 'The host could not handle this request.' })
    }
  }

  async function handleFrame(socket: HarnessSocket, frame: ClientFrame): Promise<void> {
    switch (frame?.t) {
      case 'ping':
        send(socket, { t: 'pong' })
        return

      case 'read-settings':
        // The host's own answers and the project's own answers travel apart,
        // as they do on first paint: a client that only had the effective
        // settings could not tell a pinned value from an inherited one.
        send(socket, {
          t: 'host-settings',
          settings: engine.current.settings,
          ...(frame.workspaceId === undefined ? {} : {
            workspaceId: frame.workspaceId,
            projectSettings: { ...engine.current.workspaces.get(frame.workspaceId)?.settings },
          }),
          ...(frame.profileId === undefined ? {} : {
            profileId: frame.profileId,
            profileSettings: { ...engine.current.profiles.get(frame.profileId)?.settings },
          }),
        })
        return

      case 'watch-pins':
      case 'watch-sidebar': {
        const pinsOnly = frame.t === 'watch-pins'
        socket.data.sidebarWatch = engine.current.profiles.has(frame.profileId) ? { profileId: frame.profileId, pinsOnly } : undefined
        if (socket.data.sidebarWatch) send(socket, sidebarSnapshot(frame.profileId, pinsOnly))
        return
      }

      case 'watch-thread-attention': {
        attentionSockets.delete(socket)
        resumableAttentionSockets.delete(socket)
        const enabled = frame.enabled === true
        if (enabled && 'resume' in frame) {
          const cursor = store.eventLogCursor()
          const requested = frame.resume
          const previous = requested && Number.isSafeInteger(requested.position) && requested.position >= 0
            && requested.position <= cursor.position ? store.eventLogCursor(requested.position) : undefined
          const cursorMatches = previous && previous.stamp === requested?.stamp
          const notices = cursorMatches ? attentionNotices(previous.position, cursor.position) : []
          if (Array.isArray(frame.knownSessions)) {
            for (const sessionId of new Set(frame.knownSessions.slice(0, 128))) {
              if (!Number.isSafeInteger(sessionId) || sessionId <= 0) continue
              const session = engine.current.sessions.get(sessionId)
              const clear = (requested && !cursorMatches) || !session || session.navigation?.archivedAt || session.navigation?.snoozedUntil
              if (clear && !notices.some(notice => notice.sessionId === sessionId))
                notices.push({ t: 'thread-attention', kind: 'clear', sessionId, seq: 0 })
            }
          }
          sendAttentionBatch(socket, cursor, notices)
        }
        else if (enabled) attentionSockets.add(socket)
        send(socket, { t: 'watching-thread-attention', enabled })
        return
      }

      case 'term-open': {
        // A terminal is arbitrary execution with no approval step in front of
        // it: the driver path asks before every tool call, a shell cannot
        // (§12). Until the security model has a story for that, terminals
        // belong to this machine only — the plain loopback case and the
        // host's own token, never a paired device.
        if (!socket.data.canUseHostPrivileges) {
          send(socket, { t: 'term-error', message: 'Open Buddy on its own computer to use a terminal.' })
          return
        }
        const cols = Number.isFinite(frame.cols) ? Math.min(500, Math.max(20, Math.floor(frame.cols!))) : 80
        const rows = Number.isFinite(frame.rows) ? Math.min(200, Math.max(5, Math.floor(frame.rows!))) : 24
        if (frame.login !== undefined) {
          // The page names the agent; the command itself is never taken from it.
          const command = agentLoginCommand(frame.login)
          const refusal = command ? providerRefusal(frame.login as DriverKind) : 'This agent has no sign-in command.'
          if (!command || refusal) {
            send(socket, { t: 'term-error', message: refusal ?? 'This agent has no sign-in command.' })
            return
          }
          terminals.open(socket, { workspaceId: 0, login: frame.login as DriverKind }, 'system', { cwd: homedir(), cols, rows, command })
          return
        }
        const workspace = engine.current.workspaces.get(frame.workspaceId)
        if (!workspace) {
          send(socket, { t: 'term-error', message: `no workspace ${frame.workspaceId}` })
          return
        }
        const session = frame.sessionId === undefined ? undefined : engine.current.sessions.get(frame.sessionId)
        if ((frame.sessionId !== undefined && session?.workspaceId !== workspace.id)
          || (frame.resumeKey !== undefined && (typeof frame.resumeKey !== 'string' || !/^[\da-f-]{36}$/u.test(frame.resumeKey) || !session))) {
          send(socket, { t: 'term-error', message: 'This terminal does not belong to the thread.' })
          return
        }
        if (frame.projectScriptId !== undefined && (!session || !frame.resumeKey || frame.resumeOnly || !workspace.trusted || workspace.scratch
          || typeof frame.projectScriptId !== 'string' || !scriptIdPattern.test(frame.projectScriptId))) {
          send(socket, { t: 'term-error', message: 'Open a trusted project thread to run a saved script.' })
          return
        }
        const scope = { workspaceId: workspace.id, sessionId: session?.id, resumeKey: frame.resumeKey }
        const cwd = session ? await sessionWorkspacePath(engine.current, session.id) : workspace.path
        if (!cwd) {
          send(socket, { t: 'term-error', message: 'The thread checkout is unavailable.' })
          return
        }
        if (!sockets.has(socket) || !terminalScopeExists(scope)) return
        const jobHistory = session && frame.resumeKey ? projectSetup.history(workspace.id, session.id, frame.resumeKey) : null
        if (jobHistory) {
          if (!workspace.trusted || frame.projectScriptId) {
            send(socket, { t: 'term-error', message: 'Open the worktree script terminal in its trusted project.' })
            return
          }
          if (!terminals.resume(socket, scope)) {
            try {
              const history = terminals.savedHistory(scope)
              if (history !== undefined) terminals.openProjectHistory(socket, scope, workspaceSettings(engine.current, scope.workspaceId).terminalShell, history, jobHistory.exitCode)
              else send(socket, { t: 'term-error', message: 'The worktree script has no saved terminal output.' })
            }
            catch { send(socket, { t: 'term-error', message: 'Could not load the worktree script output.' }) }
          }
          return
        }
        if (terminals.resume(socket, scope)) return
        const shellKind = workspaceSettings(engine.current, scope.workspaceId).terminalShell
        const shell = shellKind === 'den' ? findDenShell() : undefined
        if (shell === null) {
          send(socket, { t: 'term-error', message: 'Den was not found on this host. Install Den or choose System shell in Settings.' })
          return
        }
        if (workspace.scratch) {
          try {
            await openScratchWorkspace(workspace.path)
          }
          catch {
            send(socket, { t: 'term-error', message: 'Could not open the scratch folder.' })
            return
          }
        }
        if (!sockets.has(socket)) return
        if (!terminalScopeExists(scope)) {
          send(socket, { t: 'term-error', message: 'This terminal does not belong to the thread.' })
          return
        }
        if (terminals.resume(socket, scope)) return
        let saved: string | undefined
        try { saved = terminals.savedHistory(scope) }
        catch {
          send(socket, { t: 'term-error', message: 'Could not load this terminal’s saved output. Try again.' })
          return
        }
        if (frame.resumeOnly === true && saved === undefined) {
          send(socket, { t: 'term-error', message: 'This terminal session is no longer available.' })
          return
        }
        const launchScript = frame.projectScriptId !== undefined && saved === undefined
        const script = launchScript ? projectScripts.get(workspace.id, frame.projectScriptId!) : undefined
        if (launchScript && !script) {
          send(socket, { t: 'term-error', message: 'This project script is no longer available.' })
          return
        }
        try {
          terminals.open(socket, scope, shellKind, { cwd, cols, rows, shell,
            useHostShellOverride: shellKind === 'system' && !frame.projectScriptId,
            denIntegration: shellKind === 'den', command: script?.command }, saved, script)
        }
        catch {
          send(socket, { t: 'term-error', message: 'Could not record the terminal for this script. Try again.' })
        }
        return
      }

      case 'term-input':
        // An unknown id is a close racing input — dropped, like a late approval.
        if (typeof frame.data === 'string') terminals.input(socket, frame.termId, frame.data)
        return

      case 'term-clear':
        if (socket.data.canUseHostPrivileges) terminals.clearOutput(socket, frame.termId)
        return

      case 'term-resize': {
        // Clamped: the client computes these from layout, and a garbage
        // measurement must not become a 0-column or million-row winsize.
        if (!Number.isFinite(frame.cols) || !Number.isFinite(frame.rows)) return
        const cols = Math.min(500, Math.max(20, Math.floor(frame.cols)))
        const rows = Math.min(200, Math.max(5, Math.floor(frame.rows)))
        terminals.resize(socket, frame.termId, cols, rows)
        return
      }

      case 'term-close':
        terminals.close(socket, frame.termId)
        return

      case 'term-detach':
        terminals.detach(socket, frame.termId)
        return

      case 'subscribe': {
        const { sessionId, sinceSeq = 0 } = frame
        if (!isSequence(sessionId) || !isSequence(sinceSeq)) {
          send(socket, { t: 'protocol-error', message: 'subscribe requires a thread id and an optional event cursor' })
          return
        }
        const buffered: HarnessEvent[] = []
        socket.data.catchingUp.set(sessionId, buffered)
        socket.data.subscriptions.add(sessionId)
        // A live event can arrive while the database read is in flight. Keep it
        // behind replay and use the committed cursor to filter duplicates.
        let events: HarnessEvent[]
        try {
          events = await store.read(sessionId, sinceSeq)
        }
        catch (error) {
          // The client retries a closed connection. It would wait forever for a missing reply.
          console.error(`[socket] could not read thread ${sessionId}:`, error)
          socket.close(1011, 'Could not read this thread.')
          return
        }
        let caughtUpTo = sinceSeq
        // Live events keep arriving while a long replay waits for a slow client.
        for (; events.length; events = buffered.splice(0).sort((a, b) => a.seq - b.seq)) {
          for (const event of events) {
            if (socket.data.catchingUp.get(sessionId) !== buffered) return
            if (event.seq <= caughtUpTo) continue
            send(socket, { t: 'event', event })
            caughtUpTo = event.seq
            await roomToSend(socket)
          }
        }
        if (socket.data.catchingUp.get(sessionId) !== buffered) return
        socket.data.cursors.set(sessionId, caughtUpTo)
        socket.data.catchingUp.delete(sessionId)
        send(socket, { t: 'subscribed', sessionId, caughtUpTo, ...(sessionId !== 0 && { rewindableTurnIds: rewindableTurnIds(sessionId) }) })
        return
      }

      case 'unsubscribe':
        socket.data.subscriptions.delete(frame.sessionId)
        socket.data.catchingUp.delete(frame.sessionId)
        socket.data.cursors.delete(frame.sessionId)
        return

      case 'dispatch': {
        const received = frame.envelope
        if (!received?.id || !received.command?.type) {
          send(socket, { t: 'protocol-error', message: 'dispatch requires an envelope with id and command' })
          return
        }
        try {
          await acceptCommand(socket.data, received, ack => send(socket, { t: 'dispatched', id: received.id, ...ack }))
        }
        catch (error) {
          send(socket, {
            t: 'rejected',
            id: received.id,
            message: error instanceof Error ? error.message : String(error),
          })
        }
        return
      }

      default:
        send(socket, { t: 'protocol-error', message: `unknown frame type: ${String((frame as { t?: unknown })?.t)}` })
    }
  }

  /**
   * Run one command from a client, whichever way it arrived. Throws when it is
   * refused, and acknowledges it before anyone hears about its events.
   */
  async function acceptCommand(
    caller: Pick<SocketData, 'deviceId' | 'canUseHostPrivileges' | 'canManageDevices'>,
    received: CommandEnvelope,
    acknowledge: (ack: object) => void,
  ) {
    const useHostClock = received.command.type === 'session.organize'
      || (received.command.type === 'session.turn.start' && received.command.compactAfterTurnId !== undefined)
    let envelope = useHostClock ? { ...received, at: Date.now() } : received
    if (envelope.command.type === 'session.organize' && envelope.command.undoScope !== undefined) {
      const tab = envelope.command.undoScope
      if (typeof tab !== 'string' || !/^[a-z0-9-]{1,80}$/.test(tab)) throw new Error('Choose a valid thread Undo scope.')
      const undoScope = new Bun.CryptoHasher('sha256').update(JSON.stringify([caller.deviceId ?? 'local', tab])).digest('hex')
      envelope = { ...envelope, command: { ...envelope.command, undoScope } }
    }
    const command = envelope.command
    if (command.type === 'profile.claude-compaction.update' && !caller.canUseHostPrivileges)
      throw new Error('Change Claude account settings on the Buddy host.')
    if (command.type === 'profile.model-favorite.set') {
      const favorite = command.favorite
      if (!favorite || !driverKinds().includes(favorite.driverKind)) throw new Error('Choose an available provider.')
      if (favorite.providerInstanceId !== undefined) {
        const launch = savedProviders.find(favorite.providerInstanceId, command.profileId, favorite.driverKind, tmpdir())
        if (!launch)
          throw new Error(savedProviders.turnedOff(favorite.providerInstanceId, command.profileId, favorite.driverKind)
            ? turnedOffAccount
            : 'This provider account is unavailable in the selected profile.')
        if (launch.chatGptClientId && !caller.canUseHostPrivileges) throw new Error('This ChatGPT plan is available only on the Buddy host.')
      }
    }
    if (command.type === 'device.revoke' && !caller.canManageDevices)
      throw new Error('Manage paired devices on the Buddy host.')
    if (!caller.canUseHostPrivileges) {
      if (isClientCommand(command.type) && needsHostPrivileges(command.type) && command.type !== 'session.permission.set')
        throw new Error('Make this change on the Buddy host.')
      if (command.type === 'settings.update' && command.changes?.keepAwakeWhileAgentsWork !== undefined)
        throw new Error('Change the sleep preference on the Buddy host.')
      if (command.type === 'settings.update' && command.changes?.hostName !== undefined)
        throw new Error('Rename this host on the Buddy host.')
      if (command.type === 'settings.update' && command.changes?.enableProviderUpdateChecks !== undefined)
        throw new Error('Change provider update checks on the Buddy host.')
      if (command.type === 'settings.update' && (command.changes?.continueThreadsAfterRestart !== undefined
        || (Array.isArray(command.inherit) && command.inherit.includes('continueThreadsAfterRestart'))))
        throw new Error('Change restart continuation on the Buddy host.')
      if (command.type === 'session.permission.set'
        || ((command.type === 'session.create' || command.type === 'session.scratch.create') && command.permissionMode !== undefined)
        || (command.type === 'settings.update' && (command.changes?.defaultPermissionMode !== undefined
          || (Array.isArray(command.inherit) && command.inherit.includes('defaultPermissionMode')))))
        throw new Error('Change provider permissions on the Buddy host.')
      const session = 'sessionId' in command ? engine.current.sessions.get(command.sessionId) : undefined
      const workspaceId = command.type === 'session.create' ? command.workspaceId : session?.workspaceId
      const workspace = workspaceId === undefined ? undefined : engine.current.workspaces.get(workspaceId)
      const profileId = command.type === 'session.scratch.create' ? command.profileId : workspace?.profileId
      const selections: Array<{ driverKind: DriverKind, providerInstanceId?: number }> = []
      if (session) selections.push(session)
      if (command.type === 'session.create' || command.type === 'session.scratch.create' || command.type === 'session.handoff') selections.push(command)
      if (command.type === 'session.fork') {
        const target = forkResponsePoint(session, command.turnId)?.nativeFork
        if (target) selections.push(target)
      }
      for (const selection of selections) {
        if (profileId === undefined || selection.providerInstanceId === undefined) continue
        const launch = savedProviders.find(selection.providerInstanceId, profileId, selection.driverKind, workspace?.path)
        if (launch?.chatGptClientId) throw new Error('This ChatGPT plan is available only on the Buddy host.')
      }
    }
    attachmentOwners.set(envelope, caller.deviceId ?? 'local')
    if (caller.canUseHostPrivileges && command.type === 'session.organize'
      && (command.action === 'settle' || (command.action === 'drop' && command.destination === 'settled')))
      hostSettlements.add(envelope)
    if (caller.canUseHostPrivileges
      && (command.type === 'session.queue.add' || command.type === 'session.turn.steer' || command.type === 'session.turn.start'))
      hostMessages.add(envelope)
    const result = command.type === 'session.input.respond' && Number.isSafeInteger(command.sessionId) && typeof command.requestId === 'string'
      ? await attachments.serialize(command.sessionId, command.requestId, () => engine.dispatch(envelope))
      : (command.type === 'session.turn.start' || command.type === 'session.queue.add' || command.type === 'session.handoff') && command.uploads !== undefined
        ? await composerAttachments.serialize(command.uploads, () => engine.dispatch(envelope))
        : await engine.dispatch(envelope)
    const last = result.events.at(-1)?.payload
    const undo = last?.type === 'session.navigation-changed' ? last.undo : undefined
    const session = command.type === 'session.organize' && engine.current.sessions.get(command.sessionId)
    const workspace = session && engine.current.workspaces.get(session.workspaceId)
    const profile = workspace ? engine.current.profiles.get(workspace.profileId) : undefined
    const now = Date.now()
    const remainingMs = (undo?.expiresAt ?? 0) - now
    const offer = command.type === 'session.organize' && command.undoScope
      ? threadUndoOffer(profile, command.undoScope, now)
      : undo && remainingMs > 0 && undo.sourceCommandId === profile?.threadUndo?.sourceCommandId
        ? { sourceCommandId: undo.sourceCommandId, sessionId: undo.sessionId, action: undo.action, remainingMs, count: 1 }
        : undefined
    const undoResult = last?.type === 'session.navigation-changed' && command.type === 'session.organize'
      && last.undoScope?.key === command.undoScope ? last.undoScope?.result : undefined
    const addedProject = command.type === 'workspace.register'
      && result.events.find(event => event.payload.type === 'workspace.added')?.payload
    const registeredProject = addedProject && addedProject.type === 'workspace.added'
      && engine.current.workspaces.get(addedProject.workspaceId)
    const threadSeq = command.type === 'session.organize'
      ? result.events.findLast(event => event.sessionId === command.sessionId)?.seq
      : undefined
    acknowledge({
      replayed: result.replayed,
      seqs: result.events.map(event => event.seq),
      // Sequence numbers count per thread, and moving one thread can renumber
      // its neighbours, so the moved thread's own number is named.
      ...(threadSeq !== undefined && { threadSeq }),
      ...(offer && { threadUndo: offer }),
      ...(undoResult && { undoResult }),
      ...(registeredProject && { registeredProject: { workspaceId: registeredProject.id, profileId: registeredProject.profileId } }),
    })
    // Broadcast after acking, so the dispatcher's own ack cannot arrive
    // after the events it caused.
    broadcast(result.events)
    // Then act on it. A retry (`replayed`) must not start a second agent
    // run — the receipt already accounted for the first.
    if (!result.replayed) await react(envelope, result, deletionWorktrees.get(envelope), caller.canUseHostPrivileges)
    return result
  }

  const allowWorkflowWebhooks = options.workflowWebhooks !== false && buddyEnv('WORKFLOW_WEBHOOKS') !== '0' && startPolicy.allowWorkflowWebhooks
  const workflowLocation = options.workflowDirectory ?? buddyEnv('WORKFLOWS')
  const workflows = workflowLocation
    ? await (await import('./workflows/runner')).WorkflowRunner.open(workflowLocation, databasePath, () => engine.current,
      (await import('./workflows/agent-runtime')).workflowAgentRuntime(engine, id => store.readCommand(id), broadcast, startAcceptedTurn,
        (session, turn) => runtime.interrupt(session, turn)))
    : null
  if (workflows) workflowTurnChanged = () => queueMicrotask(() => workflows.wake())

  // The second parameter is the route-path string union; this server routes in
  // `fetch`, so it has none.
  const server = Bun.serve<SocketData, never>({
    port,
    hostname,
    // Bun's development error page shows source code and paths to whoever asked.
    development: false,
    error(error) {
      console.error('[http] request failed:', error)
      return new Response('Buddy could not handle this request.', { status: 500, headers: { 'cache-control': 'no-store' } })
    },

    async fetch(request, srv) {
      const url = new URL(request.url)
      // Serve preserves Host and sets both forwarding headers over loopback.
      // Reconstruct HTTPS only for a paired host's tailnet authority.
      if (access && url.protocol === 'http:' && request.headers.get('x-forwarded-proto') === 'https'
        && isLoopbackHost(srv?.requestIP(request)?.address ?? '')) {
        const authority = request.headers.get('x-forwarded-host')
        if (authority && authority.toLowerCase() === request.headers.get('host')?.toLowerCase()) {
          const publicOrigin = tailnetHttpsOrigin(authority)
          if (publicOrigin) {
            url.host = new URL(publicOrigin).host
            url.protocol = 'https:'
          }
        }
      }

      // Without access control, being on this machine is the only credential.
      // A page elsewhere can point its own domain at 127.0.0.1 and would then
      // be same-origin with everything here, so the name has to be local too.
      if (!access && !isLoopbackHost(url.hostname))
        return new Response('Open Buddy at http://127.0.0.1 on its host.', { status: 403, headers: { 'cache-control': 'no-store' } })

      if (url.pathname === appUpdatePath) {
        const reply = (body: object, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
        if (!options.appUpdater) return reply({ error: 'Only the installed app updates itself.' }, 404)
        if (!canManageDevices(request, url, srv?.requestIP(request)?.address ?? '')) return reply({ error: 'Update Buddy on its host.' }, 403)
        if (request.method === 'GET') return reply(appUpdateView(await options.appUpdater.getStatus()))
        if (request.method !== 'POST') return reply({ error: 'Use GET or POST.' }, 405)
        if (request.headers.get('origin') !== url.origin) return reply({ error: 'Update Buddy from its own window.' }, 403)
        const body = await request.json().catch(() => null) as { action?: unknown } | null
        srv?.timeout(request, 60)
        const view = await startAppUpdate(options.appUpdater, body?.action)
        return view ? reply(view) : reply({ error: 'Unknown update action.' }, 400)
      }

      if (url.pathname === buddyCommandPath) {
        const reply = (body: object, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
        if (!options.buddyCommand) return reply({ error: 'Only the installed app adds the buddy command.' }, 404)
        if (!canManageDevices(request, url, srv?.requestIP(request)?.address ?? '')) return reply({ error: 'Change the buddy command on its host.' }, 403)
        if (request.method !== 'POST') return reply({ error: 'Use POST.' }, 405)
        if (request.headers.get('origin') !== url.origin) return reply({ error: 'Change the buddy command from the Buddy window.' }, 403)
        const body = await request.json().catch(() => null) as { action?: unknown } | null
        // The password dialog waits for the person.
        srv?.timeout(request, 255)
        const view = await options.buddyCommand.act(body?.action)
        return view ? reply(view) : reply({ error: 'Unknown action.' }, 400)
      }

      if (url.pathname === desktopTailnetPath) {
        const reply = (error: string, status: number) => Response.json({ error }, { status, headers: { 'cache-control': 'no-store' } })
        if (!options.desktopTailnet) return reply('Tailscale controls are available on the local desktop.', 404)
        if (request.method !== 'POST') return reply('Use POST.', 405)
        if (request.headers.get('origin') !== url.origin || !canManageDevices(request, url, srv?.requestIP(request)?.address ?? ''))
          return reply('Change Tailscale access on the Buddy host.', 403)
        const body = await request.json().catch(() => null)
        const port = body?.port
        if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535))
          return reply('Enter a valid Tailscale HTTPS port.', 400)
        try {
          await options.desktopTailnet.configure(port ?? undefined)
          return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } })
        }
        catch (error) {
          return reply(error instanceof Error ? error.message : 'Could not change Tailscale access.', 400)
        }
      }

      if (url.pathname === desktopEnvironmentSwitchPath || url.pathname === desktopSshSwitchPath) {
        const ssh = url.pathname === desktopSshSwitchPath
        const reply = (message: string, status: number) => Response.json({ error: message }, { status, headers: { 'cache-control': 'no-store' } })
        if (ssh ? !options.switchDesktopSsh : !options.switchDesktopEnvironment) return reply('The desktop launcher is unavailable.', 404)
        if (request.method !== 'POST') return reply('Use POST.', 405)
        if (request.headers.get('origin') !== url.origin || !canManageDevices(request, url, srv.requestIP(request)?.address ?? ''))
          return reply('Switch the environment on the local desktop.', 403)
        const body: unknown = await request.json().catch(() => null)
        try {
          if (ssh) {
            srv.timeout(request, 95)
            await options.switchDesktopSsh!(body, request.signal)
          }
          else {
            const origin = typeof body === 'object' && body !== null && 'origin' in body ? directOrigin(body.origin) : undefined
            if (!origin) return reply('Enter an HTTP or HTTPS host address.', 400)
            const target = new URL(origin)
            if (isLoopbackHost(target.hostname) && target.port === url.port)
              return reply('Enter the address of another Buddy host.', 400)
            await options.switchDesktopEnvironment!(origin)
          }
          return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } })
        }
        catch (error) {
          return reply(error instanceof Error ? error.message : 'Could not switch environments.', 409)
        }
      }

      // An agent's tools carry a token of their own, and reach only its profile.
      if (url.pathname === agentToolsPath) {
        srv?.timeout(request, 60)
        return agentTools.respond(request)
      }

      // An agent from another app. Its key opens the thread tools and nothing
      // else, and these are the only routes it can use to ask for one.
      if (url.pathname === outsideAgentsPath) {
        const origin = requestOrigin(url)
        const agent = operationStores.outsideAgents.authenticate(request)
        if (!agent) return signInRequired(origin)
        srv?.timeout(request, 60)
        return agentTools.respond(request, { agent, origin })
      }
      if (url.pathname === connectAgentPath)
        return connectAgentPage(request, url, canManageDevices(request, url, srv?.requestIP(request)?.address ?? ''))
      const agentSignIn = await respondAgentSignIn(operationStores.outsideAgents, request, url.pathname, requestOrigin(url))
      if (agentSignIn) return agentSignIn

      // The phone app signs in with its own token, never with a page's cookie.
      if (url.pathname === companionPath || url.pathname.startsWith(companionPath + '/')) {
        const signedIn = access && request.headers.has('authorization') ? access.authenticate(request) : null
        const local = !access && canUseHostPrivileges(request, url)
        return respondCompanion({
          state: () => engine.current,
          streams: companionStreams,
          describe: () => getEnvironment().then(({ environmentId }) => ({ id: environmentId, name: hostLabel() })),
          device: () => signedIn?.ok ? signedIn.deviceId ?? 'local' : local ? 'local' : null,
          ...(access && { pair: (code: string, name: string) => access.redeem(code, name) }),
          agents: async (profileId) => {
            const kinds = driverKinds().filter(kind => kind !== 'acp' && !providerRefusal(kind))
            const probes = await Promise.all(kinds.map(kind => probeDriver(kind, { workspacePath: tmpdir() }, { includeModels: false, includeUsage: false })))
            return companionAgents(engine.current, profileId, kinds.filter((_, index) => probes[index]!.status === 'ready'),
              (id, kind) => {
                const launch = savedProviders.find(id, profileId, kind, tmpdir())
                return launch && (!launch.chatGptClientId || canUseHostPrivileges(request, url)) ? savedProviders.name(id, profileId, kind) : undefined
              })
          },
          run: (received, envelope) => acceptCommand({
            deviceId: signedIn?.deviceId ?? null,
            canUseHostPrivileges: canUseHostPrivileges(received, url),
            canManageDevices: false,
          }, envelope, () => {}).then(result => result.events),
          keepOpen: received => srv?.timeout(received, 0),
        }, request, url)
      }

      // Delivery carries its own workflow-only credential. Keep its path out of pairing redirects.
      if (url.pathname.startsWith(workflowHookPrefix)) {
        const loopback = isLoopbackHost(url.hostname) && isLoopbackHost(srv.requestIP(request)?.address ?? '')
        return respondWorkflowWebhook(workflows, request, url, allowWorkflowWebhooks, remote || loopback)
          .catch(() => Response.json({ error: 'internal_error' }, { status: 500, headers: { 'cache-control': 'no-store' } }))
      }

      // Availability alone is public. The selected address still has to
      // authenticate the browser and verify its environment before entry.
      if (access && url.pathname === environmentProbePath && request.method === 'GET') {
        return new Response(null, {
          status: 204,
          headers: {
            'access-control-allow-origin': '*',
            'access-control-expose-headers': 'x-harness-route-ready',
            'x-harness-route-ready': '1',
            'cache-control': 'no-store',
          },
        })
      }

      // Generated utility classes, which the shared page below needs too.
      if (request.method === 'GET' && url.pathname.startsWith(`${ASSET_PREFIX}/css.`)) {
        const stylesheet = respondStxAsset(url.pathname)
        if (stylesheet) return stylesheet
      }

      // The one page that opens without signing in. Its token names a thread
      // and is good for nothing else.
      const sharedThread = SHARED_THREAD_PATH.exec(url.pathname)
      if (sharedThread) {
        const headers: Record<string, string> = { 'cache-control': 'private, no-store', 'content-type': 'text/html; charset=utf-8', 'x-frame-options': 'DENY',
          'content-security-policy': "connect-src 'none'; form-action 'none'; frame-ancestors 'none'", 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex' }
        if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET' } })
        const session = engine.current.sessions.get(operationStores.sharedThreads.open(sharedThread[1]!) ?? 0)
        const thread = session ? sharedThreadView(session) : null
        srv.timeout(request, 30)
        return renderHarnessTemplate(join(appRoot, 'resources/views/buddy-shared-thread.stx'), { thread })
          .then(html => new Response(session ? renderSharedMessages(html, session) : html,
            { status: session ? 200 : 404, headers: thread?.working ? { ...headers, refresh: '10' } : headers }))
          .catch(() => new Response('Could not load this thread.', { status: 503, headers }))
      }

      // Commit a document on this origin before entering the workspace so
      // Strict cookies are available even after a cross-site navigation.
      const returningEnvironment = url.pathname === environmentReturnPath
      const resumingEnvironment = url.searchParams.get('resume') === '1'
      if ((returningEnvironment || url.pathname === environmentOpenPath) && request.method === 'GET') {
        const expected = url.searchParams.get('environment')
        if (expected !== null && !isEnvironmentId(expected))
          return environmentOpenError('The saved environment identity is invalid.', 400)
        const found = foundThread(url.searchParams)
        let destination = '/'
        if (returningEnvironment) destination = environmentsPath
        else if (expected) {
          destination = `${environmentVerifyPath}?environment=${expected}`
          if (resumingEnvironment) destination += '&resume=1'
          if (found) destination += '&thread=' + found.thread + (found.turn ? '&turn=' + found.turn : '')
        }
        return environmentEntryPage(destination, returningEnvironment || Boolean(expected && resumingEnvironment))
      }

      if (url.pathname === environmentVerifyPath && request.method === 'GET') {
        const expected = url.searchParams.get('environment')
        if (!isEnvironmentId(expected))
          return environmentOpenError('The saved environment identity is invalid.', 400)
        const allowed = access?.authenticate(request).ok ?? canManageDevices(request, url, srv?.requestIP(request)?.address ?? '')
        if (!allowed)
          return environmentOpenError(foundThread(url.searchParams) && !resumingEnvironment
            ? 'This browser is not signed in to this host. Pair it with this address to open the thread.'
            : 'This route no longer accepts your sign-in. Pair this address again to reconnect.', 401,
            resumingEnvironment ? 'sign-in-refused' : undefined)
        const descriptor = await getEnvironment().catch(() => null)
        if (!descriptor)
          return environmentOpenError('This host could not read its environment identity.', 503,
            resumingEnvironment ? 'identity-unavailable' : undefined)
        if (descriptor.environmentId !== expected)
          return environmentOpenError('This address now points to a different Buddy environment.', 409,
            resumingEnvironment ? 'different-environment' : undefined)
        const found = foundThread(url.searchParams)
        const entry = found ? '/s/' + found.thread + (found.turn ? '#turn-' + found.turn : '') : '/'
        if (resumingEnvironment) return environmentEntryPage(entry)
        return new Response(null, {
          status: 303,
          headers: { 'location': entry, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
        })
      }

      // Another host searching this one. It holds a key of its own, and these
      // two routes are the only ones that read it.
      if (access && (url.pathname === HOST_SEARCH_PATH || url.pathname === HOST_SEARCH_CONNECT_PATH))
        return respondToSearchingHost(operationStores.searchGrants, request, url, searchIdentity, searchProfile)

      // Everything below this line assumes the caller is allowed to be here.
      if (access) {
        // Liveness without disclosure: a tunnel or uptime check may ask whether
        // the process is up, but session and profile counts are not public.
        if (url.pathname === '/health' && !access.authenticate(request).ok)
          return Response.json({ ok: true })

        if (url.pathname === '/pair/new' && request.method === 'POST') {
          const headers = { 'cache-control': 'private, no-store' }
          if (!access.authenticate(request).ok)
            return Response.json({ error: 'not authorised to open pairing' }, { status: 401, headers })
          if (!canManageDevices(request, url, srv?.requestIP(request)?.address ?? ''))
            return Response.json({ error: 'open pairing on the Buddy host' }, { status: 403, headers })
          if (!request.body) return Response.json(access.openPairing(), { headers })
          const body = await request.json().catch(() => null)
          const origin = directOrigin(body?.address)
          if (!origin)
            return Response.json({ error: 'Enter an HTTP or HTTPS address without a path, query, or fragment.' }, { status: 400, headers })

          const descriptor = await getEnvironment().catch(() => null)
          if (!descriptor)
            return Response.json({ error: 'Environment identity unavailable. Clear the address to create a manual code.' }, { status: 503, headers })

          const pairing = access.openPairing()
          const link = new URL('/pair', origin)
          link.hash = new URLSearchParams({ code: pairing.code, environment: descriptor.environmentId }).toString()
          const href = link.href
          const qr = 'data:image/svg+xml,' + encodeURIComponent(toSvg(href))
          return Response.json({ ...pairing, link: href, qr }, { headers })
        }

        // A one-time handoff for a webview on this machine, which cannot set
        // a header on its first navigation the way the CLI can. Restricted to
        // *this host's* token, never a device's: a token in a URL ends up in
        // history and in whatever logs sit in front of the server, and the
        // local one is already readable by anything running as this user.
        const handoff = url.searchParams.get('token')
        if (handoff && access.authenticate(new Request(url, { headers: { authorization: `Bearer ${handoff}` } })).deviceId === 'local') {
          const clean = new URL(url)
          clean.searchParams.delete('token')
          // Redirected rather than served in place, so the token does not stay
          // in the address bar for the life of the window.
          return new Response(null, {
            status: 303,
            headers: { 'location': `${clean.pathname}${clean.search}`, 'set-cookie': sessionCookie(handoff, url.protocol === 'https:') },
          })
        }

        if (url.pathname === '/pair')
          return pairingResponse(request, url)

        const outcome = access.authenticate(request)
        if (!outcome.ok) {
          // A browser gets the pairing page rather than a bare 401, because the
          // person holding the phone needs somewhere to type the code.
          if (request.headers.get('accept')?.includes('text/html'))
            return new Response(pairingPage(null, pairingReturn(url.pathname + url.search)), { status: 401, headers: pairingHeaders })
          return Response.json({ error: 'this host requires pairing' }, { status: 401 })
        }
      }

      if (url.pathname === environmentDescriptorPath) {
        const headers = { 'cache-control': 'private, no-store' }
        const origin = request.headers.get('origin')
        const site = request.headers.get('sec-fetch-site')
        if (site === 'cross-site' || site === 'same-site' || (origin && origin !== url.origin)
          || (!access && !canManageDevices(request, url, srv?.requestIP(request)?.address ?? '')))
          return new Response(null, { status: 403, headers })
        if (request.method !== 'GET')
          return new Response(null, { status: 405, headers: { ...headers, allow: 'GET' } })
        return getEnvironment().then(
          descriptor => Response.json({ ...descriptor, label: hostLabel() }, { headers }),
          () => Response.json({ error: 'environment identity unavailable' }, { status: 503, headers }),
        )
      }

      if (url.pathname === '/ws') {
        const hostPrivileges = canUseHostPrivileges(request, url)
        if (!access && !hostPrivileges)
          return new Response('This Buddy host accepts same-origin loopback clients only.', { status: 403 })
        const upgraded = srv.upgrade(request, {
          data: {
            deviceId: access?.authenticate(request).deviceId ?? null,
            canUseHostPrivileges: hostPrivileges,
            canManageDevices: canManageDevices(request, url, srv?.requestIP(request)?.address ?? ''),
            subscriptions: new Set<number>(),
            catchingUp: new Map<number, HarnessEvent[]>(),
            cursors: new Map<number, number>(),
          },
        })
        return upgraded ? undefined : new Response('expected a websocket upgrade', { status: 426 })
      }

      if (url.pathname === '/composer-secrets') {
        if (!access && !canUseHostPrivileges(request, url)) return new Response(null, { status: 403 })
        const owner = access ? access.authenticate(request).deviceId : 'local'
        if (!owner) return new Response(null, { status: 401 })
        const peer = srv.requestIP(request)?.address ?? ''
        return composerSecrets.respond(request, url, {
          owner,
          canReadReferences: canManageDevices(request, url, peer),
          relayedOrigin: Boolean(access && matchesLoopbackTlsOrigin(request, url, peer)),
        })
      }

      if (url.pathname === '/composer-attachments' || url.pathname.startsWith('/composer-attachments/')) {
        if (!access && !canUseHostPrivileges(request, url)) return new Response(null, { status: 403 })
        const owner = access ? access.authenticate(request).deviceId : 'local'
        if (!owner) return new Response(null, { status: 401 })
        const relayed = Boolean(access && matchesLoopbackTlsOrigin(request, url, srv.requestIP(request)?.address ?? ''))
        return composerAttachments.respond(request, url, owner, relayed)
          .then(response => response ?? new Response(null, { status: 404 }))
      }

      const responseRoute = /^\/s\/([1-9]\d*)\/turns\/([1-9]\d*)\/response$/u.exec(url.pathname)
      if (responseRoute) {
        if (!access && !canUseHostPrivileges(request, url)) return new Response(null, { status: 403 })
        if (request.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } })
        const turn = engine.current.sessions.get(Number(responseRoute[1]))?.turns.find(turn => turn.id === Number(responseRoute[2]))
        if (!turn?.response) return new Response(null, { status: 404 })
        return new Response(turn.response, { headers: {
          'content-type': 'text/plain; charset=utf-8', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
        } })
      }

      const sharedLinks = /^\/s\/([1-9]\d*)\/shared-links$/u.exec(url.pathname)
      if (sharedLinks) {
        const headers = { 'cache-control': 'private, no-store' }
        if (!canManageDevices(request, url, srv.requestIP(request)?.address ?? '')) return new Response(null, { status: 403, headers })
        const sessionId = Number(sharedLinks[1])
        if (!engine.current.sessions.has(sessionId)) return new Response(null, { status: 404, headers })
        const { sharedThreads } = operationStores
        if (request.method === 'GET') return Response.json({ links: sharedThreads.list(sessionId) }, { headers })
        if (request.method === 'DELETE') {
          sharedThreads.end(sessionId, Number(url.searchParams.get('link')))
          return Response.json({ links: sharedThreads.list(sessionId) }, { headers })
        }
        if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'DELETE, GET, POST' } })
        const body = await readRepositoryInput(request, 1024)
        const hours = Number(body?.hours)
        if (!SHARED_THREAD_HOURS.includes(hours)) return Response.json({ error: 'Choose how long the link should work.' }, { status: 400, headers })
        const { token } = sharedThreads.create(sessionId, hours)
        return Response.json({ address: new URL('/shared/' + token, tunnel?.url ?? options.desktopTailnet?.status().origin ?? url.origin).href, links: sharedThreads.list(sessionId) }, { status: 201, headers })
      }

      const exportRoute = /^\/s\/([1-9]\d*)\/export$/u.exec(url.pathname)
      if (exportRoute) {
        if (!access && !canUseHostPrivileges(request, url)) return new Response(null, { status: 403 })
        if (request.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } })
        const session = engine.current.sessions.get(Number(exportRoute[1]))
        if (!session) return new Response(null, { status: 404 })
        const asJson = url.searchParams.get('format') === 'json'
        const bundle = exportThread(session, engine.current.workspaces.get(session.workspaceId)?.path)
        return new Response(asJson ? JSON.stringify(bundle, null, 2) : renderThreadMarkdown(bundle), { headers: {
          'content-type': asJson ? 'application/json' : 'text/markdown; charset=utf-8',
          'content-disposition': `attachment; filename="${safeExportFilename(bundle.thread.title, asJson ? 'json' : 'md')}"`,
          'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
        } })
      }

      const attachmentRoute = /^\/s\/([1-9]\d*)\/question-attachments(?:\/([a-f\d-]{36}))?$/u.exec(url.pathname)
      if (attachmentRoute) {
        if (!access && !canUseHostPrivileges(request, url)) return new Response(null, { status: 403 })
        const sessionId = Number(attachmentRoute[1])
        const session = engine.current.sessions.get(sessionId)
        if (!session) return new Response(null, { status: 404 })
        const id = attachmentRoute[2]
        if (request.method === 'GET' && id) {
          for (const turn of session.turns) {
            for (const input of turn.inputRequests ?? []) {
              const attachment = input.attachments?.find(file => file.id === id)
              if (attachment) {
                const file = Bun.file(attachments.path(sessionId, input.requestId, attachment))
                return file.exists().then(exists => exists ? new Response(file, { headers: {
                  'Content-Type': 'application/octet-stream',
                  'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(attachment.name).replace(/['()*]/gu, char => '%' + char.charCodeAt(0).toString(16))}`,
                  'Cache-Control': 'private, no-store',
                  'X-Content-Type-Options': 'nosniff',
                } }) : new Response(null, { status: 404 }))
              }
            }
          }
          return new Response(null, { status: 404 })
        }
        const origin = request.headers.get('origin')
        if (origin !== null && origin !== url.origin) return new Response(null, { status: 403 })
        const requestId = url.searchParams.get('request') ?? ''
        const owner = access?.authenticate(request).deviceId ?? 'local'
        if (request.method === 'GET' && !id) {
          const pending = session.pendingInputs.some(input => input.requestId === requestId)
          if (!pending) return Response.json([], { headers: { 'Cache-Control': 'private, no-store' } })
          return attachments.drafts(sessionId, requestId, owner)
            .then(files => Response.json(files, { headers: { 'Cache-Control': 'private, no-store' } }))
            .catch(() => Response.json([], { status: 500 }))
        }
        if (request.method === 'DELETE' && id) {
          return attachments.serialize(sessionId, requestId, async () => {
            if (session.pendingInputs.some(input => input.requestId === requestId))
              await attachments.removeDraft(sessionId, requestId, id, owner)
            return new Response(null, { status: 204 })
          }).catch(() => new Response(null, { status: 500 }))
        }
        if (request.method !== 'POST' || id) return new Response(null, { status: 405 })
        const questionId = url.searchParams.get('question') ?? ''
        const pending = session.pendingInputs.find(input => input.requestId === requestId)
        const question = pending?.questions.find(question => question.id === questionId)
        if (!question || !questionAllowsAttachments(question))
          return Response.json({ error: 'This question does not accept files.' }, { status: 409 })
        return attachments.upload(request, sessionId, requestId, questionId, owner, url.searchParams.get('name') ?? 'attachment')
          .then((attachment) => {
            if (!engine.current.sessions.get(sessionId)?.pendingInputs.some(input => input.requestId === requestId)) {
              pruneQuestionAttachments(sessionId)
              return Response.json({ error: 'This question is no longer pending.' }, { status: 409 })
            }
            return Response.json(attachment, { status: 201 })
          })
          .catch(cause => Response.json({ error: cause instanceof AttachmentError ? cause.message : 'Could not save this attachment.' }, {
            status: cause instanceof AttachmentError ? cause.status : 500,
          }))
      }

      const watchRoute = /^\/s\/([1-9]\d*)\/pull-request-watch$/u.exec(url.pathname)
      if (watchRoute) {
        const headers = { 'cache-control': 'private, no-store' }
        const site = request.headers.get('sec-fetch-site')
        const origin = request.headers.get('origin')
        if (site === 'cross-site' || site === 'same-site' || (origin !== null && origin !== url.origin)
          || !canUseHostPrivileges(request, url) || !isLoopbackHost(srv.requestIP(request)?.address ?? ''))
          return new Response(null, { status: 403, headers })
        if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })
        const input = await readRepositoryInput(request, 1024)
        const session = engine.current.sessions.get(Number(watchRoute[1]))
        const pull = session && typeof input?.repository === 'string' && typeof input.number === 'number'
          ? linkedPullRequest(session, { repository: input.repository, number: input.number }) : undefined
        if (!session || !pull || typeof input?.watching !== 'boolean')
          return Response.json({ error: 'This pull request is no longer linked to the thread.' }, { status: 409, headers })
        if (input.watching) await pullRequestWatcher.start(session.id, pull)
        else pullRequestWatcher.stop(session.id, pull)
        return Response.json({ watching: input.watching }, { headers })
      }

      const gitRoute = /^\/s\/([1-9]\d*)\/git\/(init|commit|pull|push|pull-request|pull-request-checks)$/u.exec(url.pathname)
      const gitProjectInit = /^\/projects\/([1-9]\d*)\/git\/init$/u.exec(url.pathname)
      if (gitRoute || gitProjectInit) {
        if (!isLoopbackHost(srv.requestIP(request)?.address ?? '')) return new Response(null, { status: 403 })
        const scope = gitRoute ? { sessionId: Number(gitRoute[1]) } : { workspaceId: Number(gitProjectInit![1]) }
        const action = (gitRoute?.[2] ?? 'init') as RepositoryAction
        return respondRepositoryAction(request, url, scope, action, seconds => srv.timeout(request, seconds ?? 150))
      }

      const diffRoute = /^\/s\/(\d+)\/diff(?:\/(options|context|turn-files|status|repositories))?$/u.exec(url.pathname)
      if (request.method === 'GET' && diffRoute) {
        if (!access && !canUseHostPrivileges(request, url)) return new Response(null, { status: 403 })
        const id = Number(diffRoute[1])
        const session = engine.current.sessions.get(id)
        const path = await sessionWorkspacePath(engine.current, id, options.workspacePath)
        const workspace = session && engine.current.workspaces.get(session.workspaceId)
        return renderWorkspaceReview(path, url, diffRoute[2], session, Boolean(workspace?.trusted && !workspace.scratch),
          canUseHostPrivileges(request, url) && isLoopbackHost(srv.requestIP(request)?.address ?? ''))
      }

      const projectScriptsRoute = /^\/s\/([1-9]\d*)\/(project-scripts|project-setup|project-settlement)$/u.exec(url.pathname)
      if (projectScriptsRoute) {
        const headers = { 'cache-control': 'private, no-store' }
        const fetchSite = request.headers.get('sec-fetch-site')
        if (!canUseHostPrivileges(request, url) || !isLoopbackHost(srv.requestIP(request)?.address ?? '')
          || fetchSite === 'cross-site' || fetchSite === 'same-site') return new Response(null, { status: 403, headers })
        const session = engine.current.sessions.get(Number(projectScriptsRoute[1]))
        if (!session) return new Response(null, { status: 404, headers })
        const params = new URLSearchParams({ session: String(session.id) })
        const scope: ProjectSetupScope | null = session.worktreePath
          ? { sessionId: session.id, workspaceId: session.workspaceId, checkout: session.worktreePath }
          : null
        if (projectScriptsRoute[2] === 'project-settlement') {
          if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET' } })
          const receipt = scope && await workspaceFileRoot(params) ? projectSetup.latestSettlement(scope) : null
          if (!receipt) return Response.json(null, { headers })
          const output = terminals.projectJobTail(receipt)
          // Checkout verification can still be running before the PTY is attachable.
          const status = receipt.status === 'running' && output === undefined ? 'pending' : receipt.status
          return Response.json({
            name: receipt.name, resumeKey: receipt.resumeKey, status, exitCode: receipt.exitCode,
            output: output ?? '',
          }, { headers })
        }
        if (projectScriptsRoute[2] === 'project-setup') {
          if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET' } })
          const receipt = scope && await workspaceFileRoot(params) ? projectSetup.read(scope) : null
          const script = receipt && projectScripts.get(session.workspaceId, receipt.scriptId)
          return Response.json(receipt && {
            name: receipt.name, resumeKey: receipt.resumeKey, status: receipt.status, exitCode: receipt.exitCode,
            blocking: Boolean(receipt.wait),
            output: scope ? terminals.projectJobTail({ ...scope, resumeKey: receipt.resumeKey }) ?? '' : '',
            retry: Boolean(script && script.runOnWorktreeCreate),
            previewUrl: script?.autoOpenPreview ? script.previewUrl : '',
          }, { headers })
        }
        return respondProjectScripts(request, projectScripts, session.workspaceId, () => workspaceFileRoot(params), (action) => {
          const active = engine.current.sessions.get(session.id)
          if (!scope || active?.worktreePath !== scope.checkout || active.navigation?.archivedAt || isTurnActive(active.state)) return false
          const receipt = projectSetup.read(scope)
          return Boolean(receipt && projectSetup.resolve(scope, action, projectScripts.get(scope.workspaceId, receipt.scriptId)))
        })
      }

      const previewBrowserRoute = /^\/s\/([1-9]\d*)\/preview-browser(?:\/([0-9a-f-]{36}))?$/u.exec(url.pathname)
      if (previewBrowserRoute) {
        const headers = { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' }
        const error = (status: number, message: string) => Response.json({ error: message }, { status, headers })
        const origin = request.headers.get('origin')
        const site = request.headers.get('sec-fetch-site')
        const relayed = matchesLoopbackTlsOrigin(request, url, srv.requestIP(request)?.address ?? '')
        if (site === 'cross-site' || site === 'same-site' || (origin !== null && origin !== url.origin && !relayed))
          return error(403, 'Open this preview from the Buddy Browser pane.')
        const deviceId = access ? access.authenticate(request).deviceId : 'local'
        if (!deviceId) return error(401, 'Pair with the Buddy host to view a preview.')
        if (deviceId === 'local' && !canManageDevices(request, url, srv.requestIP(request)?.address ?? ''))
          return error(403, 'Open this preview from the Buddy host or a paired device.')
        const tokenHash = deviceId === 'local' ? undefined : engine.current.devices.get(deviceId)?.tokenHash
        const authorised = () => deviceId === 'local'
          || Boolean(tokenHash && engine.current.devices.get(deviceId)?.tokenHash === tokenHash)
        if (!authorised()) return error(401, 'This device has lost access to the preview.')
        if (!previewBrowser) return error(503, 'Configure Chromium on the Buddy host to use server previews.')
        const session = engine.current.sessions.get(Number(previewBrowserRoute[1]))
        if (!session || !previewScopeAvailable(session.workspaceId, session.id))
          return error(404, 'This thread has no trusted preview scope.')
        const scope = { sessionId: session.id, workspaceId: session.workspaceId, deviceId, tokenHash }
        const id = previewBrowserRoute[2]
        const browserProfileOwner = engine.current.workspaces.get(session.workspaceId)?.profileId
        if (browserProfileOwner === undefined) return error(404, 'This thread has no trusted preview scope.')
        try {
          if (!id && request.method === 'GET') {
            if (url.searchParams.get('servers') !== '1')
              return Response.json({ status: 'ready', browserProfiles: await previewProfiles.list(browserProfileOwner) }, { headers })
            const inventory = await threadPreviewServers(scope.workspaceId, scope.sessionId)
            if (!authorised()) return error(401, 'This device has lost access to the preview.')
            if (!previewScopeAvailable(scope.workspaceId, scope.sessionId)) return error(404, 'The preview scope closed.')
            return Response.json(inventory, { headers })
          }
          if (!id && request.method === 'POST') {
            srv.timeout(request, 45)
            const raw = await readRepositoryBody(request, 8192)
            let form
            try { form = raw ? JSON.parse(raw) : null }
            catch { return error(400, 'Enter a preview address.') }
            const viewport = parsePreviewBrowserSize(form?.viewport)
            if (form?.viewport !== undefined && !viewport) return error(400, 'Invalid preview dimensions.')
            const inventory = await threadPreviewServers(scope.workspaceId, scope.sessionId)
            if (!authorised()) return error(401, 'This device has lost access to the preview.')
            if (inventory.status === 'unavailable') return error(503, 'The host could not verify its development servers. Try again.')
            const destination = previewBrowserDestination(form?.url, inventory.servers)
            if (!destination || !previewScopeAvailable(scope.workspaceId, scope.sessionId))
              return error(404, 'Choose a running development server for this thread.')
            const browserProfile = { owner: browserProfileOwner, id: await previewProfiles.resolve(browserProfileOwner, form?.browserProfile) }
            const opened = await previewBrowser.open(scope, destination, viewport, browserProfile)
            if (!authorised() || !previewScopeAvailable(scope.workspaceId, scope.sessionId) || request.signal.aborted) {
              await previewBrowser.close(opened, scope)
              if (!authorised()) return error(401, 'This device has lost access to the preview.')
              return error(404, 'The preview scope closed.')
            }
            return Response.json({ id: opened }, { status: 201, headers })
          }
          if (id && request.method === 'GET') {
            const frame = await previewBrowser.frame(id, scope)
            if (!authorised()) return error(401, 'This device has lost access to the preview.')
            if (!previewScopeAvailable(scope.workspaceId, scope.sessionId)) return error(404, 'The preview scope closed.')
            const navigation = previewBrowser.navigation(id, scope)
            return new Response(frame, { headers: {
              ...headers, 'content-type': 'image/jpeg',
              ...(navigation && { 'x-harness-preview-navigation': JSON.stringify(navigation) }),
            } })
          }
          if (id && request.method === 'PATCH') {
            const raw = await readRepositoryBody(request, 16_384)
            let input
            try { input = raw ? parsePreviewBrowserInput(JSON.parse(raw)) : undefined }
            catch { return error(400, 'Invalid preview input.') }
            if (!input) return error(400, 'Invalid preview input.')
            if (!authorised()) return error(401, 'This device has lost access to the preview.')
            if (!previewScopeAvailable(scope.workspaceId, scope.sessionId)) return error(404, 'The preview scope closed.')
            if (request.signal.aborted) return error(400, 'The preview input was cancelled.')
            const selection = await previewBrowser.interact(id, scope, input)
            if (!authorised()) return error(401, 'This device has lost access to the preview.')
            if (!previewScopeAvailable(scope.workspaceId, scope.sessionId)) return error(404, 'The preview scope closed.')
            if (selection) return new Response(selection.image, { headers: {
              ...headers, 'content-type': 'image/jpeg', 'x-harness-preview-element': JSON.stringify(selection.element),
            } })
            return new Response(null, { status: 204, headers })
          }
          if (id && request.method === 'DELETE') {
            await previewBrowser.close(id, scope)
            return new Response(null, { status: 204, headers })
          }
          return new Response(null, { status: 405, headers: { ...headers, allow: id ? 'GET, PATCH, DELETE' : 'GET, POST' } })
        }
        catch (cause) {
          if (!authorised()) return error(401, 'This device has lost access to the preview.')
          if (cause instanceof PreviewBrowserError || cause instanceof PreviewProfileError) return error(cause.status, cause.message)
          throw cause
        }
      }

      const previewServersRoute = /^\/s\/([1-9]\d*)\/preview-servers$/u.exec(url.pathname)
      if (previewServersRoute) {
        const headers = { 'cache-control': 'private, no-store' }
        const fetchSite = request.headers.get('sec-fetch-site')
        if (!canUseHostPrivileges(request, url) || !isLoopbackHost(srv.requestIP(request)?.address ?? '')
          || fetchSite === 'cross-site' || fetchSite === 'same-site') return new Response(null, { status: 403, headers })
        if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET' } })
        const session = engine.current.sessions.get(Number(previewServersRoute[1]))
        if (!session || !engine.current.workspaces.has(session.workspaceId)) return new Response(null, { status: 404, headers })
        const result = await threadPreviewServers(session.workspaceId, session.id)
        const current = engine.current.sessions.get(session.id)
        if (!current || current.workspaceId !== session.workspaceId) return new Response(null, { status: 404, headers })
        return Response.json(result, { headers })
      }

      const previewTunnelRoute = /^\/s\/([1-9]\d*)\/preview-tunnel$/u.exec(url.pathname)
      if (previewTunnelRoute) {
        const headers = { 'cache-control': 'private, no-store' }
        // Only a paired client presenting a bearer can request a raw forward.
        // Browser cookies alone can never open one.
        const bearer = request.headers.get('authorization')
        const origin = request.headers.get('origin')
        if (!access || !bearer?.startsWith('Bearer ') || (origin !== null && origin !== url.origin))
          return new Response(null, { status: 403, headers })
        const deviceId = access.authenticate(request).deviceId
        if (!deviceId) return new Response(null, { status: 401, headers })
        if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET' } })
        const rawPort = url.searchParams.get('port')
        const enumerate = rawPort === null && !request.headers.has('upgrade')
        const port = Number(rawPort)
        if (!enumerate && (!rawPort || !/^\d{1,5}$/u.test(rawPort) || port < 1 || port > 65535)) return new Response(null, { status: 400, headers })
        const id = Number(previewTunnelRoute[1])
        const session = engine.current.sessions.get(id)
        if (!session || !previewScopeAvailable(session.workspaceId, id)) return new Response(null, { status: 404, headers })
        const result = await threadPreviewServers(session.workspaceId, id)
        if (access.authenticate(request).deviceId !== deviceId) return new Response(null, { status: 401, headers })
        if (!previewScopeAvailable(session.workspaceId, id)) return new Response(null, { status: 404, headers })
        if (enumerate) {
          const ports = new Map<number, string>()
          for (const server of result.servers) {
            const target = previewTunnelDestination(server.url)
            if (target && !ports.has(target.port)) ports.set(target.port, server.label)
          }
          return Response.json({
            status: result.status,
            ports: [...ports].sort(([left], [right]) => left - right).map(([port, label]) => ({ port, label })),
          } satisfies PreviewForwardInventory, { headers })
        }
        const target = result.servers.map(server => previewTunnelDestination(server.url)).find(target => target?.port === port)
        if (!target) return Response.json({ error: 'This port is not a running preview for the selected thread.' }, { status: 404, headers })
        if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return new Response(null, { status: 204, headers })
        const upgraded = srv.upgrade(request, {
          data: {
            previewTunnel: { ...target, workspaceId: session.workspaceId, sessionId: id, deviceId, tokenHash: engine.current.devices.get(deviceId)?.tokenHash },
            deviceId,
            canUseHostPrivileges: false,
            canManageDevices: false,
            subscriptions: new Set<number>(),
            catchingUp: new Map<number, HarnessEvent[]>(),
            cursors: new Map<number, number>(),
          },
        })
        return upgraded ? undefined : new Response(null, { status: 426, headers })
      }

      // Shared page assets. Checked before the page routes because their
      // paths are fixed and a render must never shadow them.
      if (url.pathname === TRANSCRIPT_HIGHLIGHT_WORKER) return respondTranscriptHighlightWorker(request)
      if (url.pathname === CODE_EDITOR_ASSET) return respondCodeEditorAsset(request)
      // A page kept open across a host restart may request its old URL before
      // the first HTML navigation. Content addressing still checks the build.
      if (/^\/_stx\/(?:codec\.[0-9a-f]{1,8}|native-probe\.[0-9a-f]{16})\.js$/u.test(url.pathname))
        await loadBrowserAssets()
      const asset = respondStxAsset(url.pathname) ?? assetCache.respond(url.pathname)
      if (asset) return asset

      if (url.pathname === '/workspace-editor') {
        const headers = { 'cache-control': 'private, no-store' }
        if (!canUseHostPrivileges(request, url) || !isLoopbackHost(srv?.requestIP(request)?.address ?? ''))
          return Response.json({ error: 'Open the workspace on the Buddy host to launch an editor.' }, { status: 403, headers })
        if (request.method !== 'GET' && request.method !== 'POST')
          return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, POST' } })
        const root = await workspaceFileRoot(url.searchParams)
        if (!root) return Response.json({ error: 'Open a trusted workspace to launch an editor.' }, { status: 404, headers })
        return respondWorkspaceEditor(root, url, request.method)
      }

      if (request.method === 'GET' && url.pathname === '/workspace-repositories') {
        if (!access && !canUseHostPrivileges(request, url)) return new Response(null, { status: 403 })
        const headers = { 'cache-control': 'private, no-store' }
        const root = await workspaceFileRoot(url.searchParams)
        if (!root) return Response.json({ error: 'Project repositories are unavailable.' }, { status: 404, headers })
        return Promise.all([isWorkspaceGitRoot(root), scanProjectRepositories(root), projectWorktreeLayout(root)])
          .then(([hasProjectRepository, repositories, layout]) => Response.json({
            hasProjectRepository, repositories, requiresProjectCommand: Boolean(layout),
            canStartWorktree: layout ? canUseHostPrivileges(request, url) : hasProjectRepository || repositories.length > 0,
          }, { headers }))
          .catch(() => Response.json({ error: 'Could not read project repositories.' }, { status: 503, headers }))
      }

      if (url.pathname === '/outside-agents') {
        if (!canManageDevices(request, url, srv.requestIP(request)?.address ?? ''))
          return Response.json({ error: 'Open Buddy on its own computer to change which agents use it.' }, { status: 403 })
        return respondOutsideAgents(operationStores.outsideAgents, request, url, {
          reachable: access !== null, profileExists: id => engine.current.profiles.has(id), sites: id => webhooks.sites(id),
          address: new URL(outsideAgentsPath, tunnel?.url ?? options.desktopTailnet?.status().origin ?? url.origin).href,
        })
      }

      if (url.pathname === '/search-hosts') {
        if (!canManageDevices(request, url, srv.requestIP(request)?.address ?? ''))
          return Response.json({ error: 'Open Buddy on its own computer to change which hosts search it.' }, { status: 403 })
        srv.timeout(request, 30)
        return respondSearchSettings(operationStores.searchGrants, searchHosts, request, url, {
          reachable: access !== null, profileExists: id => engine.current.profiles.has(id), self: searchIdentity,
        })
      }

      if (url.pathname === '/threads/search/hosts' && request.method === 'GET') {
        if (!access && !canUseHostPrivileges(request, url)) return new Response(null, { status: 403 })
        const query = (url.searchParams.get('q') ?? '').trim().slice(0, 120)
        const hosts = query ? await searchHosts.search(Number(url.searchParams.get('profile')), query, request.signal) : []
        return Response.json({ hosts }, { headers: { 'cache-control': 'private, no-store' } })
      }

      if (url.pathname === '/browser-profiles') {
        if (!canManageDevices(request, url, srv.requestIP(request)?.address ?? ''))
          return Response.json({ error: 'Open Buddy on its own computer to change browser profiles.' }, { status: 403 })
        srv.timeout(request, 30)
        return respondBrowserProfiles(previewProfiles, previewBrowser, request, url, id => engine.current.profiles.has(id))
      }

      if (url.pathname === '/issue-trackers') {
        if (!canManageDevices(request, url, srv.requestIP(request)?.address ?? ''))
          return Response.json({ error: 'Open Buddy on its own computer to connect issue trackers.' }, { status: 403 })
        srv.timeout(request, 30)
        return respondIssueTrackers(issueTrackerAccounts, () => engine.current,
          command => engine.dispatchInternal({ id: crypto.randomUUID(), at: Date.now(), command }), request, url)
      }

      if (url.pathname.startsWith('/threads/apps/')) {
        if (!access && !canUseHostPrivileges(request, url)) return new Response(null, { status: 403 })
        srv.timeout(request, 150)
        return respondMcpApp(operationStores.mcpApps, id => runtime.mcpApps(id), request, url, id => engine.current.sessions.has(id))
      }

      if (url.pathname === '/threads/mcp-sign-in') {
        // It stores a credential for the agent, as an agent's own sign-in does.
        if (!canManageDevices(request, url, srv.requestIP(request)?.address ?? ''))
          return Response.json({ error: 'Open Buddy on its own computer to sign in.' }, { status: 403 })
        return respondMcpSignIn(runtime, request, url)
      }

      if (request.method === 'GET' && url.pathname === '/threads/commands') {
        if (!access && !canUseHostPrivileges(request, url)) return new Response(null, { status: 403 })
        const sessionId = Number(url.searchParams.get('session'))
        const headers = { 'cache-control': 'private, no-store' }
        if (!engine.current.sessions.has(sessionId)) return new Response(null, { status: 404, headers })
        return Response.json({ commands: runtime.availableCommands(sessionId), skills: runtime.availableSkills(sessionId) }, { headers })
      }

      if (request.method === 'GET' && /^\/workspace-files\/(?:search|tree|preview|content|download|terminal-target)$/u.test(url.pathname)) {
        if (!access && !canUseHostPrivileges(request, url)) return new Response(null, { status: 403 })
        const headers = { 'cache-control': 'private, no-store' }
        const root = await workspaceFileRoot(url.searchParams)
        if (!root) return Response.json({ error: 'Workspace files are unavailable.' }, { status: 404, headers })
        const response = url.pathname === '/workspace-files/search'
          ? searchWorkspaceFiles(root, url.searchParams.get('q') ?? '', {
              refresh: url.searchParams.get('refresh') === '1', folders: url.searchParams.get('folders') === '1',
            })
            .then(results => Response.json({ results }, { headers }))
          : respondWorkspaceFile(root, url, request)
        return response.catch(() => Response.json({ error: 'Could not read workspace files.' }, { status: 503, headers }))
      }

      if ((request.method === 'PUT' || request.method === 'POST') && url.pathname === '/workspace-files/content') {
        const headers = { 'cache-control': 'private, no-store' }
        const origin = request.headers.get('origin')
        const site = request.headers.get('sec-fetch-site')
        if (site === 'cross-site' || site === 'same-site' || (origin !== null && origin !== url.origin)
          || (!access && (!canUseHostPrivileges(request, url) || !isLoopbackHost(srv.requestIP(request)?.address ?? ''))))
          return new Response(null, { status: 403, headers })
        const root = await workspaceFileRoot(url.searchParams)
        if (!root) return Response.json({ error: 'Workspace files are unavailable.' }, { status: 404, headers })
        return request.method === 'POST' ? createWorkspaceFile(root, url, request) : saveWorkspaceFile(root, url, request)
      }

      if (url.pathname === '/threads') {
        const headers = { 'cache-control': 'private, no-store', 'content-type': 'text/html; charset=utf-8',
          'content-security-policy': "frame-ancestors 'none'; form-action 'self'", 'x-frame-options': 'DENY', 'referrer-policy': 'same-origin' }
        if (request.method !== 'GET' && request.method !== 'POST')
          return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, POST' } })
        const origin = request.headers.get('origin')
        const site = request.headers.get('sec-fetch-site')
        if ((!access && (!canUseHostPrivileges(request, url) || !isLoopbackHost(srv.requestIP(request)?.address ?? '')))
          || (request.method === 'POST' && (site === 'cross-site' || site === 'same-site' || (origin !== null && origin !== url.origin))))
          return new Response(null, { status: 403, headers })
        const render = async (result: ThreadsResult | undefined, status = 200) => {
          const view = threadsWorkspace(engine.current, url.searchParams, operationStores.threadTags)
          const html = await renderHarnessTemplate(join(appRoot, 'resources/views/buddy-threads.stx'),
            { ...view, result, attentionCodecUrl: (await loadBrowserAssets()).codecUrl })
          return new Response(html, { status, headers })
        }
        if (request.method === 'GET') return render(threadsResult(url.searchParams))
        if (request.headers.get('content-type')?.split(';')[0] !== 'application/x-www-form-urlencoded')
          return new Response(null, { status: 415, headers })
        const raw = await readRepositoryBody(request, 16_384)
        if (access && !access.authenticate(request).ok) return new Response(null, { status: 401, headers })
        const result = raw === null ? null : await organizeThreads(engine.current, Number(url.searchParams.get('profile')),
          operationStores.threadTags, new URLSearchParams(raw), envelope => engine.dispatch(envelope))
        if (!result) return new Response('Choose threads and an action, then try again.', { status: 400, headers })
        if (result.failures.length || !result.changed) return render(result, 422)
        const target = new URLSearchParams(url.searchParams)
        target.set('changed', String(result.changed))
        target.set('did', result.action)
        return new Response(null, { status: 303, headers: { ...headers, location: '/threads?' + target } })
      }

      if (url.pathname === '/threads/open' && request.method === 'POST') {
        const headers = { 'cache-control': 'private, no-store' }
        const origin = request.headers.get('origin')
        const site = request.headers.get('sec-fetch-site')
        if (site === 'cross-site' || site === 'same-site' || (origin !== null && origin !== url.origin)
          || (!access && (!canUseHostPrivileges(request, url) || !isLoopbackHost(srv.requestIP(request)?.address ?? ''))))
          return new Response(null, { status: 403, headers })
        const input = await readRepositoryInput(request, 2048)
        const profileId = input?.profileId
        const sessionId = input?.sessionId
        if (typeof profileId !== 'number' || !Number.isSafeInteger(profileId)
          || typeof sessionId !== 'number' || !Number.isSafeInteger(sessionId)
          || (input?.query !== undefined && (typeof input.query !== 'string' || input.query.length > 120)))
          return new Response(null, { status: 400, headers })
        if (access && !access.authenticate(request).ok) return new Response(null, { status: 401, headers })
        const session = engine.current.sessions.get(sessionId)
        if (!session || session.navigation?.archivedAt || engine.current.workspaces.get(session.workspaceId)?.profileId !== profileId)
          return new Response(null, { status: 404, headers })
        threadSearchHistory.record(profileId, sessionId, Date.now(), threadSearchPickQuery(typeof input?.query === 'string' ? input.query : ''))
        return new Response(null, { status: 204, headers })
      }

      if (url.pathname === '/threads/search' && request.method === 'GET') {
        if (!access && !canUseHostPrivileges(request, url)) return new Response(null, { status: 403 })
        const profileId = Number(url.searchParams.get('profile'))
        const query = url.searchParams.get('q') ?? ''
        const current = Number(url.searchParams.get('session')) || undefined
        const mode = url.searchParams.get('mode')
        let results: ReturnType<typeof searchThreads> = []
        if (mode === 'mention') {
          const session = current === undefined ? undefined : engine.current.sessions.get(current)
          const scopedProfile = session && engine.current.workspaces.get(session.workspaceId)?.profileId
          if (current === undefined || scopedProfile === profileId)
            results = searchThreadMentions(engine.current, profileId, query, current)
        }
        else if (engine.current.profiles.has(profileId)) {
          if (query.trim())
            results = searchThreads(engine.current, profileId, query, threadSearchHistory.read(profileId), Date.now(), mode === 'palette',
              terms => threadMessageIndex.candidates(engine.current, terms))
          else if (mode === 'recent')
            results = recentSearchThreads(engine.current, profileId, current, threadSearchHistory.read(profileId))
        }
        return Response.json({ results }, {
          headers: { 'cache-control': 'no-store' },
        })
      }

      // Driver availability, for the composer's agent picker. Probes spawn
      // provider CLIs, so results are held briefly — a dropdown opened twice
      // should not fork ten processes.
      if (url.pathname === '/providers/kiro-key') {
        const site = request.headers.get('sec-fetch-site')
        if (site === 'cross-site' || site === 'same-site' || !canUseHostPrivileges(request, url)
          || !isLoopbackHost(srv.requestIP(request)?.address ?? ''))
          return new Response(null, { status: 403, headers: { 'cache-control': 'private, no-store' } })
        const profileId = Number(url.searchParams.get('profile'))
        if (!engine.current.profiles.has(profileId))
          return Response.json({ error: 'Choose a Buddy profile.' }, { status: 404, headers: { 'cache-control': 'private, no-store' } })
        return respondKiroAccounts(request, url, profileId, databasePath, savedProviders, kiroCredentials)
      }

      // Agents someone added by the command that starts them. Host-only: this
      // names a program for the host to run.
      if (url.pathname === '/providers/custom') {
        const site = request.headers.get('sec-fetch-site')
        const headers = { 'cache-control': 'private, no-store' }
        if (site === 'cross-site' || site === 'same-site' || !canUseHostPrivileges(request, url)
          || !isLoopbackHost(srv.requestIP(request)?.address ?? ''))
          return new Response(null, { status: 403, headers })
        const profileId = Number(url.searchParams.get('profile'))
        if (!engine.current.profiles.has(profileId))
          return Response.json({ error: 'Choose a Buddy profile.' }, { status: 404, headers })
        if (request.method === 'DELETE') {
          const accountId = Number(url.searchParams.get('account'))
          if (!savedProviders.has(accountId, profileId, 'acp') || !removeSavedProvider(databasePath, profileId, accountId))
            return Response.json({ error: 'That agent is no longer saved in this profile.' }, { status: 404, headers })
          return Response.json({ account: accountId }, { headers })
        }
        if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST, DELETE' } })
        const body = await readRepositoryInput(request, 8192)
        try {
          const [binaryPath, ...agentArgs] = splitCommandLine(typeof body?.command === 'string' ? body.command : '')
          const account = addSavedProvider(databasePath, profileId, { kind: 'acp', name: typeof body?.name === 'string' ? body.name : '', binaryPath, agentArgs })
          return Response.json({ account }, { status: 201, headers })
        }
        catch (error) {
          return Response.json({ error: error instanceof Error ? error.message : 'Could not save this agent on this host.' }, { status: 400, headers })
        }
      }

      // Turning a saved account on or off. A host-only write, like the Kiro
      // keys above: a paired client reads the catalog and sees the state, but
      // which accounts this host may launch stays with the host.
      if (url.pathname === '/providers/enabled') {
        const site = request.headers.get('sec-fetch-site')
        const headers = { 'cache-control': 'private, no-store' }
        if (site === 'cross-site' || site === 'same-site' || !canUseHostPrivileges(request, url)
          || !isLoopbackHost(srv.requestIP(request)?.address ?? ''))
          return new Response(null, { status: 403, headers })
        if (request.method !== 'POST') return new Response(null, { status: 405, headers })
        const profileId = Number(url.searchParams.get('profile'))
        if (!engine.current.profiles.has(profileId))
          return Response.json({ error: 'Choose a Buddy profile.' }, { status: 404, headers })
        const body = await readRepositoryInput(request, 1024)
        const accountId = Number(body?.account)
        const enabled = body?.enabled
        if (!Number.isSafeInteger(accountId) || accountId <= 0 || typeof enabled !== 'boolean')
          return Response.json({ error: 'Choose a saved provider account to turn on or off.' }, { status: 400, headers })
        try {
          if (!setSavedProviderEnabled(databasePath, profileId, accountId, enabled))
            return Response.json({ error: 'That provider account is no longer saved in this profile.' }, { status: 404, headers })
        }
        catch {
          return Response.json({ error: 'Could not save the provider account on this host.' }, { status: 500, headers })
        }
        return Response.json({ account: accountId, enabled }, { headers })
      }

      // Renaming a saved account. Host-only for the same reason the toggle
      // is: the name decides which account the host launches when one is
      // attached again, so a paired client reads it and does not set it.
      if (url.pathname === '/providers/name') {
        const site = request.headers.get('sec-fetch-site')
        const headers = { 'cache-control': 'private, no-store' }
        if (site === 'cross-site' || site === 'same-site' || !canUseHostPrivileges(request, url)
          || !isLoopbackHost(srv.requestIP(request)?.address ?? ''))
          return new Response(null, { status: 403, headers })
        if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })
        const profileId = Number(url.searchParams.get('profile'))
        if (!engine.current.profiles.has(profileId))
          return Response.json({ error: 'Choose a Buddy profile.' }, { status: 404, headers })
        const body = await readRepositoryInput(request, 1024)
        const accountId = Number(body?.account)
        const requested = body?.name
        if (!Number.isSafeInteger(accountId) || accountId <= 0 || typeof requested !== 'string')
          return Response.json({ error: 'Choose a saved provider account to rename.' }, { status: 400, headers })
        try {
          if (!renameSavedProvider(databasePath, profileId, accountId, requested))
            return Response.json({ error: 'That provider account is no longer saved in this profile.' }, { status: 404, headers })
        }
        catch (error) {
          // The store states what is wrong with the name it was given; only an
          // unexpected failure is reported as the host's.
          const message = error instanceof Error && error.message ? error.message : 'Could not save the provider account on this host.'
          const refused = message.startsWith('Enter an account name') || message.startsWith('Another account')
          return Response.json({ error: message }, { status: refused ? 400 : 500, headers })
        }
        return Response.json({ account: accountId, name: requested.trim() }, { headers })
      }

      // Disconnecting a managed ChatGPT plan. Host-only for the same reason
      // the catalog hides these accounts from paired clients: the credential
      // lives on this host and nobody else gets to spend or revoke it.
      if (url.pathname === '/providers/chatgpt') {
        const site = request.headers.get('sec-fetch-site')
        const headers = { 'cache-control': 'private, no-store' }
        if (site === 'cross-site' || site === 'same-site' || !canUseHostPrivileges(request, url)
          || !isLoopbackHost(srv.requestIP(request)?.address ?? ''))
          return new Response(null, { status: 403, headers })
        if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })
        const profileId = Number(url.searchParams.get('profile'))
        if (!engine.current.profiles.has(profileId))
          return Response.json({ error: 'Choose a Buddy profile.' }, { status: 404, headers })
        const body = await readRepositoryInput(request, 1024)
        const accountId = Number(body?.account)
        if (!Number.isSafeInteger(accountId) || accountId <= 0 || body?.action !== 'disconnect')
          return Response.json({ error: 'Choose a ChatGPT plan account to disconnect.' }, { status: 400, headers })
        const clientId = savedProviders.list(profileId).find(account => account.id === accountId)?.launch.chatGptClientId
        if (!clientId)
          return Response.json({ error: 'Choose a ChatGPT plan account in this profile.' }, { status: 404, headers })
        try {
          const result = await disconnectManagedChatGpt({
            threads: accountThreads(engine.current, profileId, accountId),
            stopThread: async (sessionId) => {
              const stop = await engine.dispatchInternal({
                id: `chatgpt_disconnect_${accountId}_${sessionId}_${crypto.randomUUID()}`,
                at: Date.now(),
                command: { type: 'session.stop', sessionId },
              })
              broadcast(stop.events)
              await runtime.stopSession(sessionId)
            },
            signOut: () => chatGptCredentials.signOut(clientId),
          })
          return Response.json({ account: accountId, ...result }, { headers })
        }
        catch {
          return Response.json({ error: 'Could not disconnect the ChatGPT plan on this host.' }, { status: 500, headers })
        }
      }

      if (url.pathname === '/drivers') {
        // Every installed agent answers for itself, which a busy computer can stretch past the default ten seconds.
        srv?.timeout(request, 60)
        const workspaceId = Number(url.searchParams.get('workspace'))
        const workspace = engine.current.workspaces.get(workspaceId)
        const profile = engine.current.profiles.get(workspace?.profileId ?? Number(url.searchParams.get('profile')))
        const scratchDraft = workspaceId === 0 && url.searchParams.get('scope') === 'scratch'
        const accountProfileId = workspace?.trusted ? workspace.profileId : scratchDraft ? profile?.id : undefined
        const accountProjectPath = workspace?.trusted ? workspace.path : undefined
        const workspacePath = workspace?.trusted && !workspace.scratch ? workspace.path : tmpdir()
        const includeModels = url.searchParams.get('models') === '1'
        const catalogWorkspace = includeModels
          ? workspace?.trusted ? workspace : scratchDraft ? { id: 0, profileId: profile?.id ?? 0, path: workspacePath } : undefined
          : undefined
        // An agent someone just signed in to, or a Kiro key they just changed.
        const refreshKind = url.searchParams.get('refresh')
        const includeUsage = url.searchParams.get('usage') === '1'
        const hostPrivileges = canUseHostPrivileges(request, url)
        if (includeUsage && !hostPrivileges)
          return new Response(null, { status: 403, headers: { 'cache-control': 'no-store' } })

        const probeOptions = (kind: DriverKind) => ({ includeModels, includeUsage: includeUsage && kind === 'codex' })
        const drivers = Promise.all(driverKinds().filter(kind => kind !== 'acp').map(async kind => ({
          kind,
          ...await probeDriver(kind, { workspacePath }, probeOptions(kind), refreshKind === kind),
        })))
        const availableAccounts = accountProfileId === undefined ? [] : savedProviders.list(accountProfileId, accountProjectPath)
          .filter(({ launch }) => !launch.chatGptClientId || hostPrivileges)
        const accounts = Promise.all(availableAccounts.map(async ({ id, kind, name, enabled, launch }) => {
          const account = { id, kind, name, ...(launch.chatGptClientId ? { auth: 'chatgpt' }
            : launch.kiroCredentialId ? { auth: 'kiro-key' } : {}) }

          // A turned-off account is reported, not probed. Not spawning its CLI
          // is most of the point of turning it off. Its key state still drives
          // the settings buttons beside it.
          if (!enabled) {
            const key = launch.kiroCredentialId ? await kiroCredentials.read(launch.kiroCredentialId).catch(() => null) : null
            return { ...account, ...(launch.kiroCredentialId ? { keyConfigured: Boolean(key) } : {}), status: 'disabled' }
          }
          try {
            const config = await providerLaunchConfig(chatGptCredentials, launch)
            if (kind === 'kiro') {
              const connection = launch.kiroCredentialId ? await kiroCredentials.connection(launch.kiroCredentialId) : null
              if (launch.kiroCredentialId && !connection) return { ...account, status: 'unauthenticated', keyConfigured: false }
              const launchConfig = connection ? { ...config, home: connection.home, kiroApiKey: connection.apiKey } : { ...config, kiroApiKey: null }
              return { ...account, ...(connection ? { keyConfigured: true } : {}),
                ...await probeDriver(kind, { ...launchConfig, workspacePath: accountProjectPath ?? workspacePath }, probeOptions(kind), refreshKind === kind, connection?.version) }
            }
            return { ...account, ...await probeDriver(kind, { ...config, workspacePath: accountProjectPath ?? workspacePath }, probeOptions(kind), refreshKind === kind) }
          }
          catch {
            return { ...account, status: 'failed' }
          }
        }))
        return Promise.all([drivers, accounts]).then(async ([drivers, accounts]) => {
          if (catalogWorkspace) {
            for (const driver of drivers)
              providerModelNames.remember(catalogWorkspace, driver.kind, undefined, {}, driver.status === 'ready' ? driver.models : undefined)
            for (const [index, account] of accounts.entries()) {
              providerModelNames.remember(catalogWorkspace, account.kind, account.id, availableAccounts[index]!.launch,
                account.status === 'ready' && 'models' in account ? account.models : undefined)
            }
          }
          const updatesRequested = url.searchParams.get('updates') === '1'
          const updates = updatesRequested && hostPrivileges && checkProviderRelease && engine.current.settings.enableProviderUpdateChecks
            ? (await Promise.all([...drivers, ...accounts].map(async (candidate) => {
                if (!('version' in candidate)) return
                const update = await checkProviderRelease(candidate.kind, candidate.version)
                if (update) return { kind: candidate.kind, ...update, ...('id' in candidate && 'name' in candidate && { id: candidate.id, name: candidate.name }) }
              }))).filter(update => update !== undefined)
            : []
          return Response.json({
            drivers,
            accounts,
            ...(updatesRequested && { updates: engine.current.settings.enableProviderUpdateChecks ? updates : [] }),
            canEditProviderAccounts: hostPrivileges,
            ...(includeModels ? {
              favorites: profile?.modelFavorites?.filter(favorite => favorite.providerInstanceId === undefined
                || accounts.some(account => account.id === favorite.providerInstanceId && account.kind === favorite.driverKind)) ?? [],
            } : {}),
          }, { headers: { 'cache-control': 'no-store' } })
        })
      }

      // The web surface. Rendered from the in-memory projection — no query
      // runs, so the shell paints immediately — and cached against the state
      // revision, so only the first request after a state change renders.
      if (url.pathname === '/projects/clone') {
        const site = request.headers.get('sec-fetch-site')
        if (!canUseHostPrivileges(request, url) || !isLoopbackHost(srv.requestIP(request)?.address ?? '')
          || site === 'cross-site' || site === 'same-site')
          return new Response(null, { status: 403, headers: { 'cache-control': 'no-store' } })
        return projectClones.handle(request, url, profile => engine.current.profiles.has(profile))
      }

      if (url.pathname === '/projects/recent') {
        const headers = { 'cache-control': 'private, no-store' }
        const site = request.headers.get('sec-fetch-site')
        if (!canUseHostPrivileges(request, url) || !isLoopbackHost(srv.requestIP(request)?.address ?? '')
          || site === 'cross-site' || site === 'same-site')
          return new Response(null, { status: 403, headers })
        if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET' } })
        projectHistory ??= scanProjectHistory().finally(() => { projectHistory = undefined })
        return projectHistory.then(
          results => Response.json(results, { headers }),
          () => Response.json({ error: 'Could not read recent folders.' }, { status: 503, headers }),
        )
      }

      if (url.pathname === '/projects/import-history') {
        const headers = { 'cache-control': 'private, no-store' }
        const site = request.headers.get('sec-fetch-site')
        if (!canUseHostPrivileges(request, url) || !isLoopbackHost(srv.requestIP(request)?.address ?? '')
          || site === 'cross-site' || site === 'same-site') return new Response(null, { status: 403, headers })
        if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })
        const workspace = engine.current.workspaces.get(Number(url.searchParams.get('workspace')))
        if (!workspace?.trusted || workspace.scratch)
          return Response.json({ error: 'Trust the project before importing thread history.' }, { status: 409, headers })
        let pending = projectHistoryImports.get(workspace.id)
        if (!pending) {
          if (projectHistoryImports.size >= 2)
            return Response.json({ error: 'Other history imports are running. Try again shortly.' }, { status: 429, headers })
          pending = importProjectHistory({ id: workspace.id, path: workspace.path, profileId: workspace.profileId })
            .finally(() => projectHistoryImports.delete(workspace.id))
          projectHistoryImports.set(workspace.id, pending)
        }
        return pending.then(
          result => Response.json(result, { headers }),
          error => Response.json({ error: error instanceof InvalidCommand ? error.message : 'Could not import recent threads. Try again.' },
            { status: error instanceof InvalidCommand ? 409 : 503, headers }),
        )
      }

      if (url.pathname === '/prompt-link/pull-request')
        return respondPullRequestLink(request, url, isLoopbackHost(srv.requestIP(request)?.address ?? ''), () => srv.timeout(request, 65))

      if (url.pathname === '/prompt-link/project') {
        if (request.method !== 'GET') return new Response(null, { status: 405 })
        if (!access && !canUseHostPrivileges(request, url)) return new Response(null, { status: 403 })
        return promptLinkProjects(engine.current, url.searchParams, request.signal)
      }

      if (mcpIntegrationRoutes.has(url.pathname)) {
        const site = request.headers.get('sec-fetch-site')
        if (!canUseHostPrivileges(request, url) || !isLoopbackHost(srv.requestIP(request)?.address ?? '')
          || site === 'cross-site' || site === 'same-site') return new Response(null, { status: 403 })
        return respondMcpIntegrations(mcpIntegrations, engine.current, request, url, loadPolicy)
      }

      if (operationRoutes.has(url.pathname)) {
        const site = request.headers.get('sec-fetch-site')
        if (!canUseHostPrivileges(request, url) || !isLoopbackHost(srv.requestIP(request)?.address ?? '')
          || site === 'cross-site' || site === 'same-site') return new Response(null, { status: 403 })
        return respondOperations(operationStores, engine.current, databasePath, request, url, store)
      }

      if (url.pathname === '/favicon.ico' && request.method === 'GET')
        return new Response(null, { status: 204, headers: { 'cache-control': 'public, max-age=86400' } })

      if (url.pathname === '/buddies' || isBuddiesApiRoute(url.pathname)) {
        const site = request.headers.get('sec-fetch-site')
        const page = url.pathname === '/buddies'
        if (!canUseHostPrivileges(request, url) || !isLoopbackHost(srv.requestIP(request)?.address ?? '')
          || site === 'cross-site' || site === 'same-site')
          return new Response(page ? 'This page is available on the Buddy host.' : null, { status: 403 })
        if (!page) {
          if (url.pathname === '/api/buddies/stream') srv.timeout(request, 255)
          return respondBuddiesApi({
            store: operationStores.buddies,
            hub: buddiesHub,
            getState: () => engine.current,
            dispatchNativePrompt: async (sessionId, prompt) => {
              const session = engine.current.sessions.get(sessionId)
              if (!session)
                return { ok: false, status: 404, error: `Buddy thread #${sessionId} was not found.` }
              const workspace = engine.current.workspaces.get(session.workspaceId)
              if (!workspace?.trusted)
                return { ok: false, status: 409, error: 'Trust the project workspace before dispatching prompts.' }
              if (session.state === 'stopped' || session.navigation?.archivedAt)
                return { ok: false, status: 409, error: 'This Buddy thread is stopped or archived.' }
              const busy = isTurnActive(session.state) || session.followUps.entries.length > 0
              try {
                const result = await engine.dispatch({
                  id: `buddies_suggest_${crypto.randomUUID()}`,
                  at: Date.now(),
                  command: {
                    type: busy ? 'session.queue.add' : 'session.turn.start',
                    sessionId,
                    text: prompt,
                  },
                })
                if (closing) return { ok: false, status: 503, error: 'Buddy host is shutting down.' }
                broadcast(result.events)
                if (!busy) startAcceptedTurn(result.events, true)
                else advanceFollowUps(sessionId)
                const started = result.events.find(item => item.payload.type === 'turn.started')
                const turnId = started?.payload.type === 'turn.started' ? started.payload.turnId : undefined
                return {
                  ok: true,
                  turnId,
                  queued: busy,
                  threadHref: `/s/${sessionId}${turnId ? `#turn-${turnId}` : ''}`,
                }
              }
              catch (error) {
                return {
                  ok: false,
                  status: 409,
                  error: error instanceof Error ? error.message : 'Could not start turn for this Buddy thread.',
                }
              }
            },
          }, request, url)
        }
        const headers = { 'cache-control': 'private, no-store', 'content-type': 'text/html; charset=utf-8',
          'content-security-policy': "frame-ancestors 'none'", 'x-frame-options': 'DENY' }
        if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET' } })
        const rawProfile = url.searchParams.get('profile')
        const profileId = rawProfile && Number.isSafeInteger(Number(rawProfile)) && Number(rawProfile) > 0 ? Number(rawProfile) : null
        const initialBoard = operationStores.buddies.buildBoardState(engine.current, { profileId })
        const profiles = [...engine.current.profiles.values()].map(p => ({ id: p.id, name: p.name }))
        return renderHarnessTemplate(join(appRoot, 'resources/views/buddy-buddies.stx'), {
          from: workspaceReturn(url.searchParams.get('from')),
          profileId,
          profiles,
          board: initialBoard,
        }).then(html => new Response(html, { headers }))
      }

      if (projectToolRoutes.has(url.pathname) || projectInboxRoutes.has(url.pathname) || url.pathname === '/tools' || url.pathname === '/inbox') {
        const site = request.headers.get('sec-fetch-site')
        const page = url.pathname === '/tools' || url.pathname === '/inbox'
        if (!canUseHostPrivileges(request, url) || !isLoopbackHost(srv.requestIP(request)?.address ?? '')
          || site === 'cross-site' || site === 'same-site')
          return new Response(page ? 'This page is available on the Buddy host.' : null, { status: 403 })
        srv.timeout(request, 125)
        if (projectInboxRoutes.has(url.pathname)) return respondProjectInbox(projectTools, request, url)
        if (!page) return respondProjectTools(projectTools, request, url)
        const headers = { 'cache-control': 'private, no-store', 'content-type': 'text/html; charset=utf-8',
          'content-security-policy': "frame-ancestors 'none'", 'x-frame-options': 'DENY' }
        if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET' } })
        const view = url.pathname === '/inbox' ? { from: workspaceReturn(url.searchParams.get('from')) } : projectToolsView(url.searchParams)
        if (!view) return new Response('Choose a pull request or an issue first.', { status: 400, headers })
        return renderHarnessTemplate(join(appRoot, `resources/views/buddy-${url.pathname.slice(1)}.stx`), view)
          .then(html => new Response(html, { headers }))
      }

      if (workflowRoutes.has(url.pathname)) {
        const site = request.headers.get('sec-fetch-site')
        if (!canUseHostPrivileges(request, url) || !isLoopbackHost(srv.requestIP(request)?.address ?? '')
          || site === 'cross-site' || site === 'same-site') return new Response(null, { status: 403 })
        const profile = Number(url.searchParams.get('profile'))
        if (url.pathname === '/workflows/thread') {
          const headers = { 'cache-control': 'private, no-store', 'x-frame-options': 'SAMEORIGIN',
            'content-security-policy': "frame-ancestors 'self'", 'content-type': 'text/html; charset=utf-8' }
          if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET' } })
          const run = url.searchParams.get('run') ?? ''
          const id = workflowThreadId(url.searchParams.get('session'))
          const session = id && engine.current.sessions.get(id)
          if (!session || engine.current.workspaces.get(session.workspaceId)?.profileId !== profile
            || !workflowRunId.test(run) || !workflows?.agentThread(profile, run, id))
            return new Response('This workflow thread is unavailable.', { status: 404, headers })
          srv.timeout(request, 65)
          return loadBrowserAssets().then(({ codecUrl }) => renderHarnessView(viewProps(engine.current, {
            sessionId: id, profileId: profile, workflowThreadPane: true, codecUrl,
            diffColorScheme: diffColorSchemeFromCookie(request.headers.get('cookie')),
            serverUrl: `${url.protocol === 'https:' ? 'wss' : 'ws'}://${url.host}/ws`,
          }))).then(html => new Response(html ?? 'This workflow thread is unavailable.', { status: html === null ? 404 : 200, headers }))
            .catch(() => new Response('Could not load the workflow thread.', { status: 503, headers }))
        }
        const workspaceView = url.pathname === '/workflows/view' || url.pathname === '/workflows/action'
          || (url.pathname === '/workflows' && (url.searchParams.get('view') === 'workspace'
            || request.headers.get('accept')?.includes('text/html')))
        if (workspaceView && workflows) {
          const selectedProfile = !url.searchParams.has('profile') ? engine.current.profiles.keys().next().value : profile
          if (selectedProfile === undefined || !engine.current.profiles.has(selectedProfile)) return new Response('Profile unavailable.', { status: 404 })
          const query = new URLSearchParams(url.search)
          const headers = { 'cache-control': 'private, no-store', 'x-frame-options': 'DENY',
            'content-security-policy': "frame-ancestors 'none'", 'vary': 'Accept' }
          const serveView = async () => {
            if (url.pathname !== '/workflows/view') srv.timeout(request, 65)
            if (url.pathname === '/workflows/action') {
              const result = await workflowForm(workflows, selectedProfile, request, query)
              if (result.response) return result.response
              query.set('page', result.page ?? 'start')
              const view = workflowWorkspace(workflows, engine.current, selectedProfile, query, result.draft, undefined, result.taskDraft)
              const html = await renderHarnessTemplate(join(appRoot, 'resources/views/buddy-workflows.stx'), { ...view, attentionCodecUrl: (await loadBrowserAssets()).codecUrl })
              return new Response(html, { status: 422, headers: { ...headers, 'content-type': 'text/html; charset=utf-8' } })
            }
            if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET' } })
            const requested = requestedDefinitionSource(query)
            const view = workflowWorkspace(workflows, engine.current, selectedProfile, query,
              undefined, requested ? await workflows.definitionSource(requested) : undefined)
            if (url.pathname === '/workflows/view') return Response.json(view, { headers })
            const html = await renderHarnessTemplate(join(appRoot, 'resources/views/buddy-workflows.stx'), { ...view, attentionCodecUrl: (await loadBrowserAssets()).codecUrl })
            return new Response(html, { status: view.missingRun ? 404 : 200, headers: { ...headers, 'content-type': 'text/html; charset=utf-8' } })
          }
          return serveView().catch(() => new Response('Could not load workflows.', { status: 503, headers }))
        }
        return respondWorkflows(workflows, engine.current.profiles.has(profile) ? profile : null, request, url, allowWorkflowWebhooks)
          .catch(() => Response.json({ error: 'workflow-storage-unavailable' }, { status: 503 }))
      }

      if (['/issues', '/issues/new', '/issues/activity', '/issues/threads', '/issues/metadata', '/issues/comments', '/issues/text', '/issues/reactions', '/issues/templates', '/issues/create'].includes(url.pathname)) {
        const headers = { 'cache-control': 'private, no-store', 'content-type': 'text/html; charset=utf-8',
          'content-security-policy': "frame-ancestors 'none'", 'x-frame-options': 'DENY', 'referrer-policy': 'same-origin' }
        const site = request.headers.get('sec-fetch-site')
        if (!canUseHostPrivileges(request, url) || !isLoopbackHost(srv.requestIP(request)?.address ?? '')
          || site === 'cross-site' || site === 'same-site') return new Response(null, { status: 403, headers })
        if (url.pathname === '/issues/activity') {
          const jsonHeaders = { ...headers, 'content-type': 'application/json' }
          if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...jsonHeaders, allow: 'GET' } })
          srv.timeout(request, 70)
          const signal = AbortSignal.any([request.signal, AbortSignal.timeout(60_000)])
          return loadAzureIssueActivity(engine.current, url.searchParams, signal).then(async (page) => {
            if (!page) return Response.json({ error: 'issue-unavailable' }, { status: 404, headers: jsonHeaders })
            const fragment = await renderHarnessTemplate(join(appRoot, 'resources/partials/buddy-issue-activity-rows.stx'),
              { activityRows: page.activityRows, textForge: 'Azure DevOps' }, { autoShell: false })
            return Response.json({ html: renderIssueActivityMarkdown(fragment, page.activityRows), olderHref: page.olderHref }, { headers: jsonHeaders })
          }).catch(() => Response.json({ error: 'activity-unavailable' }, { status: 503, headers: jsonHeaders }))
        }
        if (url.pathname === '/issues/threads') {
          if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })
          if (request.headers.get('content-type')?.split(';')[0] !== 'application/x-www-form-urlencoded')
            return new Response(null, { status: 415, headers })
          const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10_000)])
          return readRepositoryBody(request, 4_096).then(async (form) => {
            if (form === null) return new Response('Invalid issue link form.', { status: 400, headers })
            const command = await issueThreadUpdate(engine.current, url.searchParams, new URLSearchParams(form), signal)
            if (!command) return new Response('Choose a thread in a trusted project for this issue.', { status: 409, headers })
            signal.throwIfAborted()
            const result = await engine.dispatchInternal({ id: 'issue-link_' + crypto.randomUUID(), at: Date.now(), command })
            broadcast(result.events)
            return new Response(null, { status: 303, headers: { ...headers, location: '/issues?' + url.searchParams } })
          }).catch((error) => {
            const message = error instanceof InvalidCommand ? error.message : 'Could not update the issue link. Try again.'
            return new Response(message, { status: 409, headers })
          })
        }
        if (url.pathname === '/issues/new') {
          if (request.method !== 'GET' && request.method !== 'POST')
            return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, POST' } })
          srv.timeout(request, 70)
          const signal = AbortSignal.any([request.signal, AbortSignal.timeout(60_000)])
          return (async () => {
            const profile = Number(url.searchParams.get('profile'))
            const requested = url.searchParams.get('tracker')
            const tracker = requested === 'linear' || requested === 'jira' ? requested : 'azure-devops'
            const boards = tracker === 'azure-devops'
            const forge = boards ? 'Azure DevOps' : tracker === 'jira' ? 'Jira' : 'Linear'
            const noun = boards ? 'work item' : 'issue'
            const unit = boards ? 'Azure Boards project' : tracker === 'jira' ? 'Jira project' : 'Linear team'
            const query = new URLSearchParams({ profile: String(profile), ...(!boards && { tracker }) })
            const projects = await issueCreationProjects(engine.current, profile, signal, tracker)
            const supplied = url.searchParams.get('repository')
            const project = projects.find(choice => choice.key === supplied) ?? (supplied === null && projects.length === 1 ? projects[0] : undefined)
            const listHref = '/issues?' + new URLSearchParams({ profile: String(profile) })
            if (project) {
              query.set('repository', project.key)
              query.set('workspace', url.searchParams.get('workspace') ?? String(project.workspace))
            }
            const messages = {
              changed: 'The project, account, or form changed. Open a fresh form to submit this draft.',
              denied: 'The ' + forge + ' account cannot create this ' + noun + '.',
              unavailable: forge + ' could not be reached. Try again.',
              invalid: boards ? 'Enter a title and check the length of the description, tags, and assignee.' : 'Enter a title and check the description, labels, and assignee.',
              refused: forge + ' rejected the ' + noun + '. Check the project rules and try again.',
              'unknown-label': boards ? 'Use tags that already exist in this Azure Boards project.' : 'Choose labels from this ' + unit + '.',
              'unknown-assignee': boards ? 'Choose one account from the Azure Boards project team roster.' : 'Choose one active member of this ' + unit + '.',
              pending: forge + ' has yet to confirm creation. Check the request before sending another one.',
            }
            const draft = { title: '', body: '', labels: '', assignee: '', scope: '', intent: String(crypto.randomUUID()), type: '' }
            let status: keyof typeof messages | undefined
            if (request.method === 'POST') {
              if (!project || request.headers.get('content-type')?.split(';')[0] !== 'application/x-www-form-urlencoded')
                return new Response(null, { status: project ? 415 : 404, headers })
              const raw = await readRepositoryBody(request, 450_000)
              if (raw === null) return new Response('Invalid ' + noun + ' form.', { status: 400, headers })
              const form = new URLSearchParams(raw)
              draft.title = (form.get('title') ?? '').slice(0, 513)
              draft.body = (form.get('body') ?? '').slice(0, 65_537)
              draft.labels = (boards ? form.get('labels') ?? '' : form.getAll('labels').join(',')).slice(0, 13_000)
              draft.assignee = (form.get('assignee') ?? '').slice(0, 256)
              draft.scope = (form.get('scope') ?? '').slice(0, 64)
              draft.intent = (form.get('intent') ?? '').slice(0, 36)
              draft.type = (form.get('type') ?? '').slice(0, 128)
              const result = await createIssue(engine.current, query, { ...draft, labels: draft.labels.split(',').map(value => value.trim()).filter(Boolean),
                assignees: draft.assignee.trim() ? [draft.assignee.trim()] : [] }, signal, reviewReplies)
              if (result?.status === 'created')
                return new Response(null, { status: 303, headers: { ...headers, location: '/issues?' + new URLSearchParams({
                  profile: String(profile), selected: project.key, issue: result.issue.key, state: 'all',
                }) } })
              status = result?.status ?? 'invalid'
            }
            const authority = project && status !== 'pending' ? await issueTemplates(engine.current, query, signal).catch(() => null) : null
            if (authority) {
              // Preserve the draft but mint a new reviewed intent after a definite refusal.
              if (status !== 'changed') draft.scope = authority.scope
              if (status !== 'changed') draft.type = authority.createType ?? ''
              if (status && status !== 'changed') draft.intent = crypto.randomUUID()
            }
            const templateId = request.method === 'GET' && !boards ? url.searchParams.get('template') : null
            const template = templateId ? authority?.templates.find(option => option.key === templateId) : undefined
            if (template) {
              draft.title = template.title
              draft.body = template.body
              draft.labels = template.labels.join(',')
              draft.assignee = template.assignees[0] ?? ''
            }
            const message = status ? messages[status]
              : templateId && !template ? 'That template is unavailable. Start a blank issue or choose another template.'
                : project && !authority?.canCreate ? 'This ' + unit + ' could not accept a new ' + noun + '.' : ''
            const html = await renderHarnessTemplate(join(appRoot, 'resources/views/buddy-issue-new.stx'), {
              projects, project, profile, listHref, draft, message, tracker, forge, unit, selectedLabels: draft.labels.split(',').filter(Boolean),
              templateId, templates: authority?.templates ?? [], externalTemplates: authority?.externalTemplates ?? [],
              labelChoices: authority?.labelChoices ?? [], assigneeChoices: authority?.assigneeChoices ?? [], pending: status === 'pending',
              canCreate: status === 'pending' || Boolean(authority?.canCreate && status !== 'changed'),
              action: '/issues/new?' + query,
            })
            return new Response(html, { status: status === 'pending' ? 202 : 200, headers })
          })().catch(() => new Response('Could not open issue creation.', { status: 503, headers }))
        }
        if (url.pathname === '/issues/templates' || url.pathname === '/issues/create') {
          const templates = url.pathname === '/issues/templates'
          const method = templates ? 'GET' : 'POST'
          const jsonHeaders = { ...headers, 'content-type': 'application/json' }
          if (request.method !== method)
            return new Response(null, { status: 405, headers: { ...jsonHeaders, allow: method } })
          srv.timeout(request, 70)
          const signal = AbortSignal.any([request.signal, AbortSignal.timeout(60_000)])
          if (templates) return issueTemplates(engine.current, url.searchParams, signal).then(result =>
            result ? Response.json(result, { headers: jsonHeaders })
              : Response.json({ status: 'changed' }, { status: 404, headers: jsonHeaders }))
            .catch(() => Response.json({ status: 'unavailable' }, { status: 503, headers: jsonHeaders }))
          if (request.headers.get('content-type')?.split(';')[0] !== 'application/json')
            return new Response(null, { status: 415, headers: jsonHeaders })
          return readRepositoryBody(request, 450_000).then(async (raw) => {
            let input: unknown
            try { input = raw === null ? null : JSON.parse(raw) }
            catch { input = null }
            const result = await createIssue(engine.current, url.searchParams, input, signal, reviewReplies)
            if (!result) return Response.json({ status: 'invalid' }, { status: 400, headers: jsonHeaders })
            const statuses = { changed: 409, denied: 403, unavailable: 503, 'unknown-label': 422, 'unknown-assignee': 422, refused: 422, pending: 202 }
            const status = result.status === 'created' ? result.replayed ? 200 : 201 : statuses[result.status]
            return Response.json(result, { status, headers: jsonHeaders })
          }).catch(() => Response.json({ status: 'unavailable' }, { status: 503, headers: jsonHeaders }))
        }
        const method = url.pathname === '/issues' ? 'GET' : 'POST'
        if (request.method !== method)
          return new Response(null, { status: 405, headers: { ...headers, allow: method } })
        srv.timeout(request, 70)
        const signal = AbortSignal.any([request.signal, AbortSignal.timeout(60_000)])
        const render = async (writes: Parameters<typeof issueWorkspace>[3] = {}, result?: string) => {
          const view = await issueWorkspace(engine.current, url.searchParams, signal, writes)
          const html = await renderHarnessTemplate(join(appRoot, 'resources/views/buddy-issues.stx'), { ...view, toolsHref: projectToolsHref(view.selected?.url, '/issues?' + url.searchParams), attentionCodecUrl: (await loadBrowserAssets()).codecUrl })
          const status = !result || ['search', 'preview', 'write'].includes(result) ? 200 : result === 'pending' ? 202
            : result === 'denied' ? 403 : result === 'invalid' ? 422 : 409
          return new Response(renderIssueMarkdown(html, view), { status, headers })
        }
        const unavailable = () => new Response('Issues could not be loaded. Return to the workspace and try again.', { status: 503, headers })
        if (url.pathname === '/issues/reactions') {
          if (request.headers.get('content-type')?.split(';')[0] !== 'application/x-www-form-urlencoded')
            return new Response(null, { status: 415, headers })
          return readRepositoryBody(request, 4_096).then(async (raw) => {
            const reaction = raw === null ? null : await submitIssueReaction(engine.current, url.searchParams, new URLSearchParams(raw), signal, reviewReplies)
            if (!reaction) return new Response('Invalid issue reaction form.', { status: 400, headers })
            if (reaction.result !== 'updated') return render({ reaction }, reaction.result)
            const anchor = reaction.comment ? '#issue-comment-' + reaction.comment : '#issue-description'
            return new Response(null, { status: 303, headers: { ...headers, location: '/issues?' + url.searchParams + anchor } })
          }).catch(unavailable)
        }
        if (url.pathname === '/issues/text') {
          if (request.headers.get('content-type')?.split(';')[0] !== 'application/x-www-form-urlencoded')
            return new Response(null, { status: 415, headers })
          return readRepositoryBody(request, 650_000).then(async (raw) => {
            const text = raw === null ? null : await submitIssueText(engine.current, url.searchParams, new URLSearchParams(raw), signal, reviewReplies)
            if (!text) return new Response('Invalid issue editor form.', { status: 400, headers })
            if (text.result !== 'updated') return render({ text }, text.result)
            const params = new URLSearchParams(url.searchParams)
            params.delete('editText')
            params.set('textResult', text.field)
            return new Response(null, { status: 303, headers: { ...headers, location: '/issues?' + params
              + (text.field === 'title' ? '#issue-title' : '#issue-description') } })
          }).catch(unavailable)
        }
        if (url.pathname === '/issues/comments') {
          if (request.headers.get('content-type')?.split(';')[0] !== 'application/x-www-form-urlencoded')
            return new Response(null, { status: 415, headers })
          return readRepositoryBody(request, 200_000).then(async (raw) => {
            const comment = raw === null ? null : await submitIssueComment(engine.current, url.searchParams, new URLSearchParams(raw), signal, reviewReplies)
            if (!comment) return new Response('Invalid issue comment form.', { status: 400, headers })
            if (comment.result !== 'posted') return render({ comment }, comment.result)
            const params = new URLSearchParams(url.searchParams)
            params.delete('editMetadata')
            params.delete('activityBefore')
            params.delete('activityAfter')
            params.set('comments', 'latest')
            params.set('commentResult', 'posted')
            if (comment.id && params.get('selected')?.startsWith('forgejo:')) params.set('commentFocus', String(comment.id))
            const anchor = comment.id ? '#issue-comment-' + comment.id : '#issue-comments'
            return new Response(null, { status: 303, headers: { ...headers, location: '/issues?' + params + anchor } })
          }).catch(unavailable)
        }
        if (url.pathname === '/issues/metadata') {
          if (request.headers.get('content-type')?.split(';')[0] !== 'application/x-www-form-urlencoded')
            return new Response(null, { status: 415, headers })
          return readRepositoryBody(request, 3_300_000).then(async (raw) => {
            const submission = raw === null ? null : await updateIssueMetadata(engine.current, url.searchParams, new URLSearchParams(raw), signal, reviewReplies)
            if (!submission) return new Response('Invalid issue edit form.', { status: 400, headers })
            if (submission.result === 'updated' || submission.result === 'confirmed') {
              const params = new URLSearchParams(url.searchParams)
              params.delete('editMetadata')
              const stateChange = submission.kind === 'state'
              params.set('metadataResult', stateChange ? 'state' : 'updated')
              return new Response(null, { status: 303, headers: { ...headers, location: '/issues?' + params
                + (stateChange ? '#issue-title' : '#issue-metadata') } })
            }
            return render({ metadata: submission }, submission.result)
          }).catch(unavailable)
        }
        return render().catch(unavailable)
      }

      if (['/pull-requests', '/pull-requests/results', '/pull-requests/viewed', '/pull-requests/conversation', '/pull-requests/reply', '/pull-requests/comments', '/pull-requests/review', '/pull-requests/lifecycle', '/pull-requests/labels', '/pull-requests/reviewers', '/pull-requests/guide'].includes(url.pathname)) {
        const headers = { 'cache-control': 'private, no-store', 'content-type': 'text/html; charset=utf-8',
          'content-security-policy': "frame-ancestors 'none'", 'x-frame-options': 'DENY', 'referrer-policy': 'same-origin' }
        const site = request.headers.get('sec-fetch-site')
        if (!canUseHostPrivileges(request, url) || !isLoopbackHost(srv.requestIP(request)?.address ?? '')
          || site === 'cross-site' || site === 'same-site') return new Response(null, { status: 403, headers })
        const signal = AbortSignal.any([request.signal, AbortSignal.timeout(120_000)])
        if (url.pathname === '/pull-requests/results') {
          if (request.method !== 'GET') return new Response(null, { status: 405, headers })
          srv.timeout(request, 150)
          return pullRequestWorkspace(engine.current, url.searchParams, signal, true).then(async (view) => {
            if (view.listUnavailable) return new Response(null, { status: 503, headers })
            const html = await renderHarnessTemplate(join(appRoot, 'resources/partials/buddy-pr-results.stx'), view, { autoShell: false })
            return Response.json({ html, scope: view.savedViewScope, search: view.search, draft: view.draftChoice,
              filterCount: view.activeFilterCount,
              partial: view.incompleteSearch || view.partitionsUnavailable || view.failures.length > 0,
            }, { headers: { ...headers, 'content-type': 'application/json' } })
          }).catch(() => new Response(null, { status: 503, headers }))
        }
        if (url.pathname === '/pull-requests/comments') {
          if (request.method !== 'GET') return new Response(null, { status: 405, headers })
          srv.timeout(request, 150)
          return loadWorkspaceReviewComments(engine.current, url.searchParams, signal).then(({ status, body }) =>
            Response.json(body, { status, headers: { ...headers, 'content-type': 'application/json' } }))
        }
        if (url.pathname === '/pull-requests/guide' && request.method === 'GET') {
          const { run } = operationStores.reviewGuides.read(reviewGuideKey(Number(url.searchParams.get('profile')), url.searchParams.get('selectedUrl') ?? ''))
          return Response.json({ running: run?.state === 'running' }, { headers: { ...headers, 'content-type': 'application/json' } })
        }
        const render = async (query: URLSearchParams, status = 200, formState?: {
          guideError?: string
          replyDraft?: PullRequestReplyDraft
          lifecycleDraft?: PullRequestLifecycleDraft
          lifecycleError?: string
          labelDraft?: PullRequestLabelDraft
          labelEditor?: PullRequestLabelEditor
          labelError?: string
          reviewerDraft?: PullRequestReviewerDraft
          reviewerEditor?: PullRequestReviewerEditor
          reviewerError?: string
        }) => {
          try {
            const observedAt = Date.now()
            const view = await pullRequestWorkspace(engine.current, query, signal)
            if (!signal.aborted && view.selected && 'title' in view.selected && view.selected.forge === 'GitHub')
              await rememberPullRequestTitle(view.profile, view.selected, observedAt)
            const guide = view.tab === 'guide' && view.selected && 'url' in view.selected ? {
              ...operationStores.reviewGuides.read(reviewGuideKey(view.profile, view.selected.url)), agents: reviewGuideAgents(view.profile).map(({ value, label }) => ({ value, label })),
            } : null
            const html = await renderHarnessTemplate(join(appRoot, 'resources/views/buddy-pull-requests.stx'), { ...view, ...formState, guide,
              toolsHref: projectToolsHref(view.selected && 'url' in view.selected ? view.selected.url : undefined, '/pull-requests?' + query),
              diffColorScheme: diffColorSchemeFromCookie(request.headers.get('cookie')), attentionCodecUrl: (await loadBrowserAssets()).codecUrl })
            return new Response(renderPullRequestMarkdown(html, view, guide?.guide), { status, headers })
          }
          catch { return new Response('Could not load the pull request workspace. Try again.', { status: 503, headers }) }
        }
        if (url.pathname !== '/pull-requests') {
          if (request.method !== 'POST') return new Response(null, { status: 405, headers })
          const referer = request.headers.get('referer')
          if (request.headers.get('origin') !== url.origin && site !== 'same-origin'
            && (!referer || URL.parse(referer)?.origin !== url.origin)) return new Response(null, { status: 403, headers })
          if (request.headers.get('content-type')?.split(';')[0] !== 'application/x-www-form-urlencoded')
            return new Response(null, { status: 415, headers })
          srv.timeout(request, 150)
          if (url.pathname === '/pull-requests/guide')
            return startReviewGuide(url.searchParams, request, signal).then(({ status, error, location }) =>
              location ? new Response(null, { status: 303, headers: { ...headers, location } }) : render(url.searchParams, status, { guideError: error }))
          if (url.pathname === '/pull-requests/labels') {
            const acceptsJson = request.headers.get('accept') === 'application/json'
            const jsonHeaders = { ...headers, 'content-type': 'application/json' }
            return updateWorkspacePullRequestLabels(engine.current, url.searchParams, request, signal, reviewReplies).then((submission) => {
              if (!submission) {
                const message = 'Invalid label selection. Open Change labels and try again.'
                return acceptsJson ? Response.json({ message }, { status: 400, headers: jsonHeaders }) : new Response(message, { status: 400, headers })
              }
              const { result, message, location, params, fallback, editor } = submission
              const statuses = { updated: 200, confirmed: 200, search: 200, pending: 202, denied: 403, changed: 409, refused: 422, unavailable: 503 }
              if (acceptsJson) return Response.json({ result, message, location, ...(editor && { editor }) }, { status: statuses[result], headers: jsonHeaders })
              if (result === 'updated' || result === 'confirmed') return new Response(null, { status: 303, headers: { ...headers, location } })
              return render(params, statuses[result], { labelDraft: fallback, labelEditor: editor, labelError: message })
            })
          }
          if (url.pathname === '/pull-requests/reviewers') {
            const acceptsJson = request.headers.get('accept') === 'application/json'
            const jsonHeaders = { ...headers, 'content-type': 'application/json' }
            return updateWorkspacePullRequestReviewers(engine.current, url.searchParams, request, signal, reviewReplies).then((submission) => {
              if (!submission) {
                const message = 'Invalid reviewer selection. Open Change reviewers and try again.'
                return acceptsJson ? Response.json({ message }, { status: 400, headers: jsonHeaders }) : new Response(message, { status: 400, headers })
              }
              const { result, message, location, params, fallback, editor } = submission
              const statuses = { updated: 200, confirmed: 200, search: 200, pending: 202, denied: 403, changed: 409, refused: 422, unavailable: 503 }
              if (acceptsJson) return Response.json({ result, message, location, ...(editor && { editor }) }, { status: statuses[result], headers: jsonHeaders })
              if (result === 'updated' || result === 'confirmed') return new Response(null, { status: 303, headers: { ...headers, location } })
              return render(params, statuses[result], { reviewerDraft: fallback, reviewerEditor: editor, reviewerError: message })
            })
          }
          if (url.pathname === '/pull-requests/lifecycle') {
            const acceptsJson = request.headers.get('accept') === 'application/json'
            return updateWorkspacePullRequestLifecycle(engine.current, url.searchParams, request, signal, reviewReplies).then((submission) => {
              if (!submission) {
                const message = 'Invalid pull request update. Reopen the request and try again.'
                return acceptsJson ? Response.json({ message }, { status: 400, headers }) : new Response(message, { status: 400, headers })
              }
              const { result, message, location, params, fallback } = submission
              const statuses = { updated: 200, pending: 202, denied: 403, changed: 409, 'branch-changed': 409, 'approval-changed': 409, busy: 409, refused: 422, unavailable: 503 }
              if (acceptsJson) return Response.json({ result, message, location }, { status: statuses[result], headers })
              if (result === 'updated') return new Response(null, { status: 303, headers: { ...headers, location } })
              return render(params, statuses[result], { lifecycleDraft: fallback, lifecycleError: message })
            })
          }
          if (url.pathname === '/pull-requests/review') {
            return submitWorkspaceInlineReview(engine.current, url.searchParams, request, signal, reviewReplies).then((submission) => {
              if (!submission) return Response.json({ result: 'invalid', message: 'Check the review text and comments before submitting.' }, { status: 400, headers })
              const statuses = { posted: 200, pending: 202, invalid: 422, changed: 409, denied: 403, unavailable: 503 }
              return Response.json(submission, { status: statuses[submission.result], headers })
            })
          }
          if (url.pathname === '/pull-requests/reply') {
            const acceptsJson = request.headers.get('accept') === 'application/json'
            return submitWorkspaceReviewReply(engine.current, url.searchParams, request, signal, reviewReplies)
              .then((submission) => {
                const jsonHeaders = { ...headers, 'content-type': 'application/json' }
                if (!submission) {
                  const message = 'Invalid reply request. Reopen the Code view and try again.'
                  return acceptsJson ? Response.json({ message }, { status: 400, headers: jsonHeaders }) : new Response(message, { status: 400, headers })
                }
                const { result, message, comment } = submission
                const statuses = { posted: 200, pending: 202, invalid: 422, changed: 409, denied: 403, unavailable: 503 }
                if (acceptsJson) return Response.json({ result, message, comment }, { status: statuses[result], headers: jsonHeaders })
                if (result === 'posted') return new Response(null, { status: 303, headers: { ...headers, location: submission.location } })
                return render(submission.params, statuses[result], { replyDraft: submission.fallback })
              })
          }
          const action = url.pathname === '/pull-requests/viewed' ? updateWorkspaceFileViewed : updateWorkspaceReviewConversation
          return action(engine.current, url.searchParams, request, signal)
            .then((update) => {
              const acceptsJson = request.headers.get('accept') === 'application/json'
              if (!update) {
                const message = 'Invalid file review request. Reopen the Code view and try again.'
                return acceptsJson ? Response.json({ message }, { status: 400, headers: { ...headers, 'content-type': 'application/json' } }) : new Response(message, { status: 400, headers })
              }
              if (!acceptsJson) return new Response(null, { status: 303, headers: { ...headers, location: update.location } })
              const status = update.result === 'unavailable' ? 503 : update.result === 'denied' ? 403
                : update.result === 'changed' || update.result === 'busy' ? 409 : 200
              const conversation = 'conversation' in update ? update.conversation : undefined
              return Response.json({ result: update.result, message: update.message, conversation }, { status, headers: { ...headers, 'content-type': 'application/json' } })
            })
        }
        if (request.method !== 'GET') return new Response(null, { status: 405, headers })
        srv.timeout(request, 150)
        return render(url.searchParams)
      }

      if (url.pathname === '/usage') {
        const headers = { 'cache-control': 'private, no-store', 'content-type': 'text/html; charset=utf-8',
          'content-security-policy': "frame-ancestors 'none'", 'x-frame-options': 'DENY' }
        if (!canUseHostPrivileges(request, url) || !isLoopbackHost(srv.requestIP(request)?.address ?? ''))
          return new Response('Usage is available on the Buddy host.', { status: 403, headers })
        if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET' } })
        srv.timeout(request, 65)
        const now = Date.now()
        return readUsageHistory(url.searchParams, now)
          .then(history => usageWorkspace(store, engine.current, url.searchParams, now, history, provider => operationStores.consent.hasConsent(provider, 'usage-history')))
          .then(view => renderHarnessTemplate(join(appRoot, 'resources/views/buddy-usage.stx'), view))
          .then(html => new Response(html, { headers }))
          .catch((error) => {
            console.error('[usage] could not render the page:', error)
            return new Response('Could not load usage.', { status: 503, headers })
          })
      }

      if (url.pathname === '/settings/about/diagnostics') {
        const headers = { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' }
        if (!canUseHostPrivileges(request, url) || !isLoopbackHost(srv.requestIP(request)?.address ?? ''))
          return new Response('Diagnostics are available on the Buddy host.', { status: 403, headers })
        if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET' } })

        // Assemble the public fields here so new internal state never expands the export.
        return Response.json({
          schemaVersion: 1,
          host: { platform: process.platform, architecture: process.arch, bunVersion: Bun.version },
          connection: { mode: access ? 'pairing' : 'local', clients: sockets.size },
          workspace: { profiles: engine.current.profiles.size, threads: engine.current.sessions.size },
        }, {
          headers: { ...headers, 'content-disposition': 'attachment; filename="harness-diagnostics.json"' },
        })
      }

      if (url.pathname === '/settings/about/licenses') {
        const headers = { 'cache-control': 'private, no-store', 'content-type': 'text/html; charset=utf-8',
          'content-security-policy': "frame-ancestors 'none'", 'x-frame-options': 'DENY' }
        if (!access && !canUseHostPrivileges(request, url)) return new Response(null, { status: 403, headers })
        if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET' } })
        srv.timeout(request, 30)
        try {
          licenseCatalog ??= nativeLicenseVersions(options.craftExecutable, findDenShell())
            .then(versions => readLicenseCatalog(appRoot, versions))
          const view = await licenseCatalogView(await licenseCatalog, url.searchParams)
          const html = await renderHarnessTemplate(join(appRoot, 'resources/views/buddy-licenses.stx'), view)
          return new Response(html, { status: view.missing ? 404 : 200, headers })
        }
        catch {
          return new Response('Could not load open source licenses.', { status: 503, headers })
        }
      }

      const subagentRoute = /^\/s\/([1-9]\d*)\/subagents\/([1-9]\d*)\/([^/]{1,768})$/u.exec(url.pathname)
      if (subagentRoute) {
        const headers = { 'cache-control': 'private, no-store', 'content-type': 'text/html; charset=utf-8',
          'content-security-policy': "frame-ancestors 'none'; form-action 'self'", 'x-frame-options': 'DENY', 'referrer-policy': 'same-origin' }
        if (!access && !canUseHostPrivileges(request, url)) return new Response(null, { status: 403, headers })
        if (request.method !== 'GET' && request.method !== 'POST')
          return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, POST' } })
        if (request.method === 'POST') {
          const origin = request.headers.get('origin')
          const site = request.headers.get('sec-fetch-site')
          const referer = request.headers.get('referer')
          if (site === 'cross-site' || site === 'same-site'
            || (origin ? origin !== url.origin : site !== 'same-origin' && (!referer || URL.parse(referer)?.origin !== url.origin)))
            return new Response(null, { status: 403, headers })
        }
        const session = engine.current.sessions.get(Number(subagentRoute[1]))
        const originTurnId = Number(subagentRoute[2])
        let taskId: string
        try { taskId = decodeURIComponent(subagentRoute[3]!) }
        catch { return new Response(null, { status: 404, headers }) }
        const view = session && subagentTranscript(session, originTurnId, taskId, runtime.hasBackgroundSubagents(session.id))
        if (!session || !view) return new Response('Subagent transcript unavailable.', { status: 404, headers })
        let control = runtime.subagentStopControl(session.id, originTurnId, taskId)
        let stopError: string | undefined
        let status = 200
        srv.timeout(request, 30)
        if (request.method === 'POST') {
          if (!control || url.searchParams.get('turn') !== String(control.turnId) || url.searchParams.get('launch') !== control.parentCallId) {
            status = 409
            stopError = 'This subagent launch is no longer available. Refresh to see its current status.'
          }
          else if (await control.stop()) {
            return new Response(null, { status: 303, headers: { ...headers, location: url.pathname } })
          }
          else {
            status = 503
            stopError = 'Claude could not stop this subagent. Try again if it is still running.'
            control = runtime.subagentStopControl(session.id, originTurnId, taskId)
          }
        }
        const stopHref = control?.status === 'available'
          ? url.pathname + '?' + new URLSearchParams({ turn: String(control.turnId), launch: control.parentCallId })
          : undefined
        const childContent = { ...view, stopHref, stopPending: control?.status === 'requested', stopError }
        const fragment = request.method === 'GET' && url.searchParams.get('view') === 'activity'
        const live = {
          socketUrl: `${url.protocol === 'https:' ? 'wss' : 'ws'}://${url.host}/ws`,
          sessionId: session.id, originTurnId, taskId, sinceSeq: session.lastSeq,
          address: url.pathname + '?view=activity',
        }
        const path = fragment ? 'resources/partials/buddy-subagent-content.stx' : 'resources/views/buddy-subagent.stx'
        const assets = fragment ? Promise.resolve({ codecUrl: '' }) : loadBrowserAssets()
        return assets.then(({ codecUrl }) => renderHarnessTemplate(join(appRoot, path), {
          ...view, childContent, live, codecUrl, refreshHref: url.pathname,
        }, fragment ? { autoShell: false } : undefined))
          .then(html => new Response(renderSubagentAnswers(html, view), { status, headers }))
          .catch(() => new Response('Could not load the subagent transcript.', { status: 503, headers }))
      }

      const settings = settingsSection(url.pathname)
      if (settings === 'general' && url.pathname !== '/settings/general')
        return new Response(null, { status: 307, headers: { location: '/settings/general' + url.search } })
      const sharedDraft = url.pathname === '/new' || url.pathname === '/new/'
      if (url.pathname === '/' || url.pathname.startsWith('/s/') || sharedDraft || settings) {
        // A cold workspace may build browser assets before it renders HTML.
        srv?.timeout(request, 30)
        const workspaceUrl = settings ? new URL(workspaceReturn(url.searchParams.get('from')), url.origin) : url
        const pageHeaders: Record<string, string> = { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "frame-ancestors 'none'", 'x-frame-options': 'DENY' }
        const sessionId = /^\/s\/([1-9]\d*)\/?$/u.exec(workspaceUrl.pathname)
        const id = sessionId ? Number(sessionId[1]) : undefined
        const missingThread = workspaceUrl.pathname.startsWith('/s/') && !engine.current.sessions.has(id ?? 0)
        const shared = sharedDraft || workspaceUrl.searchParams.has('prompt') || workspaceUrl.searchParams.has('pr')
        if (shared) {
          pageHeaders['cache-control'] = 'no-store'
          pageHeaders['referrer-policy'] = 'no-referrer'
        }
        const peer = srv?.requestIP(request)?.address ?? ''
        const manageDevices = canManageDevices(request, url, peer)
        const canLaunchWorkspaceEditor = canUseHostPrivileges(request, url) && (!remote || isLoopbackHost(peer))
        const browser = await loadBrowserAssets()
        const viewOptions = {
          sessionId: id,
          missingThread,
          threadWindow: !settings && Boolean(id) && url.searchParams.get('window') === 'thread',
          dictationAllowed: dictationAllowed(),
          // `?profile=` opens the sidebar on a given space. Swiping past the
          // active space's neighbours lands here, so the server renders that
          // space's rows rather than the client rebuilding them.
          profileId: Number(workspaceUrl.searchParams.get('profile')) || undefined,
          workspaceId: Number(workspaceUrl.searchParams.get('workspace')) || undefined,
          withoutProject: sharedDraft || workspaceUrl.searchParams.get('project') === 'none',
          // A fresh composer may autofocus. Its ID belongs to browser
          // storage, so independent drafts share the same rendered page.
          freshDraft: !id && Boolean(parseFreshDraftId(workspaceUrl.searchParams.get('draft'))),
          promptLinkProfile: sharedDraft ? Number(workspaceUrl.searchParams.get('profile')) || undefined : undefined,
          settingsSection: settings ?? undefined,
          diffColorScheme: diffColorSchemeFromCookie(request.headers.get('cookie')),
          sidebar: sidebarPreferenceFromCookie(request.headers.get('cookie')),
          serverUrl: `${url.protocol === 'https:' ? 'wss' : 'ws'}://${url.host}/ws`,
          ...browser,
          remoteEnabled: access !== null,
          canManageDevices: manageDevices,
          environmentLabel: machineName,
          desktopEnvironmentSwitch: Boolean(options.switchDesktopEnvironment) && manageDevices,
          desktopTailnet: manageDevices ? options.desktopTailnet?.status() : undefined,
          appUpdate: manageDevices && options.appUpdater ? appUpdateView(await options.appUpdater.getStatus()) : undefined,
          buddyCommand: manageDevices ? options.buddyCommand?.status() : undefined,
          canLaunchWorkspaceEditor,
          canChangePermissions: canUseHostPrivileges(request, url),
          sleepInhibitorAvailable: Boolean(launchSleepInhibitor),
          permissionCeiling,
          workflowsEnabled: canLaunchWorkspaceEditor && workflows !== null,
          agentName: customAgentName(id ? engine.current.sessions.get(id) : undefined),
          workflowOrigin: canLaunchWorkspaceEditor && id && engine.current.sessions.has(id) && workflows
            ? workflows.agentOrigin(engine.current.workspaces.get(engine.current.sessions.get(id)!.workspaceId)?.profileId ?? 0, id)
            : undefined,
        }
        // The rendered inputs include socket origin and editor permissions.
        // Extra query parameters and different spellings of the same inputs
        // must not make the renderer build another copy of the page.
        const cacheKey = JSON.stringify(viewOptions)
        const respond = (page: Uint8Array<ArrayBuffer>, cache: 'hit' | 'miss' | 'coalesced') => new Response(page, {
          status: missingThread ? 404 : 200,
          headers: { ...pageHeaders, 'x-render-cache': cache },
        })
        const cached = shared ? undefined : renderCache.get(cacheKey)
        if (cached !== undefined) return respond(cached, 'hit')

        const pending = shared ? undefined : pendingRenders.get(cacheKey)
        let render = pending
        if (!render) {
          const revision = stateRev
          render = renderHarnessView(viewProps(engine.current, viewOptions)).then(html => html === null ? null : pageEncoder.encode(html))
          if (!shared) {
            render = render.then((page) => {
              if (page !== null && revision === stateRev) {
                renderCache.set(cacheKey, page)
                if (renderCache.size > RENDER_CACHE_CAP) {
                  const oldest = renderCache.keys().next().value
                  if (oldest !== undefined) renderCache.delete(oldest)
                }
              }
              return page
            }).finally(() => {
              if (revision === stateRev) pendingRenders.delete(cacheKey)
            })
            pendingRenders.set(cacheKey, render)
          }
        }
        return render.then((page) => {
          if (page === null) return new Response('view not found', { status: 404 })
          return respond(page, pending ? 'coalesced' : 'miss')
        }).catch((error: unknown) => {
          // A template error must not take the socket down with it.
          const message = error instanceof Error ? error.message : String(error)
          return new Response(`view failed to render: ${message}`, { status: 500 })
        })
      }

      // What the page can actually see of the native host.
      //
      // Craft's JS is injected by the host, so whether `window.craft` and its
      // gesture surface exist in a given window type is a property of the
      // build, not of our code — and the only honest way to know is to ask the
      // page. Reported here rather than console-logged so a headless check can
      // read it.
      if (url.pathname === '/native-probe' && request.method === 'POST') {
        return request.json().then((body) => {
          if (!body || typeof body !== 'object' || Array.isArray(body)) return new Response('bad probe', { status: 400 })
          nativeProbe = body as Record<string, unknown>
          // The page reports on every navigation. Only the first native parse
          // report after a host launch measures startup, using the host clock.
          if (windowSpawnedAt !== null && nativeProbe.craft === true && nativeProbe.phase === undefined) {
            nativeColdStartMs = Math.round(performance.now() - windowSpawnedAt)
            windowSpawnedAt = null
            console.warn(`[native] cold start: ${nativeColdStartMs}ms (window spawn → page JS)`)
          }
          delete nativeProbe.coldStartMs
          if (nativeProbe.craft === true && nativeColdStartMs !== undefined)
            nativeProbe.coldStartMs = nativeColdStartMs
          console.warn('[native] probe:', JSON.stringify(nativeProbe))
          return new Response('ok')
        }).catch(() => new Response('bad probe', { status: 400 }))
      }

      if (url.pathname === '/native-probe')
        return Response.json(nativeProbe ?? { seen: false })

      if (url.pathname === '/health') {
        return Response.json({
          ok: true,
          sessions: engine.current.sessions.size,
          profiles: engine.current.profiles.size,
          clients: sockets.size,
        })
      }

      return new Response('not found', { status: 404 })
    },

    websocket: {
      open(socket) {
        const preview = socket.data.previewTunnel
        if (preview) {
          const activeDevice = engine.current.devices.get(preview.deviceId)
          if (preview.deviceId !== 'local' && (!activeDevice || activeDevice.tokenHash !== preview.tokenHash)) {
            socket.close(4001, 'Preview access changed.')
          }
          else if (previewScopeAvailable(preview.workspaceId, preview.sessionId)) previewTunnels.open(socket, preview)
          else socket.close(4001, 'Preview scope closed.')
          return
        }
        sockets.add(socket)
        send(socket, { t: 'ready', profiles: engine.current.profiles.size })
      },
      close(socket) {
        if (socket.data.previewTunnel) {
          previewTunnels.disconnect(socket)
          return
        }
        sockets.delete(socket)
        attentionSockets.delete(socket)
        resumableAttentionSockets.delete(socket)
        socket.data.catchingUp.clear()
        drained(socket)
        terminals.disconnect(socket)
      },
      drain(socket) {
        if (socket.data.previewTunnel) previewTunnels.drain(socket)
        else drained(socket)
      },
      message(socket, message) {
        if (socket.data.previewTunnel) {
          previewTunnels.write(socket, message)
          return
        }
        // Text frames are not part of the protocol: the contract is CBOR, and
        // silently accepting JSON would let two encodings drift apart.
        if (typeof message === 'string') {
          send(socket, { t: 'protocol-error', message: 'binary CBOR frames only' })
          return
        }
        void onFrame(socket, new Uint8Array(message))
      },
    },
  })

  const closeStores = () => {
    savedProviders.close()
    projectScripts.close()
    projectSetup.close()
    mcpIntegrations.close()
    operationStores.close()
    projectTools.close()
    projectClones.close()
    workflows?.stop()
    threadSearchHistory.close()
    threadMessageIndex.close()
    store.close()
  }

  // Opened last: a relay that starts advertising a URL before the socket is
  // listening would hand out an address that 502s for its first requests.
  let tunnel: Awaited<ReturnType<typeof openTunnel>> | null = null
  if (options.tunnel) {
    const settings = typeof options.tunnel === 'object' ? options.tunnel : {}
    try {
      tunnel = await openTunnel({
        port,
        authenticated: access !== null,
        ...(settings.server ? { server: settings.server } : {}),
        ...(settings.subdomain ? { subdomain: settings.subdomain } : {}),
      })
    }
    catch (error) {
      // An unreachable relay must not leave the port bound and the database
      // open. A caller that catches this and retries would otherwise find its
      // own port in use, by itself.
      server.stop(true)
      closeStores()
      throw error
    }
  }

  const reapComposerStashes = () => {
    void composerAttachments.reapStashes().catch(() => {})
    void composerSecrets.sweep().catch(() => {})
  }
  reapComposerStashes()
  const composerStashTimer = setInterval(reapComposerStashes, 60 * 60 * 1000)
  composerStashTimer.unref()
  scheduleThreadMaintenance()
  runPendingSettlements()
  projectClones.recover()
  for (const continuation of restartContinuations) startTurn(continuation.sessionId, continuation)
  workflows?.wake()
  const reachable = hostname === '0.0.0.0' ? '127.0.0.1' : hostname === '::' ? '::1' : hostname
  lease.announce(`http://${reachable.includes(':') ? `[${reachable}]` : reachable}:${server.port}`)
  let stopped: Promise<void> | undefined
  return {
    server,
    engine,
    runtime,
    access,
    tunnelUrl: tunnel?.url ?? null,
    checkPullRequests: pullRequestWatcher.check,
    markWindowSpawned: () => {
      void loadBrowserAssets().catch(() => {})
      windowSpawnedAt = performance.now()
      nativeColdStartMs = undefined
      nativeProbe = null
    },
    stop: () => stopped ??= (() => {
      closing = true
      syncSleepInhibitor()
      clearTimeout(maintenanceTimer)
      clearTimeout(settlementRetry)
      clearInterval(composerStashTimer)
      if (buddiesGitHubTimer) {
        clearInterval(buddiesGitHubTimer)
        buddiesGitHubTimer = null
      }
      pullRequestWatcher.close()
      milestones.close()
      buddiesHub.closeAll()
      companionStreams.close()
      webhooks.close()
      for (const timer of compactTimers.values()) clearTimeout(timer)
      compactTimers.clear()
      const ending = Promise.allSettled([tunnel?.close(), runtime.stopAll(), operationStores.reviewGuides.close(), previewBrowser?.stop()])
      settlementAbort.abort()
      terminals.shutdown()
      previewTunnels.endMatching(() => true, 'Host is closing.')
      server.stop(true)
      closeStores()
      issueTrackerAccounts.close()
      lease.release()
      return ending.then(() => {})
    })(),
  }
}
