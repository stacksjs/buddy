import { emptyState } from '@harness/engine'
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OperationStores, respondOperations } from '../src/operations-http'

describe('host-privileged operational HTTP routes', () => {
  it('serves policy, storage maintenance, guest links, and settings export/import cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-ops-http-'))
    const dbPath = join(dir, 'state.sqlite')
    const stores = new OperationStores(dbPath)
    try {
      const state = emptyState()
      state.profiles.set(1, { id: 1, name: 'Work', icon: '', tint: '', position: 1, workspaceIds: [], mcpServers: [] })

      // Policy inspection
      const policyUrl = new URL('http://127.0.0.1/api/policy')
      const policyRes = await respondOperations(stores, state, dbPath, new Request(policyUrl), policyUrl)
      expect(policyRes.status).toBe(200)
      expect(await policyRes.json()).toMatchObject({ policy: { allowTelemetry: false } })

      // Storage inspection and maintenance
      const storageUrl = new URL('http://127.0.0.1/api/storage')
      const storageGet = await respondOperations(stores, state, dbPath, new Request(storageUrl), storageUrl)
      expect(storageGet.status).toBe(200)
      const storagePost = await respondOperations(stores, state, dbPath, new Request(storageUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ vacuum: true }),
      }), storageUrl)
      expect(storagePost.status).toBe(200)
      expect(await storagePost.json()).toMatchObject({ result: { vacuumed: true } })

      // Guest link issue, list without token leakage, and revoke
      const guestUrl = new URL('http://127.0.0.1/api/guest-links?profile=1')
      const issued = await respondOperations(stores, state, dbPath, new Request(guestUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'issue', label: 'Reviewer', scopes: ['thread:read'], ttlMs: 300_000 }),
      }), guestUrl)
      expect(issued.status).toBe(201)
      const created = (await issued.json()) as { grant: { id: string }, token: string }
      expect(created.token.startsWith('hgl_')).toBe(true)

      const listRes = await respondOperations(stores, state, dbPath, new Request(guestUrl), guestUrl)
      const listBody = await listRes.text()
      expect(listBody).toContain(created.grant.id)
      expect(listBody).not.toContain(created.token)

      const revoked = await respondOperations(stores, state, dbPath, new Request(guestUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'revoke', id: created.grant.id }),
      }), guestUrl)
      expect(revoked.status).toBe(200)
      expect(await revoked.json()).toMatchObject({ id: created.grant.id, revoked: true })

      // Settings export and import with invalid-field recovery
      const exportUrl = new URL('http://127.0.0.1/api/settings/export')
      const exported = await respondOperations(stores, state, dbPath, new Request(exportUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ preferences: { appearance: 'dark', locale: 'ja' } }),
      }), exportUrl)
      expect(exported.status).toBe(200)
      const { bundle } = (await exported.json()) as { bundle: Record<string, unknown> }

      const importUrl = new URL('http://127.0.0.1/api/settings/import')
      const imported = await respondOperations(stores, state, dbPath, new Request(importUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...bundle, preferences: { appearance: 'bogus', locale: 'ja' } }),
      }), importUrl)
      expect(imported.status).toBe(200)
      expect(await imported.json()).toMatchObject({
        ok: true,
        bundle: { preferences: { locale: 'ja' } },
        recoveredFields: ['preferences.appearance'],
      })
    }
    finally {
      stores.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
