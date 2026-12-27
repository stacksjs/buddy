import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { discoverBrowserProfiles } from '../src/browser-profile-import'
import { LinearAccountStore } from '../src/linear-accounts'
import { detectMcpAuthWarning } from '../src/mcp-warning-auth'

describe('Multi-account Linear, MCP auth warning sign-in, and browser profile discovery', () => {
  test('manages multiple Linear accounts and resolves accounts by team key (#39179)', () => {
    using db = new Database(':memory:')
    const accounts = new LinearAccountStore(db)
    // A raw API key is refused; only a reference to a secret is stored.
    expect(() => accounts.upsert(1, { label: 'Bad', workspaceSlug: 'acme', teamKeys: [], tokenRef: 'lin_api_rawsecret' })).toThrow()
    accounts.upsert(1, { label: 'Core Eng', workspaceSlug: 'core-org', teamKeys: ['ENG', 'INFRA'], tokenRef: '${LINEAR_CORE_KEY}' })
    accounts.upsert(1, { label: 'Client Co', workspaceSlug: 'client-co', teamKeys: ['CLNT'], tokenRef: 'op://Work/Linear/token' })
    expect(accounts.list(1)).toHaveLength(2)
    expect(accounts.list(2)).toEqual([])
    expect(accounts.resolveForTeam(1, 'CLNT')?.workspaceSlug).toBe('client-co')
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
