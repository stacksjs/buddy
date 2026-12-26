/**
 * Local SQLite storage inspection and maintenance operations.
 *
 * Used by settings diagnostics and `buddy harness:storage` to report database
 * footprint and safely checkpoint/vacuum SQLite state without touching
 * conversation history unless retention pruning is explicitly requested.
 */

import { Database } from 'bun:sqlite'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

export interface StorageStats {
  databasePath: string
  databaseBytes: number
  walBytes: number
  shmBytes: number
  attachmentsBytes: number
  totalBytes: number
  tables: Record<string, number>
}

export interface MaintenanceResult {
  beforeBytes: number
  afterBytes: number
  reclaimedBytes: number
  prunedReceipts: number
  vacuumed: boolean
}

function fileSize(path: string): number {
  try {
    return existsSync(path) ? statSync(path).size : 0
  }
  catch {
    return 0
  }
}

function directorySize(dir: string): number {
  if (!existsSync(dir)) return 0
  let total = 0
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) total += directorySize(full)
      else if (entry.isFile()) total += fileSize(full)
    }
  }
  catch {}
  return total
}

export function inspectStorage(databasePath: string): StorageStats {
  const databaseBytes = fileSize(databasePath)
  const walBytes = fileSize(databasePath + '-wal')
  const shmBytes = fileSize(databasePath + '-shm')
  const attachmentsBytes = directorySize(databasePath + '.harness-attachments')
    + directorySize(databasePath + '.harness-composer-files')
  const tables: Record<string, number> = {}

  if (existsSync(databasePath)) {
    const db = new Database(databasePath, { readonly: true })
    try {
      const names = db.query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      ).all()
      for (const { name } of names) {
        if (!/^[A-Za-z0-9_]+$/.test(name)) continue
        const row = db.query<{ count: number }, []>(`SELECT COUNT(*) AS count FROM "${name}"`).get()
        tables[name] = row?.count ?? 0
      }
    }
    finally {
      db.close()
    }
  }

  return {
    databasePath,
    databaseBytes,
    walBytes,
    shmBytes,
    attachmentsBytes,
    totalBytes: databaseBytes + walBytes + shmBytes + attachmentsBytes,
    tables,
  }
}

export function runStorageMaintenance(
  databasePath: string,
  options: { vacuum?: boolean, pruneReceiptsOlderThanDays?: number, nowMs?: number } = {},
): MaintenanceResult {
  const before = inspectStorage(databasePath)
  if (!existsSync(databasePath)) {
    return { beforeBytes: 0, afterBytes: 0, reclaimedBytes: 0, prunedReceipts: 0, vacuumed: false }
  }

  const db = new Database(databasePath)
  let prunedReceipts = 0
  let vacuumed = false
  try {
    if (typeof options.pruneReceiptsOlderThanDays === 'number' && options.pruneReceiptsOlderThanDays >= 1) {
      const cutoff = (options.nowMs ?? Date.now()) - options.pruneReceiptsOlderThanDays * 86_400_000
      const hasReceipts = db.query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'command_receipts'",
      ).get()
      if (hasReceipts) {
        prunedReceipts = db.query('DELETE FROM command_receipts WHERE at IS NOT NULL AND at < ?').run(cutoff).changes
      }
    }
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    if (options.vacuum) {
      db.exec('VACUUM')
      vacuumed = true
    }
  }
  finally {
    db.close()
  }

  const after = inspectStorage(databasePath)
  return {
    beforeBytes: before.totalBytes,
    afterBytes: after.totalBytes,
    reclaimedBytes: Math.max(0, before.totalBytes - after.totalBytes),
    prunedReceipts,
    vacuumed,
  }
}
