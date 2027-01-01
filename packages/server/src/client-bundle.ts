/**
 * The wire codec, bundled for the browser.
 *
 * The page speaks CBOR to the socket, so it needs `encode`/`decode` — the same
 * implementation the server uses, not a second one. Shipping the contract
 * package itself is what keeps a frame the server can write always a frame the
 * page can read; a hand-written browser copy would be a codec that agrees with
 * the server only until someone edits one of them.
 *
 * Built once at startup rather than per request, and content-addressed like
 * every other shared asset, so it is fetched once per deploy and never
 * revalidated.
 *
 * `@buddy/contract` is pure — no imports beyond a type — so this bundle is
 * small and has no server-only code to strip.
 */

import type { ExternalizedAsset } from '@stacksjs/stx'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { appRoot, preparedAsset } from './app-root'

/**
 * Re-exported, not assigned to globals: the island is a module and imports it,
 * so the codec is scoped to the code that uses it rather than being two more
 * names on `window` that anything could overwrite.
 */
export const codecEntry = `export { applyFollowUpEvent, hideSecretFiles, approvalOutcomeLabel, assistantCitationHref, assistantCitationPreview, assistantPromptText, composeWithAssistantCitations, maxAssistantCitationComment, maxAssistantCitationText, mergeCitedPrompts, splitAssistantCitations, claudeCompactionReturnAt, handoffDivider, modelSelectionLabel, rewindGaps, encode, decode, terminalExcerptLabel, threadDisplayTitle, validTerminalExcerpts } from '@buddy/contract'
export { clearAssistantSelection, revealAssistantCitation, watchAssistantSelection } from './packages/server/src/browser-assistant-citations'
export { completeEnvironmentPairing, environmentRouteHref, forgetEnvironmentRoute, moveEnvironmentRoute, nextEnvironmentRoute, resumeEnvironmentRoute, savedEnvironments, startEnvironmentPairing, switchDesktopEnvironment, switchDesktopSsh } from './packages/server/src/browser-environments'
export { agentLoginCommand } from './packages/server/src/agent-login'
export { startAgentLogin } from './packages/server/src/browser-agent-login'
export { createTerminalDock } from './packages/server/src/browser-terminal-dock'
export { validateTerminalFont } from './packages/server/src/browser-terminal-font'
export { addTranscriptFinalResponse, renderLinkedUserPrompt, updateTranscriptMarkdown } from './packages/server/src/transcript-markdown'
export { sendBrowserCommand } from './packages/server/src/browser-command'
export { createPromptRecall, originalUserPrompt } from './packages/server/src/browser-prompt-recall'
export { cloneRemote } from './packages/server/src/project-clone-url'
export { githubIssueReference, githubIssueUrl, issueReference, issueRepositoryKey, issueUrl } from './packages/contract/src/issue-reference'
export { clearPromptLink, linkedTurn, matchingLinkedModel, readPromptLink, storeLinkedDraft } from './packages/server/src/browser-prompt-links'
export { newThreadLink, threadLink } from './packages/server/src/prompt-links'
export { readClipboardText, writeClipboardText } from './packages/server/src/browser-clipboard'
export { createFileMentionPicker, harnessCommands } from './packages/server/src/browser-file-mentions'
export { createReadAloud } from './packages/server/src/browser-read-aloud'
export { openMcpApps, refreshMcpApps } from './packages/server/src/browser-mcp-apps'
export { outsideAgentSettings } from './packages/server/src/browser-outside-agents'
export { hostSearchSettings, searchOtherHosts } from './packages/server/src/browser-host-search'
export { issueTrackers } from './packages/server/src/browser-issue-trackers'
export { agentToolsCommand, checkMcpSecrets, loadMcpServers, mcpAddCommand } from './packages/server/src/browser-mcp-servers'
export { createWorkspaceFiles, workspaceFileLocation, copyWorkspaceFileLink, copyWorkspaceFilePath, quoteWorkspaceLines, scrollWorkspaceFileLine, selectedWorkspaceLines } from './packages/server/src/browser-workspace-files'
export { MAX_PREVIEW_TABS, PREVIEW_DEVICE_PRESETS, PREVIEW_INK_COLOR, PREVIEW_INK_OUTLINE, annotateBrowserPreview, canEmbedBrowserPreview, captureBrowserPreview, captureHostPreview, clipPreviewCrop, cropBrowserPreview, navigatePreviewTab, normalizePreviewElement, normalizePreviewViewport, previewAddress, previewCropFromPoints, previewCropPoint, previewEmbeddedPoint, previewInkPath, previewViewportScale, previewViewportStyle, recentPreviewAddresses, reloadPreviewFrame, resizePreviewFromHandle, resizePreviewViewport, restoreBrowserPreview, waitForProjectPreview, watchPreviewArea, watchPreviewServers } from './packages/server/src/browser-preview'
export { PREVIEW_RECORDING_SECONDS, canRecordBrowserPreview, recordBrowserPreview, recordHostPreview } from './packages/server/src/browser-preview-recording'
export { canOpenPreviewWindow, openPreviewWindow } from './packages/server/src/browser-preview-window'
export { canPrepareHostPreviewPictureInPicture, canPreparePreviewPictureInPicture, prepareHostPreviewPictureInPicture, preparePreviewPictureInPicture } from './packages/server/src/browser-preview-picture-in-picture'
export { browserProfiles } from './packages/server/src/browser-preview-profiles'
export { followHostPreview, hostPreviewProfiles, hostPreviewElementStyle, hostPreviewKeyInput, hostPreviewPoint } from './packages/server/src/browser-host-preview'
export { captureBrowserPreviewImage, terminalPreviewAddress } from './packages/server/src/browser-preview'
export { desktopPreviewAvailable, desktopPreviewRequest, watchDesktopPreviewForwards } from './packages/server/src/browser-preview'
export { sendModelBatch } from './packages/server/src/browser-model-batch'
export { createFollowUpActions } from './packages/server/src/browser-follow-ups'
export { watchSubagentTranscript } from './packages/server/src/browser-subagent-transcript'
export { createSessionSocket } from './packages/server/src/browser-session-socket'
export { stageThreadFileDrop, takeThreadFileDrop } from './packages/server/src/browser-thread-file-drop'
export { createThreadSidebar } from './packages/server/src/browser-thread-sidebar'
export { writeSidebarPreference } from './packages/server/src/sidebar-view'
export { createRouteThreadAttention, createThreadAttention } from './packages/server/src/browser-thread-attention'
export { createSidebarJumpHints, planNextThread, sidebarShortcutTarget } from './packages/server/src/browser-sidebar-shortcuts'
export { suggestNextPrompts } from './packages/server/src/prompt-suggestions'
export { createPromptStash, newComposerDraftId, PROMPT_STASH_KEY } from './packages/server/src/browser-prompt-stash'
export { IMAGE_MARK_COLORS, createImageAnnotation } from './packages/server/src/browser-image-annotation'
export { secretNameProblem, splitPastedSecrets, uniqueSecretName } from './packages/server/src/pasted-secrets'
export { mentionedSecrets, secretMention } from '@buddy/contract'
export { browserSpeechRecognition, createDictationController, dictationEdit } from './packages/server/src/browser-voice-dictation'
export { composerFileStatus, createComposerFileActions, releaseComposerUploads, restoreRewoundAttachments } from './packages/server/src/browser-composer-files'
export { discardComposerDraft, expireComposerDraft, persistDraftUndo, restoreComposerDraft, wasComposerDraftDiscarded, watchSidebarDrafts } from './packages/server/src/browser-composer-drafts'
export { loadProjectRepositoryStatuses, loadRepositoryStatus, loadWorkspaceDiffContext, loadWorkspaceReviewOptions, observeTurnFiles, watchWorkspaceChanges } from './packages/server/src/browser-workspace-changes'
export { copyWorkspaceDiffLink, currentWorkspaceDiffLink, expandWorkspaceDiffGap, focusWorkspaceDiffFile, hasWorkspaceDiffLine, isTestChangedFile, moveWorkspaceDiffLine, moveWorkspaceDiffTreeFocus, observeWorkspaceDiffLineLayout, parseWorkspacePatch, revealWorkspaceDiffContext, revealWorkspaceDiffLine, revealWorkspaceDiffTreeSelection, workspaceDiffContextKey, workspaceDiffLinkedRows, workspaceDiffRows, workspaceDiffTreeRows } from './packages/server/src/browser-diff'
export { commentOnDiffLines, diffSelectionLabel, diffSelectionRange, extendDiffSelection } from './packages/server/src/browser-diff-comments'
export { closeTranscriptMenu, followTranscriptSize, useTranscriptControl } from './packages/server/src/browser-transcript-controls'
export { MAX_COMPOSER_ATTACHMENTS, maxSnoozePresets, snoozeUntilWoken } from '@buddy/contract'
export { watchUsageLimit } from './packages/server/src/browser-usage-limit'
export { chosenSnoozeTime, createSnoozeEditor, threadSnoozeChoices } from './packages/server/src/browser-thread-snooze'
export { readSettingsFile, settingsFile } from './packages/server/src/settings-transfer'
export { ariaKeyshortcuts, chordFromEvent, chordText, craftShortcut, formatChord, formatChordText, matchCommand, parseChord } from './packages/server/src/keybindings'
export { createWorkspaceFocus } from './packages/server/src/browser-workspace-focus'
export { createKeybindingStore, KEYBINDINGS_KEY } from './packages/server/src/keybindings-store'
export { nextReasoningEffort } from './packages/server/src/reasoning-effort'
export { createRecentThreads } from './packages/server/src/browser-recent-threads'
export { createTerminalFinder, createTranscriptFinder } from './packages/server/src/browser-transcript-find'
export { createTranscriptHighlighter } from './packages/server/src/browser-transcript-highlight'
export { createQuestionForm, paintQuestionFiles } from './packages/server/src/browser-questions'`

let cached: ExternalizedAsset | null = null

/** Build the classic script that instruments Craft before the workspace mounts. */
export async function buildNativeProbe(): Promise<ExternalizedAsset | null> {
  const source = Bun.file(join(appRoot, 'resources/client/native-probe.ts'))
  if (!await source.exists()) return null

  const contents = new Bun.Transpiler({ loader: 'ts', target: 'browser' }).transformSync(await source.text())
  return {
    filename: `native-probe.${Bun.hash(contents).toString(16).padStart(16, '0')}.js`,
    contents,
    contentType: 'text/javascript; charset=utf-8',
  }
}

/**
 * Build the codec bundle, or null when the contract source cannot be found.
 *
 * Null rather than throwing: a missing bundle costs the page its live updates,
 * and the server refusing to start would cost it everything.
 */
export async function buildClientCodec(): Promise<ExternalizedAsset | null> {
  if (cached) return cached

  const contents = await preparedAsset(CLIENT_CODEC) ?? await bundleClientCodec()
  if (!contents) return null

  cached = {
    filename: `codec.${Bun.hash(contents).toString(16).slice(0, 8)}.js`,
    contents,
    contentType: 'text/javascript; charset=utf-8',
  }
  return cached
}

export const CLIENT_CODEC = 'codec.js'

/** Bundle the codec from this checkout's sources. */
export async function bundleClientCodec(): Promise<string | null> {
  if (!existsSync(join(appRoot, 'packages/contract/src/index.ts'))) return null

  const built = await Bun.build({
    entrypoints: ['./client-codec-entry.ts'],
    target: 'browser',
    format: 'esm',
    minify: true,
    plugins: [{
      name: 'harness-codec-entry',
      setup(build) {
        // A virtual entry, so nothing has to be written to the repo just to
        // name two exports.
        build.onResolve({ filter: /^\.\/client-codec-entry\.ts$/ }, () => ({
          path: 'client-codec-entry.ts',
          namespace: 'harness-codec',
        }))
        build.onLoad({ filter: /.*/, namespace: 'harness-codec' }, () => ({
          // Bun looks for a virtual file's imports in the folder it was started from.
          contents: codecEntry.replace(/ from '\.\/([^']+)'/g, (_, path: string) => ` from ${JSON.stringify(join(appRoot, path))}`),
          loader: 'ts',
        }))
      },
    }],
  })

  const output = built.outputs[0]
  return built.success && output ? output.text() : null
}
