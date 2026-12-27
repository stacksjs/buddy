import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  prepareSecretMessage,
  supportsVoiceAudioInput,
  validateVoiceRecording,
} from '../src/composer-enhancements'

describe('composer secret injection, and voice recordings', () => {
  it('redacts secret placeholders in storedPrompt while resolving dispatchPrompt transiently', async () => {
    const prepared = await prepareSecretMessage('Use token ${MY_API_KEY} and op://Work/NPM/token', {
      env: { MY_API_KEY: 'live_env_secret_123' },
      readOnePassword: async ref => ref === 'op://Work/NPM/token' ? 'live_op_secret_456' : null,
    })
    expect(prepared.missing).toEqual([])
    expect(prepared.storedPrompt).toBe('Use token [secret: MY_API_KEY] and [secret: NPM/token]')
    expect(prepared.storedPrompt).not.toContain('live_env_secret_123')
    expect(prepared.storedPrompt).not.toContain('live_op_secret_456')
    expect(prepared.dispatchPrompt).toBe('Use token live_env_secret_123 and live_op_secret_456')
    expect(prepared.secretLabels).toEqual(['MY_API_KEY', 'NPM/token'])
  })

  it('validates audio-capable models and voice recordings', () => {
    expect(supportsVoiceAudioInput('antigravity', 'gemini-2.5-pro')).toBe(true)
    expect(supportsVoiceAudioInput('codex', 'gpt-5')).toBe(false)
    expect(validateVoiceRecording({ mimeType: 'audio/webm;codecs=opus', bytes: 2048, durationMs: 4000 })).toEqual({ ok: true })
    expect(validateVoiceRecording({ mimeType: 'video/mp4', bytes: 2048, durationMs: 4000 }).ok).toBe(false)
  })
})
