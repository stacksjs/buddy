/**
 * Host resource telemetry (CPU load, RAM, disk free space) and overload
 * warnings for thread details and the workspace status bar.
 *
 * Matches T3 Code v0.1.18 #44713 (warn when the machine is short on memory or
 * disk, or overloaded) and #44714 (show CPU, memory, and disk in thread details).
 */

import { spawnSync } from 'node:child_process'
import { readFileSync, statfsSync } from 'node:fs'
import { cpus, freemem, loadavg, totalmem } from 'node:os'

export interface HostTelemetrySample {
  sampledAt: number
  cpuCount: number
  load1m: number
  loadRatio: number
  memoryTotalBytes: number
  /** What a new program could still get, including cache the system would drop for it. */
  memoryFreeBytes: number
  memoryUsedBytes: number
  memoryUsedPct: number
  diskTotalBytes: number | null
  diskFreeBytes: number | null
  diskUsedPct: number | null
}

export type HostWarningKind = 'low-memory' | 'low-disk' | 'cpu-overloaded'

export interface HostWarning {
  kind: HostWarningKind
  severity: 'warning' | 'critical'
  /** Short enough for the header. */
  label: string
  message: string
}

export interface HostTelemetryThresholds {
  memoryWarningPct?: number
  memoryCriticalPct?: number
  diskFreeWarningBytes?: number
  diskFreeCriticalBytes?: number
  cpuLoadWarningRatio?: number
  cpuLoadCriticalRatio?: number
}

const GiB = 1024 * 1024 * 1024

export interface MemoryProbe {
  platform: string
  /** macOS: the kernel's own percentage of memory still available. */
  memoryStatusLevel: () => string
  /** Linux: `/proc/meminfo`. */
  meminfo: () => string
  free: () => number
}

const hostMemory: MemoryProbe = {
  platform: process.platform,
  memoryStatusLevel: () => spawnSync('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_level'], { encoding: 'utf8', timeout: 1000 }).stdout ?? '',
  meminfo: () => readFileSync('/proc/meminfo', 'utf8'),
  free: freemem,
}

/**
 * `freemem()` counts the file cache as used. A healthy machine fills its memory
 * with cache, so that number reads as nearly full all day. Both systems report
 * what is really available; this asks them.
 */
export function availableMemory(totalBytes: number, probe: MemoryProbe = hostMemory): number {
  try {
    if (probe.platform === 'darwin') {
      const level = probe.memoryStatusLevel().trim()
      if (/^\d+$/.test(level) && Number(level) <= 100) return Math.round(totalBytes * Number(level) / 100)
    }
    if (probe.platform === 'linux') {
      const available = /^MemAvailable:\s+(\d+) kB$/m.exec(probe.meminfo())
      if (available) return Math.min(totalBytes, Number(available[1]) * 1024)
    }
  }
  catch {}
  return Math.min(totalBytes, Math.max(0, probe.free()))
}

export function sampleHostTelemetry(targetPath = process.cwd()): HostTelemetrySample {
  const cpuCount = Math.max(1, cpus().length)
  const [load1m = 0] = loadavg()
  const loadRatio = Number((load1m / cpuCount).toFixed(2))
  const memoryTotalBytes = Math.max(1, totalmem())
  const memoryFreeBytes = availableMemory(memoryTotalBytes)
  const memoryUsedBytes = Math.max(0, memoryTotalBytes - memoryFreeBytes)
  const memoryUsedPct = Number(((memoryUsedBytes / memoryTotalBytes) * 100).toFixed(1))

  let diskTotalBytes: number | null = null
  let diskFreeBytes: number | null = null
  let diskUsedPct: number | null = null
  try {
    const fs = statfsSync(targetPath)
    diskTotalBytes = fs.blocks * fs.bsize
    diskFreeBytes = fs.bavail * fs.bsize
    if (diskTotalBytes > 0) {
      diskUsedPct = Number((((diskTotalBytes - diskFreeBytes) / diskTotalBytes) * 100).toFixed(1))
    }
  }
  catch {}

  return {
    sampledAt: Date.now(),
    cpuCount,
    load1m: Number(load1m.toFixed(2)),
    loadRatio,
    memoryTotalBytes,
    memoryFreeBytes,
    memoryUsedBytes,
    memoryUsedPct,
    diskTotalBytes,
    diskFreeBytes,
    diskUsedPct,
  }
}

export function evaluateHostWarnings(
  sample: HostTelemetrySample,
  thresholds: HostTelemetryThresholds = {},
): HostWarning[] {
  const warnings: HostWarning[] = []
  const memWarn = thresholds.memoryWarningPct ?? 85
  const memCrit = thresholds.memoryCriticalPct ?? 94
  const diskWarn = thresholds.diskFreeWarningBytes ?? 5 * GiB
  const diskCrit = thresholds.diskFreeCriticalBytes ?? 2 * GiB
  const cpuWarn = thresholds.cpuLoadWarningRatio ?? 1.25
  const cpuCrit = thresholds.cpuLoadCriticalRatio ?? 2.0

  if (sample.memoryUsedPct >= memCrit) {
    warnings.push({
      kind: 'low-memory',
      severity: 'critical',
      label: 'Memory low',
      message: `Host memory is critically low (${sample.memoryUsedPct}% used). Pause concurrent builds or threads to avoid freezes.`,
    })
  }
  else if (sample.memoryUsedPct >= memWarn) {
    warnings.push({
      kind: 'low-memory',
      severity: 'warning',
      label: 'Memory low',
      message: `Host memory usage is high (${sample.memoryUsedPct}% used).`,
    })
  }

  if (sample.diskFreeBytes !== null) {
    const freeGb = (sample.diskFreeBytes / GiB).toFixed(1)
    if (sample.diskFreeBytes <= diskCrit) {
      warnings.push({
        kind: 'low-disk',
        severity: 'critical',
        label: 'Disk almost full',
        message: `Host disk space is critically low (${freeGb} GB free). Clean up build artifacts or worktrees before starting more work.`,
      })
    }
    else if (sample.diskFreeBytes <= diskWarn) {
      warnings.push({
        kind: 'low-disk',
        severity: 'warning',
        label: 'Disk almost full',
        message: `Host disk space is running low (${freeGb} GB free).`,
      })
    }
  }

  if (sample.loadRatio >= cpuCrit) {
    warnings.push({
      kind: 'cpu-overloaded',
      severity: 'critical',
      label: 'CPU busy',
      message: `Host CPU is heavily overloaded (load ${sample.load1m} across ${sample.cpuCount} cores).`,
    })
  }
  else if (sample.loadRatio >= cpuWarn) {
    warnings.push({
      kind: 'cpu-overloaded',
      severity: 'warning',
      label: 'CPU busy',
      message: `Host CPU load is elevated (load ${sample.load1m} across ${sample.cpuCount} cores).`,
    })
  }

  return warnings
}

export function formatHostTelemetrySummary(sample: HostTelemetrySample): string {
  const memUsedGb = (sample.memoryUsedBytes / GiB).toFixed(1)
  const memTotalGb = (sample.memoryTotalBytes / GiB).toFixed(1)
  const parts = [
    `CPU ${Math.round(sample.loadRatio * 100)}%`,
    `RAM ${memUsedGb}/${memTotalGb} GB`,
  ]
  if (sample.diskFreeBytes !== null) {
    parts.push(`Disk ${(sample.diskFreeBytes / GiB).toFixed(1)} GB free`)
  }
  return parts.join(' · ')
}
