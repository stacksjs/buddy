/**
 * Composer enhancements synced with T3 Code v0.1.18 / v0.1.19:
 * - Add a secret to a message without persisting the secret in SQLite (#60929)
 * - Attach a bounded workspace folder tree + text previews (#33261)
 * - Voice recording attachments for audio-capable models (#55091)
 * - Next-prompt suggestions gated strictly to human prompts (#55495, #57956)
 */

import type { DriverKind } from '@harness/contract'
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { parseSecretReferences, resolveSecretString, type SecretReference, type SecretResolveOptions } from './secret-references'

export interface PreparedSecretMessage {
  /** Safe prompt persisted in SQLite and shown in the transcript (never contains live secrets). */
  storedPrompt: string
  /** Prompt handed transiently to the provider process in memory. */
  dispatchPrompt: string
  /** Resolved secret values for downstream redaction. */
  resolvedSecrets: string[]
  /** References that could not be resolved on the host. */
  missing: SecretReference[]
  /** Labels of secrets injected into this message. */
  secretLabels: string[]
}

/**
 * Prepare a composer message containing secret references (`${VAR}`, `op://...`,
 * `secret://...`). The stored transcript replaces each reference with a redacted
 * badge while the in-memory dispatch payload carries the resolved value.
 */
export async function prepareSecretMessage(
  rawPrompt: string,
  options: SecretResolveOptions = {},
): Promise<PreparedSecretMessage> {
  const refs = parseSecretReferences(rawPrompt)
  if (!refs.length) {
    return {
      storedPrompt: rawPrompt,
      dispatchPrompt: rawPrompt,
      resolvedSecrets: [],
      missing: [],
      secretLabels: [],
    }
  }

  const resolved = await resolveSecretString(rawPrompt, options)
  let storedPrompt = rawPrompt
  const secretLabels: string[] = []
  for (const ref of refs) {
    const label = ref.kind === 'env'
      ? ref.target
      : ref.kind === 'op'
        ? ref.target.split('/').slice(-2).join('/')
        : `${ref.provider}/${ref.target}`
    if (!secretLabels.includes(label)) secretLabels.push(label)
    storedPrompt = storedPrompt.split(ref.raw).join(`[secret: ${label}]`)
  }

  return {
    storedPrompt,
    dispatchPrompt: resolved.value,
    resolvedSecrets: resolved.resolvedSecrets,
    missing: resolved.missing,
    secretLabels,
  }
}

export interface FolderAttachmentFile {
  path: string
  bytes: number
  truncated: boolean
  content: string
}

export interface FolderAttachmentResult {
  folder: string
  tree: string[]
  files: FolderAttachmentFile[]
  omittedCount: number
  totalBytes: number
}

const SKIPPED_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', '.nuxt', '.cache', 'vendor', 'zig-out', 'zig-cache'])

function isProbablyBinary(buf: Uint8Array): boolean {
  const sampleLen = Math.min(buf.length, 4096)
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true
  }
  return false
}

/**
 * Collect a bounded folder snapshot inside a trusted workspace, preventing
 * path traversal or symlink escapes outside `workspaceRoot`.
 */
export function collectFolderAttachment(
  workspaceRoot: string,
  relativeFolder: string,
  options: { maxFiles?: number, maxTotalBytes?: number, maxFileBytes?: number, maxDepth?: number } = {},
): FolderAttachmentResult {
  const maxFiles = options.maxFiles ?? 40
  const maxTotalBytes = options.maxTotalBytes ?? 128 * 1024
  const maxFileBytes = options.maxFileBytes ?? 16 * 1024
  const maxDepth = options.maxDepth ?? 6

  const canonicalRoot = realpathSync(resolve(workspaceRoot))
  const target = realpathSync(resolve(canonicalRoot, relativeFolder || '.'))
  if (target !== canonicalRoot && !target.startsWith(canonicalRoot + sep)) {
    throw new Error('Folder attachment must stay inside the trusted workspace.')
  }
  if (!lstatSync(target).isDirectory()) {
    throw new Error('Selected path is not a directory.')
  }

  const tree: string[] = []
  const files: FolderAttachmentFile[] = []
  let omittedCount = 0
  let totalBytes = 0

  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth) {
      omittedCount++
      return
    }
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (SKIPPED_DIRS.has(entry.name)) continue
        const full = join(dir, entry.name)
        tree.push(relative(target, full).replaceAll(sep, '/') + '/')
        walk(full, depth + 1)
        continue
      }
      if (!entry.isFile()) continue
      const full = join(dir, entry.name)
      const relPath = relative(target, full).replaceAll(sep, '/')
      tree.push(relPath)
      if (files.length >= maxFiles || totalBytes >= maxTotalBytes) {
        omittedCount++
        continue
      }
      const raw = readFileSync(full)
      if (isProbablyBinary(raw)) {
        omittedCount++
        continue
      }
      const remaining = maxTotalBytes - totalBytes
      const sliceBytes = Math.min(raw.byteLength, maxFileBytes, remaining)
      const content = new TextDecoder('utf-8', { fatal: false }).decode(raw.subarray(0, sliceBytes))
      totalBytes += sliceBytes
      files.push({
        path: relPath,
        bytes: raw.byteLength,
        truncated: raw.byteLength > sliceBytes,
        content,
      })
    }
  }

  walk(target, 0)
  return {
    folder: relative(canonicalRoot, target).replaceAll(sep, '/') || '.',
    tree,
    files,
    omittedCount,
    totalBytes,
  }
}

export interface NextPromptContext {
  lastTurnAuthor: 'human' | 'workflow' | 'scheduled-task' | 'system'
  changedFilesCount: number
  lastTurnFailed: boolean
  hasOpenPullRequest: boolean
  mentionsTests?: boolean
}

/**
 * Generate contextual next-prompt suggestions for Tab completion.
 * Only emits suggestions after human prompts (T3 Code v0.1.19 #57956).
 */
export function suggestNextPrompts(context: NextPromptContext): string[] {
  if (context.lastTurnAuthor !== 'human') return []
  const suggestions: string[] = []
  if (context.lastTurnFailed) {
    suggestions.push('Diagnose why the last turn failed and retry with a minimal fix')
    suggestions.push('Revert the incomplete changes and inspect the error output')
  }
  else {
    if (context.changedFilesCount > 0) {
      if (!context.mentionsTests) suggestions.push('Run the relevant test suite and typecheck to verify these changes')
      suggestions.push('Review the diff for edge cases, security issues, and regressions')
      if (!context.hasOpenPullRequest) suggestions.push('Commit these changes with a conventional commit message and open a pull request')
      else suggestions.push('Push the updated commits to the linked pull request')
    }
    else {
      suggestions.push('Summarize the next concrete implementation step')
      suggestions.push('Check related files and tests before editing')
    }
  }
  return suggestions.slice(0, 3)
}

const AUDIO_MIME_TYPES = new Set(['audio/webm', 'audio/ogg', 'audio/mp4', 'audio/mpeg', 'audio/wav', 'audio/x-m4a'])
const MAX_VOICE_BYTES = 25 * 1024 * 1024
const MAX_VOICE_DURATION_MS = 10 * 60_000

export function supportsVoiceAudioInput(kind: DriverKind, model = ''): boolean {
  const lower = model.toLowerCase()
  if (kind === 'antigravity' || lower.includes('gemini-2.5') || lower.includes('gpt-4o-audio')) return true
  return false
}

export function validateVoiceRecording(input: { mimeType: string, bytes: number, durationMs: number }): { ok: true } | { ok: false, reason: string } {
  const mime = input.mimeType.split(';')[0]?.trim().toLowerCase() ?? ''
  if (!AUDIO_MIME_TYPES.has(mime)) return { ok: false, reason: `Unsupported voice recording format (${mime || 'unknown'}).` }
  if (!Number.isFinite(input.bytes) || input.bytes <= 0) return { ok: false, reason: 'Voice recording is empty.' }
  if (input.bytes > MAX_VOICE_BYTES) return { ok: false, reason: 'Voice recording exceeds the 25 MB limit.' }
  if (!Number.isFinite(input.durationMs) || input.durationMs <= 0 || input.durationMs > MAX_VOICE_DURATION_MS)
    return { ok: false, reason: 'Voice recording must be between 1 ms and 10 minutes.' }
  return { ok: true }
}
