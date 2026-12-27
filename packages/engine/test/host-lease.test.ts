import { afterEach, beforeEach, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { claimDatabase, DatabaseInUseError, runningHost } from '../src/host-lease'

let dir: string
let database: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'harness-lease-'))
  database = join(dir, 'harness.sqlite')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

it('gives a database to one host at a time', () => {
  expect(runningHost(database)).toEqual({ running: false })
  const lease = claimDatabase(database)
  expect(runningHost(database)).toEqual({ running: true, host: undefined })
  lease.announce('http://127.0.0.1:3948')
  expect(runningHost(database)).toEqual({ running: true, host: { url: 'http://127.0.0.1:3948', pid: process.pid } })
  expect(() => claimDatabase(database)).toThrow('already running with this database at http://127.0.0.1:3948')

  lease.release()
  lease.release()
  expect(runningHost(database)).toEqual({ running: false })
  claimDatabase(database).release()
})

it('treats a link to the database as the same database', () => {
  writeFileSync(database, '')
  const link = join(dir, 'link.sqlite')
  symlinkSync(database, link)
  const lease = claimDatabase(database)
  try { expect(() => claimDatabase(link)).toThrow(DatabaseInUseError) }
  finally { lease.release() }
})

it('frees the database when the host is killed', async () => {
  const script = `const { claimDatabase } = await import(${JSON.stringify(join(import.meta.dir, '../src/host-lease.ts'))})
    claimDatabase(${JSON.stringify(database)}).announce('http://127.0.0.1:1')
    Bun.gc(true); console.log('ready'); setInterval(() => {}, 1000)`
  const child = Bun.spawn([process.execPath, '-e', script], { stdout: 'pipe', stderr: 'inherit' })
  try {
    const { value } = await child.stdout.getReader().read()
    expect(new TextDecoder().decode(value)).toContain('ready')
    expect(runningHost(database)).toEqual({ running: true, host: { url: 'http://127.0.0.1:1', pid: child.pid } })
    expect(() => claimDatabase(database)).toThrow(DatabaseInUseError)
  }
  finally {
    child.kill('SIGKILL')
    await child.exited
  }
  // The address file outlives the process. The lock is what decides.
  expect(runningHost(database)).toEqual({ running: false })
  const lease = claimDatabase(database)
  expect(runningHost(database).host).toBeUndefined()
  lease.release()
}, 15_000)
