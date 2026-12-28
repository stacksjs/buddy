import type { IssueProjectBinding } from './issue-projects'
import type { ProviderHandoff } from './provider-handoff'
/**
 * The event surface — what actually happened, in order.
 *
 * Events are facts in the past tense. Nothing here is a request, nothing is
 * conditional, and nothing is ever updated or deleted: a fact that turns out to
 * be wrong is corrected by a later fact. That is what makes replay meaningful.
 */

import type { ApprovalSelection, CodexTurnOptions, CodexTurnSelection, ModelTurnSelection, ConnectorApproval, DriverKind, ModelFavorite, ToolApprovalChoice } from './commands'
import type { ThreadMcpApp } from './mcp-apps'
import type { PermissionFallback, PermissionMode } from './permission-modes'
import type { ComposerAttachment } from './composer-attachments'
import type { UsageLimitStop } from './usage-limit'
import type { TerminalExcerpt } from './terminal-excerpts'
import type { QueuedFollowUp, SteeringOutcome } from './follow-ups'
import type { InputQuestion, QuestionAttachment } from './input'
import type { IssueReference } from './issue-reference'
import type { Subagent } from './subagents'
import type { ClaudeAccountCompaction, HostSettings } from './settings'
import type { ThreadNavigation, ThreadUndoRecord, ThreadUndoScopeUpdate } from './thread-navigation'

export interface EventBase {
  /** Monotonic per session, starting at 1. Assigned inside the command queue. */
  seq: number
  sessionId: number
  /** The command this event came from, for idempotency and for tracing. */
  commandId: string
  at: number
  /** Host storage clock for activity events. Older stores can omit it. */
  recordedAt?: number | null
}

export interface CheckoutIntent {
  repository: string
  path: string
  branch: string
  base: string
}

/** Client selections use project-relative repository keys. */
export interface WorktreeSelection {
  repositories?: string[]
  baseBranch?: string
}

export interface RepositoryPullRequest {
  repository: string
  number: number
  repositoryKey: string
  title?: string
  titleUpdatedAt?: number
}

type PullRequestIdentity = Pick<RepositoryPullRequest, 'repository' | 'number'>

export function samePullRequestIdentity(left: PullRequestIdentity, right: PullRequestIdentity): boolean {
  return left.number === right.number && left.repository.toLowerCase() === right.repository.toLowerCase()
}

/** What a finished rewind could not put back, or undefined when it restored everything. */
export function rewindGaps(result: { skipped?: string[], leftOut?: string[] }): string | undefined {
  const gaps = [
    result.skipped?.length && `No earlier checkpoint for ${result.skipped.join(', ')}.`,
    result.leftOut?.length && `Too large to save, so left as they are now: ${result.leftOut.join(', ')}.`,
  ].filter(Boolean)
  return gaps.length ? `Rewind finished. ${gaps.join(' ')}` : undefined
}

export function normalizePullRequestTitle(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.replace(/[\r\n\t]+/g, ' ').replaceAll('\0', '').trim()
  return [...text].slice(0, 256).join('') || undefined
}

export interface PullRequestCheckout extends RepositoryPullRequest {
  commit: string
}

export interface CombinedWorktreeIntent {
  repository: string
  path: string
  branch: string
  checkouts: Array<CheckoutIntent & { key: string, label: string }>
  links: Array<{ source: string, path: string }>
  /** Fingerprint of the host project configuration. Command text stays on disk. */
  layout?: { fingerprint: string, baseBranch?: string }
}

export type WorktreeIntent = CheckoutIntent | CombinedWorktreeIntent

/** A host-owned Git branch switch recorded before touching the checkout. */
export interface GitBranchAttempt {
  id: string
  repositoryKey: string
  path: string
  from: string
  to: string
  base: string
}

export interface RepositoryCheckpoint {
  /** Empty for the project repository, otherwise a project-relative repository key. */
  key: string
  vcsRef: string
  tree?: string
}

export interface ConversationRewindPoint {
  providerSessionId: string
  beforeTurnId: string
  newestTurnId: string
  retainedTurnId?: string
}

export interface ProviderCompaction {
  summary: string
  tokensBefore?: number
  estimatedTokensAfter?: number
}

export interface ProviderContextUsage {
  usedTokens: number
  maxTokens?: number
  /** Date.now() timestamp for the provider's confirmed prompt-cache expiry, when known. */
  promptCacheExpiresAt?: number
}

export interface ForkSource {
  sessionId: number
  turnId: number
  /** A missing native ID creates a portable fork with the selected history. */
  providerSessionId?: string
}

export interface ImportedThreadHistory {
  title?: string
  lastActivityAt: number
  turns: Array<{ prompt: string, response: string }>
  checkoutPath?: string
  omittedTurns?: number
  native?: ImportedNativeConversation
}

export interface ImportedNativeConversation {
  sessionId: string
  transcriptId: string
  transcriptPath: string
  historyScope: string
}

export type EventPayload =
  | { type: 'session.created', workspaceId: number, driverKind: DriverKind, permissionMode?: PermissionMode, mcpServers?: Record<string, boolean>, hiddenSkills?: string[], providerInstanceId?: number, model?: string, modelName?: string, codexTurnOptions?: CodexTurnOptions, reasoningEffort?: string, kiroAgent?: string, isolate?: boolean, worktree?: WorktreeSelection, forkFrom?: ForkSource, pullRequest?: PullRequestCheckout, issue?: IssueReference, importedHistory?: ImportedThreadHistory }
  | { type: 'session.stopped' }
  | { type: 'session.permission-changed', mode: PermissionMode }
  | { type: 'session.mcp-changed', name: string, enabled: boolean | null }
  | { type: 'session.skill-changed', name: string, enabled: boolean }
  | { type: 'session.permission-fallback', fallback: PermissionFallback | null }
  | { type: 'session.navigation-changed', changes: Partial<ThreadNavigation>, undo?: ThreadUndoRecord, undoScope?: ThreadUndoScopeUpdate }
  | { type: 'session.failed', message: string, usageLimit?: UsageLimitStop & { resume: boolean } }
  | { type: 'session.usage-limit-resume-changed', turnId: number, resume: boolean }
  /** Worth telling the user, but nothing stopped. The next turn clears it. */
  | { type: 'session.noticed', message: string, mcpSignIn?: { server: string, done?: true } }
  | { type: 'session.provider-bound', providerSessionId: string, turnId?: number }
  /** The provider could not reopen its conversation. A new one gets the turns through `afterTurnId`. */
  | { type: 'session.conversation-lost', afterTurnId: number }
  | { type: 'session.fork-finished', providerSessionId: string, copiedProviderTurnIds?: Record<string, string> }
  | { type: 'session.fork-portable' }
  | { type: 'session.fork-failed', message: string }
  | { type: 'session.provider-switched', afterTurnId: number, driverKind: DriverKind, providerInstanceId?: number, model?: string, modelName?: string, codexTurnOptions?: CodexTurnOptions, reasoningEffort?: string, kiroAgent?: string, resumeNative?: true }
  | { type: 'turn.rewind-requested', turnId: number, operation: string, point: ConversationRewindPoint, checkpointId?: number }
  | { type: 'turn.rewind-provider-confirmed', operation: string }
  | { type: 'turn.rewind-settled', operation: string, outcome: 'rewound' | 'unchanged' | 'uncertain', message?: string }
  | { type: 'turn.started', turnId: number, role: 'user' | 'assistant', text?: string, nativeContinuation?: { sourceTurnId: number, taskId: string }, attachments?: ComposerAttachment[], terminalExcerpts?: TerminalExcerpt[], queuedId?: string, modelName?: string, codexSelection?: CodexTurnSelection, modelSelection?: ModelTurnSelection, modelChanged?: boolean, switchedProvider?: DriverKind, providerHandoff?: ProviderHandoff, compaction?: true, automaticCompaction?: true, freshContext?: true, replacesTurnId?: number, restartedFromTurnId?: number, continuesLimitedTurnId?: number, prepareRecoveryLaunch?: true, worktree?: WorktreeSelection }
  | { type: 'turn.recovery-claimed', turnId: number }
  | { type: 'queue.added', entry: QueuedFollowUp }
  | { type: 'queue.edited', id: string, text: string, terminalExcerpts?: TerminalExcerpt[] }
  | { type: 'queue.removed', id: string }
  | { type: 'queue.moved', id: string, toIndex: number }
  | { type: 'queue.held' }
  | { type: 'turn.steering-ready', turnId: number, canReplaceWithImage?: true }
  | { type: 'turn.steer.requested', turnId: number, id: string, requestId: string, text: string, terminalExcerpts?: TerminalExcerpt[] }
  | { type: 'turn.steer.resolved', turnId: number, id: string, outcome: SteeringOutcome, text: string, terminalExcerpts?: TerminalExcerpt[] }
  | { type: 'turn.context-usage', turnId: number, usage: ProviderContextUsage }
  | { type: 'turn.completed', finalResponse?: string, turnId: number, tokensIn: number, tokensOut: number, cacheRead?: number, cacheWrite?: number, cost: number, providerTurnId?: string, responseForkable?: true, reviewRepositories?: string[], contextCompacted?: true, contextCompaction?: ProviderCompaction, contextUsage?: ProviderContextUsage, handoffDeferredThroughTurnId?: number }
  | { type: 'turn.interrupted', turnId: number }
  | { type: 'turn.failed', turnId: number, message: string }
  | { type: 'assistant.delta', turnId: number, text: string }
  | { type: 'subagent.updated', turnId: number, subagent: Subagent }
  | { type: 'subagent.delta', turnId: number, parentCallId: string, text: string }
  | { type: 'tool.call.began', turnId: number, callId: string, toolName: string, detail?: string, parentCallId?: string }
  | { type: 'tool.call.ended', turnId: number, callId: string, ok: boolean }
  | { type: 'tool.app.shown', turnId: number, app: ThreadMcpApp }
  | { type: 'approval.requested', approvalId: number, turnId?: number, requestId: string, toolName: string, detail?: string, choices?: ToolApprovalChoice[], connector?: ConnectorApproval, supportsFeedback?: true }
  | ({ type: 'approval.resolved', approvalId: number, feedback?: string } & ApprovalSelection)
  | { type: 'input.requested', requestId: string, turnId: number, questions: InputQuestion[] }
  | { type: 'input.resolved', requestId: string, turnId: number, outcome: 'answered' | 'declined' | 'interrupted', attachments?: QuestionAttachment[] }
  /** `vcsRef` is the commit holding the snapshot; see server/checkpoint.ts. */
  | { type: 'checkpoint.captured', checkpointId: number, turnId: number, kind: 'turn-start' | 'turn-end' | 'manual', vcsRef: string, tree?: string, repositories?: RepositoryCheckpoint[] }
  /**
   * A revert was accepted, in the same sense `turn.started` means a turn was
   * accepted: the checkpoint exists and the runtime has been told to put the
   * workspace back. A failed restore emits `checkpoint.restore-failed`,
   * so the log carries both the intent and the outcome.
   */
  | { type: 'checkpoint.reverted', checkpointId: number, coordinated?: true }
  /**
   * The workspace is actually back.
   *
   * Separate from `checkpoint.reverted`, which only says the revert was
   * accepted. The git work happens after that, and a client that acted on
   * acceptance alone reloaded into a half-restored tree — files rewritten,
   * files the agent added not yet removed.
   */
  /** The host reserved this exact checkout before asking Git to create it. */
  | { type: 'session.worktree-reserved', intent: WorktreeIntent }
  /** This session got its own checkout and branch. */
  | { type: 'session.isolated', worktreePath: string, branch: string, combined?: CombinedWorktreeIntent }
  | { type: 'session.git-branch-started', attempt: GitBranchAttempt }
  | { type: 'session.git-branch-resolved', id: string, switched: boolean, worktreeBranch?: string }
  | { type: 'session.pull-request-linked', pullRequest: RepositoryPullRequest }
  | { type: 'session.pull-request-title-updated', repository: string, number: number, title: string }
  | { type: 'session.issue-link-changed', issue: IssueReference, linked: boolean }
  | { type: 'session.worktree-restored' }
  | { type: 'checkpoint.restored', checkpointId: number, restored: number, removed: number, skipped?: string[], leftOut?: string[] }
  | { type: 'checkpoint.restore-failed', checkpointId: number, message: string }
  /** Only the settings that actually changed, for the same reason as below. */
  | { type: 'settings.updated', changes: Partial<HostSettings>, workspaceId?: number, profileId?: number, inherit?: Array<keyof HostSettings> }
  | { type: 'profile.created', profileId: number, name: string, icon?: string, tint?: string }
  /**
   * Only the fields that changed. Absent means "leave it alone", which is what
   * lets a rename and a recolour be separate intents rather than one command
   * that has to restate everything.
   */
  | { type: 'profile.updated', profileId: number, name?: string, icon?: string, tint?: string, position?: number }
  | { type: 'profile.claude-compaction.updated', profileId: number, providerInstanceId: number, changes: ClaudeAccountCompaction }
  | { type: 'profile.model-favorite.changed', profileId: number, favorite: ModelFavorite, selected: boolean }
  /**
   * The workspaces and sessions removed along with it.
   *
   * Carried on the event rather than recomputed on replay, because the
   * projection at replay time is the one *before* this event and would have to
   * re-derive the cascade identically forever. Recording what was actually
   * removed also lets the log answer "where did that session go?".
   */
  | { type: 'profile.deleted', profileId: number, workspaceIds: number[], sessionIds: number[] }
  | {
      type: 'mcp.added'
      profileId: number
      name: string
      transport: 'stdio' | 'sse' | 'http'
      command?: string
      args?: string[]
      env?: Record<string, string>
      url?: string
      headers?: Record<string, string>
    }
  | { type: 'mcp.removed', profileId: number, name: string }
  | { type: 'mcp.enabledChanged', profileId: number, name: string, enabled: boolean }
  | { type: 'workspace.added', workspaceId: number, profileId: number, path: string, scratch?: boolean }
  | { type: 'workspace.promoted', workspaceId: number }
  | { type: 'workspace.trust-changed', workspaceId: number, trusted: boolean }
  | { type: 'workspace.issue-projects-changed', workspaceId: number, projects: IssueProjectBinding[] }
  | { type: 'device.paired', deviceId: string, name: string, tokenHash: string, at: number }
  | { type: 'device.renewed', deviceId: string, tokenHash: string }
  | { type: 'device.revoked', deviceId: string }

export type HarnessEvent = EventBase & { payload: EventPayload }

export type EventType = EventPayload['type']

/**
 * Events that carry no session, because they happened before or outside one.
 *
 * They still get a sequence number and still live in the log; they just use the
 * reserved session id 0 rather than inventing a second log with its own
 * ordering rules.
 */
export const GLOBAL_SESSION_ID = 0

const GLOBAL_EVENT_TYPES: ReadonlySet<string> = new Set<EventType>([
  'settings.updated',
  'profile.created',
  'profile.updated',
  'profile.claude-compaction.updated',
  'profile.model-favorite.changed',
  'profile.deleted',
  'workspace.added',
  'workspace.promoted',
  'workspace.trust-changed',
  'workspace.issue-projects-changed',
])

export function isGlobalEvent(type: string): boolean {
  return GLOBAL_EVENT_TYPES.has(type)
}
