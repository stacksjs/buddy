import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { emptyState } from '@harness/engine'
import { hasOnlyPairedSurrogates, isValidGitRefName, validateWorktreeHandoffInput } from '../src/agent-self-mcp'
import { OperationStores, respondOperations } from '../src/operations-http'
import { parseUsageLimitReset } from '../src/pr-watch-and-recovery'

describe('PR watch reactor, usage-limit recovery, and agent self-orchestration MCP primitives', () => {
  test('parses rate-limit reset windows and schedules deduplicated PR watch wakes', async () => {
    const now = Date.parse('2026-12-26T12:00:00Z')
    const rel = parseUsageLimitReset('Rate limit reached. Try again in 3 minutes.', null, now)
    expect(rel).toMatchObject({ retryable: true, delayMs: 180_000, reason: 'parsed-relative-window' })

    const header = parseUsageLimitReset('HTTP 429 Too Many Requests', '45', now)
    expect(header).toMatchObject({ retryable: true, delayMs: 45_000, reason: 'retry-after-seconds' })

    const nonLimit = parseUsageLimitReset('SyntaxError: unexpected token', null, now)
    expect(nonLimit.retryable).toBe(false)

    const dir = mkdtempSync(join(tmpdir(), 'harness-watch-mcp-'))
    const dbPath = join(dir, 'ops.db')
    const stores = new OperationStores(dbPath)
    const state = emptyState()

    try {
      // 1. PR Watch rule + deduplicated evaluation
      const createWatch = await respondOperations(
        stores,
        state,
        dbPath,
        new Request('http://127.0.0.1/api/pr-watch', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: 5, repository: 'stacksjs/harness', prNumber: 88, triggers: ['ci-failed', 'changes-requested'] }),
        }),
        new URL('http://127.0.0.1/api/pr-watch'),
      )
      expect(createWatch.status).toBe(201)
      const { watch } = await createWatch.json() as { watch: { id: string } }

      const snap = { headSha: 'abcdef123456', ciStatus: 'failed', reviewDecision: 'none', commentCount: 0, merged: false }
      const eval1 = await respondOperations(
        stores,
        state,
        dbPath,
        new Request('http://127.0.0.1/api/pr-watch', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'evaluate', id: watch.id, snapshot: snap }),
        }),
        new URL('http://127.0.0.1/api/pr-watch'),
      )
      expect(await eval1.json()).toMatchObject({ decision: { shouldWake: true, trigger: 'ci-failed' } })

      // Re-evaluating the exact same snapshot does not wake twice
      const eval2 = await respondOperations(
        stores,
        state,
        dbPath,
        new Request('http://127.0.0.1/api/pr-watch', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'evaluate', id: watch.id, snapshot: snap }),
        }),
        new URL('http://127.0.0.1/api/pr-watch'),
      )
      expect(await eval2.json()).toMatchObject({ decision: { shouldWake: false } })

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
