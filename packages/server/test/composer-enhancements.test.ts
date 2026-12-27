import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  supportsVoiceAudioInput,
  validateVoiceRecording,
} from '../src/composer-enhancements'

describe('voice recordings', () => {
  it('validates audio-capable models and voice recordings', () => {
    expect(supportsVoiceAudioInput('antigravity', 'gemini-2.5-pro')).toBe(true)
    expect(supportsVoiceAudioInput('codex', 'gpt-5')).toBe(false)
    expect(validateVoiceRecording({ mimeType: 'audio/webm;codecs=opus', bytes: 2048, durationMs: 4000 })).toEqual({ ok: true })
    expect(validateVoiceRecording({ mimeType: 'video/mp4', bytes: 2048, durationMs: 4000 }).ok).toBe(false)
  })
})
