import { Database } from 'bun:sqlite'
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ManagedChatGptBrowserFlow } from '../src/managed-chatgpt'
import {
  addSavedProvider,
  providerLogoutCommand,
  readSavedProviderMeta,
  setSavedProviderAccent,
  setSavedProviderProjectEnabled,
} from '../src/provider-instances'

describe('ManagedChatGptBrowserFlow', () => {
  it('enforces PKCE S256, one-use state, expiry, and cancellation', async () => {
    const flow = new ManagedChatGptBrowserFlow()
    const now = 1_700_000_000_000

    const pending = flow.start({
      profileId: 1,
      accountId: 5,
      clientId: 'oaiapp_test123',
      redirectUri: 'http://127.0.0.1:3948/auth/chatgpt/callback',
      now,
      ttlMs: 60_000,
    })
    expect(pending.authorizationUrl).toContain('code_challenge_method=S256')
    expect(pending.authorizationUrl).toContain(`nonce=${pending.nonce}`)
    expect(pending.authorizationUrl).toContain(`state=${pending.state}`)

    // Wrong state is refused.
    expect(await flow.complete('wrong-state', 'code-1', async () => 'ok', now + 1000))
      .toEqual({ ok: false, error: 'invalid_state' })

    // Valid state completes once.
    const completed = await flow.complete(pending.state, 'auth-code-99', async (p, code) => ({
      verifierLen: p.codeVerifier.length,
      code,
    }), now + 1000)
    expect(completed).toMatchObject({ ok: true, result: { code: 'auth-code-99' } })

    // State cannot be replayed.
    expect(await flow.complete(pending.state, 'auth-code-99', async () => 'again', now + 2000))
      .toEqual({ ok: false, error: 'invalid_state' })

    // Expired state is refused.
    const expiring = flow.start({
      profileId: 1,
      accountId: 5,
      clientId: 'oaiapp_test123',
      redirectUri: 'http://127.0.0.1:3948/auth/chatgpt/callback',
      now,
      ttlMs: 5_000,
    })
    expect(await flow.complete(expiring.state, 'late', async () => 'ok', now + 6_000))
      .toEqual({ ok: false, error: 'expired_state' })

    // Cancelled state is refused.
    const cancelled = flow.start({
      profileId: 1,
      accountId: 5,
      clientId: 'oaiapp_test123',
      redirectUri: 'http://127.0.0.1:3948/auth/chatgpt/callback',
      now,
    })
    expect(flow.cancel(cancelled.state)).toBe(true)
    expect(await flow.complete(cancelled.state, 'after-cancel', async () => 'ok', now + 100))
      .toEqual({ ok: false, error: 'invalid_state' })
  })
})

describe('saved provider account accent, per-project enablement, and logout spec', () => {
  it('stores accent colors and per-project disable lists cleanly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-provider-meta-'))
    const dbPath = join(dir, 'state.sqlite')
    try {
      const db = new Database(dbPath)
      db.exec(`
        CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT, payload TEXT);
        CREATE TABLE profiles (id INTEGER PRIMARY KEY, name TEXT);
        CREATE TABLE provider_instances (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          profile_id INTEGER NOT NULL,
          driver_kind TEXT NOT NULL,
          config TEXT,
          status TEXT,
          binary_path TEXT,
          resolved_home TEXT
        );
      `)
      db.query("INSERT INTO events (type, payload) VALUES ('profile.created', '{\"profileId\":1,\"name\":\"Work\"}')").run()
      db.close()

      const accountId = addSavedProvider(dbPath, 1, { kind: 'claude', name: 'Work Claude', home: '/tmp/claude-work' })
      expect(setSavedProviderAccent(dbPath, 1, accountId, '#3B82F6')).toBe(true)
      expect(() => setSavedProviderAccent(dbPath, 1, accountId, 'red')).toThrow()
      expect(setSavedProviderProjectEnabled(dbPath, 1, accountId, 10, false)).toBe(true)
      expect(setSavedProviderProjectEnabled(dbPath, 1, accountId, 12, false)).toBe(true)

      expect(readSavedProviderMeta(dbPath, 1, accountId)).toEqual({
        enabled: true,
        accent: '#3b82f6',
        disabledWorkspaces: [10, 12],
      })

      expect(setSavedProviderProjectEnabled(dbPath, 1, accountId, 10, true)).toBe(true)
      expect(setSavedProviderAccent(dbPath, 1, accountId, null)).toBe(true)
      expect(readSavedProviderMeta(dbPath, 1, accountId)).toEqual({
        enabled: true,
        accent: undefined,
        disabledWorkspaces: [12],
      })

      expect(providerLogoutCommand('claude')).toEqual({ binary: 'claude', args: ['auth', 'logout'] })
      expect(providerLogoutCommand('codex')).toEqual({ binary: 'codex', args: ['logout'] })
      expect(providerLogoutCommand('antigravity')).toEqual({ binary: 'agy', args: ['auth', 'logout'] })
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
