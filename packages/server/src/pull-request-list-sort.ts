// Ported from the T3 Code pull request list sorts at 431da7f4e55b82b386e68a9f32c543fac2efedf5
// (apps/web/src/components/pullRequest/pullRequestList.logic.ts).
// See ../../drivers/T3CODE-LICENSE.md.
//
// Three of these sorts are questions GitHub cannot answer. `updated`, `newest`
// and `oldest` are query parameters, so they order the whole listing. Merge
// readiness, what a reader is blocked on, and diff size are computed from the
// rows that have already been loaded and their fetched details, so they order
// what is shown and nothing beyond it. The labels say `shown` for that reason.

/** The rows these sorts read, which is every field the ranking needs and no more. */
export type SortablePullRequest = {
  status: 'Open' | 'Draft' | 'Closed' | 'Merged'
  checks: string
  reviewDecision: string
  conflicts: boolean
  additions?: number
  deletions?: number
  updated: string
}

export const pullRequestListSorts = ['updated', 'newest', 'oldest', 'ready', 'blocked', 'largest', 'smallest'] as const
export type PullRequestListSort = typeof pullRequestListSorts[number]

/** Which group a reader is reading, because `blocked` means something different in each. */
export type PullRequestListRole = 'authored' | 'reviewing' | 'all'

/** The sorts GitHub orders through its own query, so the listing is already in order. */
const queried = new Set<PullRequestListSort>(['updated', 'newest', 'oldest'])

/** The sorts that rank the loaded rows rather than asking GitHub for an order. */
export function ranksLoadedPullRequests(sort: PullRequestListSort) {
  return !queried.has(sort)
}

/** GitHub's own ordering for a sort. The ranked sorts take the default listing to rank. */
export function pullRequestListQueryOrder(sort: PullRequestListSort) {
  return { field: sort === 'newest' || sort === 'oldest' ? 'created' : 'updated', ascending: sort === 'oldest' }
}

/**
 * A size is only comparable once GitHub has reported it. A row whose details
 * did not come back has no size at all, which is a different thing from a pull
 * request that changes nothing, so it sorts last either way rather than
 * sorting as empty. The reference cannot draw that line: it reads a missing
 * diff as zero and tests `additions + deletions > 0` instead.
 */
function size(row: SortablePullRequest) {
  return row.additions === undefined && row.deletions === undefined
    ? undefined
    : (row.additions ?? 0) + (row.deletions ?? 0)
}

function bySize(left: SortablePullRequest, right: SortablePullRequest, largest: boolean) {
  const leftSize = size(left)
  const rightSize = size(right)
  const measured = Number(leftSize === undefined) - Number(rightSize === undefined)
  if (measured || leftSize === undefined || rightSize === undefined) return measured
  return largest ? rightSize - leftSize : leftSize - rightSize
}

/** Most recently updated first, with a row carrying no usable time last. */
function byRecency(left: SortablePullRequest, right: SortablePullRequest) {
  const leftTime = Date.parse(left.updated)
  const rightTime = Date.parse(right.updated)
  const measured = Number(!Number.isFinite(leftTime)) - Number(!Number.isFinite(rightTime))
  if (measured || !Number.isFinite(leftTime) || !Number.isFinite(rightTime)) return measured
  return rightTime - leftTime
}

/**
 * How close a request is to being merged. Conflicts come last because nobody
 * can merge them, and a closed or merged request after the open work because
 * the question no longer applies to it. Buddy reads mergeability only for
 * open requests, so a conflicting draft ranks with the drafts.
 */
function readinessTier(row: SortablePullRequest) {
  if (row.conflicts) return 4
  if (row.status === 'Closed' || row.status === 'Merged') return 3
  if (row.status === 'Draft') return 2
  if (row.checks === 'Passing' && row.reviewDecision === 'Approved') return 0
  if (row.checks === 'Passing') return 1
  return 2
}

/** What the author has to do next, worst first, with nothing left to do last. */
function authorTier(row: SortablePullRequest) {
  if (row.status === 'Closed' || row.status === 'Merged') return 6
  if (row.conflicts) return 0
  if (row.reviewDecision === 'Changes requested') return 1
  if (row.checks === 'Failing') return 2
  if (row.status === 'Draft') return 3
  if (row.checks === 'Passing' && row.reviewDecision === 'Approved') return 5
  return 4
}

/**
 * A reviewer is blocked by the request being open and nothing else: its checks
 * and its conflicts are the author's work, not theirs.
 */
function reviewerTier(row: SortablePullRequest) {
  return row.status === 'Closed' || row.status === 'Merged' ? 1 : 0
}

/**
 * Rank one group's rows. `role` is what the group is: the same `blocked` sort
 * asks what the author has to do in Authored and only whether the request is
 * still open in Review requested, and asks nothing in a group of other
 * people's requests, where the reader is neither.
 */
export function rankPullRequestList<Row extends SortablePullRequest>(rows: Row[], sort: PullRequestListSort,
  role: PullRequestListRole): Row[] {
  if (sort === 'largest' || sort === 'smallest')
    return rows.toSorted((left, right) => bySize(left, right, sort === 'largest') || byRecency(left, right))
  const tier = sort === 'ready' ? readinessTier
    : sort !== 'blocked' || role === 'all' ? undefined
      : role === 'authored' ? authorTier : reviewerTier
  if (!tier) return rows.slice()
  if (sort === 'ready')
    return rows.toSorted((left, right) => tier(left) - tier(right) || bySize(left, right, false) || byRecency(left, right))
  return rows.toSorted((left, right) => tier(left) - tier(right) || byRecency(left, right))
}
