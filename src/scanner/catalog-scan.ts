import type { PackageUpdate } from '../types'
import type { Logger } from '../utils/logger'
import type { CatalogEntry } from './workspace-catalog'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { isLocationRange } from '../utils/dependency-file-parser'
import { getUpdateType } from '../utils/helpers'
import { getDefaultLogger } from '../utils/logger'
import { applyCatalogUpdate, parseWorkspaceCatalogs } from './workspace-catalog'

/** Where pnpm workspace catalogs live. */
export const WORKSPACE_FILE = 'pnpm-workspace.yaml'

/** Alternative spelling pnpm also accepts. */
export const WORKSPACE_FILE_ALT = 'pnpm-workspace.yml'

/** What a catalog scan found. */
export interface CatalogScanResult {
  updates: PackageUpdate[]
  entries: CatalogEntry[]
  /** The workspace file that was read, absent when there is none */
  file?: string
}

/**
 * Scan a workspace's catalogs for updates.
 *
 * Catalogs are where the version lives in a workspace that uses them — every
 * `package.json` says `catalog:`, so updating those files would write the
 * protocol string over itself and change nothing at all. This is the only
 * place an update can land.
 *
 * @param dir - Repository root
 * @param resolveLatest - Looks a package's newest version up
 * @param options - Ignore list and logger
 * @returns Updates against the workspace file
 * @example
 * ```ts
 * const { updates } = await scanCatalogs(root, name => registry.getLatest(name))
 * ```
 */
export async function scanCatalogs(
  dir: string,
  resolveLatest: (name: string) => Promise<string | null>,
  options: { ignore?: string[], logger?: Logger } = {},
): Promise<CatalogScanResult> {
  const logger = options.logger ?? getDefaultLogger()
  const ignore = new Set(options.ignore ?? [])

  for (const candidate of [WORKSPACE_FILE, WORKSPACE_FILE_ALT]) {
    const path = join(dir, candidate)
    const entry = await lstat(path).catch(() => null)
    if (!entry?.isFile())
      continue

    const { entries, hasCatalogs } = parseWorkspaceCatalogs(await Bun.file(path).text())
    if (!hasCatalogs)
      return { updates: [], entries: [], file: candidate }

    logger.debug(`📦 ${candidate}: ${entries.length} catalog entr(ies)`)

    const resolved = await Promise.all(entries.map(async (entry) => {
      if (ignore.has(entry.name))
        return null

      const rawVersion = entry.version.trim()
      // Skip location ranges (`workspace:*`, `file:`, `npm:`, `jsr:`, etc.),
      // dynamic indicators (`latest`, `*`), compound ranges (`||`, spaces),
      // upper-bound caps (`<`, `<=`), and wildcard pins (`1.x`, `1.*`).
      if (
        !rawVersion
        || isLocationRange(rawVersion)
        || ['latest', '*', 'main', 'master', 'develop', 'dev', 'next', 'canary'].includes(rawVersion.toLowerCase())
        || /\s|\|\|/.test(rawVersion)
        || /^<=?/.test(rawVersion)
        || /[xX*]/.test(rawVersion)
      ) {
        return null
      }

      try {
        const latest = await resolveLatest(entry.name)
        if (!latest)
          return null

        // The declared version carries an operator; comparing the operator
        // against a bare version would report every entry as outdated.
        const declared = rawVersion.replace(/^[\^~>=<\s]+/, '').replace(/^v/i, '').trim()
        if (!declared || declared === latest)
          return null

        // Pad short declared versions (`18` -> `18.0.0`, `18.2` -> `18.2.0`)
        // before `Bun.semver.order` (which misorders partial versions).
        const shortMatch = /^(\d+)(?:\.(\d+))?$/.exec(declared)
        const comparableDeclared = shortMatch ? `${shortMatch[1]}.${shortMatch[2] ?? '0'}.0` : declared

        // Never propose a downgrade or update on non-semver strings.
        try {
          if (Bun.semver.order(latest, comparableDeclared) <= 0)
            return null
        }
        catch {
          return null
        }

        return {
          name: entry.name,
          currentVersion: entry.version,
          newVersion: preserveOperator(entry.version, latest),
          updateType: getUpdateType(declared, latest),
          dependencyType: 'catalog' as const,
          file: candidate,
          resolved: { catalog: entry.catalog },
        } as PackageUpdate
      }
      catch (error) {
        logger.debug(`Could not resolve catalog entry ${entry.name}: ${error}`)
        return null
      }
    }))

    return {
      updates: resolved.filter((update): update is PackageUpdate => update !== null),
      entries,
      file: candidate,
    }
  }

  return { updates: [], entries: [] }
}

/** Carry the declared operator onto a new version. */
function preserveOperator(declared: string, version: string): string {
  const operator = /^([\^~]|>=|<=|>|<|=)?/.exec(declared.trim())?.[1] ?? ''
  return `${operator}${version}`
}

/**
 * Write catalog updates into the workspace file.
 *
 * @param content - Current file content
 * @param updates - Catalog updates to apply
 * @returns The updated content
 */
export function applyCatalogUpdates(content: string, updates: PackageUpdate[]): string {
  let result = content

  for (const update of updates) {
    if (update.dependencyType !== 'catalog')
      continue

    result = applyCatalogUpdate(
      result,
      {
        name: update.name,
        version: update.currentVersion,
        catalog: update.resolved?.catalog ?? 'default',
      },
      update.newVersion,
    )
  }

  return result
}
