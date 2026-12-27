import { Database } from 'bun:sqlite'
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateBackgroundService } from '../src/background-service'
import { createDictationController, type SpeechRecognitionLike } from '../src/browser-voice-dictation'
import { checkFeaturePolicy, checkProviderPolicy, loadEffectivePolicy } from '../src/managed-policy'
import { inspectStorage, runStorageMaintenance } from '../src/storage-maintenance'
import { computeQuotaPace, estimateCostMicros } from '../src/usage-pricing'

describe('managed policy precedence and enforcement', () => {
  it('applies managed > user > default precedence and reports denial sources', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-policy-'))
    try {
      const userPath = join(dir, 'user-policy.json')
      const managedPath = join(dir, 'managed-policy.json')
      writeFileSync(userPath, JSON.stringify({
        allowWorkflowWebhooks: true,
        allowVoiceDictation: true,
        textGenerationModel: 'claude-haiku-4',
        blockedProviders: ['grok'],
        customPricingRates: { 'local-llm': { inputPerMillion: 0.2, outputPerMillion: 0.4 } },
      }))
      writeFileSync(managedPath, JSON.stringify({
        allowWorkflowWebhooks: false,
        allowedProviders: ['claude', 'codex'],
        blockedProviders: ['cursor'],
        maxRetentionDays: 30,
      }))

      const policy = loadEffectivePolicy({ userPath, managedPath })
      expect(policy.filesLoaded).toHaveLength(2)
      expect(policy.allowWorkflowWebhooks).toBe(false)
      expect(policy.sources.allowWorkflowWebhooks).toBe('managed')
      expect(policy.textGenerationModel).toBe('claude-haiku-4')
      expect(policy.sources.textGenerationModel).toBe('user')
      expect(policy.allowTelemetry).toBe(false)
      expect(policy.sources.allowTelemetry).toBe('default')

      expect(checkProviderPolicy(policy, 'claude').allowed).toBe(true)
      expect(checkProviderPolicy(policy, 'cursor')).toMatchObject({ allowed: false, source: 'managed' })
      expect(checkProviderPolicy(policy, 'pi')).toMatchObject({ allowed: false, source: 'managed' })
      expect(checkFeaturePolicy(policy, 'allowWorkflowWebhooks')).toMatchObject({ allowed: false, source: 'managed' })
      expect(checkFeaturePolicy(policy, 'allowVoiceDictation')).toMatchObject({ allowed: true, source: 'user' })
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('usage pricing and quota pace', () => {
  it('estimates API-equivalent cost with built-in and custom model rates', () => {
    const sonnetCost = estimateCostMicros('claude-sonnet-4-20250514', { input: 1_000_000, output: 1_000_000 })
    expect(sonnetCost).toBe(18_000_000) // $3 + $15 = $18

    const customCost = estimateCostMicros('acme-fast-1', { input: 500_000, output: 500_000 }, {
      'acme-fast': { inputPerMillion: 2, outputPerMillion: 6 },
    })
    expect(customCost).toBe(4_000_000) // $1 + $3 = $4

    // The cached part of the input is charged at its own rate, not at both.
    expect(estimateCostMicros('acme-fast-1', { input: 1_000_000, output: 0, cacheRead: 600_000, cacheWrite: 200_000 }, {
      'acme-fast': { inputPerMillion: 10, outputPerMillion: 0, cacheReadPerMillion: 1, cacheWritePerMillion: 5 },
    })).toBe(3_600_000) // $2 + $0.60 + $1
  })

  it('computes quota pace utilization, ratio, projection, and status', () => {
    const start = 1_700_000_000_000
    const reset = start + 10 * 3_600_000
    const fast = computeQuotaPace({ used: 80, limit: 100, windowStartMs: start, windowResetMs: reset, nowMs: start + 5 * 3_600_000 })
    expect(fast).toMatchObject({ utilizationPct: 80, elapsedPct: 50, paceRatio: 1.6, status: 'fast' })

    const under = computeQuotaPace({ used: 20, limit: 100, windowStartMs: start, windowResetMs: reset, nowMs: start + 5 * 3_600_000 })
    expect(under.status).toBe('under')

    const exhausted = computeQuotaPace({ used: 100, limit: 100, windowStartMs: start, windowResetMs: reset, nowMs: start + 5 * 3_600_000 })
    expect(exhausted.status).toBe('exhausted')
  })
})

describe('storage inspection and maintenance', () => {
  it('gives space back while the host still has the database open', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-storage-open-'))
    const dbPath = join(dir, 'state.sqlite')
    const host = new Database(dbPath)
    try {
      host.exec('PRAGMA journal_mode = WAL; CREATE TABLE leftovers (body BLOB)')
      host.query('INSERT INTO leftovers VALUES (zeroblob(3000000))').run()
      host.exec('DELETE FROM leftovers')
      expect(runStorageMaintenance(dbPath, { vacuum: true }).reclaimedBytes).toBeGreaterThan(2_900_000)
      expect(inspectStorage(dbPath, { countRows: false }).totalBytes).toBeLessThan(100_000)
    }
    finally {
      host.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('inspects table counts, prunes old receipts, and runs vacuum', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-storage-'))
    const dbPath = join(dir, 'state.sqlite')
    try {
      const db = new Database(dbPath)
      db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY, command_id TEXT, at INTEGER)')
      const now = 1_700_000_000_000
      db.query('INSERT INTO command_receipts (command_id, at) VALUES (?, ?)').run('old-1', now - 40 * 86_400_000)
      db.query('INSERT INTO command_receipts (command_id, at) VALUES (?, ?)').run('new-1', now - 2 * 86_400_000)
      db.close()

      const stats = inspectStorage(dbPath)
      expect(stats.databaseBytes).toBeGreaterThan(0)
      expect(stats.tables.command_receipts).toBe(2)

      const result = runStorageMaintenance(dbPath, { vacuum: true, pruneReceiptsOlderThanDays: 30, nowMs: now })
      expect(result.prunedReceipts).toBe(1)
      expect(result.vacuumed).toBe(true)
      expect(inspectStorage(dbPath).tables.command_receipts).toBe(1)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('voice dictation controller and background service units', () => {
  it('commits final transcripts, tracks interim text, and respects policy denial', () => {
    const denied = createDictationController({ allowed: false, onFinalText: () => {} })
    expect(denied.state()).toBe('denied')
    expect(denied.start()).toBe(false)

    let fake: SpeechRecognitionLike | null = null
    const committed: string[] = []
    const controller = createDictationController({
      factory: () => {
        fake = {
          continuous: false,
          interimResults: false,
          lang: '',
          onresult: null,
          onerror: null,
          onend: null,
          start() {},
          stop() { this.onend?.() },
        }
        return fake
      },
      onFinalText: text => committed.push(text),
    })

    expect(controller.start()).toBe(true)
    expect(controller.state()).toBe('listening')
    fake!.onresult?.({
      resultIndex: 0,
      results: {
        length: 2,
        0: { isFinal: true, 0: { transcript: 'Fix the failing test' } },
        1: { isFinal: false, 0: { transcript: 'in server' } },
      },
    })
    expect(committed).toEqual(['Fix the failing test'])
    expect(controller.interimText()).toBe('in server')
    controller.stop()
    expect(controller.state()).toBe('idle')
  })

  it('generates launchd plist on macOS and systemd unit on Linux', () => {
    const mac = generateBackgroundService({
      platform: 'darwin',
      workingDirectory: '/Users/dev/harness',
      bunPath: '/usr/local/bin/bun',
      port: 3948,
      home: '/Users/dev',
    })
    expect(mac.path).toBe('/Users/dev/Library/LaunchAgents/com.stacksjs.harness.plist')
    expect(mac.content).toContain('<string>harness:serve</string>')

    const linux = generateBackgroundService({
      platform: 'linux',
      workingDirectory: '/home/dev/harness',
      bunPath: '/usr/bin/bun',
      port: 4000,
      home: '/home/dev',
    })
    expect(linux.path).toBe('/home/dev/.config/systemd/user/harness.service')
    expect(linux.content).toContain('ExecStart=/usr/bin/bun ./buddy harness:serve --host 127.0.0.1 --port 4000')
  })
})
