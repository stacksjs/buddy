import { describe, expect, it } from 'bun:test'
import type { PullRequestListRole, PullRequestListSort, SortablePullRequest } from '../src/pull-request-list-sort'
import { pullRequestListQueryOrder, pullRequestListSorts, rankPullRequestList, ranksLoadedPullRequests } from '../src/pull-request-list-sort'

type Row = SortablePullRequest & { name: string }

/** A row is named for what it is, so a failing expectation reads as an order. */
function row(name: string, fields: Partial<Omit<Row, 'name'>> = {}): Row {
  return { name, status: 'Open', checks: '', reviewDecision: '', conflicts: false,
    additions: 10, deletions: 0, updated: '2026-12-01T12:00:00Z', ...fields }
}

const order = (rows: Row[], sort: PullRequestListSort, role: PullRequestListRole = 'all') =>
  rankPullRequestList(rows, sort, role).map(entry => entry.name)

describe('which sorts GitHub answers and which read the loaded rows', () => {
  it('asks GitHub for the three orderings it has, and ranks the other four here', () => {
    expect(pullRequestListSorts.filter(ranksLoadedPullRequests)).toEqual(['ready', 'blocked', 'largest', 'smallest'])
    expect(pullRequestListSorts.filter(sort => !ranksLoadedPullRequests(sort))).toEqual(['updated', 'newest', 'oldest'])
  })

  it('takes the recency listing for a ranked sort, since the rank needs rows and not an order', () => {
    expect(pullRequestListQueryOrder('newest')).toEqual({ field: 'created', ascending: false })
    expect(pullRequestListQueryOrder('oldest')).toEqual({ field: 'created', ascending: true })
    for (const sort of ['updated', 'ready', 'blocked', 'largest', 'smallest'] as const)
      expect(pullRequestListQueryOrder(sort)).toEqual({ field: 'updated', ascending: false })
  })

  it('leaves the rows alone for a sort GitHub already ordered', () => {
    const rows = [row('second', { updated: '2026-11-01T12:00:00Z' }), row('first')]
    for (const sort of ['updated', 'newest', 'oldest'] as const)
      expect(order(rows, sort)).toEqual(['second', 'first'])
  })
})

describe('sorting by diff size', () => {
  it('puts the biggest or the smallest diff first, counting both sides of it', () => {
    const rows = [
      row('medium', { additions: 40, deletions: 10 }),
      row('largest', { additions: 1, deletions: 400 }),
      row('smallest', { additions: 2, deletions: 1 }),
    ]
    expect(order(rows, 'largest')).toEqual(['largest', 'medium', 'smallest'])
    expect(order(rows, 'smallest')).toEqual(['smallest', 'medium', 'largest'])
  })

  it('sorts a row whose size never arrived last, in both directions', () => {
    // An unmeasured row is not an empty one. Sorting it as zero would make it
    // the smallest request in the list on no evidence at all.
    const rows = [
      row('unmeasured', { additions: undefined, deletions: undefined }),
      row('empty', { additions: 0, deletions: 0 }),
      row('big', { additions: 90, deletions: 9 }),
    ]
    expect(order(rows, 'largest')).toEqual(['big', 'empty', 'unmeasured'])
    expect(order(rows, 'smallest')).toEqual(['empty', 'big', 'unmeasured'])
  })

  it('reads a half-reported diff as the side it did report', () => {
    const rows = [row('deletions', { additions: undefined, deletions: 30 }), row('additions', { additions: 50, deletions: undefined })]
    expect(order(rows, 'largest')).toEqual(['additions', 'deletions'])
  })

  it('breaks a tie on size by recency, newest first, and an unusable time last', () => {
    const rows = [
      row('older', { updated: '2026-10-01T12:00:00Z' }),
      row('undated', { updated: '' }),
      row('newer', { updated: '2026-12-03T12:00:00Z' }),
    ]
    expect(order(rows, 'largest')).toEqual(['newer', 'older', 'undated'])
    expect(order(rows, 'smallest')).toEqual(['newer', 'older', 'undated'])
  })
})

describe('sorting by merge readiness', () => {
  it('orders the tiers from mergeable to unmergeable', () => {
    const rows = [
      row('conflicting', { conflicts: true, checks: 'Passing', reviewDecision: 'Approved' }),
      row('closed', { status: 'Closed', checks: 'Passing', reviewDecision: 'Approved' }),
      row('draft', { status: 'Draft', checks: 'Passing', reviewDecision: 'Approved' }),
      row('waiting', { checks: 'Passing' }),
      row('ready', { checks: 'Passing', reviewDecision: 'Approved' }),
      row('failing', { checks: 'Failing', reviewDecision: 'Approved' }),
    ]
    expect(order(rows, 'ready')).toEqual(['ready', 'waiting', 'draft', 'failing', 'closed', 'conflicting'])
  })

  it('ranks a merged request with a closed one, since the question no longer applies', () => {
    const rows = [row('merged', { status: 'Merged' }), row('open', { checks: 'Passing', reviewDecision: 'Approved' })]
    expect(order(rows, 'ready')).toEqual(['open', 'merged'])
  })

  it('puts the smaller review first within a tier, then the newer one', () => {
    const rows = [
      row('large', { checks: 'Passing', reviewDecision: 'Approved', additions: 900, deletions: 20 }),
      row('small', { checks: 'Passing', reviewDecision: 'Approved', additions: 3, deletions: 1 }),
      row('unmeasured', { checks: 'Passing', reviewDecision: 'Approved', additions: undefined, deletions: undefined }),
    ]
    expect(order(rows, 'ready')).toEqual(['small', 'large', 'unmeasured'])
  })

  it('ignores the group, because readiness is a fact about the request', () => {
    const rows = [row('failing', { checks: 'Failing' }), row('ready', { checks: 'Passing', reviewDecision: 'Approved' })]
    for (const role of ['authored', 'reviewing', 'all'] as const)
      expect(order(rows, 'ready', role)).toEqual(['ready', 'failing'])
  })
})

describe('sorting by what the reader is blocked on', () => {
  it('asks what the author has to do next in their own group', () => {
    const rows = [
      row('nothing-left', { checks: 'Passing', reviewDecision: 'Approved' }),
      row('closed', { status: 'Closed' }),
      row('draft', { status: 'Draft' }),
      row('conflicting', { conflicts: true }),
      row('reviewed', { reviewDecision: 'Changes requested' }),
      row('waiting', { checks: 'Pending' }),
      row('failing', { checks: 'Failing' }),
    ]
    expect(order(rows, 'blocked', 'authored'))
      .toEqual(['conflicting', 'reviewed', 'failing', 'draft', 'waiting', 'nothing-left', 'closed'])
  })

  it('asks only whether the request is still open when the reader is the reviewer', () => {
    // A reviewer is not blocked by someone else's failing checks or conflicts.
    const rows = [
      row('merged', { status: 'Merged' }),
      row('failing', { checks: 'Failing', updated: '2026-11-01T12:00:00Z' }),
      row('conflicting', { conflicts: true, updated: '2026-12-02T12:00:00Z' }),
    ]
    expect(order(rows, 'blocked', 'reviewing')).toEqual(['conflicting', 'failing', 'merged'])
  })

  it('leaves requests the reader is neither author nor reviewer of in the order they arrived', () => {
    const rows = [row('failing', { checks: 'Failing' }), row('conflicting', { conflicts: true })]
    expect(order(rows, 'blocked', 'all')).toEqual(['failing', 'conflicting'])
  })

  it('breaks a tier tie by recency and not by size', () => {
    const rows = [
      row('small-older', { checks: 'Failing', additions: 1, deletions: 0, updated: '2026-10-01T12:00:00Z' }),
      row('large-newer', { checks: 'Failing', additions: 800, deletions: 0, updated: '2026-12-03T12:00:00Z' }),
    ]
    expect(order(rows, 'blocked', 'authored')).toEqual(['large-newer', 'small-older'])
  })
})

describe('keeping the given rows intact', () => {
  it('returns a new array and leaves the one it was given in place', () => {
    const rows = [row('b', { additions: 1 }), row('a', { additions: 99 })]
    const ranked = rankPullRequestList(rows, 'largest', 'all')
    expect(ranked.map(entry => entry.name)).toEqual(['a', 'b'])
    expect(rows.map(entry => entry.name)).toEqual(['b', 'a'])
    expect(rankPullRequestList(rows, 'blocked', 'all')).not.toBe(rows)
  })
})
