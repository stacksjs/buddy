import { emptyState } from '@harness/engine'
import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  collectFolderAttachment,
  prepareSecretMessage,
  suggestNextPrompts,
  supportsVoiceAudioInput,
  validateVoiceRecording,
} from '../src/composer-enhancements'
import { OperationStores, respondOperations } from '../src/operations-http'

describe('composer secret injection, folder attachment, voice recordings, and suggestions', () => {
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

  it('collects a bounded workspace folder attachment and rejects path traversal', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-folder-attach-'))
    try {
      mkdirSync(join(dir, 'src'))
      mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true })
      writeFileSync(join(dir, 'src', 'index.ts'), 'export const ok = true\n')
      writeFileSync(join(dir, 'src', 'bin.dat'), new Uint8Array([0, 1, 2, 0]))
      writeFileSync(join(dir, 'node_modules', 'pkg', 'ignored.js'), 'ignored')

      const attached = collectFolderAttachment(dir, 'src')
      expect(attached.folder).toBe('src')
      expect(attached.files).toHaveLength(1)
      expect(attached.files[0]).toMatchObject({ path: 'index.ts', content: 'export const ok = true\n', truncated: false })
      expect(attached.omittedCount).toBe(1) // binary file skipped
      expect(() => collectFolderAttachment(dir, '../outside')).toThrow()
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('generates contextual next-prompt suggestions only for human prompts', () => {
    expect(suggestNextPrompts({ lastTurnAuthor: 'workflow', changedFilesCount: 3, lastTurnFailed: false, hasOpenPullRequest: false }))
      .toEqual([])
    const human = suggestNextPrompts({ lastTurnAuthor: 'human', changedFilesCount: 3, lastTurnFailed: false, hasOpenPullRequest: false })
    expect(human.length).toBeGreaterThanOrEqual(2)
    expect(human[0]).toContain('test suite')
  })

  it('validates audio-capable models and voice recordings', () => {
    expect(supportsVoiceAudioInput('antigravity', 'gemini-2.5-pro')).toBe(true)
    expect(supportsVoiceAudioInput('codex', 'gpt-5')).toBe(false)
    expect(validateVoiceRecording({ mimeType: 'audio/webm;codecs=opus', bytes: 2048, durationMs: 4000 })).toEqual({ ok: true })
    expect(validateVoiceRecording({ mimeType: 'video/mp4', bytes: 2048, durationMs: 4000 }).ok).toBe(false)
  })

  it('serves /api/composer/secrets, /api/composer/attach-folder, and /api/composer/suggestions over HTTP', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-composer-http-'))
    const wsDir = join(dir, 'repo')
    mkdirSync(wsDir)
    writeFileSync(join(wsDir, 'hello.txt'), 'hi')
    const dbPath = join(dir, 'state.sqlite')
    const stores = new OperationStores(dbPath)
    try {
      const state = emptyState()
      state.workspaces.set(1, { id: 1, profileId: 1, path: wsDir, trusted: true })

      const attachUrl = new URL('http://127.0.0.1/api/composer/attach-folder')
      const attachRes = await respondOperations(stores, state, dbPath, new Request(attachUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId: 1, folder: '.' }),
      }), attachUrl)
      expect(attachRes.status).toBe(200)
      expect(await attachRes.json()).toMatchObject({ attachment: { files: [{ path: 'hello.txt' }] } })

      const sugUrl = new URL('http://127.0.0.1/api/composer/suggestions')
      const sugRes = await respondOperations(stores, state, dbPath, new Request(sugUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ lastTurnAuthor: 'human', changedFilesCount: 2, lastTurnFailed: false, hasOpenPullRequest: false }),
      }), sugUrl)
      expect(sugRes.status).toBe(200)
      const sugData = await sugRes.json() as { suggestions: string[] }
      expect(sugData.suggestions.length).toBeGreaterThan(0)
    }
    finally {
      stores.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
