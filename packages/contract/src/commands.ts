/**
 * The command surface.
 *
 * Two populations, and the split is a security boundary rather than a naming
 * convention: `ClientCommand` is everything a connected client may dispatch,
 * `InternalCommand` is everything only the server may raise. Provider output
 * arrives as internal commands and goes through the same queue, so there is one
 * ordering and one audit trail rather than two.
 */

import type { IssueProjectBinding } from './issue-projects'
import type { GitBranchAttempt, ImportedThreadHistory, ProviderCompaction, ProviderContextUsage, PullRequestCheckout, RepositoryCheckpoint, RepositoryPullRequest, WorktreeIntent, WorktreeSelection } from './events'
import type { ThreadMcpApp } from './mcp-apps'
import type { PermissionFallback, PermissionMode } from './permission-modes'
import type { SteeringOutcome } from './follow-ups'
import type { UsageLimitStop } from './usage-limit'
import type { ClaudeAccountCompaction, HostSettings } from './settings'
import type { ProviderHandoff } from './provider-handoff'
import type { ComposerAttachment, ComposerUploads } from './composer-attachments'
import type { TerminalExcerpt } from './terminal-excerpts'
import type { InputQuestion, InputResponse, QuestionAttachment } from './input'
import type { ThreadOrganizationAction } from './thread-navigation'
import type { IssueReference } from './issue-reference'
import type { SubagentUpdate } from './subagents'

export type DriverKind = 'claude' | 'codex' | 'cursor' | 'opencode' | 'grok' | 'kiro' | 'pi' | 'copilot' | 'antigravity' | 'muse' | 'fx' | 'acp'

export interface CodexTurnOptions {
  effort?: string
  serviceTier?: string
}

export interface ModelTurnSelection {
  model: string
  effort?: string
  agent?: string
}

export type CodexTurnSelection = Omit<ModelTurnSelection, 'agent'> & CodexTurnOptions

/** Agents whose model and effort can change between turns of one conversation. Codex has its own selection, with speed tiers. */
export const modelSelectionDrivers: readonly DriverKind[] = ['claude', 'kiro', 'pi', 'muse']

export function modelSelectionLabel(selection: ModelTurnSelection & { serviceTier?: string }): string {
  const { model, effort, serviceTier, agent } = selection
  const display = (value: string) => value.charAt(0).toUpperCase() + value.slice(1)
  return [model, agent, effort && (effort === 'xhigh' ? 'Extra high' : display(effort)), serviceTier && display(serviceTier)]
    .filter(Boolean).join(' · ')
}

export const codexSelectionLabel = modelSelectionLabel

export interface ModelFavorite {
  driverKind: DriverKind
  providerInstanceId?: number
  model: string
}

export type ApprovalDecision = 'allowed' | 'denied' | 'cancelled'
export type ApprovalScope = 'once' | 'session' | 'workspace' | 'always'

export interface ApprovalChoice {
  decision: ApprovalDecision
  scope: ApprovalScope
  label: string
}

export interface ToolApprovalChoice extends ApprovalChoice {
  id: string
  detail?: string
}

export type ApprovalSelection = Pick<ApprovalChoice, 'decision' | 'scope'> & { choiceId?: string }

export function offeredToolApproval(choices: readonly ToolApprovalChoice[], selection: ApprovalSelection): ToolApprovalChoice | undefined {
  const matches = choices.filter(choice => choice.decision === selection.decision && choice.scope === selection.scope
    && (selection.choiceId === undefined || choice.id === selection.choiceId))
  return matches.length === 1 ? matches[0] : undefined
}

export function approvalOutcomeLabel(outcome: (ApprovalSelection & { feedback?: string }) | 'expired'): string {
  if (outcome === 'expired') return 'Request expired'
  if (outcome.decision === 'cancelled') return 'Cancelled'
  if (outcome.feedback !== undefined) return 'Feedback sent'
  const decision = outcome.decision === 'allowed' ? 'Allowed' : 'Denied'
  if (outcome.scope === 'session') return `${decision} for this session`
  if (outcome.scope === 'workspace') return `${decision} for this workspace`
  if (outcome.scope === 'always') return `${decision} always`
  return decision
}

export interface ConnectorApproval {
  prompt: string
  choices: ApprovalChoice[]
}

/** Commands a client is allowed to dispatch. */
export type ClientCommand =
  | {
      type: 'session.create'
      workspaceId: number
      driverKind: DriverKind
      permissionMode?: PermissionMode
      model?: string
      codexTurnOptions?: CodexTurnOptions
      reasoningEffort?: string
      kiroAgent?: string
      /**
       * Run this session in a git worktree of its own.
       *
       * Sessions otherwise share the workspace, which is fine until two run at
       * once and edit the same files. A plain project can contain repositories.
       */
      isolate?: boolean
      worktree?: WorktreeSelection
      providerInstanceId?: number
      issue?: IssueReference
    }
  | { type: 'session.scratch.create', profileId?: number, driverKind: DriverKind, permissionMode?: PermissionMode, providerInstanceId?: number, label: string, model?: string, codexTurnOptions?: CodexTurnOptions, reasoningEffort?: string, kiroAgent?: string }
  | { type: 'session.fork', sessionId: number, turnId: number }
  | { type: 'session.handoff', sessionId: number, afterTurnId: number, driverKind: DriverKind, providerInstanceId?: number, model?: string, codexTurnOptions?: CodexTurnOptions, reasoningEffort?: string, kiroAgent?: string, text: string, freshContext?: true, uploads?: ComposerUploads, terminalExcerpts?: TerminalExcerpt[] }
  | { type: 'session.turn.start', sessionId: number, text: string, codexSelection?: CodexTurnSelection, modelSelection?: ModelTurnSelection, compactAfterTurnId?: number, freshContext?: true, uploads?: ComposerUploads, terminalExcerpts?: TerminalExcerpt[], replacesTurnId?: number }
  | { type: 'session.turn.interrupt', sessionId: number }
  | { type: 'session.permission.set', sessionId: number, mode: PermissionMode }
  /** Null returns the thread to what its profile says about this server. */
  | { type: 'session.mcp.set', sessionId: number, name: string, enabled: boolean | null }
  | { type: 'session.skill.set', sessionId: number, name: string, enabled: boolean }
  /** Whether a thread its usage limit stopped continues once the limit resets. */
  | { type: 'session.usage-limit.resume', sessionId: number, turnId: number, resume: boolean }
  | { type: 'session.queue.add', sessionId: number, text: string, codexSelection?: CodexTurnSelection, modelSelection?: ModelTurnSelection, freshContext?: true, uploads?: ComposerUploads, terminalExcerpts?: TerminalExcerpt[] }
  | { type: 'session.queue.edit', sessionId: number, id: string, text: string, previousText: string, terminalExcerpts?: TerminalExcerpt[], previousTerminalExcerptIds?: string[] }
  | { type: 'session.queue.remove', sessionId: number, id: string }
  | { type: 'session.queue.move', sessionId: number, id: string, direction: 'up' | 'down' }
  | { type: 'session.queue.send', sessionId: number, id?: string, confirmResend?: boolean }
  | ({ type: 'session.turn.steer', sessionId: number, turnId: number } & ({ id: string } | { text: string, terminalExcerpts?: TerminalExcerpt[] }))
  | ({ type: 'session.approval.respond', sessionId: number, approvalId: number, feedback?: string } & ApprovalSelection)
  | ({ type: 'session.input.respond', sessionId: number, requestId: string } & InputResponse)
  | { type: 'session.turn.rewind', sessionId: number, turnId: number, verifyOnly?: true, restoreFiles?: true }
  | { type: 'session.checkpoint.revert', sessionId: number, checkpointId: number }
  | { type: 'session.stop', sessionId: number }
  | ({ type: 'session.organize', sessionId: number, undoScope?: string, undoBatch?: string } & ThreadOrganizationAction)
  /**
   * Change one or more host settings.
   *
   * Client-dispatchable, like every other preference in this list: a setting
   * that every client of the host shares still has to be changeable from any
   * of them. Unknown keys are dropped rather than refused, so a newer client
   * may send a setting this host has not heard of.
   */
  | {
    type: 'settings.update'
    changes: Partial<HostSettings>
    /**
     * Change what this project answers instead of the host's own answer.
     *
     * Absent means the host itself, which is what every client used to send.
     * `inherit` hands keys back to the host, which a value cannot express:
     * `autoSettleAfterDays: null` is a real answer ("never settle here"), not
     * an absence.
     */
    workspaceId?: number
    /**
     * Or the profile's own answer, which every project in it that pins
     * nothing follows. One scope per command: a change belongs to the host,
     * to a profile, or to a project, and naming two of them is a mistake
     * rather than a precedence question.
     */
    profileId?: number
    inherit?: Array<keyof HostSettings>
  }
  | { type: 'profile.create', name: string, icon?: string, tint?: string }
  | { type: 'profile.update', profileId: number, name?: string, icon?: string, tint?: string, position?: number }
  | { type: 'profile.claude-compaction.update', profileId: number, providerInstanceId: number, changes: ClaudeAccountCompaction }
  | { type: 'profile.model-favorite.set', profileId: number, favorite: ModelFavorite, selected: boolean }
  | { type: 'profile.delete', profileId: number }
  /**
   * Attach an MCP server to a profile.
   *
   * Values in `env`, `headers`, `url` and `args` may be `${VAR}` references,
   * resolved from the server's environment when an agent starts. The log keeps
   * the reference; a literal secret written here would be recorded in plaintext
   * in a file designed never to forget.
   */
  | {
      type: 'mcp.add'
      profileId: number
      name: string
      transport: 'stdio' | 'sse' | 'http'
      command?: string
      args?: string[]
      env?: Record<string, string>
      url?: string
      headers?: Record<string, string>
    }
  | { type: 'mcp.remove', profileId: number, name: string }
  | { type: 'mcp.setEnabled', profileId: number, name: string, enabled: boolean }
  | { type: 'workspace.add', profileId: number, path: string, name?: string }
  | { type: 'workspace.register', profileId?: number, path: string, trusted: boolean }
  | { type: 'workspace.promote', workspaceId: number }
  | { type: 'workspace.trust', workspaceId: number, trusted: boolean }
  /**
   * Withdraw a paired device's access.
   *
   * Client-dispatchable where `device.pair` is not, and the asymmetry is the
   * point: pairing grants access and must prove possession of a code shown on
   * the host, so only the server may raise it. Revoking only ever removes
   * access, so anyone already holding a valid connection may do it — which is
   * exactly the person whose phone was just lost.
   */
  | { type: 'device.revoke', deviceId: string }

/**
 * Commands only the server raises, mostly from provider output.
 *
 * A client that sends one of these is rejected — holding a valid socket is not
 * authorisation to forge assistant text.
 */
export type InternalCommand =
  | { type: 'thread.history.import', workspaceId: number, driverKind: 'claude' | 'codex' | 'pi', providerInstanceId?: number, history: ImportedThreadHistory }
  | { type: 'thread.turn.interrupt', sessionId: number, turnId: number }
  | { type: 'thread.turn.recover', sessionId: number, turnId: number }
  | { type: 'thread.recovery.claim', sessionId: number, turnId: number }
  | { type: 'thread.snooze.elapsed', sessionId: number, until: number }
  | { type: 'thread.settle.inactive', sessionId: number }
  | { type: 'thread.steer.ready', sessionId: number, turnId: number, canReplaceWithImage?: true }
  | { type: 'thread.steer.settle', sessionId: number, id: string, requestId: string, outcome: SteeringOutcome }
  | { type: 'thread.queue.advance', sessionId: number }
  | { type: 'thread.subagent.continue', sessionId: number, sourceTurnId: number, taskId: string, providerSessionId: string, retainedQuery?: true }
  | { type: 'thread.compact.idle', sessionId: number, afterTurnId: number }
  | { type: 'thread.queue.hold', sessionId: number }
  | { type: 'thread.scratch.create', profileId?: number, driverKind: DriverKind, permissionMode?: PermissionMode, providerInstanceId?: number, path: string, model?: string, modelName?: string, codexTurnOptions?: CodexTurnOptions, reasoningEffort?: string, kiroAgent?: string }
  | { type: 'thread.message.assistant.delta', sessionId: number, turnId: number, text: string }
  | { type: 'thread.message.assistant.complete', sessionId: number, turnId: number }
  | { type: 'thread.subagent.update', sessionId: number, turnId: number, update: SubagentUpdate, backgroundProviderSessionId?: string, retainedQuery?: true }
  | { type: 'thread.subagent.delta', sessionId: number, turnId: number, parentCallId: string, text: string, backgroundProviderSessionId?: string, retainedQuery?: true }
  | { type: 'thread.tool.call.begin', sessionId: number, turnId: number, callId: string, toolName: string, args: unknown, parentCallId?: string, backgroundProviderSessionId?: string, retainedQuery?: true }
  | { type: 'thread.tool.call.end', sessionId: number, turnId: number, callId: string, ok: boolean, backgroundProviderSessionId?: string, retainedQuery?: true }
  | { type: 'thread.tool.app', sessionId: number, turnId: number, app: ThreadMcpApp }
  | { type: 'thread.approval.request', sessionId: number, turnId?: number, requestId: string, toolName: string, args: unknown, detail?: string, choices?: ToolApprovalChoice[], connector?: ConnectorApproval, supportsFeedback?: true }
  | { type: 'thread.approval.cancel', sessionId: number, approvalId: number }
  | { type: 'thread.input.request', sessionId: number, turnId: number, questions: InputQuestion[] }
  | { type: 'thread.input.cancel', sessionId: number, requestId: string }
  | { type: 'thread.composer.submit', intent: Extract<ClientCommand, { type: 'session.create' | 'session.turn.start' | 'session.queue.add' | 'session.handoff' }>, modelName?: string, attachments?: ComposerAttachment[], resumeCodexSession?: true, handoffLabels?: { from: Pick<ProviderHandoff['from'], 'account' | 'modelName'>, to: Pick<ProviderHandoff['to'], 'account' | 'modelName'> } }
  | ({ type: 'thread.input.answer', sessionId: number, requestId: string, attachments: QuestionAttachment[] } & InputResponse)
  | { type: 'thread.permission-fallback', sessionId: number, turnId: number, fallback: PermissionFallback | null }
  | { type: 'thread.turn.context-usage', sessionId: number, turnId: number, usage: ProviderContextUsage }
  | { type: 'thread.turn.complete', finalResponse?: string, sessionId: number, turnId: number, tokensIn: number, tokensOut: number, cacheRead?: number, cacheWrite?: number, cost: number, providerTurnId?: string, contextCompacted?: true, contextCompaction?: ProviderCompaction, contextUsage?: ProviderContextUsage, handoffDeferredThroughTurnId?: number }
  | { type: 'thread.fork.finished', sessionId: number, providerSessionId: string, copiedProviderTurnIds?: Record<string, string> }
  | { type: 'thread.fork.portable', sessionId: number }
  | { type: 'thread.fork.failed', sessionId: number, message: string }
  | { type: 'thread.pull-request.create', workspaceId: number, pullRequest: PullRequestCheckout }
  | { type: 'thread.pull-request.link', sessionId: number, pullRequest: RepositoryPullRequest }
  | { type: 'thread.pull-request.title', sessionId: number, repository: string, number: number, title: string }
  | { type: 'thread.issue.set', sessionId: number, issue: IssueReference, linked: boolean }
  /** Queues a message that moves the thread to a worktree when it is sent. */
  | { type: 'thread.worktree.move', sessionId: number, turnId: number, text: string, worktree: WorktreeSelection }
  | { type: 'thread.worktree.reserve', sessionId: number, intent: WorktreeIntent }
  | { type: 'thread.worktree.set', sessionId: number, worktreePath: string, branch: string }
  | { type: 'thread.worktree.restored', sessionId: number }
  | { type: 'thread.git-branch.begin', sessionId: number, attempt: GitBranchAttempt }
  | { type: 'thread.git-branch.resolve', sessionId: number, id: string, switched: boolean }
  | { type: 'thread.turn.rewind-provider-confirmed', sessionId: number, operation: string }
  | { type: 'thread.turn.rewind-result', sessionId: number, operation: string, outcome: 'rewound' | 'unchanged' | 'uncertain', message?: string }
  | { type: 'thread.checkpoint.restored', sessionId: number, checkpointId: number, restored: number, removed: number, skipped?: string[], leftOut?: string[] }
  | { type: 'thread.checkpoint.restore-failed', sessionId: number, checkpointId: number, message: string }
  | { type: 'thread.checkpoint.capture', sessionId: number, turnId: number, kind: 'turn-start' | 'turn-end' | 'manual', vcsRef: string, tree?: string, repositories?: RepositoryCheckpoint[] }
  | { type: 'thread.session.set', sessionId: number, providerSessionId: string, turnId?: number }
  /** The provider no longer has this thread's conversation, so the next launch must carry the history. */
  | { type: 'thread.conversation.lost', sessionId: number, turnId: number, providerSessionId: string }
  | { type: 'thread.handoff.claim', sessionId: number, turnId: number, providerSessionId: string }
  | { type: 'thread.error', sessionId: number, message: string, turnId?: number, usageLimit?: UsageLimitStop }
  /** The allowance that ended this turn is back, so continue it. */
  | { type: 'thread.usage-limit.elapsed', sessionId: number, turnId: number }
  /** Something the user should know about a turn that carries on regardless. */
  /** `mcpSignIn` names an MCP server that needs a sign-in, or with `done` one that no longer does. */
  | { type: 'thread.notice', sessionId: number, message: string, mcpSignIn?: { server: string, done?: true } }
  /**
   * Record a device that completed pairing.
   *
   * Internal because the server raises it only after verifying a pairing code
   * out of band. `tokenHash` is a SHA-256 of the bearer token: the log is
   * plaintext and permanent, so it stores something that can *check* a token
   * without being able to reproduce one.
   */
  | { type: 'device.pair', deviceId: string, name: string, tokenHash: string }
  /** Internal because the server first checks that the account can read each one. */
  | { type: 'workspace.issue-projects', workspaceId: number, projects: IssueProjectBinding[] }
  | { type: 'device.renew', deviceId: string, previousTokenHash: string, tokenHash: string }

export type Command = ClientCommand | InternalCommand

export type CommandType = Command['type']

/**
 * Who may send each client command. `host` needs the machine Harness runs on;
 * `paired` also accepts a paired phone or browser.
 *
 * A record rather than a list so that a new command does not compile until
 * someone decides. An MCP server is a command the host runs, so adding one is
 * the same privilege as opening a terminal.
 */
const clientCommandAccess: Record<ClientCommand['type'], 'host' | 'paired'> = {
  'session.create': 'paired',
  'session.scratch.create': 'paired',
  'session.turn.start': 'paired',
  'session.fork': 'paired',
  'session.handoff': 'paired',
  'session.turn.interrupt': 'paired',
  'session.permission.set': 'host',
  'session.mcp.set': 'host',
  'session.skill.set': 'host',
  'session.usage-limit.resume': 'paired',
  'session.turn.steer': 'paired',
  'session.queue.add': 'paired',
  'session.queue.edit': 'paired',
  'session.queue.remove': 'paired',
  'session.queue.move': 'paired',
  'session.queue.send': 'paired',
  'session.approval.respond': 'paired',
  'session.input.respond': 'paired',
  'session.checkpoint.revert': 'paired',
  'session.turn.rewind': 'paired',
  'mcp.add': 'host',
  'mcp.remove': 'host',
  'mcp.setEnabled': 'host',
  'session.stop': 'paired',
  'session.organize': 'paired',
  'settings.update': 'paired',
  'profile.create': 'paired',
  'profile.update': 'paired',
  'profile.claude-compaction.update': 'host',
  'profile.model-favorite.set': 'paired',
  'profile.delete': 'paired',
  'workspace.add': 'paired',
  'workspace.register': 'paired',
  'workspace.promote': 'paired',
  'workspace.trust': 'paired',
  'device.revoke': 'host',
}

export function isClearCommand(text: unknown): boolean {
  return typeof text === 'string' && text.trim().toLowerCase() === '/clear'
}

export function compactCommand(text: unknown, driverKind?: DriverKind): { customInstructions?: string } | undefined {
  if (typeof text !== 'string') return
  const command = text.trim()
  if (command === '/compact') return {}
  if (driverKind === 'pi' && /^\/compact\s/u.test(command))
    return { customInstructions: command.slice('/compact'.length).trim() }
}

export function isCompactCommand(text: unknown, driverKind?: DriverKind): boolean {
  return compactCommand(text, driverKind) !== undefined
}

/**
 * Whether a client may dispatch this command.
 *
 * Deliberately an allowlist. A denylist would mean every new internal command
 * is client-dispatchable until someone remembers to forbid it, and the failure
 * is silent.
 */
export function isClientCommand(type: string): type is ClientCommand['type'] {
  return Object.hasOwn(clientCommandAccess, type)
}

/** Whether a command must come from the Harness host rather than a paired device. */
export function needsHostPrivileges(type: ClientCommand['type']): boolean {
  return clientCommandAccess[type] === 'host'
}

/**
 * An envelope carries the command plus what the engine needs to order it and
 * to recognise a retry.
 */
export interface CommandEnvelope {
  /**
   * Client-generated, unique per intent. Re-sending the same id after a
   * dropped connection must not run the command twice — the receipt is what
   * makes "did that go through?" answerable without guessing.
   */
  id: string
  command: Command
  /** Wall-clock at dispatch, milliseconds. Recorded, never used for ordering. */
  at: number
}
