import { emptyState } from '@harness/engine'
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OperationStores, respondOperations } from '../src/operations-http'

describe('native agent usage history and sign-in consent gate', () => {
  it('defaults to denied and persists explicit grants and revocations over HTTP', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-consent-'))
    const dbPath = join(dir, 'state.sqlite')
    const stores = new OperationStores(dbPath)
    try {
      expect(stores.consent.hasConsent('codex', 'usage-history')).toBe(false)
      expect(stores.consent.hasConsent('claude', 'sign-in')).toBe(false)

      const url = new URL('http://127.0.0.1/api/usage/consent')
      const grant = await respondOperations(stores, emptyState(), dbPath, new Request(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider: 'codex', scope: 'usage-history', granted: true }),
      }), url)
      expect(grant.status).toBe(200)
      expect(stores.consent.hasConsent('codex', 'usage-history')).toBe(true)

      const list = await respondOperations(stores, emptyState(), dbPath, new Request(url), url)
      expect(await list.json()).toMatchObject({
        consents: [{ provider: 'codex', scope: 'usage-history', granted: true }],
      })

      const revoke = await respondOperations(stores, emptyState(), dbPath, new Request(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider: 'codex', scope: 'usage-history', granted: false }),
      }), url)
      expect(revoke.status).toBe(200)
      expect(stores.consent.hasConsent('codex', 'usage-history')).toBe(false)
    }
    finally {
      stores.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
