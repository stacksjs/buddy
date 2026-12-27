import { emptyState } from '@harness/engine'
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { availableMemory, evaluateHostWarnings, formatHostTelemetrySummary, sampleHostTelemetry } from '../src/host-telemetry'
import { OperationStores, respondOperations } from '../src/operations-http'

const GiB = 1024 * 1024 * 1024

describe('host resource telemetry and overload warnings', () => {
  it('samples live CPU, memory, and disk telemetry and formats a compact summary', () => {
    const sample = sampleHostTelemetry(process.cwd())
    expect(sample.cpuCount).toBeGreaterThanOrEqual(1)
    expect(sample.memoryTotalBytes).toBeGreaterThan(0)
    expect(sample.memoryUsedPct).toBeGreaterThanOrEqual(0)
    expect(sample.memoryUsedPct).toBeLessThanOrEqual(100)
    expect(sample.diskTotalBytes).not.toBeNull()

    const summary = formatHostTelemetrySummary(sample)
    expect(summary).toContain('CPU ')
    expect(summary).toContain('RAM ')
    expect(summary).toContain('Disk ')
  })

  it('counts cache the system can drop as available memory', () => {
    const probe = { platform: 'darwin', memoryStatusLevel: () => '45\n', meminfo: () => '', free: () => 0.2 * GiB }
    expect(availableMemory(20 * GiB, probe)).toBe(9 * GiB)
    const meminfo = () => 'MemTotal:       20971520 kB\nMemFree:          204800 kB\nMemAvailable:   10485760 kB\n'
    expect(availableMemory(20 * GiB, { ...probe, platform: 'linux', meminfo })).toBe(10 * GiB)
  })

  it('falls back to free memory when the system does not answer', () => {
    const silent = { platform: 'darwin', memoryStatusLevel: () => '', meminfo: () => { throw new Error('missing') }, free: () => 3 * GiB }
    expect(availableMemory(20 * GiB, silent)).toBe(3 * GiB)
    expect(availableMemory(20 * GiB, { ...silent, platform: 'linux' })).toBe(3 * GiB)
  })

  it('triggers warning and critical alerts for low memory, low disk, and CPU overload', () => {
    const healthy = evaluateHostWarnings({
      sampledAt: 1,
      cpuCount: 8,
      load1m: 2.0,
      loadRatio: 0.25,
      memoryTotalBytes: 18 * GiB,
      memoryFreeBytes: 9 * GiB,
      memoryUsedBytes: 9 * GiB,
      memoryUsedPct: 50,
      diskTotalBytes: 500 * GiB,
      diskFreeBytes: 100 * GiB,
      diskUsedPct: 80,
    })
    expect(healthy).toEqual([])

    const critical = evaluateHostWarnings({
      sampledAt: 1,
      cpuCount: 8,
      load1m: 18.0,
      loadRatio: 2.25,
      memoryTotalBytes: 18 * GiB,
      memoryFreeBytes: 0.8 * GiB,
      memoryUsedBytes: 17.2 * GiB,
      memoryUsedPct: 95.6,
      diskTotalBytes: 500 * GiB,
      diskFreeBytes: 1.2 * GiB,
      diskUsedPct: 99.8,
    })
    expect(critical.map(w => `${w.kind}:${w.severity}`)).toEqual([
      'low-memory:critical',
      'low-disk:critical',
      'cpu-overloaded:critical',
    ])
  })

  it('exposes live telemetry and warnings through GET /api/host/health', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-health-'))
    const dbPath = join(dir, 'state.sqlite')
    const stores = new OperationStores(dbPath)
    try {
      const url = new URL('http://127.0.0.1/api/host/health')
      const res = await respondOperations(stores, emptyState(), dbPath, new Request(url), url)
      expect(res.status).toBe(200)
      const data = await res.json() as { telemetry: { cpuCount: number }, summary: string, warnings: unknown[] }
      expect(data.telemetry.cpuCount).toBeGreaterThanOrEqual(1)
      expect(data.summary).toContain('RAM ')
      expect(Array.isArray(data.warnings)).toBe(true)
    }
    finally {
      stores.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
