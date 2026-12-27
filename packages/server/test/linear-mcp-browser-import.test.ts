import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { emptyState } from '@harness/engine'
import { discoverBrowserProfiles } from '../src/browser-profile-import'
import { detectMcpAuthWarning } from '../src/mcp-warning-auth'
import { OperationStores, respondOperations } from '../src/operations-http'

describe('Multi-account Linear, MCP auth warning sign-in, and browser profile discovery', () => {
  test('manages multiple Linear accounts and resolves accounts by team key (#39179)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-linear-multi-'))
    const dbPath = join(dir, 'ops.db')
    const stores = new OperationStores(dbPath)
    const state = emptyState()
    state.profiles.set(1, { id: 1, name: 'Work', icon: '', tint: '', position: 1, workspaceIds: [], mcpServers: [] })

    try {
      // Reject raw API keys; require secret references
      const rawReject = await respondOperations(
        stores,
        state,
        dbPath,
        new Request('http://127.0.0.1/api/linear/accounts?profile=1', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ label: 'Bad', workspaceSlug: 'acme', tokenRef: 'lin_api_rawsecret' }),
        }),
        new URL('http://127.0.0.1/api/linear/accounts?profile=1'),
      )
      expect(rawReject.status).toBe(400)

      // Save two workspaces with distinct teams
      const acc1 = await respondOperations(
        stores,
        state,
        dbPath,
        new Request('http://127.0.0.1/api/linear/accounts?profile=1', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ label: 'Core Eng', workspaceSlug: 'core-org', teamKeys: ['ENG', 'INFRA'], tokenRef: '${LINEAR_CORE_KEY}' }),
        }),
        new URL('http://127.0.0.1/api/linear/accounts?profile=1'),
      )
      expect(acc1.status).toBe(201)

      const acc2 = await respondOperations(
        stores,
        state,
        dbPath,
        new Request('http://127.0.0.1/api/linear/accounts?profile=1', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ label: 'Client Co', workspaceSlug: 'client-co', teamKeys: ['CLNT'], tokenRef: 'op://Work/Linear/token' }),
        }),
        new URL('http://127.0.0.1/api/linear/accounts?profile=1'),
      )
      expect(acc2.status).toBe(201)

      const lookup = await respondOperations(
        stores,
        state,
        dbPath,
        new Request('http://127.0.0.1/api/linear/accounts?profile=1&team=CLNT'),
        new URL('http://127.0.0.1/api/linear/accounts?profile=1&team=CLNT'),
      )
      const data = await lookup.json() as { accounts: unknown[], resolved: { workspaceSlug: string } }
      expect(data.accounts.length).toBe(2)
      expect(data.resolved.workspaceSlug).toBe('client-co')
    }
    finally {
      stores.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('detects MCP auth warnings and builds sign-in actions (#39921)', () => {
    const expired = detectMcpAuthWarning('linear', 'HTTP 401 token expired: re-authenticate')
    expect(expired).toMatchObject({
      serverName: 'linear',
      reason: 'token-expired',
      signInAction: { kind: 'oauth', endpoint: '/api/mcp/oauth' },
    })

    const missing = detectMcpAuthWarning('github', 'Missing env var GITHUB_TOKEN')
    expect(missing).toMatchObject({
      serverName: 'github',
      reason: 'missing-secret',
      missingEnvVar: 'GITHUB_TOKEN',
      signInAction: { kind: 'secret-request', endpoint: '/api/secrets/requests' },
    })

    expect(detectMcpAuthWarning('postgres', 'Query completed in 12ms')).toBeNull()
  })

  test('discovers local Chromium and Firefox browser profiles read-only', () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'harness-browser-home-'))
    try {
      const chromeDir = join(fakeHome, 'Library', 'Application Support', 'Google', 'Chrome')
      mkdirSync(chromeDir, { recursive: true })
      writeFileSync(join(chromeDir, 'Local State'), JSON.stringify({
        profile: { info_cache: { 'Default': { name: 'Personal' }, 'Profile 1': { name: 'Work' } } },
      }))

      const ffDir = join(fakeHome, 'Library', 'Application Support', 'Firefox')
      mkdirSync(ffDir, { recursive: true })
      writeFileSync(join(ffDir, 'profiles.ini'), '[Profile0]\nName=default-release\nPath=Profiles/abc.default\n')

      const sources = discoverBrowserProfiles({ platform: 'darwin', homeDir: fakeHome })
      const chrome = sources.find(s => s.id === 'chrome')
      const firefox = sources.find(s => s.id === 'firefox')
      const arc = sources.find(s => s.id === 'arc')

      expect(chrome?.status).toBe('ready')
      expect(chrome?.profiles.map(p => p.displayName)).toEqual(['Personal', 'Work'])
      expect(firefox?.status).toBe('ready')
      expect(firefox?.profiles[0]?.directory).toBe('Profiles/abc.default')
      expect(arc?.status).toBe('notInstalled')
    }
    finally {
      rmSync(fakeHome, { recursive: true, force: true })
    }
  })
})
