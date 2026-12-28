/**
 * Watch a thread's pull request and message the thread when something changes.
 *
 * Adapted from T3 Code v0.1.18 (MIT), apps/server/src/orchestration-v2/pullRequestWatch.ts
 * and PullRequestWatchReactor.ts at 54edf6af83e72fefa86c2977afdd762b9075101c.
 * See packages/drivers/T3CODE-LICENSE.md.
 */

import type { Database } from 'bun:sqlite'
import type { RepositoryPullRequest } from '@harness/contract'
import { RepositoryPullRequestError, repositoryGitHubRequest } from './repository-pull-request'
import { readRepositoryPullRequestChecks } from './repository-pull-request-checks'

/** Comment-only messages in a row before the watch stops, so two bots cannot talk forever. */
export const WATCH_WAKE_LIMIT = 10
const POLL_MS = 60_000
const MAX_BACKOFF = 15
const LISTED = 10
const SNIPPET = 200

export interface WatchProgress {
  /** Absent until the first read, which only records where things stand. */
  head?: string
  failed: string[]
  /** Whether this head has already been reported as passing. */
  passed: boolean
  conflicting: boolean
  /** The newest remark already seen, and every remark at that exact time. */
  through: string
  seen: string[]
  wakes: number
}

export interface PullRequestWatch {
  sessionId: number
  repository: string
  number: number
  progress: WatchProgress
}

export interface WatchedRemark { id: string, at: string, author: string, verdict: string, body: string, path: string, url: string }
export interface WatchedPullRequest {
  state: 'OPEN' | 'CLOSED' | 'MERGED'
  head: string
  base: string
  conflicting: boolean | null
  checks: { name: string, status: string, url?: string }[]
  truncated: boolean
  remarks: WatchedRemark[]
}

const failing = new Set(['failed', 'cancelled', 'action-required'])
const link = (watch: Pick<PullRequestWatch, 'repository' | 'number'>) => `https://github.com/${watch.repository}/pull/${watch.number}`

function listed<T>(items: readonly T[], line: (item: T) => string): string[] {
  return [...items.slice(0, LISTED).map(line), ...(items.length > LISTED ? [`  - and ${items.length - LISTED} more`] : [])]
}

function snippet(body: string): string {
  const text = body.replace(/<!--[\s\S]*?-->/gu, ' ').replace(/\s+/gu, ' ').trim()
  return text.length > SNIPPET ? `${[...text].slice(0, SNIPPET - 3).join('')}...` : text
}

/** What is new since the last read, and what to remember for the next one. */
export function evaluatePullRequestWatch(watch: PullRequestWatch, pull: WatchedPullRequest): { message?: string, ended: boolean, next: WatchProgress } {
  const before = watch.progress
  const intro = `Update on pull request #${watch.number} (${link(watch)}), which Harness is watching for this thread:`
  if (pull.state !== 'OPEN') {
    const how = pull.state === 'MERGED' ? `was merged into ${pull.base}` : 'was closed without merging'
    return { ended: true, next: before, message: `Pull request #${watch.number} (${link(watch)}) ${how}, so Harness stopped watching it.` }
  }
  const baseline = before.head === undefined
  const moved = !baseline && before.head !== pull.head
  const commit = ` on ${pull.head.slice(0, 7)}`
  const other: string[] = []

  const failed = pull.checks.filter(check => failing.has(check.status))
  const pending = pull.truncated || pull.checks.some(check => check.status === 'pending' || check.status === 'unknown')
  const told = moved ? [] : before.failed
  const fresh = failed.filter(check => !told.includes(check.name))
  // The first read hides what failed before the watch began. After a push, everything is news again.
  if (!baseline && fresh.length)
    other.push(`- Checks failed${commit}:`, ...listed(fresh, check => `  - ${check.name}${check.url ? ` ${check.url}` : ''}`))
  // A host can answer with no checks while it is still creating them, so an empty list is not a pass.
  const passedNow = pull.checks.length > 0 && !pending && !failed.length
  const passed = passedNow || (!moved && before.passed && !failed.length)
  if (!baseline && passedNow && (moved || !before.passed))
    other.push(`- ${pull.checks.length === 1 ? 'The check' : `All ${pull.checks.length} checks`} passed${commit}.`)

  const remarks = pull.remarks.filter(remark => remark.at > before.through || (remark.at === before.through && !before.seen.includes(remark.id)))
  const said = !remarks.length ? [] : [`- ${remarks.length} new ${remarks.length === 1 ? 'comment' : 'comments'}, quoted from GitHub:`,
    ...listed(remarks, (remark) => {
      const body = snippet(remark.body)
      return `  - ${remark.author}${remark.path ? ` on ${remark.path}` : ''}: ${[remark.verdict, body && JSON.stringify(body)].filter(Boolean).join(', ')} ${remark.url}`
    })]
  const newest = remarks.reduce((latest, remark) => remark.at > latest ? remark.at : latest, before.through)
  const seen = [...(newest === before.through ? before.seen : []), ...remarks.filter(remark => remark.at === newest).map(remark => remark.id)]

  // GitHub answers "unknown" while it recomputes after a push; only a clean answer clears a conflict.
  const conflicting = pull.conflicting ?? (!moved && before.conflicting)
  if (!baseline && conflicting && (moved || !before.conflicting)) other.push(`- The branch conflicts with ${pull.base}.`)

  const news = [...other, ...said]
  const onlyRemarks = said.length > 0 && !other.length && !moved
  const wakes = onlyRemarks ? before.wakes + 1 : news.length || moved ? 0 : before.wakes
  const ended = onlyRemarks && wakes >= WATCH_WAKE_LIMIT
  const closing = ended
    ? `Harness stopped watching after ${WATCH_WAKE_LIMIT} comment-only updates in a row.`
    : 'Look into each item and act on it as your task requires. Harness keeps watching and messages this thread on the next change.'
  return {
    ...(news.length && { message: [intro, ...news, '', closing].join('\n') }), ended,
    next: { head: pull.head, failed: failed.map(check => check.name), passed, conflicting, through: newest, seen, wakes },
  }
}

const remarksQuery = `query WatchedPullRequest($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      state headRefOid baseRefName mergeable
      comments(last: 50) { nodes { id url body createdAt authorAssociation author { __typename login } } }
      reviews(last: 50) { nodes { id url state body submittedAt authorAssociation author { __typename login }
        comments(first: 20) { nodes { id url body path } } } }
    }
  }
}`

type Remark = { id: string, url: string, body: string, authorAssociation: string, author: { __typename: string, login: string } | null }
type RemarksReply = { errors?: unknown[], data?: { viewer?: { login: string }, repository?: { pullRequest?: {
  state: WatchedPullRequest['state'], headRefOid: string, baseRefName: string, mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN'
  comments: { nodes: (Remark & { createdAt: string })[] }
  reviews: { nodes: (Remark & { state: string, submittedAt: string | null, comments: { nodes: { id: string, url: string, body: string, path: string }[] } })[] }
} | null } | null } } | null

const verdicts: Record<string, string> = { APPROVED: 'approved', CHANGES_REQUESTED: 'requested changes', DISMISSED: 'review dismissed' }

export async function readWatchedPullRequest(path: string, pull: RepositoryPullRequest, signal: AbortSignal): Promise<WatchedPullRequest> {
  const [owner, name] = pull.repository.split('/')
  const reply = await repositoryGitHubRequest(path, 'graphql', { query: remarksQuery, variables: { owner, name, number: pull.number } }, signal)
  const body = reply.body as RemarksReply
  const found = body?.data?.repository?.pullRequest
  const viewer = body?.data?.viewer?.login
  if (reply.status !== 200 || body?.errors?.length || !found || !viewer)
    throw new RepositoryPullRequestError('GitHub could not read this pull request. Check the host account and repository permissions.')
  // Anyone can comment on a public pull request, and a comment here reaches an agent that can run
  // commands. Only people the repository trusts, and the apps it installed, get to message it.
  const heard = ({ author, authorAssociation }: Remark) => author !== null && author.login !== viewer
    && (author.__typename === 'Bot' || ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(authorAssociation))
  const remarks = [
    ...found.comments.nodes.filter(heard).map(({ id, url, body, createdAt, author }) => ({ id, url, body, at: createdAt, author: author!.login, verdict: '', path: '' })),
    ...found.reviews.nodes.filter(review => heard(review) && review.submittedAt).flatMap(({ id, url, body, state, submittedAt, author, comments }) => {
      const shared = { at: submittedAt!, author: author!.login }
      const verdict = verdicts[state] ?? ''
      return [...(verdict || body.trim() ? [{ ...shared, id, url, body, verdict, path: '' }] : []),
        ...comments.nodes.map(comment => ({ ...shared, id: comment.id, url: comment.url, body: comment.body, path: comment.path, verdict: '' }))]
    }),
  ].sort((a, b) => a.at.localeCompare(b.at))
  const shared = { state: found.state, base: found.baseRefName, conflicting: found.mergeable === 'UNKNOWN' ? null : found.mergeable === 'CONFLICTING', remarks }
  if (found.state !== 'OPEN') return { ...shared, head: found.headRefOid, checks: [], truncated: false }
  const { head, checks, truncated } = await readRepositoryPullRequestChecks(path, pull, signal)
  return { ...shared, head, checks, truncated }
}

export class PullRequestWatchStore {
  constructor(private readonly db: Database) {
    this.db.exec(`CREATE TABLE IF NOT EXISTS harness_pull_request_watches (
      session_id INTEGER NOT NULL, repository TEXT NOT NULL COLLATE NOCASE, number INTEGER NOT NULL, progress TEXT NOT NULL,
      PRIMARY KEY (session_id, repository, number)
    )`)
  }

  start(sessionId: number, pull: Pick<RepositoryPullRequest, 'repository' | 'number'>, now = Date.now()): void {
    const progress: WatchProgress = { failed: [], passed: false, conflicting: false, seen: [], wakes: 0,
      through: new Date(now).toISOString().replace(/\.\d+Z$/u, 'Z') }
    this.db.query('INSERT OR IGNORE INTO harness_pull_request_watches (session_id, repository, number, progress) VALUES (?, ?, ?, ?)')
      .run(sessionId, pull.repository, pull.number, JSON.stringify(progress))
  }

  stop({ sessionId, repository, number }: Omit<PullRequestWatch, 'progress'>): void {
    this.db.query('DELETE FROM harness_pull_request_watches WHERE session_id = ? AND repository = ? AND number = ?').run(sessionId, repository, number)
  }

  /** False when the watch was stopped while GitHub was being read. */
  save({ sessionId, repository, number }: PullRequestWatch, progress: WatchProgress): boolean {
    return this.db.query('UPDATE harness_pull_request_watches SET progress = ? WHERE session_id = ? AND repository = ? AND number = ?')
      .run(JSON.stringify(progress), sessionId, repository, number).changes === 1
  }

  has(sessionId: number, pull: Pick<RepositoryPullRequest, 'repository' | 'number'>): boolean {
    return this.db.query('SELECT 1 FROM harness_pull_request_watches WHERE session_id = ? AND repository = ? AND number = ?')
      .get(sessionId, pull.repository, pull.number) !== null
  }

  list(): PullRequestWatch[] {
    return this.db.query<{ session_id: number, repository: string, number: number, progress: string }, []>(
      'SELECT session_id, repository, number, progress FROM harness_pull_request_watches ORDER BY rowid',
    ).all().map(row => ({ sessionId: row.session_id, repository: row.repository, number: row.number, progress: JSON.parse(row.progress) as WatchProgress }))
  }
}

export interface PullRequestWatcherOptions {
  store: PullRequestWatchStore
  /** Where to read from, `null` to wait, or `undefined` when the thread or its link is gone. */
  target: (watch: PullRequestWatch) => { path: string, pull: RepositoryPullRequest } | null | undefined
  deliver: (sessionId: number, message: string, about: { repository: string, number: number, ended: boolean }) => Promise<void>
  read?: typeof readWatchedPullRequest
  interval?: number
}

/** Reads each watched pull request in turn, and slows down for one that cannot be read. */
export function watchPullRequests(options: PullRequestWatcherOptions) {
  const { store, target, deliver, read = readWatchedPullRequest, interval = POLL_MS } = options
  const abort = new AbortController()
  const waits = new Map<string, { failures: number, passes: number }>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let sweeping: Promise<void> | undefined

  async function sweep(): Promise<void> {
    for (const watch of store.list()) {
      if (abort.signal.aborted) return
      const key = `${watch.sessionId}:${watch.repository}#${watch.number}`
      const wait = waits.get(key)
      if (wait && wait.passes-- > 0) continue
      const from = target(watch)
      if (from === undefined) store.stop(watch)
      if (!from) continue
      try {
        const pull = await read(from.path, from.pull, AbortSignal.any([abort.signal, AbortSignal.timeout(60_000)]))
        waits.delete(key)
        if (abort.signal.aborted || !store.has(watch.sessionId, watch)) continue
        const { message, ended, next } = evaluatePullRequestWatch(watch, pull)
        // Recorded only once the thread has the message, so a refused one is sent on the next pass.
        if (message) await deliver(watch.sessionId, message, { repository: watch.repository, number: watch.number, ended })
        if (ended) store.stop(watch)
        else store.save(watch, next)
      }
      catch (error) {
        if (abort.signal.aborted) return
        const failures = (wait?.failures ?? 0) + 1
        waits.set(key, { failures, passes: Math.min(MAX_BACKOFF, 2 ** failures - 1) })
        console.warn(`[harness] could not check ${watch.repository}#${watch.number}:`, error instanceof Error ? error.message : error)
      }
    }
  }

  function schedule(): void {
    clearTimeout(timer)
    if (abort.signal.aborted || !store.list().length) return
    timer = setTimeout(() => void check(), interval)
    timer.unref()
  }

  /** Reads now. A new watch does this so that checks finishing in the next minute still count as news. */
  function check(): Promise<void> {
    sweeping ??= sweep().finally(() => {
      sweeping = undefined
      schedule()
    })
    return sweeping
  }

  schedule()
  return {
    check,
    async start(sessionId: number, pull: RepositoryPullRequest): Promise<void> {
      await sweeping
      if (abort.signal.aborted) return
      store.start(sessionId, pull)
      void check()
    },
    stop(sessionId: number, pull: RepositoryPullRequest): void {
      store.stop({ sessionId, repository: pull.repository, number: pull.number })
    },
    close(): void {
      abort.abort()
      clearTimeout(timer)
    },
  }
}
