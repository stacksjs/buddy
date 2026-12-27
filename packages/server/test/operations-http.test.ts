import { emptyState } from '@harness/engine'
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OperationStores, respondOperations } from '../src/operations-http'

describe('host-privileged operational HTTP routes', () => {
  it('reports storage and compacts it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-ops-http-'))
    const dbPath = join(dir, 'state.sqlite')
    const stores = new OperationStores(dbPath)
    try {
      const state = emptyState()
      state.profiles.set(1, { id: 1, name: 'Work', icon: '', tint: '', position: 1, workspaceIds: [], mcpServers: [] })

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

      const unknown = new URL('http://127.0.0.1/api/policy')
      expect((await respondOperations(stores, state, dbPath, new Request(unknown), unknown)).status).toBe(404)
    }
    finally {
      stores.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
