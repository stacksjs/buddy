/**
 * Guard against lockfile drift across Pantry (`pantry.lock`) and Bun (`bun.lock`).
 *
 * Pantry is Harness's primary package manager; `bun.lock` is also checked when
 * present so fallback Bun 1.3.x environments never hit `Unknown lockfile version`.
 */

import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

/** The bun.lock format fallback Bun 1.3.x understands. */
export const EXPECTED_LOCKFILE_VERSION = 1

/** Parse the `lockfileVersion` from bun.lock text, or null if absent. */
export function lockfileVersion(contents: string): number | null {
  const match = contents.match(/"lockfileVersion"\s*:\s*(\d+)/)
  return match ? Number(match[1]) : null
}

/** Validate a Pantry lockfile has non-empty JSON/YAML lock content. */
export function isValidPantryLockfile(contents: string): boolean {
  const trimmed = contents.trim()
  if (!trimmed) return false
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed)
      return Boolean(parsed && typeof parsed === 'object')
    }
    catch {
      return false
    }
  }
  return trimmed.includes('version') || trimmed.includes('packages') || trimmed.includes('dependencies')
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, '..', '..')
  const pantryPath = resolve(root, 'pantry.lock')
  if (existsSync(pantryPath)) {
    const pantryOk = isValidPantryLockfile(readFileSync(pantryPath, 'utf8'))
    if (!pantryOk) {
      console.error('✗ pantry.lock is empty or malformed. Regenerate with `pantry install`.')
      process.exit(1)
    }
    console.log('✓ pantry.lock is valid')
  }

  const bunLockPath = resolve(root, 'bun.lock')
  if (existsSync(bunLockPath)) {
    const version = lockfileVersion(readFileSync(bunLockPath, 'utf8'))
    if (version === EXPECTED_LOCKFILE_VERSION) {
      console.log(`✓ bun.lock is lockfileVersion ${version}`)
    }
    else {
      console.error(
        `✗ bun.lock is lockfileVersion ${version ?? 'unknown'}, but fallback Bun 1.3.x reads v${EXPECTED_LOCKFILE_VERSION}.\n`
        + `\n`
        + `  Regenerate with \`pantry install\` (or \`bunx bun@1.3.14 install\`).`,
      )
      process.exit(1)
    }
  }
}
