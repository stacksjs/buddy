import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { emptyState } from '@harness/engine'
import { capture, findOversizedCheckpointFiles } from '../src/checkpoint'
import { checkMultiMachineUpdates } from '../src/desktop-updater'
import { OperationStores, respondOperations } from '../src/operations-http'

describe('Checkpoint size guard, guest shared-thread revocation, and retrying multi-machine update checks', () => {
  test('skips oversized changing files during checkpoint capture (#50132)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-ckpt-size-'))
    try {
      execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@harness.invalid'], { cwd: dir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' })
      writeFileSync(join(dir, 'small.txt'), 'hello\n')
      execFileSync('git', ['add', 'small.txt'], { cwd: dir, stdio: 'ignore' })
      execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })

      writeFileSync(join(dir, 'small.txt'), 'updated\n')
      writeFileSync(join(dir, 'huge.bin'), Buffer.alloc(4096, 1))

      const oversized = await findOversizedCheckpointFiles(dir, 1024)
      expect(oversized).toEqual(['huge.bin'])

      const result = await capture(dir, 'test checkpoint', [], undefined, 1024)
      expect(result.ref).toBeTruthy()
      expect(result.skippedLargeFiles).toEqual(['huge.bin'])
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('lists shared threads and stops sharing a thread across guest links (#66787)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-guest-revoke-'))
    const dbPath = join(dir, 'ops.db')
    const stores = new OperationStores(dbPath)
    const state = emptyState()
    state.profiles.set(1, { id: 1, name: 'Work', icon: '', tint: '', position: 1, workspaceIds: [], mcpServers: [] })

    try {
      stores.guests.issue({ profileId: 1, label: 'Single', scopes: ['thread:read'], sessionIds: [11], ttlMs: 3_600_000 })
      stores.guests.issue({ profileId: 1, label: 'Pair', scopes: ['thread:read'], sessionIds: [11, 12], ttlMs: 3_600_000 })

      const listed = await respondOperations(
        stores,
        state,
        dbPath,
        new Request('http://127.0.0.1/api/guest-links?profile=1'),
        new URL('http://127.0.0.1/api/guest-links?profile=1'),
      )
      const listData = await listed.json() as { sharedThreads: Array<{ sessionId: number, grantIds: string[] }> }
      expect(listData.sharedThreads.find(t => t.sessionId === 11)?.grantIds.length).toBe(2)

      const stopShare = await respondOperations(
        stores,
        state,
        dbPath,
        new Request('http://127.0.0.1/api/guest-links?profile=1', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'revoke-session', sessionId: 11 }),
        }),
        new URL('http://127.0.0.1/api/guest-links?profile=1'),
      )
      const revokeData = await stopShare.json() as { revokedGrantIds: string[], updatedGrantIds: string[] }
      expect(revokeData.revokedGrantIds.length).toBe(1)
      expect(revokeData.updatedGrantIds.length).toBe(1)
      expect(stores.guests.listSharedThreads(1).map(t => t.sessionId)).toEqual([12])
    }
    finally {
      stores.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('retries transient update check failures and names unreachable machines (#64432)', async () => {
    let macAttempts = 0
    const report = await checkMultiMachineUpdates(
      [
        { id: 'm1', name: 'Mac Studio', currentVersion: '0.1.0', channel: 'stable', target: 'darwin-arm64' },
        { id: 'm2', name: 'Linux Box', currentVersion: '0.1.0', channel: 'stable', target: 'linux-x64' },
      ],
      async (machine) => {
        if (machine.id === 'm1') {
          macAttempts += 1
          if (macAttempts === 1) throw new Error('ECONNRESET')
          return []
        }
        throw new Error('offline')
      },
      { maxRetries: 1, retryDelayMs: 1 },
    )

    expect(report.checked).toEqual([
      { id: 'm1', name: 'Mac Studio', attempts: 2, result: { status: 'up-to-date', currentVersion: '0.1.0' } },
    ])
    expect(report.failed).toEqual([
      { id: 'm2', name: 'Linux Box', attempts: 2, error: 'offline' },
    ])
  })
})
