/**
 * Composer enhancements synced with T3 Code v0.1.18 / v0.1.19:
 * - Add a secret to a message without persisting the secret in SQLite (#60929)
 * - Voice recording attachments for audio-capable models (#55091)
 */

import type { DriverKind } from '@harness/contract'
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
