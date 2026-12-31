import type { UpdateCandidate } from '../rules/version-policy'
import type { PackageUpdate } from '../types'
import type { Logger } from '../utils/logger'
import type { CatalogEntry } from './workspace-catalog'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { isLocationRange } from '../utils/dependency-file-parser'
import { getDefaultLogger } from '../utils/logger'
import { npmUpgrades, rewriteNpmRange } from '../utils/npm-range'
import { applyBunCatalogUpdate, applyCatalogUpdate, parseBunCatalogs, parseWorkspaceCatalogs } from './workspace-catalog'

/** Where pnpm workspace catalogs live. */
export const WORKSPACE_FILE = 'pnpm-workspace.yaml'

/** Alternative spelling pnpm also accepts. */
export const WORKSPACE_FILE_ALT = 'pnpm-workspace.yml'

/** Where Bun workspace catalogs live. */
export const BUN_CATALOG_FILE = 'package.json'

/** What a catalog scan found. */
export interface CatalogScanResult {
  updates: UpdateCandidate[]
  entries: Array<CatalogEntry & { file: string }>
  /** The first file found to declare catalogs, absent when there is none */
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
  options: {
    ignore?: string[]
    logger?: Logger
    /** Every version that may be proposed, for when a policy rules out the newest */
    versionsOf?: (name: string) => Promise<string[]>
  } = {},
): Promise<CatalogScanResult> {
  const logger = options.logger ?? getDefaultLogger()
  const ignore = new Set(options.ignore ?? [])
  const result: CatalogScanResult = { updates: [], entries: [] }

  // pnpm reads whichever spelling it finds first; Bun keeps its own catalogs
  // in the root package.json.
  for (const candidate of [await workspaceFile(dir), BUN_CATALOG_FILE]) {
    if (!candidate || !(await isRegularFile(join(dir, candidate))))
      continue

    const content = await Bun.file(join(dir, candidate)).text()
    const { entries, hasCatalogs } = candidate === BUN_CATALOG_FILE
      ? parseBunCatalogs(content)
      : parseWorkspaceCatalogs(content)
    if (candidate !== BUN_CATALOG_FILE || hasCatalogs)
      result.file ??= candidate

    logger.debug(`📦 ${candidate}: ${entries.length} catalog entr(ies)`)

    const updates = await Promise.all(entries.map(async (entry): Promise<UpdateCandidate | null> => {
      if (ignore.has(entry.name) || isLocationRange(entry.version))
        return null

      try {
        const latest = await resolveLatest(entry.name)
        // The first version written is where the workspace is; short ones are
        // padded because `Bun.semver.order` misorders partial versions.
        const floor = /\d+(?:\.\d+){0,2}(?:-[\w.-]+)?/.exec(entry.version)?.[0]
        if (!latest || !floor)
          return null
        const declared = floor.includes('-') ? floor : [...floor.split('.'), '0', '0'].slice(0, 3).join('.')

        const [newest] = npmUpgrades(entry.version, declared, [latest])
        if (!newest)
          return null

        return {
          name: entry.name,
          currentVersion: entry.version,
          newVersion: newest.version,
          updateType: newest.updateType,
          dependencyType: 'catalog',
          file: candidate,
          resolved: { catalog: entry.catalog },
          alternatives: async () => npmUpgrades(entry.version, declared, await options.versionsOf?.(entry.name) ?? [])
            .filter(({ version }) => version !== latest),
        }
      }
      catch (error) {
        logger.debug(`Could not resolve catalog entry ${entry.name}: ${error}`)
        return null
      }
    }))

    result.entries.push(...entries.map(entry => ({ ...entry, file: candidate })))
    result.updates.push(...updates.filter(update => update !== null))
  }

  return result
}

async function isRegularFile(path: string): Promise<boolean> {
  return (await lstat(path).catch(() => null))?.isFile() ?? false
}

/** The pnpm workspace file present in a directory. */
async function workspaceFile(dir: string): Promise<string | null> {
  for (const candidate of [WORKSPACE_FILE, WORKSPACE_FILE_ALT]) {
    if (await isRegularFile(join(dir, candidate)))
      return candidate
  }
  return null
}

/**
 * Write catalog updates into the file that declares the catalogs.
 *
 * @param content - Current file content
 * @param updates - Catalog updates to apply
 * @param file - File being written (default: the pnpm workspace file)
 * @returns The updated content
 */
export function applyCatalogUpdates(
  content: string,
  updates: PackageUpdate[],
  file: string = WORKSPACE_FILE,
): string {
  const write = file.endsWith(BUN_CATALOG_FILE) ? applyBunCatalogUpdate : applyCatalogUpdate
  let result = content

  for (const update of updates) {
    if (update.dependencyType !== 'catalog')
      continue

    const range = update.resolved?.constraint ?? rewriteNpmRange(update.currentVersion, update.newVersion)
    if (!range)
      continue

    result = write(
      result,
      {
        name: update.name,
        version: update.currentVersion,
        catalog: update.resolved?.catalog ?? 'default',
      },
      range,
    )
  }

  return result
}
