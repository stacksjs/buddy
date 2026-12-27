import { readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Database } from 'bun:sqlite'

/**
 * One process at a time may own a Harness database.
 *
 * The engine keeps the whole read model in memory and assigns sequence numbers
 * from it. Two hosts on one file would each be right about their own half:
 * both would start agents for the same thread, and each would recover the
 * other's running turns as though they had crashed.
 *
 * The claim is a write lock on a small database beside the real one. The
 * operating system drops it when the process ends, however it ends, so there
 * is no stale lock to detect and no process id to second-guess.
 */
export interface HostLease {
  /** Record where this host can be reached, for other Harness processes. */
  announce(url: string): void
  release(): void
}

export class DatabaseInUseError extends Error {
  constructor(readonly host?: HostAddress) {
    super(host
      ? `Harness is already running with this database at ${host.url} (process ${host.pid}). Use that one, or stop it first.`
      : 'Another Harness process is using this database. Stop it first.')
    this.name = 'DatabaseInUseError'
  }
}

export interface HostAddress {
  url: string
  pid: number
}

/** Keeps every claim reachable. A collected `Database` closes itself, and the lock with it. */
const claims = new Set<Database>()

function leasePaths(databasePath: string) {
  let path = resolve(databasePath)
  // Two names for one file must share a claim.
  try { path = realpathSync(path) }
  catch { /* The database does not exist yet. */ }
  return { lock: `${path}.host-lock`, address: `${path}.host.json` }
}

function lock(path: string, wait: number): Database | null {
  const database = new Database(path)
  try {
    database.exec(`PRAGMA busy_timeout = ${wait}`)
    database.exec('BEGIN IMMEDIATE')
    return database
  }
  catch (error) {
    database.close()
    if ((error as { code?: string }).code?.startsWith('SQLITE_BUSY')) return null
    throw error
  }
}

function readAddress(path: string): HostAddress | undefined {
  try {
    const { url, pid } = JSON.parse(readFileSync(path, 'utf8'))
    if (typeof url === 'string' && Number.isSafeInteger(pid)) return { url, pid }
  }
  catch { /* The host has not announced itself yet. */ }
}

/** Claim a database, or throw `DatabaseInUseError` naming the process that has it. */
export function claimDatabase(databasePath: string): HostLease {
  const paths = leasePaths(databasePath)
  // Long enough to outlast `runningHost` looking, short enough to answer a person.
  const held = lock(paths.lock, 1000)
  if (!held) throw new DatabaseInUseError(readAddress(paths.address))
  claims.add(held)
  // Left by a host that ended without releasing.
  rmSync(paths.address, { force: true })
  let released = false
  return {
    announce(url) {
      if (!released) writeFileSync(paths.address, JSON.stringify({ url, pid: process.pid }))
    },
    release() {
      if (released) return
      released = true
      rmSync(paths.address, { force: true })
      held.exec('ROLLBACK')
      held.close()
      claims.delete(held)
    },
  }
}

/** Whether a host owns this database, and where it answers once it is listening. */
export function runningHost(databasePath: string): { running: boolean, host?: HostAddress } {
  const paths = leasePaths(databasePath)
  const free = lock(paths.lock, 0)
  if (free) {
    free.exec('ROLLBACK')
    free.close()
    return { running: false }
  }
  return { running: true, host: readAddress(paths.address) }
}
