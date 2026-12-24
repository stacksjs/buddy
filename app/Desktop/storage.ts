import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import process from 'node:process'

export interface SavedList {
  entries: unknown[]
  /** Where a file that could not be read was kept, since the next save replaces it. */
  keptAt?: string
}

/** Read a list Buddy saved. One that cannot be read is put aside, never thrown away. */
export function loadSaved(file: string): SavedList {
  if (!existsSync(file)) return { entries: [] }
  try {
    const entries = JSON.parse(readFileSync(file, 'utf8')) as unknown
    if (Array.isArray(entries)) return { entries }
  }
  catch {}
  const keptAt = `${file}.bak`
  copyFileSync(file, keptAt)
  return { entries: [], keptAt }
}

/** Save a list so that a crash half way leaves the previous one in place. */
export function writeSaved(file: string, entries: unknown[]): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const staged = `${file}.tmp.${process.pid}`
  writeFileSync(staged, JSON.stringify(entries, null, 2), { mode: 0o600 })
  renameSync(staged, file)
}
