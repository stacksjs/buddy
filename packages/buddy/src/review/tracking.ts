import type { GitProvider } from '../git/provider'
import type { Logger } from '../utils/logger'
import type { DiffFile } from './diff'
import type { ReviewFinding } from './findings'
import type { ReviewState, TrackedFinding } from './marker'
import { redact } from '../ai/redact'
import { supports } from '../git/provider'
import { headLineText } from './diff'
import { fingerprint } from './findings'
import { latestReviewState, parseFindingMarker } from './marker'
import { isBuddyLogin } from './resolve'

/** How much of a message is remembered: enough to recognise it by. */
const MAX_REMEMBERED_MESSAGE = 160

/** Shortest line that identifies itself. `}` appears everywhere. */
const MIN_ANCHOR_LENGTH = 4

/** Files of a diff by path, for reading the lines findings point at. */
export type DiffFiles = ReadonlyMap<string, DiffFile>

/** A short stable hash. Not cryptographic: a collision only hides a repeat. */
function shortHash(value: string): string {
  return Bun.hash(value).toString(36)
}

/** The id a finding is tracked under, stable when only its line moves. */
export function findingId(finding: ReviewFinding): string {
  return shortHash(fingerprint(finding))
}

/**
 * Hash a file's patch, ignoring where in the file its hunks sit.
 *
 * Rebasing onto a base that added lines above renumbers every hunk without
 * changing what there is to review.
 */
export function patchHash(file: DiffFile): string {
  return shortHash(`${file.status}\n${file.patch.replace(/^@@ [^@]* @@/gm, '@@')}${file.unavailable ?? ''}${file.note ?? ''}`)
}

/**
 * Turn a finding into the form it is remembered in.
 *
 * @param finding - Finding being reported
 * @param files - The diff it was found in
 */
export function trackFinding(finding: ReviewFinding, files: DiffFiles): TrackedFinding {
  return {
    id: findingId(finding),
    path: finding.path,
    severity: finding.severity,
    category: finding.category,
    message: redact(finding.message).replace(/\s+/g, ' ').trim().slice(0, MAX_REMEMBERED_MESSAGE),
    anchor: anchorOf(finding, files),
    ...(finding.tool ? { tool: finding.tool } : {}),
    status: 'open',
  }
}

function anchorOf(finding: ReviewFinding, files: DiffFiles): string {
  const file = files.get(finding.path)
  const line = file ? headLineText(file, finding.line)?.trim() ?? '' : ''
  return line.length >= MIN_ANCHOR_LENGTH ? shortHash(line) : ''
}

/**
 * Whether two reports are of the same problem.
 *
 * A model rarely words a finding the same way twice, so the same kind of
 * finding on the same line of code counts as the same one. Tools repeat
 * themselves exactly, so two different messages are two findings.
 */
export function isSameFinding(a: TrackedFinding, b: TrackedFinding): boolean {
  if (a.id === b.id)
    return true
  return !a.tool
    && !b.tool
    && a.path === b.path
    && a.category.toLowerCase() === b.category.toLowerCase()
    && a.anchor !== ''
    && a.anchor === b.anchor
}

/**
 * Split findings into those worth posting and those already posted.
 *
 * A line can have several problems, so an earlier finding accounts for one of
 * this review's and no more. Within a review only exact repeats are dropped.
 *
 * @param findings - Findings of this review
 * @param known - Findings of earlier reviews
 * @param files - The diff under review
 * @returns Findings to post. One that was resolved and is back is posted again
 */
export function unreportedFindings(
  findings: readonly ReviewFinding[],
  known: readonly TrackedFinding[],
  files: DiffFiles,
): ReviewFinding[] {
  const earlier = known.filter(finding => finding.status !== 'resolved')
  const earlierIds = new Set(earlier.map(finding => finding.id))
  const current = new Map<string, ReviewFinding>()
  for (const finding of findings) {
    const id = findingId(finding)
    if (!current.has(id))
      current.set(id, finding)
  }

  // Exact repeats first, so that a reworded finding cannot claim one of them.
  const unmatched = earlier.filter(finding => !current.has(finding.id))

  return [...current].flatMap(([id, finding]) => {
    if (earlierIds.has(id))
      return []
    const tracked = trackFinding(finding, files)
    const match = unmatched.findIndex(existing => isSameFinding(existing, tracked))
    if (match === -1)
      return [finding]
    unmatched.splice(match, 1)
    return []
  })
}

/**
 * Read the state Buddy left on a pull request.
 *
 * Only comments written by Buddy's own account count. The description belongs
 * to the pull request's author, who could otherwise declare it reviewed.
 *
 * @param provider - Provider to read through
 * @param prNumber - Pull request to read
 * @returns The newest state, or null when there is none
 */
export async function loadReviewState(provider: GitProvider, prNumber: number): Promise<ReviewState | null> {
  if (!provider.listOwnComments)
    return null
  return latestReviewState(await provider.listOwnComments(prNumber))
}

/**
 * Mark findings dismissed when a maintainer resolved their thread.
 *
 * Anyone who opened a pull request can resolve its conversations, so closing a
 * thread only counts from someone with write access, or from Buddy itself when
 * asked with `@buddy resolve`.
 *
 * @param provider - Provider to read threads through
 * @param prNumber - Pull request the findings are on
 * @param findings - Findings reported so far
 * @param logger - Logger for what was dismissed
 */
export async function applyDismissals(
  provider: GitProvider,
  prNumber: number,
  findings: readonly TrackedFinding[],
  logger: Logger,
): Promise<TrackedFinding[]> {
  if (!findings.some(finding => finding.status === 'open') || !supports(provider, 'reviewThreads', 'listReviewThreads'))
    return [...findings]

  const maintainers = new Map<string, boolean>()
  const mayDismiss = async (login: string): Promise<boolean> => {
    const known = maintainers.get(login)
    if (known !== undefined)
      return known
    const allowed = isBuddyLogin(login)
      || (supports(provider, 'permissionLookup', 'hasWriteAccess') && await provider.hasWriteAccess(login))
    maintainers.set(login, allowed)
    return allowed
  }

  const dismissed = new Set<string>()
  for (const thread of await provider.listReviewThreads(prNumber)) {
    const id = thread.isResolved && thread.resolvedBy && thread.body ? parseFindingMarker(thread.body) : null
    if (id && await mayDismiss(thread.resolvedBy!))
      dismissed.add(id)
  }

  return findings.map((finding) => {
    if (finding.status !== 'open' || !dismissed.has(finding.id))
      return finding
    logger.debug(`🔍 ${finding.path}: finding ${finding.id} was dismissed`)
    return { ...finding, status: 'dismissed' }
  })
}
