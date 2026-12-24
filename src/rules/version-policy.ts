import type { PackageUpdate } from '../types'

/** A version an update could move to. */
export interface VersionCandidate {
  version: string
  updateType: PackageUpdate['updateType']
  /** When it was published, where the registry says */
  publishedAt?: Date
  /** Values that belong to this version alone, looked up once it is chosen */
  resolve?: () => Promise<PackageUpdate['resolved'] | null>
}

/**
 * An update that has not been through the version policy yet.
 *
 * A scan reports the newest version of a package. Whether that one may be
 * proposed depends on the strategy, the rules and the release age, and when it
 * may not, an older version often still can be.
 */
export interface UpdateCandidate extends PackageUpdate {
  /** When {@link PackageUpdate.newVersion} was published */
  publishedAt?: Date
  /** Older versions that are still upgrades, newest first. Only asked for when the newest is refused */
  alternatives?: () => VersionCandidate[] | Promise<VersionCandidate[]>
}

/** Decides whether an update may be proposed at the version it carries. */
export type VersionCheck = (update: PackageUpdate, publishedAt?: Date) => boolean | Promise<boolean>

/**
 * Settle an update on the newest version the policy allows.
 *
 * Refusing the newest version used to drop the package, so a repository on
 * `strategy: 'minor'` stopped receiving minor updates for anything that had
 * published a new major.
 *
 * @param candidate - Update carrying the newest version, and its alternatives
 * @param isAllowed - Policy to satisfy
 * @returns The update at an allowed version, or `null` when there is none
 */
export async function settleVersion(
  candidate: UpdateCandidate,
  isAllowed: VersionCheck,
): Promise<PackageUpdate | null> {
  const { publishedAt, alternatives, ...update } = candidate
  if (await isAllowed(update, publishedAt))
    return update

  for (const alternative of await alternatives?.() ?? []) {
    const older: PackageUpdate = {
      ...update,
      newVersion: alternative.version,
      updateType: alternative.updateType,
    }
    if (!(await isAllowed(older, alternative.publishedAt)))
      continue
    if (!alternative.resolve)
      return older

    const resolved = await alternative.resolve()
    if (resolved)
      return { ...older, resolved: { ...update.resolved, ...resolved } }
  }

  return null
}
