import { expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseNotReadyError, SqliteStore } from '../src/index'

it('says how to set up a database that was never migrated', () => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-ready-'))
  try {
    const path = join(dir, 'new.sqlite')
    expect(() => new SqliteStore(path)).toThrow(DatabaseNotReadyError)
    expect(() => new SqliteStore(path)).toThrow('Run ./buddy migrate')
  }
  finally { rmSync(dir, { recursive: true, force: true }) }
})
