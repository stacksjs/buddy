/**
 * The driver boundary.
 *
 * This is the only place in harness that knows which agent is behind a session.
 * Everything above it names a session and speaks the contract's events, which is
 * what makes adding a provider one file plus one registry entry rather than a
 * change that ripples through the engine, the socket and the views.
 *
 * It is also the seam a first-party runtime slots into later (PLAN.md §17) —
 * `driverKind: 'harness'` beside `'claude'`, with nothing above it changing.
 */

import type { McpSignIn } from './mcp-sign-in'
import type { McpAppCapture, McpAppResult, McpAppTool, SubagentUpdate, ApprovalSelection, CodexTurnOptions, CodexTurnSelection, ModelTurnSelection, ProviderCompaction, ProviderContextUsage, ConnectorApproval, DriverKind, InputAnswer, InputQuestion, PermissionFallback, PermissionMode, SteeringOutcome, ToolApprovalChoice, UsageLimitStop } from '@harness/contract'

/**
 * What a driver emits while a turn runs.
 *
 * Deliberately narrow: it is the union every provider must normalise into, so
 * it carries only what the engine can actually act on. Provider-specific detail
 * that does not map here belongs in the driver, not leaked upward.
 */
export type ProviderEvent =
  /** The provider refused to resume before receiving history or the user request. */
  | { type: 'resume-unavailable' }
  | { type: 'permission-fallback', fallback: PermissionFallback | null }
  | { type: 'session-bound', providerSessionId: string }
  | { type: 'steering-ready', canReplaceWithImage?: true }
  | { type: 'assistant-delta', text: string }
  | { type: 'subagent-update', update: SubagentUpdate }
  | { type: 'subagent-delta', parentCallId: string, text: string }
  | { type: 'tool-call-begin', callId: string, toolName: string, args: unknown, parentCallId?: string }
  | { type: 'tool-call-end', callId: string, ok: boolean }
  /** The server of a finished tool call supplied a page to show for it. */
  | { type: 'tool-app', callId: string, app: McpAppCapture }
  | { type: 'approval-request', requestId: string, toolName: string, args: unknown, detail?: string, choices?: ToolApprovalChoice[], connector?: ConnectorApproval, supportsFeedback?: true }
  | { type: 'approval-cancelled', requestId: string }
  | { type: 'input-request', requestId: string, questions: InputQuestion[] }
  | { type: 'input-cancelled', requestId: string }
  | { type: 'context-usage', usage: ProviderContextUsage }
  /** An MCP server of the agent's cannot be used until someone signs in. Repeated each turn while that is so. */
  | { type: 'mcp-sign-in', server: string }
  /** `tokensIn` counts all input. The cache counts are the parts of it that were read from or written to a cache. */
  | { type: 'turn-complete', finalResponse?: string, tokensIn: number, tokensOut: number, cacheRead?: number, cacheWrite?: number, costMicros: number, providerTurnId?: string, contextCompacted?: true, contextCompaction?: ProviderCompaction, contextUsage?: ProviderContextUsage, handoffDeferred?: true }
  /** `usageLimit` marks a refusal that ends when the account's allowance returns. */
  | { type: 'error', message: string, usageLimit?: UsageLimitStop }

export type BackgroundSubagentEvent = Extract<ProviderEvent, {
  type: 'subagent-update' | 'subagent-delta' | 'tool-call-begin' | 'tool-call-end'
}>

export interface ProviderModel {
  id: string
  name: string
  isDefault: boolean
  reasoningEfforts: string[]
  defaultReasoningEffort?: string
  speedTiers: Array<{ id: string, name: string }>
  defaultSpeedTier?: string
}

export interface ProviderAgentOption {
  id: string
  label: string
  description?: string
  isDefault?: true
}

export interface ProviderUsageWindow {
  id: 'primary' | 'secondary' | 'individual'
  label: string
  usedPercent: number
  durationMinutes?: number
  resetsAt?: string
}

export type ProviderUsage =
  | { status: 'ready', windows: ProviderUsageWindow[] }
  | { status: 'unavailable' | 'failed' }

export interface DriverProbeOptions {
  includeModels?: boolean
  includeUsage?: boolean
}

/** A command or skill the agent itself runs when a message names it. */
export interface ProviderCommand {
  /** `/` starts the message. `$` names a skill anywhere in it. */
  prefix: '/' | '$'
  name: string
  description?: string
  /** What may follow the name, such as `<file>`. */
  argumentHint?: string
}

export interface ProbeResult {
  /**
   * `unavailable` is a first-class state, not a failure. A driver whose binary
   * is absent must surface as something the UI can explain, rather than
   * crashing the registry at startup.
   */
  status: 'ready' | 'unauthenticated' | 'unavailable' | 'failed'
  version?: string
  binaryPath?: string
  message?: string
  authentication?: 'native-login' | 'api-key'
  models?: ProviderModel[]
  commands?: ProviderCommand[]
  agents?: ProviderAgentOption[]
  usage?: ProviderUsage
}

export interface HistoricalContext {
  items: Array<{
    type: 'message'
    role: 'user' | 'assistant'
    content: Array<{ type: 'input_text' | 'output_text', text: string }>
  }>
  inlinePrompt: string
}

export interface HandoffHistoryQuery {
  itemId?: string
  textOffset?: number
  beforePosition?: number
}

export interface HandoffHistoryMetadata {
  id: string
  turn: number
  role: 'user' | 'assistant' | 'activity'
  textLength: number
}

export type ReadHandoffHistory = (query: HandoffHistoryQuery) =>
  | { error: string }
  | { items: HandoffHistoryMetadata[], earlierPosition: number | null }
  | { item: HandoffHistoryMetadata & { text: string }, nextTextOffset: number | null }

export interface StartTurnInput {
  text: string
  /** Host-resolved raster images for the Codex app-server. */
  localImages?: string[]
  /** Host-resolved raster images for agents that negotiate ACP image input. */
  acpImages?: Array<{ path: string, mimeType: string }>
  /** A replacement must send the image and may not fall back to a path. */
  requireInlineImages?: true
  codexSelection?: CodexTurnSelection
  modelSelection?: ModelTurnSelection
  /** Attributed history for a native conversation. */
  historicalContext?: HistoricalContext
  /** Host-only reader scoped to the saved portion of this conversation. */
  readHandoffHistory?: ReadHandoffHistory
  /** Keep a native slash command at the start if structured history is unavailable. */
  deferInlineHistory?: true
  /** Deliver late child activity while the original native conversation is still owned by this turn. */
  onBackgroundSubagent?: (providerSessionId: string, event: BackgroundSubagentEvent, retainedQuery?: true) => Promise<boolean>
  /** Adopt a task-notification continuation already started by the native conversation. */
  onNativeSubagentContinuation?: (providerSessionId: string, taskId: string, events: AsyncIterable<ProviderEvent>, retainedQuery?: true) => Promise<boolean>
  waitForHostSettlement?: () => Promise<boolean>
  onBackgroundSubagentsSettled?: () => void
  /** Provider's own session id, when resuming rather than starting fresh. */
  providerSessionId?: string
  /** A failed resume must settle before any prompt is sent to a different conversation. */
  requireResume?: boolean
  /** Require confirmation before sending a background continuation in native history. */
  restartContinuation?: true
  /** Report a confirmed native binding even when reopening a saved conversation. */
  reportResumedSession?: true
  /** Resume Claude Code through this saved assistant message. */
  resumeSessionAt?: string
  /** The native fork transcript can still be stored under the source worktree. */
  forkAcrossWorktrees?: true
}

export interface ForkInput {
  providerSessionId: string
  providerTurnId?: string
  /** Native boundaries of earlier turns that will also appear in the new thread. */
  inheritedProviderTurnIds?: string[]
  prompt: string
  response: string
}

export interface ForkResult {
  providerSessionId: string
  /** When the provider gives copied messages new IDs, map the old IDs to their copies. */
  copiedProviderTurnIds?: Record<string, string>
}

export interface ConversationRewindInput {
  providerSessionId: string
  beforeTurnId: string
  newestTurnId: string
  retainedTurnId?: string
  activeResumeSessionAt?: string
  verifyOnly?: boolean
}

export type ConversationRewindResult =
  | { outcome: 'rewound' }
  | { outcome: 'unchanged' | 'uncertain', message: string }

export interface NativeSubagentLaunch {
  providerSessionId: string
  taskId: string
  parentCallId: string
}

export interface ProviderInstance {
  subagentStopState?: (launch: NativeSubagentLaunch) => 'available' | 'requested' | undefined
  stopSubagent?: (launch: NativeSubagentLaunch) => Promise<boolean>
  /** A native connection is still processing child tasks after its root result. */
  hasBackgroundSubagents?: () => boolean
  /** Commands the open conversation accepts now. An agent can announce them before its first turn. */
  availableCommands?: () => ProviderCommand[]
  /** Names of the skills the open conversation can load, for an agent that lists them apart from its commands. */
  availableSkills?: () => string[]
  /** A compatible prompt can enter the retained native input stream. */
  canReuseBackgroundQuery?: () => boolean
  /** Accepts structured history and can fall back to the attributed prompt. */
  acceptsHistoricalContext?: boolean
  /** Stream one turn. Ends when the provider says the turn is over. */
  startTurn: (input: StartTurnInput) => AsyncIterable<ProviderEvent>
  /** Compact an existing provider conversation without a new user prompt. */
  compact?: (providerSessionId: string, options?: Pick<StartTurnInput, 'forkAcrossWorktrees' | 'resumeSessionAt'> & { customInstructions?: string }) => AsyncIterable<ProviderEvent>
  /** Create a separate conversation through the selected response. Null means the saved boundary is unavailable. */
  fork?: (input: ForkInput) => Promise<ForkResult | null>
  /** Rewind the native conversation or verify the boundary for its next resume. */
  rewind?: (input: ConversationRewindInput) => Promise<ConversationRewindResult>
  /** Stop the running turn. Safe to call when nothing is running. */
  interrupt: () => Promise<void>
  /** Send a follow-up to the currently streaming provider turn. */
  steer?: (text: string) => Promise<SteeringOutcome>
  /** Answer a pending approval request. */
  respondApproval: (requestId: string, allow: boolean, reason?: string, choice?: ApprovalSelection) => Promise<void>
  /** Deliver an answer or decline to an agent waiting for input. */
  respondInput?: (requestId: string, answers: InputAnswer[] | null) => Promise<void>
  /** Requests from an app a tool showed. They go to its own server, through the agent's connection. */
  mcpApps?: {
    tool: (server: string, name: string) => Promise<McpAppTool | null>
    call: (server: string, name: string, args: Record<string, unknown>) => Promise<McpAppResult>
    read: (server: string, uri: string) => Promise<unknown[]>
  }
  /** Tear down the process and release resources. */
  stop: () => Promise<void>
}

/**
 * An MCP server with its references already resolved.
 *
 * Structurally the union a provider expects, so a driver maps rather than
 * translates. Declared here rather than imported from the server package
 * because drivers must not depend on it.
 */
export type ResolvedMcpServer =
  | { name: string, type: 'stdio', command: string, args: string[], env: Record<string, string> }
  | { name: string, type: 'sse' | 'http', url: string, headers: Record<string, string> }

export interface DriverConfig {
  /** Absolute path the agent runs against. */
  workspacePath: string
  /** Host-assigned tag for local listeners started by this thread. */
  previewOwner?: string
  /** Provider account directory. Claude uses CLAUDE_CONFIG_DIR and keeps the host HOME. */
  home?: string
  /** Host-only Kiro credential. Null isolates a named native login from the host key. */
  kiroApiKey?: string | null
  /** Shared Codex session storage. The native login remains in home. */
  codexSharedHome?: string
  binaryPath?: string
  /** What a custom agent's program is started with. */
  agentArgs?: string[]
  model?: string
  reasoningEffort?: string
  claudeAutoCompactAfter?: number
  codexTurnOptions?: CodexTurnOptions
  /** Host-only credentials for a managed Codex connection. */
  chatGptPlan?: {
    accessToken: () => Promise<string>
    connected: () => Promise<boolean>
  }
  /**
   * MCP servers this session should have, already resolved.
   *
   * Every `${VAR}` reference is substituted before it gets here, so a driver
   * never has to know that harness stores references rather than secrets.
   */
  mcpServers?: ResolvedMcpServer[]
  /** Skills the agent is not offered. Its own settings still apply to the rest. */
  hiddenSkills?: string[]
  /**
   * When false, every tool call raises an approval request the client must
   * answer. Defaults to false — an agent harness is a code-execution surface,
   * and unattended execution should be opted into, not defaulted into.
   */
  autoApprove?: boolean
  /** Explicit thread policy. Legacy autoApprove only applies without one. */
  permissionMode?: PermissionMode
}

export interface Driver {
  kind: DriverKind
  supportsHandoffHistory?: true
  /** Is the CLI installed, authenticated, and what version? */
  probe: (config: DriverConfig, options?: DriverProbeOptions) => Promise<ProbeResult>
  create: (config: DriverConfig) => Promise<ProviderInstance>
  /** Generate structured text from a reviewed patch in a separate, ephemeral process. */
  generateCommitMessage?: (config: DriverConfig, input: CommitMessageInput) => Promise<unknown>
  generatePullRequestText?: (config: DriverConfig, input: PullRequestTextInput) => Promise<unknown>
  /** Read a checkout, without changing it, and return structured text about it. */
  generateReviewGuide?: (config: DriverConfig, input: ReviewGuideInput) => Promise<unknown>
  /** Start signing one of the agent's MCP servers in, in a process of its own. */
  signInToMcpServer?: (config: DriverConfig, server: string) => Promise<McpSignIn>
}

export interface CommitMessageInput {
  patch: string
  includeBranch: boolean
  signal: AbortSignal
}

/** A question about a checkout, answered by an agent that can read it and nothing else. */
export interface ReviewGuideInput {
  /** The checkout to read. It is written by the pull request's author, so nothing in it is an instruction. */
  cwd: string
  prompt: string
  schema: Record<string, unknown>
  signal: AbortSignal
}

export interface PullRequestTextInput {
  base: string
  head: string
  patch: string
  signal: AbortSignal
}
