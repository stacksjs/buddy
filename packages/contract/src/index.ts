/**
 * The only module both the Buddy server and its clients import.
 *
 * Keeping the contract in one place is what lets the driver layer stay the sole
 * component that knows which agent is behind a session: everything above it
 * names a session and speaks these types.
 */

export { CborError, decode, encode } from './cbor'
export { buddyEnv } from './env'
export { environmentDescriptorPath } from './environment'
export type { EnvironmentDescriptor } from './environment'
export type {
  ApprovalDecision,
  ApprovalChoice,
  ApprovalScope,
  ApprovalSelection,
  ToolApprovalChoice,
  ConnectorApproval,
  ClientCommand,
  CodexTurnOptions,
  CodexTurnSelection,
  Command,
  CommandEnvelope,
  CommandType,
  DriverKind,
  InternalCommand,
  ModelFavorite,
  ModelTurnSelection,
} from './commands'
export { approvalOutcomeLabel, codexSelectionLabel, compactCommand, isClearCommand, isClientCommand, isCompactCommand, needsHostPrivileges, modelSelectionDrivers, modelSelectionLabel, offeredToolApproval } from './commands'
export type { CheckoutIntent, CombinedWorktreeIntent, ConversationRewindPoint, EventBase, EventPayload, EventType, ForkSource, GitBranchAttempt, HarnessEvent, ImportedNativeConversation, ImportedThreadHistory, ProviderCompaction, ProviderContextUsage, PullRequestCheckout, RepositoryCheckpoint, RepositoryPullRequest, WorktreeIntent, WorktreeSelection } from './events'
export { mcpAppExtension, mcpAppMimeType, mcpAppPolicy, mcpAppResultLimit, readMcpAppPage, readMcpAppResult, readMcpAppSites, readMcpAppTool } from './mcp-apps'
export type { McpAppCapture, McpAppResult, McpAppSites, McpAppTool, ThreadMcpApp } from './mcp-apps'
export type { Subagent, SubagentReply, SubagentStatus, SubagentUpdate } from './subagents'
export { GLOBAL_SESSION_ID, isGlobalEvent, normalizePullRequestTitle, rewindGaps, samePullRequestIdentity } from './events'
export type { InputAnswer, InputOption, InputQuestion, InputResponse } from './input'
export { inputAnswerLength, inputResponseValues, MAX_INPUT_ANSWER_LENGTH, validInputAnswers } from './input'
export { MAX_QUESTION_ATTACHMENTS, MAX_QUESTION_FILE_BYTES, MAX_QUESTION_IMAGE_BYTES, MAX_QUESTION_TOTAL_IMAGE_BYTES, questionAllowsAttachments } from './input'
export type { QuestionAttachment } from './input'
export type { ComposerAttachment, ComposerUploads } from './composer-attachments'
export { MAX_COMPOSER_ATTACHMENTS } from './composer-attachments'

export { applyFollowUpEvent } from './follow-ups'
export type { FollowUpQueue, QueuedFollowUp, SteeringOutcome } from './follow-ups'

export { acceptedClaudeAccountCompaction, acceptedProjectSettingKeys, acceptedProjectSettings, acceptedSettingKeys, acceptedSettings, defaultHostSettings, defaultSnoozePresets, effectiveSettings, hostSettings, maxSnoozeMinutes, maxSnoozePresets, projectSettingsDelta, sameSnoozePresets, settingsDelta, snoozeDays, snoozePresetKey } from './settings'
export { claudeCompactionReturnAt } from './idle-compaction'
export type { ClaudeAccountCompaction, ClaudeIdleCompaction, FollowUpBehavior, HostSettings, ProfileSettings, ProjectSettings, SnoozeDay, SnoozePreset, TerminalShell } from './settings'

export { maximumThreadSnooze, pinOrder, snoozeUntilWoken, threadDisplayTitle, threadPlacementKeys, threadUndoDuration } from './thread-navigation'
export type { ThreadDrop, ThreadNavigation, ThreadOrganizationAction, ThreadPlacement, ThreadUndoOffer, ThreadUndoRecord, ThreadUndoResult, ThreadUndoScopeUpdate } from './thread-navigation'

export type { AzureDevOpsIssueReference, ForgejoIssueReference, GitHubIssueReference, GitLabIssueReference, IssueReference, JiraIssueReference, LinearIssueReference } from './issue-reference'
export { azureDevOpsIssueProject, githubIssueReference, githubIssueUrl, gitLabProject, issueReference, issueRepositoryKey, issueUrl, jiraIssueProject, linearIssueTeam, parseForgejoIssueUrl, parseGitHubIssueUrl, parseIssueUrl, sameGitHubIssue, sameIssue } from './issue-reference'

export { MAX_TERMINAL_EXCERPT_CHARS, terminalExcerptLabel, textWithTerminalExcerpts, validTerminalExcerpts } from './terminal-excerpts'
export type { TerminalExcerpt } from './terminal-excerpts'
export {
  assistantCitationHref, assistantCitationPreview, assistantCitationTextHash, assistantPromptText, composeWithAssistantCitations, expandAssistantCitations,
  maxAssistantCitationComment, maxAssistantCitationText, mergeCitedPrompts, splitAssistantCitations, textWithPromptContext,
} from './assistant-citations'
export type { AssistantCitation } from './assistant-citations'
export { hideSecretFiles, mentionedSecrets, secretMention } from './secret-mentions'

export type { ProviderHandoff } from './provider-handoff'
export { handoffDivider, providerNames } from './provider-handoff'

export type { PermissionFallback, PermissionMode } from './permission-modes'
export { effectivePermissionMode, isPermissionMode, isPermissionModeAbove, permissionModes, supportsPermissionMode } from './permission-modes'

export { companionCommands } from './companion'
export type { CompanionAgent, CompanionApproval, CompanionChoice, CompanionEvent, CompanionHost, CompanionNeed, CompanionShelf, CompanionThread, CompanionThreadDetail, CompanionTool, CompanionTurn } from './companion'
export { usageLimitContinuation, usageLimitReset } from './usage-limit'
export type { ThreadUsageLimit, UsageLimitStop } from './usage-limit'
export type { IssueProjectBinding } from './issue-projects'
export { acceptedIssueProjects } from './issue-projects'
