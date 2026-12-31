/**
 * GitLab merge requests and Forgejo or Gitea pull requests, read and changed
 * with the account signed in to that host's CLI on this computer.
 *
 * Merge options, scheduled merges, and pipeline retries follow T3 Code pull
 * requests #45027 and #38773 and its GitLab and Forgejo providers (MIT).
 */
import type { ForgejoIssueRepository, GitLabIssueRepository } from './issue-repositories'
import type { LifecycleAction, MergeMethod } from './pull-request-lifecycle'
import type { readPullRequestListSearch } from './pull-request-list-filters'
import type { PullRequestListSort } from './pull-request-list-sort'
import type { ReviewOutcome } from './pull-request-review-outcomes'
import { createHash } from 'node:crypto'
import { forgejoTeaRequest } from './forgejo-tea'
import { gitLabRequest } from './gitlab-issues'
import { parseHostedRequest } from './prompt-links'
import { pullRequestListQueryOrder } from './pull-request-list-sort'
import { RepositoryPullRequestError } from './repository-pull-request'

export type HostedRequestRepository = GitLabIssueRepository | ForgejoIssueRepository
type RequestStatus = 'Open' | 'Draft' | 'Closed' | 'Merged'
type CheckStatus = 'failed' | 'cancelled' | 'action-required' | 'pending' | 'passed' | 'skipped' | 'neutral' | 'unknown'
type HostedCheck = { id: string, name: string, status: CheckStatus, description?: string, url?: string }
export type HostedRequest = {
  repository: string, number: number, url: string, title: string, status: RequestStatus, author: string, updated: string, created: string,
  head: string, headRef: string, baseRef: string, baseSha: string, description: string,
  labels: { key: string, name: string, color: string, description: string, archived: boolean }[],
  requestedReviewers: { name: string, team: boolean }[], additions?: number, deletions?: number, changedFiles?: number, conflicts: boolean,
}
export type HostedListScope = {
  state: 'open' | 'closed' | 'merged' | 'all', text: string, page: number, through: number, sort: PullRequestListSort
  filters: ReturnType<typeof readPullRequestListSearch>['filters']
}
export type HostedActivity = { id: string, author: string, time: string, state: string, text: string, commit?: string }
export type HostedFile = { path: string, previousPath?: string, status: string, additions: number, deletions: number, patch: string }
type Viewer = { id: string, login: string }

/** Everything a change is reviewed against. */
export type HostedSnapshot = {
  request: HostedRequest, viewer: Viewer, checks: HostedCheck[], checksTruncated: boolean
  /** Null when the host cannot say. */
  autoMerge: boolean | null
  mergeStatus: string, methods: { value: MergeMethod, label: string }[], actions: LifecycleAction[], mergeAction: LifecycleAction | null
  outcomes: ReviewOutcome[], reviewDecision: string
  /** Pipeline jobs a retry starts again. */
  failedJobs: { project: number, id: number }[]
  revision: string
}

const listPageSize = 20
const detailPageSize = 30
const checkLimit = 100
const commitPattern = /^[0-9a-f]{40}$/u
const loginPattern = /^[\w.-]{1,255}$/u
/** Title prefixes each host reads as a draft. */
const draftPrefix = /^\s*(?:draft:|\[draft\]|\(draft\)|wip:|\[wip\])\s*/iu

const text = (value: unknown, limit = 512) => typeof value === 'string' ? value.slice(0, limit) : ''
const login = (user: { username?: string, login?: string } | null | undefined) => {
  const name = user?.username ?? user?.login
  return typeof name === 'string' && loginPattern.test(name) ? name : ''
}
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
const label = (name: string, color = '') => ({ key: name, name: name.slice(0, 100), color: /^#?[0-9a-f]{6}$/iu.test(color) ? '#' + color.replace('#', '') : '', description: '', archived: false })
const link = (value: unknown) => {
  const url = typeof value === 'string' && value.length <= 4096 ? URL.parse(value) : null
  return url?.protocol === 'https:' && !url.username && !url.password ? url.href : undefined
}
const params = (values: Record<string, string | number | undefined>) => '?' + new URLSearchParams(
  Object.entries(values).flatMap(([key, value]) => value === undefined || value === '' ? [] : [[key, String(value)]]))

export function hostedForge(repository: HostedRequestRepository) {
  return repository.tracker === 'gitlab' ? 'GitLab' : 'Forgejo'
}

/** Trusts a row only when its address is this repository's own. */
function identified(repository: HostedRequestRepository, url: unknown, number: unknown) {
  const address = parseHostedRequest(typeof url === 'string' ? url : null)
  return address?.key === repository.key && address.number === number ? address : null
}

/** Whether the host refused a change, or null when it may still have made it. */
export function hostedRefusal(error: unknown): 'denied' | 'refused' | null {
  const status = error instanceof RepositoryPullRequestError ? error.status ?? 0 : 0
  return status === 401 || status === 403 || status === 404 ? 'denied'
    : status >= 400 && status < 500 && status !== 408 && status !== 429 ? 'refused' : null
}

function revisionOf(value: Omit<HostedSnapshot, 'revision'>) {
  const { request, viewer, autoMerge, actions, mergeAction, methods, failedJobs } = value
  return createHash('sha256').update(JSON.stringify(['hosted-request', request.url, viewer.id, request.status, request.head, request.baseRef,
    autoMerge, actions, mergeAction, methods, failedJobs])).digest('hex')
}
const snapshot = (value: Omit<HostedSnapshot, 'revision'>): HostedSnapshot => ({ ...value, revision: revisionOf(value) })

/** Each list page is one page from the host, so paging stays exact when a filter hides rows. */
async function pages<T>(scope: HostedListScope, read: (page: number) => Promise<{ rows: T[], more: boolean }>) {
  const rows: (T & { listPage: number })[] = []
  let more = false
  for (let page = scope.page; page <= scope.through; page++) {
    const batch = await read(page)
    rows.push(...batch.rows.map(row => ({ ...row, listPage: page })))
    more = batch.more
    if (!more) break
  }
  return { rows, more }
}

interface Host {
  list: (scope: HostedListScope, signal: AbortSignal) => Promise<{ rows: (HostedRequest & { listPage: number, group: 'authored' | 'reviewing' | 'other' })[], more: boolean }>
  read: (number: number, signal: AbortSignal) => Promise<HostedSnapshot>
  timeline: (number: number, page: number, signal: AbortSignal) => Promise<{ items: HostedActivity[], more: boolean }>
  files: (number: number, page: number, signal: AbortSignal) => Promise<{ files: HostedFile[], more: boolean }>
  /** Throws when the host refuses or does not answer. */
  write: (before: HostedSnapshot, action: LifecycleAction, method: MergeMethod | null, signal: AbortSignal) => Promise<void>
}

const unsupported = (forge: string, what: string) => new RepositoryPullRequestError(forge + ' cannot filter by ' + what + '. Clear that filter to see this repository.')

function grouped<T extends HostedRequest>(rows: T[], viewer: Viewer) {
  const own = viewer.login.toLowerCase()
  return rows.map(row => ({ ...row, group: row.author.toLowerCase() === own ? 'authored' as const
    : row.requestedReviewers.some(reviewer => reviewer.name.toLowerCase() === '@' + own) ? 'reviewing' as const : 'other' as const }))
}

// GitLab

type GitLabUser = { id?: number, username?: string }
type GitLabRequest = {
  iid?: number, web_url?: string, title?: string, description?: string | null, state?: string, draft?: boolean, author?: GitLabUser, reviewers?: GitLabUser[] | null,
  created_at?: string, updated_at?: string, sha?: string | null, source_branch?: string, target_branch?: string, labels?: string[], has_conflicts?: boolean,
  changes_count?: string | null, diff_refs?: { base_sha?: string } | null, detailed_merge_status?: string, merge_when_pipeline_succeeds?: boolean,
  user?: { can_merge?: boolean }, head_pipeline?: { id?: number, project_id?: number, status?: string } | null
}
type GitLabJob = { id?: number, name?: string, stage?: string, status?: string, allow_failure?: boolean, web_url?: string }

const activePipelines = new Set(['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'scheduled'])
const gitLabBlockers: Record<string, string> = {
  conflict: 'Merge conflicts', need_rebase: 'Needs a rebase', not_approved: 'Approval required', requested_changes: 'Changes requested',
  discussions_not_resolved: 'Unresolved threads', ci_must_pass: 'Pipeline must pass', status_checks_must_pass: 'Status checks must pass',
  merge_request_blocked: 'Blocked by another merge request', checking: 'Checking if it can merge', unchecked: 'Checking if it can merge', preparing: 'Checking if it can merge',
}

function gitLabJobStatus(job: GitLabJob): CheckStatus {
  switch (job.status) {
    case 'success': return 'passed'
    case 'failed': return job.allow_failure ? 'neutral' : 'failed'
    case 'canceled': case 'canceling': return 'cancelled'
    case 'skipped': return 'skipped'
    // An optional manual job never holds up a merge.
    case 'manual': return job.allow_failure ? 'skipped' : 'action-required'
    default: return activePipelines.has(job.status ?? '') ? 'pending' : 'unknown'
  }
}

function gitLabHost(repository: GitLabIssueRepository): Host {
  const project = 'projects/' + encodeURIComponent(repository.name)
  const get = async <T>(endpoint: string, signal: AbortSignal) => {
    const { body, more } = await gitLabRequest(repository, endpoint, signal)
    return { body: body as T, more: more === true }
  }
  const viewerOf = async (signal: AbortSignal): Promise<Viewer> => {
    const { body } = await get<GitLabUser | null>('user', signal)
    if (!body?.id || !login(body)) throw new RepositoryPullRequestError('GitLab could not confirm the signed-in account.')
    return { id: String(body.id), login: login(body) }
  }
  const toRequest = (value: GitLabRequest | null): HostedRequest | null => {
    const address = identified(repository, value?.web_url, value?.iid)
    const status: RequestStatus | null = value?.state === 'merged' ? 'Merged' : value?.state === 'closed' ? 'Closed'
      : value?.state === 'opened' || value?.state === 'locked' ? value.draft ? 'Draft' : 'Open' : null
    if (!value || !address || !status || typeof value.title !== 'string') return null
    return { repository: repository.name, number: address.number, url: address.url, title: value.title.slice(0, 512), status, author: login(value.author),
      updated: text(value.updated_at), created: text(value.created_at), head: text(value.sha), headRef: text(value.source_branch, 1024),
      baseRef: text(value.target_branch, 1024), baseSha: text(value.diff_refs?.base_sha), description: text(value.description, 32_768),
      labels: (value.labels ?? []).filter(name => typeof name === 'string').slice(0, 50).map(name => label(name)),
      requestedReviewers: (value.reviewers ?? []).flatMap(user => login(user) ? [{ name: '@' + login(user), team: false }] : []),
      changedFiles: /^\d+$/u.test(value.changes_count ?? '') ? Number(value.changes_count) : undefined, conflicts: value.has_conflicts === true }
  }
  const pipelineJobs = async (pipeline: GitLabRequest['head_pipeline'], signal: AbortSignal) => {
    if (!count(pipeline?.id) || !count(pipeline?.project_id)) return { jobs: [], more: false }
    const { body, more } = await get<GitLabJob[]>('projects/' + pipeline!.project_id + '/pipelines/' + pipeline!.id + '/jobs' + params({ per_page: checkLimit }), signal)
    return { jobs: Array.isArray(body) ? body : [], more }
  }
  return {
    async list(scope, signal) {
      const { filters, state } = scope
      const { involvement } = filters
      if (filters.checks) throw unsupported('GitLab', 'checks')
      if (filters.review && filters.review !== 'approved') throw unsupported('GitLab', 'this review state')
      const viewer = await viewerOf(signal)
      const { field, ascending } = pullRequestListQueryOrder(scope.sort)
      const author = involvement === 'authored' ? viewer.login : filters.author === '@me' ? viewer.login : filters.author
      const { rows, more } = await pages(scope, async (page) => {
        const { body, more } = await get<GitLabRequest[]>(project + '/merge_requests' + params({
          state: state === 'open' ? 'opened' : state, order_by: field === 'created' ? 'created_at' : 'updated_at', sort: ascending ? 'asc' : 'desc',
          search: scope.text, author_username: author, reviewer_username: involvement === 'reviewing' ? viewer.login : undefined,
          // Alternatives for one label are not something GitLab can ask for, so each must match.
          labels: filters.labels.flat().join(','), 'not[labels]': filters.excludedLabels.join(','),
          wip: filters.draft === 'only' ? 'yes' : filters.draft === 'hide' ? 'no' : undefined,
          'approved_by_usernames[]': filters.review === 'approved' ? 'Any' : undefined, page, per_page: listPageSize,
        }), signal)
        if (!Array.isArray(body)) throw new RepositoryPullRequestError('GitLab could not list this repository.')
        return { rows: body.flatMap(item => toRequest(item) ?? []), more }
      })
      return { rows: grouped(rows, viewer), more }
    },
    async read(number, signal) {
      const path = project + '/merge_requests/' + number
      const [{ body }, viewer, { body: settings }, approvals] = await Promise.all([
        get<GitLabRequest | null>(path, signal), viewerOf(signal),
        get<{ merge_method?: string, squash_option?: string, archived?: boolean, permissions?: Record<string, { access_level?: number } | null> } | null>(project, signal),
        get<{ approvals_left?: number, approved_by?: { user?: GitLabUser }[] } | null>(path + '/approvals', signal).then(reply => reply.body, () => null),
      ])
      const request = toRequest(body)
      if (!request || request.number !== number) throw new RepositoryPullRequestError('This merge request is unavailable to the GitLab account on this host.')
      const { jobs, more } = await pipelineJobs(body!.head_pipeline, signal)
      const open = request.status === 'Open' || request.status === 'Draft'
      const access = Math.max(0, ...Object.values(settings?.permissions ?? {}).map(role => role?.access_level ?? 0))
      const developer = access >= 30 && settings?.archived !== true
      const canEdit = settings?.archived !== true && (developer || request.author.toLowerCase() === viewer.login.toLowerCase())
      const merging = body!.detailed_merge_status ?? ''
      const autoMerge = body!.merge_when_pipeline_succeeds === true
      const waiting = activePipelines.has(body!.head_pipeline?.status ?? '')
      const mergeAction: LifecycleAction | null = !open || !body!.user?.can_merge ? null
        : autoMerge ? 'disable-auto-merge'
          : request.status === 'Draft' || ['conflict', 'need_rebase'].includes(merging) ? null
            : waiting ? 'enable-auto-merge' : merging === 'mergeable' ? 'merge' : null
      const failed = canEdit && developer ? jobs.filter(job => job.status === 'failed' && !job.allow_failure && count(job.id)) : []
      const plain = settings?.merge_method === 'ff' ? 'Fast-forward merge' : 'Merge commit'
      const squash = settings?.squash_option ?? 'default_off'
      const approvedBy = (approvals?.approved_by ?? []).flatMap(row => login(row.user) ? [login(row.user)] : [])
      return snapshot({
        request, viewer, autoMerge, checksTruncated: more,
        checks: jobs.flatMap(job => count(job.id) && job.name ? [{ id: String(job.id), name: job.name.slice(0, 512), status: gitLabJobStatus(job),
          description: job.status === 'failed' && job.allow_failure ? 'Failed, but allowed to' : text(job.stage), url: link(job.web_url) }] : []),
        mergeStatus: !open ? '' : autoMerge ? 'Auto-merge enabled' : request.status === 'Draft' ? '' : waiting && merging !== 'conflict' ? 'Pipeline running' : gitLabBlockers[merging] ?? '',
        methods: [...(squash === 'always' ? [] : [{ value: 'MERGE' as const, label: plain }]),
          ...(squash === 'never' ? [] : [{ value: 'SQUASH' as const, label: 'Squash and merge' }])],
        actions: [...(open && canEdit ? [request.status === 'Draft' ? 'ready' as const : 'draft' as const, 'close' as const] : []),
          ...(request.status === 'Closed' && canEdit ? ['reopen' as const] : []), ...(open && failed.length ? ['retry-jobs' as const] : [])],
        mergeAction, failedJobs: failed.map(job => ({ project: body!.head_pipeline!.project_id!, id: job.id! })),
        outcomes: approvedBy.map(name => ({ name: '@' + name, state: 'approved', label: 'Approved', commit: '' })),
        reviewDecision: !open || !approvals ? '' : (approvals.approvals_left ?? 0) > 0 ? 'Review required' : approvedBy.length ? 'Approved' : '',
      })
    },
    async timeline(number, page, signal) {
      const { body, more } = await get<{ body?: string, author?: GitLabUser, created_at?: string, system?: boolean }[]>(project + '/merge_requests/' + number + '/notes'
        + params({ sort: 'asc', order_by: 'created_at', page, per_page: detailPageSize }), signal)
      if (!Array.isArray(body)) throw new RepositoryPullRequestError('GitLab could not load the conversation for this request.')
      return { more, items: body.map((note, index) => ({ id: 'activity-' + index, author: login(note.author), time: text(note.created_at),
        // GitLab writes its own events as notes. The first line says what happened.
        state: note.system ? text(note.body, 256).split('\n')[0]!.replace(/[*`]/gu, '') : 'Commented', text: note.system ? '' : text(note.body, 32_768) })) }
    },
    async files(number, page, signal) {
      const { body, more } = await get<{ old_path?: string, new_path?: string, diff?: string, new_file?: boolean, renamed_file?: boolean, deleted_file?: boolean }[]>(
        project + '/merge_requests/' + number + '/diffs' + params({ page, per_page: detailPageSize }), signal)
      if (!Array.isArray(body)) throw new RepositoryPullRequestError('GitLab could not load the changed files.')
      return { more, files: body.flatMap((file) => {
        const path = file.deleted_file ? file.old_path : file.new_path
        const patch = text(file.diff, 1_000_000)
        if (typeof path !== 'string' || !path) return []
        return [{ path, patch, previousPath: file.renamed_file ? file.old_path : undefined, additions: patch.match(/^\+/gmu)?.length ?? 0, deletions: patch.match(/^-/gmu)?.length ?? 0,
          status: file.new_file ? 'added' : file.deleted_file ? 'removed' : file.renamed_file ? 'renamed' : 'modified' }]
      }) }
    },
    async write(before, action, method, signal) {
      const path = project + '/merge_requests/' + before.request.number
      const change = (endpoint: string, verb: 'POST' | 'PUT', body: object = {}) => gitLabRequest(repository, endpoint, signal, { method: verb, body, success: [200, 201] })
      if (action === 'merge' || action === 'enable-auto-merge') {
        await change(path + '/merge', 'PUT', { sha: before.request.head, squash: method === 'SQUASH',
          // GitLab 17.11 renamed the second name to the first.
          ...(action === 'enable-auto-merge' && { auto_merge: true, merge_when_pipeline_succeeds: true }) })
      }
      else if (action === 'disable-auto-merge') await change(path + '/cancel_merge_when_pipeline_succeeds', 'POST')
      else if (action === 'close' || action === 'reopen') await change(path, 'PUT', { state_event: action })
      else if (action === 'ready' || action === 'draft') await change(path, 'PUT', { title: draftTitle(before.request.title, action === 'draft', 'Draft: ') })
      else if (action === 'retry-jobs') {
        for (const job of before.failedJobs) await change('projects/' + job.project + '/jobs/' + job.id + '/retry', 'POST')
      }
      else throw new RepositoryPullRequestError('GitLab cannot do this.', 400)
    },
  }
}

function draftTitle(title: string, draft: boolean, prefix: string) {
  let plain = title
  while (draftPrefix.test(plain)) plain = plain.replace(draftPrefix, '')
  return draft ? prefix + plain : plain || title
}

// Forgejo and Gitea

type ForgejoUser = { id?: number, login?: string }
type ForgejoRequest = {
  number?: number, html_url?: string, title?: string, body?: string | null, state?: string, draft?: boolean, merged?: boolean, mergeable?: boolean, user?: ForgejoUser | null,
  pull_request?: { merged?: boolean, draft?: boolean, html_url?: string } | null, created_at?: string, updated_at?: string,
  head?: { sha?: string, ref?: string }, base?: { sha?: string, ref?: string }, labels?: { name?: string, color?: string }[] | null,
  requested_reviewers?: (ForgejoUser | null)[] | null, additions?: number, deletions?: number, changed_files?: number
}
type ForgejoStatus = { id?: number, context?: string, status?: string, description?: string, target_url?: string }

const forgejoEvents: Record<string, string> = { comment: 'Commented', close: 'Closed the request', reopen: 'Reopened the request', merge_pull: 'Merged the request',
  pull_push: 'Pushed commits', review: 'Reviewed', review_request: 'Changed the review requests', change_title: 'Renamed the request',
  pull_scheduled_merge: 'Scheduled an auto-merge', pull_cancel_scheduled_merge: 'Cancelled the auto-merge', delete_branch: 'Deleted the branch' }

function forgejoStatus(value: string | undefined): CheckStatus {
  switch (value) {
    case 'success': return 'passed'
    case 'failure': case 'error': return 'failed'
    case 'warning': return 'neutral'
    case 'skipped': return 'skipped'
    case 'pending': return 'pending'
    default: return 'unknown'
  }
}

/** Git quotes a path that holds unusual bytes. */
function patchPath(value: string) {
  const raw = value.replace(/\t.*$/u, '')
  if (!raw.startsWith('"')) return raw
  const bytes: number[] = []
  const named: Record<string, number> = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11 }
  for (const part of raw.slice(1, -1).matchAll(/\\([0-7]{3}|.)|[^\\]+/gsu))
    bytes.push(...(part[1] === undefined ? Buffer.from(part[0]) : /^[0-7]{3}$/u.test(part[1]) ? [Number.parseInt(part[1], 8)] : named[part[1]] === undefined ? Buffer.from(part[1]) : [named[part[1]]!]))
  return Buffer.from(bytes).toString()
}

/** The hunks of each file in a whole diff, by its path. */
export function splitDiff(diff: string) {
  const patches = new Map<string, string>()
  for (const part of diff.split(/^(?=diff --git )/mu)) {
    const start = part.search(/^@@ /mu)
    if (start < 0) continue
    const head = part.slice(0, start)
    const [before, after] = [/^--- (.+)$/mu.exec(head)?.[1], /^\+\+\+ (.+)$/mu.exec(head)?.[1]]
    const path = after && after !== '/dev/null' ? after : before
    if (path) patches.set(patchPath(path).replace(/^[ab]\//u, ''), part.slice(start).replace(/\n$/u, ''))
  }
  return patches
}

function forgejoHost(repository: ForgejoIssueRepository): Host {
  const project = 'repos/' + repository.apiName
  const get = async <T>(endpoint: string, signal: AbortSignal) => {
    const { body, more } = await forgejoTeaRequest(repository, endpoint, signal)
    return { body: body as T, more: more === true }
  }
  const viewerOf = async (signal: AbortSignal): Promise<Viewer> => {
    const { body } = await get<ForgejoUser | null>('user', signal)
    if (!body?.id || !login(body)) throw new RepositoryPullRequestError('Forgejo could not confirm the signed-in account.')
    return { id: String(body.id), login: login(body) }
  }
  const toRequest = (value: ForgejoRequest | null): HostedRequest | null => {
    const address = identified(repository, value?.pull_request?.html_url || value?.html_url, value?.number)
      ?? identified(repository, value?.html_url?.replace(/\/issues\/(\d+)$/u, '/pulls/$1'), value?.number)
    if (!value || !address || typeof value.title !== 'string' || (value.state !== 'open' && value.state !== 'closed')) return null
    const draft = value.draft ?? value.pull_request?.draft ?? draftPrefix.test(value.title)
    return { repository: repository.name, number: address.number, url: address.url, title: value.title.slice(0, 512),
      status: value.merged || value.pull_request?.merged ? 'Merged' : value.state === 'closed' ? 'Closed' : draft ? 'Draft' : 'Open', author: login(value.user),
      updated: text(value.updated_at), created: text(value.created_at), head: text(value.head?.sha), headRef: text(value.head?.ref, 1024),
      baseRef: text(value.base?.ref, 1024), baseSha: text(value.base?.sha), description: text(value.body, 32_768),
      labels: (value.labels ?? []).flatMap(row => typeof row?.name === 'string' ? [label(row.name, row.color)] : []).slice(0, 50),
      requestedReviewers: (value.requested_reviewers ?? []).flatMap(user => login(user) ? [{ name: '@' + login(user), team: false }] : []),
      additions: count(value.additions), deletions: count(value.deletions), changedFiles: count(value.changed_files),
      conflicts: value.state === 'open' && value.mergeable === false }
  }
  /** Forgejo does not say whether a merge is scheduled, so its latest scheduling event does. */
  const scheduled = async (number: number, signal: AbortSignal) => {
    let state = false
    for (let page = 1; page <= 10; page++) {
      const { body, more } = await get<({ type?: string } | null)[]>(project + '/issues/' + number + '/timeline' + params({ page, limit: 50 }), signal)
      if (!Array.isArray(body)) return null
      for (const event of body) {
        if (event?.type === 'pull_scheduled_merge') state = true
        else if (event?.type === 'pull_cancel_scheduled_merge') state = false
      }
      if (!more) return state
    }
    return null
  }
  return {
    async list(scope, signal) {
      const { filters, state } = scope
      const { involvement } = filters
      if (filters.checks) throw unsupported('Forgejo', 'checks')
      if (filters.review) throw unsupported('Forgejo', 'review state')
      if (filters.excludedLabels.length) throw unsupported('Forgejo', 'labels to leave out')
      const viewer = await viewerOf(signal)
      const author = involvement === 'authored' || filters.author === '@me' ? viewer.login : filters.author
      const labels = filters.labels.flat().join(',')
      // Only the issue listing can search, and only the pull listing names reviewers.
      const search = Boolean(scope.text || author || labels)
      if (search && involvement === 'reviewing') throw unsupported('Forgejo', 'review requests together with a search, author, or label')
      const { field, ascending } = pullRequestListQueryOrder(scope.sort)
      const { rows, more } = await pages(scope, async (page) => {
        const { body, more } = await get<ForgejoRequest[]>(project + (search ? '/issues' : '/pulls') + params({
          state: state === 'merged' ? 'closed' : state, page, limit: listPageSize,
          ...(search ? { type: 'pulls', q: scope.text, labels, created_by: author }
            : { sort: field === 'updated' ? 'recentupdate' : ascending ? 'oldest' : undefined }),
        }), signal)
        if (!Array.isArray(body)) throw new RepositoryPullRequestError('Forgejo could not list this repository.')
        return { more, rows: body.flatMap(item => toRequest(item) ?? []).filter(row =>
          (state === 'closed' ? row.status === 'Closed' : state !== 'merged' || row.status === 'Merged')
          && (!filters.draft || (row.status === 'Draft') === (filters.draft === 'only'))
          && (involvement !== 'reviewing' || row.requestedReviewers.some(reviewer => reviewer.name.toLowerCase() === '@' + viewer.login.toLowerCase()))) }
      })
      return { rows: grouped(rows, viewer), more }
    },
    async read(number, signal) {
      const path = project + '/pulls/' + number
      const [{ body }, viewer, { body: settings }, autoMerge, reviews] = await Promise.all([
        get<ForgejoRequest | null>(path, signal), viewerOf(signal),
        get<{ archived?: boolean, permissions?: { push?: boolean }, allow_merge_commits?: boolean, allow_squash_merge?: boolean, allow_rebase?: boolean } | null>(project, signal),
        scheduled(number, signal).catch(() => null),
        get<({ user?: ForgejoUser | null, state?: string, stale?: boolean, dismissed?: boolean, commit_id?: string } | null)[]>(path + '/reviews' + params({ limit: 50 }), signal)
          .then(reply => Array.isArray(reply.body) ? reply.body : [], () => []),
      ])
      const request = toRequest(body)
      if (!request || request.number !== number) throw new RepositoryPullRequestError('This pull request is unavailable to the Forgejo account on this host.')
      const statuses = commitPattern.test(request.head)
        ? await get<{ statuses?: ForgejoStatus[] | null } | null>(project + '/commits/' + request.head + '/status' + params({ limit: 50 }), signal).catch(() => ({ body: null, more: false }))
        : { body: null, more: false }
      const checks = (statuses.body?.statuses ?? []).flatMap(row => row?.context ? [{ id: String(row.id ?? row.context), name: row.context.slice(0, 512),
        status: forgejoStatus(row.status), description: text(row.description), url: link(row.target_url) }] : [])
      const open = request.status === 'Open' || request.status === 'Draft'
      const canWrite = settings?.permissions?.push === true && settings.archived !== true
      const canEdit = settings?.archived !== true && (canWrite || request.author.toLowerCase() === viewer.login.toLowerCase())
      const waiting = checks.some(check => check.status === 'pending')
      const latest = new Map<string, ReviewOutcome>()
      for (const review of reviews) {
        const name = login(review?.user)
        if (!name || !review) continue
        const state = review.state === 'APPROVED' ? 'approved' as const : review.state === 'REQUEST_CHANGES' ? 'changes-requested' as const : null
        if (review.dismissed) latest.delete(name)
        else if (state) latest.set(name, { name: '@' + name, state, label: (state === 'approved' ? 'Approved' : 'Changes requested') + (review.stale ? ' on an earlier commit' : ''), commit: text(review.commit_id) })
      }
      const outcomes = [...latest.values()]
      return snapshot({
        request, viewer, autoMerge: open ? autoMerge : false, checks, checksTruncated: statuses.more, failedJobs: [],
        mergeStatus: !open ? '' : autoMerge ? 'Auto-merge enabled' : request.conflicts && request.status !== 'Draft' ? 'Cannot merge yet' : '',
        methods: [...(settings?.allow_merge_commits === false ? [] : [{ value: 'MERGE' as const, label: 'Merge commit' }]),
          ...(settings?.allow_squash_merge === false ? [] : [{ value: 'SQUASH' as const, label: 'Squash and merge' }]),
          ...(settings?.allow_rebase === false ? [] : [{ value: 'REBASE' as const, label: 'Rebase and merge' }])],
        actions: [...(open && canEdit ? [request.status === 'Draft' ? 'ready' as const : 'draft' as const, 'close' as const] : []),
          ...(request.status === 'Closed' && canEdit ? ['reopen' as const] : [])],
        mergeAction: !open || !canWrite ? null : autoMerge ? 'disable-auto-merge' : request.status === 'Draft' || body!.mergeable !== true ? null
          : waiting ? 'enable-auto-merge' : 'merge',
        outcomes, reviewDecision: !open ? '' : outcomes.some(row => row.state === 'changes-requested') ? 'Changes requested' : outcomes.length ? 'Approved' : '',
      })
    },
    async timeline(number, page, signal) {
      const { body, more } = await get<({ type?: string, body?: string, user?: ForgejoUser | null, created_at?: string } | null)[]>(
        project + '/issues/' + number + '/timeline' + params({ page, limit: detailPageSize }), signal)
      if (!Array.isArray(body)) throw new RepositoryPullRequestError('Forgejo could not load the conversation for this request.')
      return { more, items: body.flatMap((event, index) => event?.type && Object.hasOwn(forgejoEvents, event.type)
        ? [{ id: 'activity-' + index, author: login(event.user), time: text(event.created_at), state: forgejoEvents[event.type]!,
            text: event.type === 'comment' || event.type === 'review' ? text(event.body, 32_768) : '' }] : []) }
    },
    async files(number, page, signal) {
      const path = project + '/pulls/' + number
      const [{ body, more }, diff] = await Promise.all([
        get<{ filename?: string, previous_filename?: string, status?: string, additions?: number, deletions?: number }[]>(path + '/files' + params({ page, limit: detailPageSize }), signal),
        forgejoTeaRequest(repository, path + '.diff', signal, undefined, 'text').then(reply => splitDiff(String(reply.body)), () => new Map<string, string>()),
      ])
      if (!Array.isArray(body)) throw new RepositoryPullRequestError('Forgejo could not load the changed files.')
      return { more, files: body.flatMap(file => typeof file?.filename === 'string' && file.filename ? [{ path: file.filename,
        previousPath: file.previous_filename && file.previous_filename !== file.filename ? file.previous_filename : undefined,
        status: file.status === 'deleted' ? 'removed' : file.status === 'changed' ? 'modified' : text(file.status, 40), additions: count(file.additions) ?? 0, deletions: count(file.deletions) ?? 0,
        patch: diff.get(file.filename)?.slice(0, 1_000_000) ?? '' }] : []) }
    },
    async write(before, action, method, signal) {
      const path = project + '/pulls/' + before.request.number
      const change = (endpoint: string, verb: 'POST' | 'PATCH' | 'DELETE', body: object = {}) => forgejoTeaRequest(repository, endpoint, signal, { method: verb, body, success: [200, 201, 204] })
      if (action === 'merge' || action === 'enable-auto-merge') {
        const { body: settings } = await get<{ default_delete_branch_after_merge?: boolean } | null>(project, signal)
        await change(path + '/merge', 'POST', { Do: { MERGE: 'merge', SQUASH: 'squash', REBASE: 'rebase' }[method ?? 'MERGE'], head_commit_id: before.request.head,
          delete_branch_after_merge: settings?.default_delete_branch_after_merge === true, ...(action === 'enable-auto-merge' && { merge_when_checks_succeed: true }) })
      }
      else if (action === 'disable-auto-merge') await change(path + '/merge', 'DELETE')
      else if (action === 'close' || action === 'reopen') await change(path, 'PATCH', { state: action === 'close' ? 'closed' : 'open' })
      else if (action === 'ready' || action === 'draft') await change(path, 'PATCH', { title: draftTitle(before.request.title, action === 'draft', 'WIP: ') })
      else throw new RepositoryPullRequestError('Forgejo cannot do this.', 400)
    },
  }
}

export function hostedRequests(repository: HostedRequestRepository): Host {
  return repository.tracker === 'gitlab' ? gitLabHost(repository) : forgejoHost(repository)
}

/** Whether the request already is what the action makes it. */
export function hostedActionReached(now: HostedSnapshot, action: LifecycleAction, before: HostedSnapshot['failedJobs'] = []) {
  const { status } = now.request
  switch (action) {
    case 'merge': return status === 'Merged'
    case 'enable-auto-merge': return status === 'Merged' || now.autoMerge === true
    case 'disable-auto-merge': return now.autoMerge === false && status !== 'Merged'
    case 'close': return status === 'Closed'
    case 'reopen': case 'ready': return status === 'Open' || (action === 'reopen' && status === 'Draft')
    case 'draft': return status === 'Draft'
    // A retried job leaves the list, and a new one takes its place.
    case 'retry-jobs': return !before.some(job => now.failedJobs.some(other => other.id === job.id))
    default: return false
  }
}
