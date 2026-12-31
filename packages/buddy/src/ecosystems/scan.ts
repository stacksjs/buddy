import type { PackageUpdate } from '../types'
import type { Logger } from '../utils/logger'
import type { UpdateCandidate, VersionCandidate } from '../rules/version-policy'
import type { EcosystemAdapter, EcosystemDependency, PublishedVersion } from './types'
import { dirname, join } from 'node:path'
import { AsyncMemo, mapWithConcurrency } from '../utils/concurrency'
import { formatError } from '../utils/errors'
import { getDefaultLogger } from '../utils/logger'
import { createPathMatcher } from '../utils/globs'
import { floorOf } from './constraints'
import { adapterFor, BUILTIN_ADAPTERS } from './index'

/** What an adapter-driven scan found. */
export interface AdapterScanResult {
  updates: UpdateCandidate[]
  /** Every dependency seen, per ecosystem, for reporting */
  dependenciesByEcosystem: Record<string, number>
  /** Adapters that found manifests, with how many */
  manifests: Array<{ ecosystem: string, files: string[] }>
  /** Dependencies whose registry gave no answer */
  unchecked: string[]
}

/** Options for an adapter-driven scan. */
export interface AdapterScanOptions {
  /** Repository root */
  dir: string
  adapters?: EcosystemAdapter[]
  includePrerelease?: boolean
  /** Package names to skip */
  ignore?: string[]
  /** Globs of manifests to skip */
  ignorePaths?: string[]
  logger?: Logger
}

/** A manifest an adapter found, with what it declares. */
export interface EcosystemManifest {
  /** Repository-relative path */
  file: string
  content: string
  dependencies: EcosystemDependency[]
}

/**
 * Read one ecosystem's manifests.
 *
 * @param adapter - The ecosystem
 * @param dir - Repository root
 * @param options - Which manifests to leave out, and where to report the unreadable
 * @returns Every manifest. One that cannot be parsed is logged, and has no dependencies
 */
export async function readManifests(
  adapter: EcosystemAdapter,
  dir: string,
  options: { isIgnored?: (file: string) => boolean, logger?: Pick<Logger, 'warn'> } = {},
): Promise<EcosystemManifest[]> {
  const { isIgnored = () => false, logger = getDefaultLogger() } = options

  let files: string[]
  try {
    files = (await adapter.detect(dir)).filter(file => !isIgnored(file))
  }
  catch (error) {
    logger.warn(`⚠️ ${adapter.name}: could not look for manifests: ${error}`)
    return []
  }

  const manifests: EcosystemManifest[] = []
  for (const file of files) {
    const manifest: EcosystemManifest = { file, content: '', dependencies: [] }
    try {
      manifest.content = await Bun.file(join(dir, file)).text()
      manifest.dependencies = await adapter.parse(file, manifest.content)
    }
    catch (error) {
      logger.warn(`⚠️ ${adapter.name}: could not parse ${file}: ${error}`)
    }
    manifests.push(manifest)
  }
  return manifests
}

/**
 * Scan every registered ecosystem for updates.
 *
 * Adapters run concurrently and independently: a registry outage in one
 * ecosystem must not lose the updates another already found, which is why each
 * failure is logged and skipped rather than raised.
 *
 * @param options - Root directory and adapter configuration
 * @returns Updates, plus the dependency inventory the report needs
 * @example
 * ```ts
 * const { updates } = await scanEcosystems({ dir: process.cwd() })
 * ```
 */
export async function scanEcosystems(options: AdapterScanOptions): Promise<AdapterScanResult> {
  const logger = options.logger ?? getDefaultLogger()
  const adapters = options.adapters ?? BUILTIN_ADAPTERS
  const ignore = new Set(options.ignore ?? [])

  // A matcher without patterns accepts everything, which here would be to ignore it.
  const ignoredPaths = options.ignorePaths?.length ? createPathMatcher(options.ignorePaths) : null

  const updates: UpdateCandidate[] = []
  const dependenciesByEcosystem: Record<string, number> = {}
  const manifests: AdapterScanResult['manifests'] = []
  const unchecked: string[] = []

  await Promise.all(adapters.map(async (adapter) => {
    const found = await readManifests(adapter, options.dir, { isIgnored: file => ignoredPaths?.matches(file) ?? false, logger })
    if (found.length === 0)
      return

    manifests.push({ ecosystem: adapter.name, files: found.map(({ file }) => file) })
    logger.debug(`📦 ${adapter.name}: ${found.length} manifest(s)`)

    // The same dependency in every service of a repository is one question.
    const lookups = new AsyncMemo<Awaited<ReturnType<EcosystemAdapter['latest']>>>()
    for (const { file, dependencies } of found) {
      dependenciesByEcosystem[adapter.name] = (dependenciesByEcosystem[adapter.name] ?? 0) + dependencies.length

      const resolved = await mapWithConcurrency(dependencies, async (dependency): Promise<UpdateCandidate | null> => {
        if (ignore.has(dependency.name))
          return null

        // A constraint that only rules versions out has no floor to raise.
        const declared = floorOf(dependency.currentVersion)
        if (!declared)
          return null

        try {
          const { registry } = dependency
          if (registry && !URL.canParse(registry))
            throw new Error('it comes from a registry Buddy cannot ask')

          const { name, currentVersion, metadata } = dependency
          const info = await lookups.get(JSON.stringify([name, currentVersion, registry, metadata]), () => adapter.latest(dependency, {
            ...(options.includePrerelease !== undefined ? { includePrerelease: options.includePrerelease } : {}),
            ...(registry ? { registryUrl: registry } : {}),
            logger,
          }))

          if (!info && registry)
            throw new Error(`${new URL(registry).host} did not list it`)
          if (!info)
            return null

          const candidates = upgradesFor(adapter, dependency, declared, [
            { version: info.latest, ...(info.publishedAt ? { publishedAt: info.publishedAt } : {}) },
            ...(typeof info.versions === 'function' ? [] : info.versions ?? []),
          ], info.latest)
          const newest = candidates[0]
          if (!newest)
            return null

          const { versions } = info
          return {
            name: dependency.name,
            currentVersion: dependency.currentVersion,
            newVersion: newest.version,
            updateType: newest.updateType,
            dependencyType: adapter.name as PackageUpdate['dependencyType'],
            file,
            ...(newest.publishedAt ? { publishedAt: newest.publishedAt } : {}),
            ...(newest.hashes ? { resolved: { hashes: newest.hashes } } : {}),
            alternatives: async () => typeof versions === 'function'
              ? upgradesFor(adapter, dependency, declared, await versions(), newest.version).filter(({ version }) => version !== newest.version)
              : candidates.slice(1),
            ...(info.releaseNotesUrl ? { releaseNotesUrl: info.releaseNotesUrl } : {}),
            ...(info.homepage ? { homepage: info.homepage } : {}),
          } satisfies UpdateCandidate
        }
        catch (error) {
          logger.warn(`⚠️ ${adapter.name}: could not check ${dependency.name}: ${formatError(error)}`)
          unchecked.push(dependency.name)
          return null
        }
      }, 8)

      updates.push(...resolved.filter(update => update !== null))
    }
  }))

  return { updates, dependenciesByEcosystem, manifests, unchecked }
}

/**
 * The releases a dependency could move to, newest first.
 *
 * Compared with the ecosystem's own ordering rather than a shared one: PEP 440
 * and semver disagree about which of two versions is newer.
 */
function upgradesFor(
  adapter: EcosystemAdapter,
  dependency: EcosystemDependency,
  declared: string,
  versions: PublishedVersion[],
  latest: string,
): Array<VersionCandidate & { hashes?: string[] }> {
  const isHashed = dependency.metadata?.hashed === 'true'
  // Later entries carry more detail about a version the registry named twice.
  const unique = new Map(versions.map(entry => [entry.version, entry]))

  return [...unique.values()]
    .filter(({ version, hashes }) => adapter.compareVersions(version, declared) > 0
      && adapter.compareVersions(version, latest) <= 0
      && adapter.rewriteConstraint(dependency.currentVersion, version) !== null
      && (!isHashed || Boolean(hashes?.length)))
    .sort((a, b) => adapter.compareVersions(b.version, a.version))
    .map(({ version, publishedAt, hashes }) => ({
      version,
      updateType: adapter.updateType(declared, version),
      ...(publishedAt ? { publishedAt } : {}),
      ...(isHashed && hashes ? { hashes, resolve: async () => ({ hashes }) } : {}),
    }))
}

/**
 * Strip constraint operators to get a comparable version.
 *
 * A constraint is not a version and cannot be compared against one. Taking the
 * first version in the constraint is the conventional reading of "what this
 * repository is on" — the floor of the allowed range.
 */
export function stripOperators(constraint: string): string {
  const match = /(\d[\w.!+-]*)/.exec(constraint)
  return match ? match[1] : constraint.trim()
}

/** Every directory from a manifest's own up to the repository root. */
function directoriesAbove(file: string): string[] {
  const directories: string[] = []
  for (let directory = dirname(file); directory !== '.'; directory = dirname(directory))
    directories.push(directory)
  return [...directories, '.']
}

/**
 * Run every adapter's lockfile regeneration.
 *
 * Looks beside each changed manifest and in every directory above it: a
 * service keeps its own lockfile, and a workspace keeps one at its root.
 *
 * @param dir - Repository root
 * @param ecosystems - Ecosystem names whose manifests changed
 * @param adapters - Adapters to consider
 * @param manifests - Repository-relative paths of the changed manifests
 * @returns Regenerated lockfiles and notes about any that could not be
 */
export async function regenerateLockfiles(
  dir: string,
  ecosystems: string[],
  adapters: EcosystemAdapter[] = BUILTIN_ADAPTERS,
  manifests: string[] = [],
): Promise<{ regenerated: string[], notes: string[] }> {
  const regenerated: string[] = []
  const notes: string[] = []

  for (const adapter of adapters) {
    if (!ecosystems.includes(adapter.name) || !adapter.postWrite)
      continue

    const own = manifests.filter(file => adapterFor(file, [adapter]))
    const directories = new Set(own.length > 0 ? own.flatMap(directoriesAbove) : ['.'])

    for (const directory of directories) {
      const result = await adapter.postWrite(join(dir, directory)).catch(() => ({ regenerated: [], note: undefined }))
      regenerated.push(...result.regenerated.map(file => join(directory, file)))
      if (result.note)
        notes.push(directory === '.' ? result.note : `${directory}: ${result.note}`)
    }
  }

  return { regenerated, notes }
}
