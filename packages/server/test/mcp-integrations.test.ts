import { emptyState } from '@harness/engine'
import { Database } from 'bun:sqlite'
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { McpServer } from '../src/mcp'
import { ExternalAgentStore, validateExternalAgentScopes } from '../src/external-agents'
import { resolveForDriver, secretReferencesOf } from '../src/mcp'
import { McpIntegrationStores, respondMcpIntegrations } from '../src/mcp-integrations-http'
import { isValidOnePasswordReference, parseSecretReferences, redactSecretValues, resolveSecretString } from '../src/secret-references'

describe('secret references and redaction', () => {
  it('parses env, 1Password op://, and custom secret:// references without resolving them', () => {
    const refs = parseSecretReferences('Bearer ${API_KEY} op://Work/GitHub/token secret://keychain/stripe_key')
    expect(refs).toEqual([
      { kind: 'env', raw: '${API_KEY}', provider: 'env', target: 'API_KEY' },
      { kind: 'op', raw: 'op://Work/GitHub/token', provider: '1password', target: 'op://Work/GitHub/token' },
      { kind: 'provider', raw: 'secret://keychain/stripe_key', provider: 'keychain', target: 'stripe_key' },
    ])
    expect(isValidOnePasswordReference('op://Vault/Item/field')).toBe(true)
    expect(isValidOnePasswordReference('op://Vault/Item/Section/field')).toBe(true)
    expect(isValidOnePasswordReference('op://Vault/Item;rm -rf /')).toBe(false)
  })

  it('resolves 1Password and custom secret references lazily and redacts them from diagnostics', async () => {
    const server: McpServer = {
      name: 'github',
      transport: 'http',
      url: 'https://mcp.example.test',
      headers: {
        Authorization: 'Bearer op://Engineering/GitHub/token',
        'X-Extra': 'secret://keychain/extra-key',
      },
      enabled: true,
    }
    expect(secretReferencesOf(server).map(r => r.raw)).toEqual([
      'op://Engineering/GitHub/token',
      'secret://keychain/extra-key',
    ])

    const resolved = await resolveForDriver([server], {
      readOnePassword: async ref => ref === 'op://Engineering/GitHub/token' ? 'ghp_live_secret_999' : null,
      providers: { keychain: key => key === 'extra-key' ? 'kc_val_888' : null },
    })
    expect(resolved.unavailable).toEqual([])
    expect(resolved.servers).toEqual([{
      name: 'github',
      type: 'http',
      url: 'https://mcp.example.test',
      headers: {
        Authorization: 'Bearer ghp_live_secret_999',
        'X-Extra': 'kc_val_888',
      },
    }])
    // Stored server config still holds references only, never resolved values.
    expect(JSON.stringify(server)).not.toContain('ghp_live_secret_999')
    expect(JSON.stringify(server)).not.toContain('kc_val_888')
    // Redaction strips all resolved secrets from diagnostic output.
    const diagnostic = 'Header sent: Bearer ghp_live_secret_999 with kc_val_888'
    expect(redactSecretValues(diagnostic, resolved.resolvedSecrets)).toBe('Header sent: Bearer [REDACTED] with [REDACTED]')
  })

  it('reports missing 1Password and provider references cleanly', async () => {
    const result = await resolveSecretString('Bearer op://Vault/Missing/field and secret://vault/nope', {
      readOnePassword: async () => null,
      providers: {},
    })
    expect(result.value).toBe('Bearer  and ')
    expect(result.missing.map(m => m.raw)).toEqual(['op://Vault/Missing/field', 'secret://vault/nope'])
  })
})

describe('external agent enrollment and scoped tokens', () => {
  it('enrolls with one-time token, enforces scopes, expiry, and revocation', () => {
    const db = new Database(':memory:')
    const store = new ExternalAgentStore(db)
    const now = 1_700_000_000_000

    expect(validateExternalAgentScopes(['threads:read', 'mcp:invoke'])).toEqual(['threads:read', 'mcp:invoke'])
    expect(validateExternalAgentScopes(['admin:all'])).toBeNull()
    expect(validateExternalAgentScopes([])).toBeNull()

    const enrolled = store.enroll({
      profileId: 1,
      name: 'CI Reviewer',
      scopes: ['threads:read', 'approvals:decide'],
      expiresInMs: 60_000,
    }, now)
    expect(enrolled.token.startsWith('hag_')).toBe(true)
    expect(JSON.stringify(store.list(1))).not.toContain(enrolled.token)

    expect(store.authenticate(enrolled.token, 'threads:read', now + 1000)).toMatchObject({ ok: true, agent: { name: 'CI Reviewer' } })
    expect(store.authenticate(enrolled.token, 'mcp:invoke', now + 1000)).toEqual({ ok: false, error: 'insufficient_scope' })
    expect(store.authenticate(enrolled.token, 'threads:read', now + 60_001)).toEqual({ ok: false, error: 'expired' })

    expect(store.revoke(1, enrolled.agent.id, now + 2000)).toBe(true)
    expect(store.authenticate(enrolled.token, 'threads:read', now + 2500)).toEqual({ ok: false, error: 'revoked' })
    db.close()
  })

  it('serves connector, external agent, and secret check HTTP routes without leaking secrets', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-mcp-http-'))
    const stores = new McpIntegrationStores(join(dir, 'state.sqlite'))
    try {
      const state = emptyState()
      state.profiles.set(1, {
        id: 1,
        name: 'Work',
        icon: '',
        tint: '',
        position: 1,
        workspaceIds: [],
        mcpServers: [{
          name: 'linear',
          transport: 'http',
          url: 'https://mcp.linear.example',
          headers: { Authorization: 'Bearer ${MISSING_LINEAR_TOKEN_TEST}' },
          enabled: true,
        }],
      })

      state.profiles.get(1)!.mcpServers.push({ name: 'files', transport: 'stdio', command: 'npx', args: ['-y', 'my files'], env: { ROOT: '/srv' }, enabled: false })
      state.workspaces.set(5, { id: 5, profileId: 1, path: '/srv', trusted: true } as never)
      state.sessions.set(9, { id: 9, workspaceId: 5, mcpServers: { files: true, linear: false } } as never)
      const listed = async (query: string) => {
        const url = new URL('http://127.0.0.1/api/mcp/servers?' + query)
        const response = await respondMcpIntegrations(stores, state, new Request(url), url)
        return { status: response.status, body: await response.json() as { servers: { name: string, enabled: boolean }[] } }
      }
      expect((await listed('profile=1')).body).toEqual<unknown>({ servers: [
        { name: 'linear', transport: 'http', enabled: true, target: 'https://mcp.linear.example', keys: ['Authorization'], references: ['${MISSING_LINEAR_TOKEN_TEST}'] },
        { name: 'files', transport: 'stdio', enabled: false, target: 'npx -y "my files"', keys: ['ROOT'], references: [] },
      ] })
      expect((await listed('session=9')).body.servers.map(({ name, enabled }) => [name, enabled])).toEqual([['linear', false], ['files', true]])
      expect((await listed('session=404')).status).toBe(404)

      const checkUrl = new URL('http://127.0.0.1/api/secrets/check?profile=1')
      const checked = await respondMcpIntegrations(stores, state, new Request(checkUrl, { method: 'POST' }), checkUrl)
      expect(checked.status).toBe(200)
      expect(await checked.json()).toMatchObject({
        profileId: 1,
        checked: 1,
        missing: [{ raw: '${MISSING_LINEAR_TOKEN_TEST}' }],
      })

      const agentUrl = new URL('http://127.0.0.1/api/external-agents?profile=1')
      const enroll = await respondMcpIntegrations(stores, state, new Request(agentUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'enroll', name: 'Bot', scopes: ['threads:read'] }),
      }), agentUrl)
      expect(enroll.status).toBe(201)
      const enrolled = (await enroll.json()) as { agent: { id: string }, token: string }
      expect(enrolled.token.startsWith('hag_')).toBe(true)

      const agentsList = await respondMcpIntegrations(stores, state, new Request(agentUrl), agentUrl)
      const listText = await agentsList.text()
      expect(listText).toContain(enrolled.agent.id)
      expect(listText).not.toContain(enrolled.token)

      const revoke = await respondMcpIntegrations(stores, state, new Request(agentUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'revoke', id: enrolled.agent.id }),
      }), agentUrl)
      expect(revoke.status).toBe(200)
      expect(await revoke.json()).toMatchObject({ id: enrolled.agent.id, revoked: true })
    }
    finally {
      stores.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
