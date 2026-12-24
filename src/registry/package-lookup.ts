import type { PackageMetadata } from '../types'
import type { RegistryClient } from './registry-client'
import { compareNumeric } from '../ecosystems/shared'
import { getUpdateType } from '../utils/helpers'

/** A package as people write one on the command line. */
export interface PackageSpec {
  name: string
  /** Version, range or dist-tag after the `@` */
  wanted?: string
  /** `vendor/package`, which npm has no way to name */
  isComposer: boolean
}

/** What a registry says about a package, at one of its versions. */
export interface PackageLookup {
  spec: PackageSpec
  metadata: PackageMetadata
  /** Version the spec stands for; the latest without one */
  version: string
  /** Published versions, oldest first by precedence rather than by date */
  versions: string[]
}

/** How two versions of a package relate. */
export interface VersionComparison {
  direction: 'newer' | 'older' | 'same'
  /** Size of the step, whichever way it goes */
  updateType: 'major' | 'minor' | 'patch'
  /** Stable releases strictly between the two */
  between: number
}

/**
 * Split `name@version`, `@scope/name@tag` and `vendor/package`.
 *
 * @param spec - Text given to a command
 */
export function parsePackageSpec(spec: string): PackageSpec {
  const text = spec.trim()
  // Composer separates with a colon, and people coming from it do too.
  const at = Math.max(text.lastIndexOf('@'), /^[^@/]+\/[^/]+$/.test(text) ? text.lastIndexOf(':') : -1)
  const name = at > 0 ? text.slice(0, at) : text
  const wanted = at > 0 ? text.slice(at + 1) : ''
  return { name, ...(wanted ? { wanted } : {}), isComposer: /^[^@/]+\/[^/]+$/.test(name) }
}

const withoutV = (version: string): string => version.replace(/^v(?=\d)/i, '')

/** Whether a version is one its author does not call finished. */
export function isPrereleaseVersion(version: string): boolean {
  return /^v?\d+(?:\.\d+)*[-.]?(?:dev|alpha|beta|rc|a|b|canary|next)|^dev-|-dev$|^v?\d+(?:\.\d+)*-/i.test(version)
}

/**
 * Find the version a tag, range or exact version stands for.
 *
 * @param metadata - The package
 * @param wanted - What was asked for
 * @returns The version, or null when nothing published matches
 */
export function resolveVersion(metadata: PackageMetadata, wanted: string): string | null {
  const tagged = metadata.distTags?.[wanted]
  if (tagged)
    return tagged
  const exact = metadata.versions.find(version => withoutV(version) === withoutV(wanted))
  if (exact)
    return exact
  if (!/^[v\d^~<>=*]/i.test(wanted))
    return null
  return metadata.versions
    .filter(version => !isPrereleaseVersion(version) && Bun.semver.satisfies(withoutV(version), withoutV(wanted)))
    .sort(compareNumeric)
    .at(-1) ?? null
}

/**
 * Look a package up by the text somebody typed.
 *
 * @param client - Registry access
 * @param text - Package, with or without a version
 * @returns What was found, or null when the package or that version does not exist
 */
export async function lookUpPackage(client: RegistryClient, text: string): Promise<PackageLookup | null> {
  const spec = parsePackageSpec(text)
  const describe = (version?: string): Promise<PackageMetadata | undefined> => spec.isComposer
    ? client.getComposerPackageMetadata(spec.name, version)
    : client.getPackageMetadata(spec.name, version)

  const latest = await describe()
  if (!latest)
    return null

  const version = spec.wanted === undefined ? latest.latestVersion : resolveVersion(latest, spec.wanted)
  if (version === null)
    return null
  // Dependencies and the licence differ between versions.
  const metadata = version === latest.latestVersion ? latest : await describe(version) ?? latest
  return { spec, metadata, version, versions: [...latest.versions].sort(compareNumeric) }
}

/**
 * Compare two versions by precedence.
 *
 * @param from - Version to start from
 * @param to - Version to go to
 * @param versions - Every published version, in any order
 */
export function compareVersions(from: string, to: string, versions: string[]): VersionComparison {
  const order = compareNumeric(to, from)
  const [low, high] = order < 0 ? [to, from] : [from, to]
  return {
    direction: order > 0 ? 'newer' : order < 0 ? 'older' : 'same',
    updateType: getUpdateType(low, high),
    between: versions.filter(version => !isPrereleaseVersion(version) && compareNumeric(version, low) > 0 && compareNumeric(version, high) < 0).length,
  }
}
