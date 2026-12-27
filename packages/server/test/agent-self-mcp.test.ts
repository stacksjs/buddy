import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { emptyState } from '@harness/engine'
import { hasOnlyPairedSurrogates, isValidGitRefName, validateWorktreeHandoffInput } from '../src/agent-self-mcp'
import { OperationStores, respondOperations } from '../src/operations-http'

describe('agent self-orchestration primitives', () => {
  test('renames once, checks handoffs, and burns secrets on read', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-watch-mcp-'))
    const dbPath = join(dir, 'ops.db')
    const stores = new OperationStores(dbPath)
    const state = emptyState()

    try {
      // 2. Idempotent thread metadata rename + Unicode surrogate check
      expect(hasOnlyPairedSurrogates('Hello 👋')).toBe(true)
      expect(hasOnlyPairedSurrogates('Bad \uD800 surrogate')).toBe(false)

      const meta1 = await respondOperations(
        stores,
        state,
        dbPath,
        new Request('http://127.0.0.1/api/agent-tools/metadata', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ clientRequestId: 'req-1', sessionId: 5, action: 'rename', title: 'Fix CI flake' }),
        }),
        new URL('http://127.0.0.1/api/agent-tools/metadata'),
      )
      expect(await meta1.json()).toMatchObject({ result: { title: 'Fix CI flake', replayed: false } })

      const metaReplay = await respondOperations(
        stores,
        state,
        dbPath,
        new Request('http://127.0.0.1/api/agent-tools/metadata', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ clientRequestId: 'req-1', sessionId: 5, action: 'rename', title: 'Different title' }),
        }),
        new URL('http://127.0.0.1/api/agent-tools/metadata'),
      )
      expect(await metaReplay.json()).toMatchObject({ result: { title: 'Fix CI flake', replayed: true } })

      // 3. Worktree handoff validation
      expect(isValidGitRefName('feat/t3-parity')).toBe(true)
      expect(isValidGitRefName('../escape')).toBe(false)
      expect(validateWorktreeHandoffInput({ branch: 'feat/t3-parity', startFromOrigin: true })).toEqual({
        branch: 'feat/t3-parity',
        baseRef: null,
        startFromOrigin: true,
        runSetupScript: true,
      })

      // 4. Out-of-band secret request (burn-on-read, never echoed in HTTP)
      const srCreate = await respondOperations(
        stores,
        state,
        dbPath,
        new Request('http://127.0.0.1/api/secrets/requests', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'create', sessionId: 5, name: 'STRIPE_KEY', reason: 'Run billing test' }),
        }),
        new URL('http://127.0.0.1/api/secrets/requests'),
      )
      const { request: desc } = await srCreate.json() as { request: { id: string, pageUrl: string } }
      expect(desc.pageUrl).toBe(`/secrets/request/${desc.id}`)

      const srFulfill = await respondOperations(
        stores,
        state,
        dbPath,
        new Request('http://127.0.0.1/api/secrets/requests', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'fulfill', id: desc.id, value: 'sk_test_supersecret' }),
        }),
        new URL('http://127.0.0.1/api/secrets/requests'),
      )
      const fulfillText = await srFulfill.text()
      expect(fulfillText).not.toContain('sk_test_supersecret')
      expect(stores.secretRequests.consume(desc.id)).toEqual({ name: 'STRIPE_KEY', value: 'sk_test_supersecret' })
      // Second consume returns null (burned on read)
      expect(stores.secretRequests.consume(desc.id)).toBeNull()
    }
    finally {
      stores.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
