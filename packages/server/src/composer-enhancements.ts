/** Voice recording attachments for models that accept audio, after T3 Code pull request #55091 (MIT). */

import type { DriverKind } from '@harness/contract'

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
