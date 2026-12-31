import type { PackageUpdate, PRManifestUpdate, PullRequest, UpdateGroup, UpdateScanResult } from '../types'
import { ecosystemOf } from '../rules/engine'
import { isBuddyBranch } from '../utils/branches'
import { getUpdateType } from '../utils/helpers'
import { parseManifest } from './pr-manifest'

type UpdateType = PackageUpdate['updateType']

const RANK: Record<UpdateType, number> = { patch: 0, minor: 1, major: 2 }

/**
 * Opens the body of a pull request buddy closed itself.
 *
 * It is what tells such a pull request, whose update may be needed again, from
 * one a person closed to turn the update down.
 */
export const CLOSED_BY_BUDDY = '<!-- buddy:closed -->'

/** Whether buddy, rather than a person, closed a pull request. */
export function wasClosedByBuddy(pr: Pick<PullRequest, 'body'>): boolean {
  // Only at the very start: release notes further down could contain anything.
  return pr.body.startsWith(CLOSED_BY_BUDDY)
}

/** How the comments began that older versions left when they closed a pull request. */
const OLD_CLOSE_COMMENT = '🤖 **Auto-closing '

/**
 * Whether one of buddy's comments says that buddy closed the pull request.
 *
 * Versions before the marker left only this behind.
 *
 * @param comments - Buddy's own comments on the pull request
 */
export function saysClosedByBuddy(comments: readonly string[]): boolean {
  return comments.some(comment => comment.startsWith(OLD_CLOSE_COMMENT))
}

/**
 * Labels for a pull request that is being refreshed.
 *
 * @param current - Labels it carries now
 * @param wanted - Labels buddy gives it this time
 * @param managed - Every label buddy could have given it before
 * @returns `wanted`, plus whatever somebody else added
 */
export function refreshedLabels(current: string[], wanted: string[], managed: Iterable<string>): string[] {
  const known = new Set(managed)
  return [...new Set([...wanted, ...current.filter(label => !known.has(label))])]
}

/** Package updates a pull request carries, as its body records them. */
export type CarriedUpdate = Pick<PRManifestUpdate, 'name' | 'current' | 'target'> & Partial<PRManifestUpdate>

/**
 * Read the updates out of a pull request body.
 *
 * @param body - Pull request body
 * @param readTable - Reader for bodies written before there was a manifest
 */
export function carriedUpdates(
  body: string,
  readTable: (body: string) => Array<{ name: string, currentVersion: string, newVersion: string }>,
): CarriedUpdate[] {
  return parseManifest(body)?.updates
    ?? readTable(body).map(({ name, currentVersion, newVersion }) => ({ name, current: currentVersion, target: newVersion }))
}

function typeOf(update: CarriedUpdate): UpdateType {
  return (update.type as UpdateType | undefined) ?? getUpdateType(update.current, update.target)
}

function isSamePackage(carried: CarriedUpdate, update: PackageUpdate): boolean {
  if (carried.name !== update.name)
    return false
  // A name alone is ambiguous: `node` is an engine, an image and a package.
  return !carried.file || !carried.dependencyType || ecosystemOf(update) === ecosystemOf({
    ...update,
    dependencyType: carried.dependencyType as PackageUpdate['dependencyType'],
    file: carried.file,
  })
}

const bare = (version: string): string => version.replace(/^[\^~>=<\sv]+/, '')

/**
 * Whether somebody turned an update down by closing its pull request.
 *
 * Closing one declines the versions it carried. A later version is a new
 * question, except within a major version, which is declined as a whole.
 *
 * @param update - Update about to be proposed
 * @param declined - Updates of the pull requests people closed
 */
export function isDeclined(update: PackageUpdate, declined: CarriedUpdate[]): boolean {
  const major = (version: string): string => bare(version).split('.')[0]!

  return declined.some(carried => isSamePackage(carried, update) && (
    bare(carried.target) === bare(update.newVersion)
    || (update.updateType === 'major' && typeOf(carried) === 'major' && major(carried.target) === major(update.newVersion))
  ))
}

/**
 * Pull requests that people closed without merging, minus any reopened since.
 *
 * @param closed - Closed pull requests
 * @returns The ones that decline their updates
 */
export function declinedPullRequests(closed: PullRequest[]): PullRequest[] {
  return closed.filter(pr => pr.state === 'closed'
    && !pr.mergedAt
    && !pr.isFromFork
    && isBuddyBranch(pr.head)
    && !wasClosedByBuddy(pr))
}

/**
 * Complete a group with what its open pull request already carries.
 *
 * A run can look at part of the updates only (`--strategy patch`,
 * `--packages react`). Rebuilding the pull request from that part would take
 * out everything the other runs had put in.
 *
 * @param group - Group as this run sees it
 * @param carried - Updates in the open pull request
 * @param atStrategy - The scan's groups under another strategy
 * @returns The group, with the missing updates at their current versions
 */
export async function completeGroup(
  group: UpdateGroup,
  carried: CarriedUpdate[],
  atStrategy: NonNullable<UpdateScanResult['atStrategy']>,
): Promise<UpdateGroup> {
  let updates = group.updates

  for (const entry of carried) {
    const type = typeOf(entry)
    const present = updates.filter(update => isSamePackage(entry, update))
    // This run has the package covered unless it only looked for smaller steps.
    if (present.some(update => RANK[update.updateType] >= RANK[type]))
      continue

    const groups = await atStrategy(type === 'major' ? 'all' : type)
    const current = (groups.find(candidate => candidate.name === group.name)?.updates ?? [])
      .filter(update => isSamePackage(entry, update))
    // None left means it has landed, or the configuration rules it out now.
    if (current.length > 0)
      updates = [...updates.filter(update => !present.includes(update)), ...current]
  }

  return updates === group.updates ? group : withUpdates(group, updates)
}

/**
 * Take updates that wait for their window out of a group.
 *
 * What the open pull request already carries stays, at the version it has
 * there: taking it out would rewrite the pull request twice per window.
 *
 * @param group - Group to propose
 * @param carried - Updates in the open pull request, if there is one
 * @param isHeld - Whether an update has to wait
 */
export function withoutHeld(
  group: UpdateGroup,
  carried: CarriedUpdate[],
  isHeld: (update: PackageUpdate) => boolean,
): UpdateGroup {
  if (!group.updates.some(isHeld))
    return group

  return withUpdates(group, group.updates.flatMap((update) => {
    if (!isHeld(update))
      return [update]
    const existing = carried.find(entry => isSamePackage(entry, update) && (!entry.file || entry.file === update.file))
    if (!existing)
      return []
    // A digest or commit belongs to the newer version, so there it has to move.
    const { catalog: _catalog, ...tied } = update.resolved ?? {}
    return Object.keys(tied).length > 0 ? [update] : [{ ...update, newVersion: existing.target, updateType: typeOf(existing) }]
  }))
}

/** A group with other updates in it, sized to match. */
export function withUpdates(group: UpdateGroup, updates: PackageUpdate[]): UpdateGroup {
  const updateType = updates.reduce<UpdateType>((highest, update) => RANK[update.updateType] > RANK[highest] ? update.updateType : highest, 'patch')
  return { ...group, updates, updateType }
}

/**
 * Whether a pull request is the one for a group.
 *
 * The group its manifest names settles it. Titles and branch names are only
 * compared for bodies without one, since `TypeScript` and `TypeScript Types`
 * look alike in both.
 *
 * @param pr - Open or closed pull request
 * @param group - Group being proposed
 * @param expected - What a pull request for the group would look like
 * @param expected.branch - Its branch
 * @param expected.title - Its title
 * @param isSimilarTitle - Title comparison for older pull requests
 */
export function belongsToGroup(
  pr: PullRequest,
  group: UpdateGroup,
  expected: { branch: string, title: string },
  isSimilarTitle: (existing: string, title: string) => boolean,
): boolean {
  if (pr.isFromFork || !(isBuddyBranch(pr.head) || pr.author === 'github-actions[bot]' || pr.author.includes('buddy')))
    return false
  if (/(?:^|\/)(?:renovate|dependabot)\//.test(pr.head) || /renovate|dependabot/i.test(pr.author))
    return false

  const owner = parseManifest(pr.body)?.group
  if (owner)
    return owner === group.name

  // Branches once ended in the time they were made.
  const legacyBranch = `buddy/update-${group.name.toLowerCase().replace(/\s+/g, '-')}-`
  return pr.head === expected.branch
    || pr.title === expected.title
    || (pr.head.startsWith(legacyBranch) && /^\d{10,}$/.test(pr.head.slice(legacyBranch.length)))
    || isSimilarTitle(pr.title, expected.title)
}
