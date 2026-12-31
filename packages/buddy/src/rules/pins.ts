import type { UpdateCandidate } from './version-policy'
import type { CatalogEntry } from '../scanner/workspace-catalog'
import type { Dependency, PackageFile } from '../types'
import type { Logger } from '../utils/logger'
import { adapterNamed } from '../ecosystems'
import { lockfileEcosystem } from '../services/lockfile-graph'
import { isLocationRange } from '../utils/dependency-file-parser'
import { getUpdateType } from '../utils/helpers'

/** A place a project says which version it wants. */
interface Declaration {
  name: string
  currentVersion: string
  type: Dependency['type']
  file: string
  catalog?: string
  metadata?: Dependency['metadata']
}

/** How each manifest says "this version and no other". */
const EXACT: Partial<Record<Dependency['type'], (version: string) => string>> = {
  python: version => `==${version}`,
  rust: version => `=${version}`,
}

/** What applying the pins needs to know. */
export interface PinOptions {
  /** Versions by package name, from `packages.pin` */
  pins: Record<string, string>
  /** Packages to leave alone, which wins over a pin */
  ignore?: string[]
  packageFiles?: PackageFile[]
  catalogs?: Array<CatalogEntry & { file: string }>
  /** Finds the commit of an action's tag, for actions pinned by commit */
  commitOf?: (action: string, tag: string) => Promise<string | null>
  logger: Logger
}

/**
 * Hold pinned packages at the version `packages.pin` names.
 *
 * Every declaration is compared with its pin, whether or not something newer
 * is out: one that says anything else, a range around the version included,
 * gets an update to exactly the pinned version.
 *
 * @param updates - Candidates from all sources
 * @param options - The pins, and what the project declares
 * @returns The candidates, with those of pinned packages replaced
 */
export async function applyPins(updates: UpdateCandidate[], options: PinOptions): Promise<UpdateCandidate[]> {
  const { pins, logger } = options
  if (Object.keys(pins).length === 0)
    return updates

  const ignored = new Set(options.ignore ?? [])
  const isPinned = (name: string): boolean => Object.hasOwn(pins, name) && !ignored.has(name)

  const declared = new Map<string, Declaration>()
  for (const declaration of [...declarationsIn(options), ...updates.map(declarationOf)]) {
    // A peer range is about other projects.
    if (isPinned(declaration.name) && declaration.type !== 'peerDependencies')
      declared.set([declaration.file, declaration.name, declaration.currentVersion, declaration.catalog].join('\n'), declaration)
  }

  const held = await Promise.all([...declared.values()].map(async (declaration): Promise<UpdateCandidate | null> => {
    const { name, currentVersion, type, file, catalog, metadata } = declaration
    const pin = pins[name]!.trim()
    const constraint = /^\d/.test(pin) ? EXACT[type]?.(pin) ?? pin : pin
    const current = metadata?.pinnedVersion ?? currentVersion
    if (bare(current) === bare(constraint))
      return null

    // A tarball or its hashes belong to one version, and only the scan of a
    // newer one finds them. A name on its own has no version to replace.
    if (type === 'zig-dependencies' || metadata?.hashed === 'true' || (currentVersion === '*' && adapterNamed(type))) {
      logger.warn(`📌 ${name} in ${file} is at ${currentVersion} and pinned to ${pin}; move it by hand`)
      return null
    }

    const sha = metadata?.pinnedSha ? await options.commitOf?.(name, pin) : undefined
    if (metadata?.pinnedSha && !sha) {
      logger.warn(`📌 ${name} is pinned to ${pin}, but the commit of that tag could not be found`)
      return null
    }

    logger.info(`📌 ${name} is pinned to ${pin}, and ${file} says ${current}`)
    return {
      name,
      currentVersion,
      newVersion: pin,
      // Going back across a major is as large a change as going forward.
      updateType: ([getUpdateType(current, pin), getUpdateType(pin, current)] as const).find(type => type !== 'patch') ?? 'patch',
      dependencyType: type,
      file,
      resolved: { constraint, ...(catalog ? { catalog } : {}), ...(sha ? { sha } : {}) },
    }
  }))

  return [...updates.filter(({ name }) => !isPinned(name)), ...held.filter(update => update !== null)]
}

/** A version without the marks that do not change what it allows. */
function bare(version: string): string {
  return version.trim().replace(/^(?:={1,3}|@)?\s*v?(?=\d)/i, '')
}

function declarationOf({ name, currentVersion, dependencyType, file, resolved }: UpdateCandidate): Declaration {
  return {
    name,
    currentVersion,
    type: dependencyType,
    file,
    ...(resolved?.catalog ? { catalog: resolved.catalog } : {}),
    ...(resolved?.sha ? { metadata: { pinnedSha: currentVersion } } : {}),
    ...(resolved?.hashes ? { metadata: { hashed: 'true' } } : {}),
  }
}

function declarationsIn({ packageFiles = [], catalogs = [] }: PinOptions): Declaration[] {
  const manifests = packageFiles.filter(({ path }) => !lockfileEcosystem(path) && !/\.lockb?$/.test(path))
  return [
    ...manifests.flatMap(({ path, dependencies }) => dependencies
      // Raising an engine is a choice of its own, and `workspace:*` names a place.
      .filter(({ type, currentVersion }) => type !== 'engines' && !isLocationRange(currentVersion))
      .map(dependency => ({ ...dependency, file: path }))),
    ...catalogs.map(({ name, version, catalog, file }): Declaration => ({ name, currentVersion: version, catalog, type: 'catalog', file })),
  ]
}
