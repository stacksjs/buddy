import type { FileChange, Issue, IssueOptions, PullRequest, PullRequestOptions } from '../types'
import type { Logger } from '../utils/logger'
import type {
  GitProvider,
  ListWorkflowRunsOptions,
  ProviderBranch,
  ProviderCapabilities,
  ReviewComment,
  ReviewSubmission,
  ReviewSubmissionResult,
  ReviewThread,
  WorkflowRun,
} from './provider'
import process from 'node:process'
import { BranchMovedError } from './provider'
import { getGitLabApiUrl } from '../utils/endpoints'
import { formatError } from '../utils/errors'
import { normalizeRepositoryPath } from '../utils/file-changes'
import { fetchWithTimeout } from '../utils/http'
import { headLine, joinFileDiffs, parseUnifiedDiff } from '../review/diff'
import { withLockFiles } from './lock-files'

/** Lines above the one a comment is on that a GitLab suggestion can replace. */
const MAX_SUGGESTION_LINES_ABOVE = 100

/**
 * Tell GitLab how much a suggestion replaces: it goes by the fence, where
 * GitHub goes by the lines the comment is attached to.
 */
function withSuggestionRange({ body, line, startLine = line }: ReviewComment): string {
  const above = line - startLine
  if (above === 0)
    return body
  return body.replace(/^(`{3,})suggestion$/m, above > MAX_SUGGESTION_LINES_ABOVE ? '$1' : `$1suggestion:-${above}+0`)
}

class GitLabApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
    this.name = 'GitLabApiError'
  }
}
import { getDefaultLogger } from '../utils/logger'
import { isBuddyBranch } from '../utils/branches'

/** GitLab's merge request discussion, as much of it as buddy reads. */
interface GitLabDiscussion {
  id: string
  notes?: Array<{
    author?: { username?: string }
    body?: string
    resolvable?: boolean
    resolved?: boolean
    resolved_by?: { username?: string } | null
    position?: { new_path?: string }
  }>
}

/** GitLab's CI job, as much of it as buddy reads. */
interface GitLabJob {
  id: number
  name?: string
  status?: string
  ref?: string
  created_at?: string
  commit?: { id?: string }
}

/**
 * Map GitLab's job status onto the three run states this codebase uses.
 *
 * `manual` and `skipped` count as finished: nothing further will happen to
 * them without a person, so treating them as pending would leave a caller
 * waiting forever.
 */
function jobStatus(raw: string | undefined): WorkflowRun['status'] {
  if (raw === 'running')
    return 'in_progress'

  if (raw === 'success' || raw === 'failed' || raw === 'canceled' || raw === 'skipped' || raw === 'manual')
    return 'completed'

  return 'queued'
}

/** Map GitLab's job status onto a conclusion, or `null` while unfinished. */
function jobConclusion(raw: string | undefined): WorkflowRun['conclusion'] {
  switch (raw) {
    case 'success': return 'success'
    case 'failed': return 'failure'
    case 'canceled': return 'cancelled'
    case 'skipped':
    case 'manual': return 'skipped'
    default: return null
  }
}

/** GitLab's merge request, as much of it as buddy reads. */
interface GitLabMergeRequest {
  iid: number
  title: string
  description: string | null
  source_branch: string
  target_branch: string
  state: string
  web_url: string
  created_at: string
  updated_at: string
  merged_at: string | null
  closed_at?: string | null
  draft?: boolean
  work_in_progress?: boolean
  sha?: string
  source_project_id?: number
  target_project_id?: number
  author?: { username: string }
  reviewers?: Array<{ username: string }>
  assignees?: Array<{ username: string }>
  labels?: string[]
  merge_when_pipeline_succeeds?: boolean
}

/** GitLab's issue. */
interface GitLabIssue {
  iid: number
  title: string
  description: string | null
  state: string
  web_url: string
  created_at: string
  updated_at: string
  closed_at: string | null
  author?: { username: string }
  assignees?: Array<{ username: string }>
  labels?: string[]
}

/** A branch as GitLab reports it. */
interface GitLabBranch {
  name: string
  commit?: { id: string, committed_date: string }
}

/**
 * GitLab, through the v4 REST API.
 *
 * Terminology is translated at this boundary rather than threaded through the
 * codebase: a merge request is a `PullRequest`, and its `iid` — the
 * project-scoped number a user sees — is the `number`. GitLab also has a
 * global `id`, which is *not* the number in the URL; using it would address
 * the wrong merge request on every project but the first.
 *
 * @example
 * ```ts
 * const provider = new GitLabProvider(token, 'group/sub', 'repo')
 * const mrs = await provider.getPullRequests('open')
 * ```
 */
export class GitLabProvider implements GitProvider {
  private readonly apiUrl: string
  private readonly logger: Logger

  /** URL-encoded project path, which is how v4 addresses a project. */
  private readonly projectId: string

  /** Time between two looks at a rebase that is under way. */
  private readonly rebasePollMs = 1000

  constructor(
    private readonly token: string,
    owner: string,
    repo: string,
    apiUrl?: string,
    logger?: Logger,
    private readonly projectPath: string = process.cwd(),
  ) {
    this.apiUrl = getGitLabApiUrl(apiUrl)
    this.logger = logger ?? getDefaultLogger()
    // A group path may contain slashes (`group/subgroup/repo`), so the whole
    // path is encoded as one segment rather than joined into the URL.
    this.projectId = encodeURIComponent(`${owner}/${repo}`)
  }

  capabilities(): ProviderCapabilities {
    return {
      // GitLab has no issue pinning at all.
      issues: true,
      pinIssues: false,
      // Commit statuses are the closest analogue and are what `createCheckRun`
      // maps onto.
      checkRuns: true,
      inlineReviewComments: true,
      reviewSuggestions: true,
      // Merge-when-pipeline-succeeds.
      nativeAutoMerge: true,
      commentReactions: true,
      ciLogs: true,
      // Jobs, not pipelines — see `listWorkflowRuns`.
      ciRuns: true,
      // Discussions, which GitLab resolves per merge request.
      reviewThreads: true,
      teamReviewers: false,
      draftPullRequests: true,
      permissionLookup: true,
      branchHousekeeping: true,
      reopenPullRequests: true,
      labels: true,
    }
  }

  // -- Transport -----------------------------------------------------------

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    options: { raw?: boolean } = {},
  ): Promise<T> {
    const response = await fetchWithTimeout(`${this.apiUrl}${path}`, {
      method,
      headers: {
        'PRIVATE-TOKEN': this.token,
        'Accept': options.raw ? 'text/plain' : 'application/json',
        'User-Agent': 'buddy',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })

    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new GitLabApiError(`GitLab ${method} ${path} failed: ${response.status} ${detail.slice(0, 200)}`, response.status)
    }

    const text = await response.text()

    // An empty body is a successful response with nothing to say — a 204 from
    // a delete, a 201 from a write endpoint. Parsing it as JSON would make
    // every one of those throw on success.
    if (options.raw)
      return text as T

    return (text.trim() ? JSON.parse(text) : undefined) as T
  }

  /** Fetch all pages of a GitLab list endpoint using the `x-next-page` header. */
  private async collect<T>(path: string, maxPages = 10): Promise<T[]> {
    const items: T[] = []
    let page = 1

    for (let i = 0; i < maxPages; i++) {
      const sep = path.includes('?') ? '&' : '?'
      const response = await fetchWithTimeout(`${this.apiUrl}${path}${sep}per_page=100&page=${page}`, {
        method: 'GET',
        headers: {
          'PRIVATE-TOKEN': this.token,
          'Accept': 'application/json',
          'User-Agent': 'buddy',
        },
      })

      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        throw new GitLabApiError(`GitLab GET ${path} failed: ${response.status} ${detail.slice(0, 200)}`, response.status)
      }

      const text = await response.text()
      const data = text.trim() ? JSON.parse(text) as T[] : []
      if (Array.isArray(data))
        items.push(...data)

      const nextPage = Number(response.headers.get('x-next-page') ?? '')
      if (!Number.isInteger(nextPage) || nextPage <= page || !Array.isArray(data) || data.length === 0)
        break
      page = nextPage
    }

    return items
  }

  /** A request whose 404 is an answer rather than an error. */
  private async optional<T>(method: string, path: string, options: { raw?: boolean } = {}): Promise<T | null> {
    try {
      return await this.request<T>(method, path, undefined, options)
    }
    catch (error) {
      if (error instanceof GitLabApiError && error.status === 404)
        return null
      throw error
    }
  }

  // -- Branches ------------------------------------------------------------

  async branchExists(branchName: string): Promise<boolean> {
    const branch = await this.optional<GitLabBranch>(
      'GET',
      `/projects/${this.projectId}/repository/branches/${encodeURIComponent(branchName)}`,
    )

    return branch !== null
  }

  async createBranch(branchName: string, baseBranch: string): Promise<void> {
    await this.request('POST', `/projects/${this.projectId}/repository/branches`, {
      branch: branchName,
      ref: baseBranch,
    })
  }

  async deleteBranch(branchName: string): Promise<void> {
    await this.request(
      'DELETE',
      `/projects/${this.projectId}/repository/branches/${encodeURIComponent(branchName)}`,
    )
  }

  async commitChanges(
    branchName: string,
    message: string,
    files: FileChange[],
    baseBranch: string = 'main',
  ): Promise<void> {
    if (files.length === 0)
      return

    const complete = await withLockFiles(files, { projectPath: this.projectPath, baseBranch, logger: this.logger })
    const normalized = complete.map(file => ({
      ...file,
      path: normalizeRepositoryPath(file.path),
    }))

    // Each action needs to say whether it creates or updates, and GitLab
    // rejects the whole commit if one is wrong — so existence is resolved
    // against the base rather than assumed from the caller's `type`.
    const actions = (await Promise.all(normalized.map(async (file): Promise<Array<Record<string, unknown>>> => {
      if (file.type === 'delete')
        return [{ action: 'delete', file_path: file.path }]

      const current = await this.readFile(file.path, baseBranch)
      const present = current !== null
      const isEdit = branchName === baseBranch && file.previous !== undefined
      if (isEdit && (current?.content ?? null) !== file.previous)
        throw new BranchMovedError(branchName)

      const isExecutable = current?.isExecutable ?? false
      return [{
        action: present ? 'update' : 'create',
        file_path: file.path,
        content: file.content,
        ...(file.encoding ? { encoding: file.encoding } : {}),
        // GitLab refuses the commit when the file has changed since this one.
        ...(isEdit && current?.lastCommit ? { last_commit_id: current.lastCommit } : {}),
      }, ...(file.executable !== undefined && file.executable !== isExecutable
        ? [{ action: 'chmod', file_path: file.path, execute_filemode: file.executable }]
        : [])]
    }))).flat()

    // Commit atomically without deleting the branch first: deleting a branch
    // destroys open MRs and breaks direct commits onto `baseBranch` (e.g.
    // post-merge changelog/report updates). When `branchName !== baseBranch`,
    // `start_branch` + `force: true` resets the branch from `baseBranch` in a
    // single atomic API call.
    const payload: Record<string, unknown> = {
      branch: branchName,
      commit_message: message,
      actions,
      ...(branchName !== baseBranch ? { start_branch: baseBranch, force: true } : {}),
    }

    try {
      await this.request('POST', `/projects/${this.projectId}/repository/commits`, payload)
    }
    catch (error) {
      if (actions.some(action => 'last_commit_id' in action) && /changed in the meantime|has changed since/i.test(formatError(error)))
        throw new BranchMovedError(branchName)
      throw error
    }
  }

  async getFileContent(path: string, ref: string): Promise<string | null> {
    return (await this.readFile(path, ref))?.content ?? null
  }

  private async readFile(path: string, ref: string): Promise<{ content: string, lastCommit?: string, isExecutable: boolean } | null> {
    const cleanPath = normalizeRepositoryPath(path)
    const file = await this.optional<{ content?: string, encoding?: string, last_commit_id?: string, execute_filemode?: boolean }>(
      'GET',
      `/projects/${this.projectId}/repository/files/${encodeURIComponent(cleanPath)}?ref=${encodeURIComponent(ref)}`,
    )

    if (!file || typeof file.content !== 'string')
      return null

    return {
      content: file.encoding === 'base64' ? Buffer.from(file.content, 'base64').toString('utf-8') : file.content,
      ...(file.last_commit_id ? { lastCommit: file.last_commit_id } : {}),
      isExecutable: file.execute_filemode ?? false,
    }
  }

  async getMergeBase(base: string, head: string): Promise<string | null> {
    const refs = [base, head].map(ref => `refs[]=${encodeURIComponent(ref)}`).join('&')
    const commit = await this.optional<{ id?: string }>('GET', `/projects/${this.projectId}/repository/merge_base?${refs}`)
    return commit?.id ?? null
  }

  // -- Merge requests ------------------------------------------------------

  async createPullRequest(options: PullRequestOptions): Promise<PullRequest> {
    const created = await this.request<GitLabMergeRequest>(
      'POST',
      `/projects/${this.projectId}/merge_requests`,
      {
        source_branch: options.head,
        target_branch: options.base,
        // GitLab marks a draft by prefixing the title, not with a flag.
        title: options.draft
          ? `Draft: ${options.title.replace(/^(?:draft|wip):\s*/i, '')}`
          : options.title,
        description: options.body,
        ...(options.labels?.length ? { labels: options.labels.join(',') } : {}),
        remove_source_branch: true,
      },
    )

    // Reviewers and assignees take user IDs, not usernames, so each is
    // resolved separately and a failure to resolve one is not fatal — a merge
    // request without a reviewer is still a merge request.
    await this.assignPeople(created.iid, options)

    return this.toPullRequest(created)
  }

  private async assignPeople(iid: number, options: PullRequestOptions): Promise<void> {
    const resolve = async (usernames: string[] = []): Promise<number[]> => {
      const ids = await Promise.all(usernames.map(async (username) => {
        const users = await this.optional<Array<{ id: number }>>(
          'GET',
          `/users?username=${encodeURIComponent(username)}`,
        )
        return users?.[0]?.id ?? null
      }))

      return ids.filter((id): id is number => id !== null)
    }

    const [reviewerIds, assigneeIds] = await Promise.all([
      resolve(options.reviewers),
      resolve(options.assignees),
    ])

    if (reviewerIds.length === 0 && assigneeIds.length === 0)
      return

    try {
      await this.request('PUT', `/projects/${this.projectId}/merge_requests/${iid}`, {
        ...(reviewerIds.length ? { reviewer_ids: reviewerIds } : {}),
        ...(assigneeIds.length ? { assignee_ids: assigneeIds } : {}),
      })
    }
    catch (error) {
      this.logger.warn(`⚠️ Could not assign reviewers on !${iid}: ${formatError(error)}`)
    }
  }

  async getPullRequests(state: 'open' | 'closed' | 'all' = 'open', updatedSince?: Date): Promise<PullRequest[]> {
    // GitLab splits closed and merged into distinct states, so "closed" for
    // buddy means both — a merged merge request is not open.
    const query = (state === 'open' ? 'state=opened' : 'state=all')
      + (updatedSince ? `&updated_after=${encodeURIComponent(updatedSince.toISOString())}` : '')
    const all = await this.collect<GitLabMergeRequest>(
      `/projects/${this.projectId}/merge_requests?${query}`,
    )

    const mapped = all.map(mr => this.toPullRequest(mr))

    return state === 'closed' ? mapped.filter(pr => pr.state !== 'open') : mapped
  }

  async getPullRequest(prNumber: number): Promise<PullRequest | null> {
    const mr = await this.optional<GitLabMergeRequest>('GET', `/projects/${this.projectId}/merge_requests/${prNumber}`)
    return mr && this.toPullRequest(mr)
  }

  async updatePullRequest(prNumber: number, options: Partial<PullRequestOptions>): Promise<PullRequest> {
    let title: string | undefined
    if (options.title !== undefined || options.draft !== undefined) {
      let currentTitle = options.title
      let isDraft = options.draft
      if (currentTitle === undefined || isDraft === undefined) {
        const current = await this.request<GitLabMergeRequest>(
          'GET',
          `/projects/${this.projectId}/merge_requests/${prNumber}`,
        )
        const mapped = this.toPullRequest(current)
        if (currentTitle === undefined)
          currentTitle = mapped.title
        if (isDraft === undefined)
          isDraft = mapped.draft
      }
      const stripped = currentTitle.replace(/^(?:draft|wip):\s*/i, '')
      title = isDraft ? `Draft: ${stripped}` : stripped
    }

    const updated = await this.request<GitLabMergeRequest>(
      'PUT',
      `/projects/${this.projectId}/merge_requests/${prNumber}`,
      {
        ...(title !== undefined ? { title } : {}),
        ...(options.body !== undefined ? { description: options.body } : {}),
        ...(options.base !== undefined ? { target_branch: options.base } : {}),
        ...(options.labels !== undefined ? { labels: options.labels.join(',') } : {}),
      },
    )

    return this.toPullRequest(updated)
  }

  async closePullRequest(prNumber: number): Promise<void> {
    await this.request('PUT', `/projects/${this.projectId}/merge_requests/${prNumber}`, {
      state_event: 'close',
    })
  }

  async reopenPullRequest(prNumber: number): Promise<void> {
    await this.request('PUT', `/projects/${this.projectId}/merge_requests/${prNumber}`, {
      state_event: 'reopen',
    })
  }

  async mergePullRequest(
    prNumber: number,
    strategy: 'merge' | 'squash' | 'rebase' = 'squash',
    expectedHead?: string,
  ): Promise<void> {
    const head = strategy === 'rebase' ? await this.rebase(prNumber, expectedHead) : expectedHead
    await this.request('PUT', `/projects/${this.projectId}/merge_requests/${prNumber}/merge`, {
      ...(head ? { sha: head } : {}),
      squash: strategy === 'squash',
      should_remove_source_branch: true,
    })
  }

  /**
   * Put a merge request on top of its target branch.
   *
   * Whether merging it then adds a merge commit is a setting of the project,
   * which a merge request cannot override.
   *
   * @param prNumber - The merge request
   * @param expectedHead - Commit it has to be at to begin with
   * @returns The commit it is at afterwards
   */
  private async rebase(prNumber: number, expectedHead?: string): Promise<string | undefined> {
    const path = `/projects/${this.projectId}/merge_requests/${prNumber}`
    const read = (): Promise<GitLabMergeRequest & { rebase_in_progress?: boolean, merge_error?: string | null, diverged_commits_count?: number }> =>
      this.request('GET', `${path}?include_rebase_in_progress=true&include_diverged_commits_count=true`)
    // Rebasing gives commits new hashes; what they are does not change.
    const listCommits = async (): Promise<string> => JSON.stringify(
      (await this.collect<{ title?: string, author_email?: string, authored_date?: string }>(`${path}/commits`))
        .map(commit => [commit.title, commit.author_email, commit.authored_date]),
    )

    const before = await read()
    if (expectedHead && before.sha !== expectedHead)
      throw new Error(`!${prNumber} moved on from ${expectedHead.slice(0, 7)} and was not merged`)
    if (before.diverged_commits_count === 0)
      return before.sha

    const commits = await listCommits()
    await this.request('PUT', `${path}/rebase`)
    let after = await read()
    for (let attempt = 0; after.rebase_in_progress && attempt < 30; attempt++) {
      await Bun.sleep(this.rebasePollMs)
      after = await read()
    }
    if (after.rebase_in_progress)
      throw new Error(`GitLab is still rebasing !${prNumber}, so it was not merged`)
    if (after.merge_error)
      throw new Error(`GitLab could not rebase !${prNumber}: ${after.merge_error}`)
    if (await listCommits() !== commits)
      throw new Error(`!${prNumber} got other commits while it was rebased and was not merged`)
    return after.sha
  }

  async getPullRequestDiff(prNumber: number): Promise<string> {
    // Without `access_raw_diffs` GitLab leaves out the changes to large files.
    const { changes = [], overflow } = await this.request<{
      overflow?: boolean
      changes?: Array<{
        old_path: string
        new_path: string
        diff?: string
        a_mode?: string
        b_mode?: string
        new_file?: boolean
        deleted_file?: boolean
        renamed_file?: boolean
        collapsed?: boolean
        too_large?: boolean
      }>
    }>('GET', `/projects/${this.projectId}/merge_requests/${prNumber}/changes?access_raw_diffs=true`)
    if (overflow)
      this.logger.warn(`⚠️ !${prNumber} changes more files than GitLab lists, so some are missing from its diff`)

    return joinFileDiffs(changes.map(change => ({
      path: change.new_path,
      previousPath: change.old_path,
      status: change.new_file ? 'added' : change.deleted_file ? 'deleted' : change.renamed_file ? 'renamed' : 'modified',
      patch: change.diff ?? '',
      oldMode: change.a_mode,
      newMode: change.b_mode,
      ...(!change.diff && (change.collapsed || change.too_large) ? { unavailable: 'too large' } : {}),
    })))
  }

  async getPullRequestHeadSha(prNumber: number): Promise<string> {
    const mr = await this.request<GitLabMergeRequest>(
      'GET',
      `/projects/${this.projectId}/merge_requests/${prNumber}`,
    )

    return mr.sha ?? ''
  }

  async createComment(prNumber: number, comment: string): Promise<void> {
    // Issues and merge requests have separate note endpoints and share a
    // number space only by coincidence. The merge request is tried first
    // because that is what callers mean far more often.
    try {
      await this.request('POST', `/projects/${this.projectId}/merge_requests/${prNumber}/notes`, {
        body: comment,
      })
    }
    catch (error) {
      if (!(error instanceof GitLabApiError) || error.status !== 404)
        throw error

      await this.request('POST', `/projects/${this.projectId}/issues/${prNumber}/notes`, {
        body: comment,
      })
    }
  }

  async createIssueComment(issueNumber: number, comment: string): Promise<void> {
    await this.request('POST', `/projects/${this.projectId}/issues/${issueNumber}/notes`, {
      body: comment,
    })
  }

  // -- Issues --------------------------------------------------------------

  async createIssue(options: IssueOptions): Promise<Issue> {
    const created = await this.request<GitLabIssue>('POST', `/projects/${this.projectId}/issues`, {
      title: options.title,
      description: options.body,
      ...(options.labels?.length ? { labels: options.labels.join(',') } : {}),
    })

    return this.toIssue(created)
  }

  async getIssues(state: 'open' | 'closed' | 'all' = 'open'): Promise<Issue[]> {
    const query = state === 'all' ? 'state=all' : `state=${state === 'open' ? 'opened' : 'closed'}`

    const issues = await this.collect<GitLabIssue>(
      `/projects/${this.projectId}/issues?${query}&per_page=100`,
    )

    return issues.map(issue => this.toIssue(issue))
  }

  async getIssue(issueNumber: number): Promise<Issue | null> {
    const issue = await this.optional<GitLabIssue>('GET', `/projects/${this.projectId}/issues/${issueNumber}`)
    return issue && this.toIssue(issue)
  }

  async updateIssue(issueNumber: number, options: Partial<IssueOptions>): Promise<Issue> {
    const updated = await this.request<GitLabIssue>(
      'PUT',
      `/projects/${this.projectId}/issues/${issueNumber}`,
      {
        ...(options.title !== undefined ? { title: options.title } : {}),
        ...(options.body !== undefined ? { description: options.body } : {}),
        ...(options.labels !== undefined ? { labels: options.labels.join(',') } : {}),
      },
    )

    return this.toIssue(updated)
  }

  async closeIssue(issueNumber: number): Promise<void> {
    await this.request('PUT', `/projects/${this.projectId}/issues/${issueNumber}`, {
      state_event: 'close',
    })
  }

  async unpinIssue(_issueNumber: number): Promise<boolean> {
    // GitLab has no issue pinning. Reported rather than thrown, because
    // cleanup calls this unconditionally.
    return false
  }

  // -- Capability-gated ----------------------------------------------------

  async enableAutoMerge(
    prNumber: number,
    strategy: 'merge' | 'squash' | 'rebase' = 'squash',
  ): Promise<boolean> {
    try {
      const head = strategy === 'rebase' ? await this.rebase(prNumber) : undefined
      await this.request('PUT', `/projects/${this.projectId}/merge_requests/${prNumber}/merge`, {
        ...(head ? { sha: head } : {}),
        merge_when_pipeline_succeeds: true,
        squash: strategy === 'squash',
        should_remove_source_branch: true,
      })
      return true
    }
    catch (error) {
      // A project with no pipeline cannot queue a merge; the caller falls back
      // to merging directly once checks pass.
      this.logger.debug(`Could not queue !${prNumber} for auto-merge: ${formatError(error)}`)
      return false
    }
  }

  async cancelAutoMerge(prNumber: number): Promise<boolean> {
    const path = `/projects/${this.projectId}/merge_requests/${prNumber}`
    const mr = await this.request<{ merge_when_pipeline_succeeds?: boolean, merge_user?: { id?: number } | null }>('GET', path)
    if (!mr.merge_when_pipeline_succeeds)
      return false

    const viewer = await this.request<{ id?: number }>('GET', '/user')
    if (!viewer.id || mr.merge_user?.id !== viewer.id)
      return false

    await this.request('POST', `${path}/cancel_merge_when_pipeline_succeeds`)
    return true
  }

  async getPullRequestChecksState(prNumber: number): Promise<'success' | 'failure' | 'pending' | 'none'> {
    try {
      const [mr, pipelines] = await Promise.all([
        this.optional<GitLabMergeRequest>('GET', `/projects/${this.projectId}/merge_requests/${prNumber}`),
        this.optional<Array<{ status: string, sha?: string }>>(
          'GET',
          `/projects/${this.projectId}/merge_requests/${prNumber}/pipelines`,
        ),
      ])

      const list = pipelines ?? []
      if (list.length === 0)
        return 'none'

      // If the MR reports its current head SHA and pipelines carry SHAs, ensure
      // we inspect the pipeline for the current head commit rather than an older push.
      const headSha = mr?.sha
      const latestPipeline = headSha && list.some(p => typeof p.sha === 'string')
        ? list.find(p => p.sha === headSha)
        : list[0]

      if (!latestPipeline)
        return 'pending'

      const latest = latestPipeline.status
      if (latest === 'success')
        return 'success'
      if (['failed', 'canceled'].includes(latest))
        return 'failure'
      // `skipped`, `manual`, in-progress, and unknown states must NOT return
      // `'none'` (which callers treat as "repo has no CI" / green).
      return 'pending'
    }
    catch (error) {
      this.logger.warn(`⚠️ Could not read pipeline state for !${prNumber}: ${formatError(error)}`)
      return 'pending'
    }
  }

  async createReview(prNumber: number, review: ReviewSubmission): Promise<ReviewSubmissionResult> {
    // GitLab has no review object: the body is a note, and inline comments are
    // discussions with position data. Posting the body first means a failure
    // to place an inline comment still leaves the review readable.
    await this.request('POST', `/projects/${this.projectId}/merge_requests/${prNumber}/notes`, {
      body: review.body,
    })

    if (!review.comments?.length)
      return { posted: true, inlineComments: 0, unplaced: [] }

    const versions = await this.optional<Array<{
      head_commit_sha: string
      base_commit_sha: string
      start_commit_sha: string
    }>>('GET', `/projects/${this.projectId}/merge_requests/${prNumber}/versions`)

    const version = versions?.[0]
    if (!version) {
      this.logger.warn('⚠️ Could not resolve diff positions; inline comments were not posted')
      return { posted: true, inlineComments: 0, unplaced: review.comments }
    }

    // GitLab wants the name a file had, and both numbers of a line the merge
    // request leaves alone. Without the diff only comments on added lines fit.
    const diff = await this.getPullRequestDiff(prNumber).catch((error: unknown) => {
      this.logger.debug(`Could not read the diff of !${prNumber}: ${formatError(error)}`)
      return ''
    })
    const files = new Map(parseUnifiedDiff(diff).files.map(file => [file.path, file]))
    const unplaced: ReviewComment[] = []

    for (const comment of review.comments) {
      const file = files.get(comment.path)
      const oldLine = file && headLine(file, comment.line)?.oldLine
      try {
        await this.request('POST', `/projects/${this.projectId}/merge_requests/${prNumber}/discussions`, {
          body: withSuggestionRange(comment),
          position: {
            position_type: 'text',
            base_sha: version.base_commit_sha,
            start_sha: version.start_commit_sha,
            head_sha: version.head_commit_sha,
            new_path: comment.path,
            old_path: file?.previousPath ?? comment.path,
            ...(comment.side === 'RIGHT' ? { new_line: comment.line, old_line: oldLine } : { old_line: comment.line }),
          },
        })
      }
      catch (error) {
        // A position GitLab rejects is one that does not exist in the diff,
        // which is no reason to fail the comments that do have one.
        this.logger.warn(`⚠️ Could not place a comment on ${comment.path}:${comment.line}: ${formatError(error)}`)
        unplaced.push(comment)
      }
    }

    return { posted: true, inlineComments: review.comments.length - unplaced.length, unplaced }
  }

  /**
   * Bodies of the notes this token's account wrote on a merge request, oldest
   * first.
   *
   * @param prNumber - Merge request iid
   */
  async listOwnComments(prNumber: number): Promise<string[]> {
    // A job token has no account. Any other failure says nothing about that, and
    // taking it for a merge request nobody reviewed would post it all again.
    const viewer = await this.request<{ id: number }>('GET', '/user').catch((error: unknown) => {
      if (error instanceof GitLabApiError && [401, 403, 404].includes(error.status))
        return null
      throw error
    })
    if (!viewer) {
      this.logger.warn('⚠️ Could not tell which account this token belongs to, so earlier reviews are not read')
      return []
    }

    // Newest first, so a merge request with more notes than are read loses the
    // oldest rather than the latest.
    const notes = await this.collect<{ body?: string, author?: { id?: number } }>(
      `/projects/${this.projectId}/merge_requests/${prNumber}/notes?order_by=created_at&sort=desc`,
    )
    return notes.filter(note => note.author?.id === viewer.id).map(note => note.body ?? '').reverse()
  }

  async createCheckRun(
    name: string,
    headSha: string,
    result: { conclusion: 'success' | 'failure' | 'neutral', title: string, summary: string },
  ): Promise<void> {
    try {
      await this.request('POST', `/projects/${this.projectId}/statuses/${headSha}`, {
        state: result.conclusion === 'failure' ? 'failed' : 'success',
        name,
        description: result.title.slice(0, 140),
      })
    }
    catch (error) {
      // Commit statuses need `api` scope, which a CI job token may lack; a
      // missing gate result must not fail the run that produced it.
      this.logger.warn(`⚠️ Could not report status ${name}: ${formatError(error)}`)
    }
  }

  async reactToComment(commentId: number, reaction: 'eyes' | '+1' | '-1' | 'rocket' | 'confused'): Promise<void> {
    const emoji: Record<string, string> = {
      'eyes': 'eyes',
      '+1': 'thumbsup',
      '-1': 'thumbsdown',
      'rocket': 'rocket',
      'confused': 'confused',
    }

    try {
      await this.request('POST', `/projects/${this.projectId}/notes/${commentId}/award_emoji`, {
        name: emoji[reaction] ?? 'eyes',
      })
    }
    catch (error) {
      this.logger.debug(`Could not react to note ${commentId}: ${formatError(error)}`)
    }
  }

  async hasWriteAccess(username: string): Promise<boolean> {
    const normalized = username.trim().toLowerCase()
    if (!normalized)
      return false

    try {
      const members = await this.collect<{ username: string, access_level: number }>(
        `/projects/${this.projectId}/members/all?query=${encodeURIComponent(username.trim())}&per_page=100`,
      )

      // 30 is Developer — the level at which a user can push. Anything below
      // that is Reporter or Guest, who cannot.
      return members.some(member => member.username.toLowerCase() === normalized && member.access_level >= 30)
    }
    catch (error) {
      this.logger.debug(`Could not check GitLab write access for ${username}: ${formatError(error)}`)
      return false
    }
  }

  async getWorkflowRunLogs(runId: number): Promise<string | null> {
    // `raw`, because a job trace is plain text. Without it the transport ran
    // `JSON.parse` over the log, threw on the first line that was not JSON —
    // which is every line — and the catch below reported that as "no logs".
    // GitLab declared `ciLogs: true` and could not return one.
    return this.optional<string>('GET', `/projects/${this.projectId}/jobs/${runId}/trace`, { raw: true })
      .catch((error) => {
        this.logger.debug(`Could not read the trace for job ${runId}: ${formatError(error)}`)
        return null
      })
  }

  /**
   * List recent CI jobs for a branch, most recent first.
   *
   * Jobs rather than pipelines, deliberately. `getWorkflowRunLogs` reads a
   * job trace, so returning pipeline ids here would hand callers an `id` that
   * looks interchangeable and is not — the log read would quietly 404, or
   * worse, hit an unrelated job that happens to share the number.
   *
   * GitLab cannot filter `/jobs` by ref, so the branch filter is applied here.
   *
   * @param branch - Branch to list jobs for
   * @param options - State filter and how many jobs to return
   * @returns Jobs, most recent first; `[]` when unreadable
   */
  async listWorkflowRuns(branch: string, options: ListWorkflowRunsOptions = {}): Promise<WorkflowRun[]> {
    const limit = options.limit ?? 20

    try {
      // Over-fetch, because the ref filter is applied client-side and a busy
      // project's most recent jobs may all belong to other branches.
      const jobs = await this.request<GitLabJob[]>(
        'GET',
        `/projects/${this.projectId}/jobs?per_page=${Math.min(limit * 5, 100)}`,
      )

      return (jobs ?? [])
        .filter(job => job.ref === branch)
        .map(job => ({
          id: job.id,
          name: job.name ?? '',
          headSha: job.commit?.id ?? '',
          headBranch: job.ref ?? branch,
          status: jobStatus(job.status),
          conclusion: jobConclusion(job.status),
          createdAt: new Date(job.created_at ?? new Date().toISOString()),
        }))
        .filter(run => !options.status || run.status === options.status)
        .slice(0, limit)
    }
    catch (error) {
      this.logger.debug(`Could not list CI jobs for ${branch}: ${formatError(error)}`)
      return []
    }
  }

  /**
   * Retry a CI job.
   *
   * GitLab retries against the job's original commit, same as GitHub, so this
   * clears a failure a retry can clear on its own rather than re-checking a
   * commit that has since been repaired.
   *
   * @param runId - Job to retry
   * @returns Whether GitLab accepted the request
   */
  async rerunWorkflowRun(runId: number): Promise<boolean> {
    try {
      await this.request('POST', `/projects/${this.projectId}/jobs/${runId}/retry`)
      return true
    }
    catch (error) {
      this.logger.warn(`Could not retry job ${runId}: ${formatError(error)}`)
      return false
    }
  }

  /**
   * List the resolvable discussions on a merge request, oldest first.
   *
   * Only resolvable ones: GitLab returns system notes and plain comments from
   * the same endpoint, and neither can be resolved, so including them would
   * hand a caller threads it can do nothing with.
   *
   * @param prNumber - Merge request iid
   * @returns Threads, oldest first; `[]` when unreadable
   */
  async listReviewThreads(prNumber: number): Promise<ReviewThread[]> {
    try {
      const discussions = await this.collect<GitLabDiscussion>(
        `/projects/${this.projectId}/merge_requests/${prNumber}/discussions?per_page=100`,
      )

      return discussions
        .filter(discussion => (discussion.notes ?? []).some(note => note.resolvable))
        .map(discussion => ({
          id: discussion.id,
          isResolved: (discussion.notes ?? []).every(note => !note.resolvable || note.resolved),
          ...(discussion.notes?.[0]?.position?.new_path
            ? { path: discussion.notes[0].position!.new_path! }
            : {}),
          ...(discussion.notes?.[0]?.body ? { body: discussion.notes[0].body } : {}),
          ...(discussion.notes?.[0]?.resolved && discussion.notes[0].resolved_by?.username
            ? { resolvedBy: discussion.notes[0].resolved_by.username }
            : {}),
          authorLogins: (discussion.notes ?? [])
            .map((note, idx) =>
              typeof note.author?.username === 'string'
                ? note.author.username
                : (idx === 0 ? '' : undefined),
            )
            .filter((login): login is string => typeof login === 'string'),
        }))
    }
    catch (error) {
      this.logger.debug(`Could not read discussions on !${prNumber}: ${formatError(error)}`)
      return []
    }
  }

  /**
   * Mark a discussion resolved.
   *
   * @param prNumber - Merge request iid the discussion belongs to
   * @param threadId - Discussion id
   * @returns Whether GitLab accepted it
   */
  async resolveReviewThread(prNumber: number, threadId: string): Promise<boolean> {
    try {
      await this.request(
        'PUT',
        `/projects/${this.projectId}/merge_requests/${prNumber}/discussions/${encodeURIComponent(threadId)}`,
        { resolved: true },
      )
      return true
    }
    catch (error) {
      this.logger.warn(`Could not resolve discussion ${threadId}: ${formatError(error)}`)
      return false
    }
  }

  // -- Housekeeping --------------------------------------------------------

  async getBuddyBranches(): Promise<ProviderBranch[]> {
    const branches = await this.collect<GitLabBranch>(
      `/projects/${this.projectId}/repository/branches?search=buddy&per_page=100`,
    )

    return branches
      .filter(branch => isBuddyBranch(branch.name))
      .map(branch => ({
        name: branch.name,
        sha: branch.commit?.id ?? '',
        lastCommitDate: branch.commit?.committed_date
          ? new Date(branch.commit.committed_date)
          : new Date(),
      }))
  }

  async getOrphanedBuddyBranches(): Promise<ProviderBranch[]> {
    const [branches, open] = await Promise.all([
      this.getBuddyBranches(),
      this.getPullRequests('open'),
    ])

    const claimed = new Set(open.map(pr => pr.head))

    return branches.filter(branch => !claimed.has(branch.name))
  }

  async cleanupStaleBranches(
    olderThanDays: number = 7,
    dryRun: boolean = false,
  ): Promise<{ deleted: string[], failed: string[] }> {
    const cutoff = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000)
    const stale = (await this.getOrphanedBuddyBranches())
      .filter(branch => branch.lastCommitDate < cutoff)

    if (dryRun)
      return { deleted: stale.map(branch => branch.name), failed: [] }

    const deleted: string[] = []
    const failed: string[] = []

    for (const branch of stale) {
      try {
        await this.deleteBranch(branch.name)
        deleted.push(branch.name)
      }
      catch {
        failed.push(branch.name)
      }
    }

    return { deleted, failed }
  }

  // -- Translation ---------------------------------------------------------

  private toPullRequest(mr: GitLabMergeRequest): PullRequest {
    const isDraft = Boolean(mr.draft ?? mr.work_in_progress) || /^(?:draft|wip):/i.test(mr.title)

    return {
      number: mr.iid,
      // The draft prefix is GitLab's marker, not part of the title a caller
      // set; returning it would make an update round-trip grow `Draft: Draft:`.
      title: mr.title.replace(/^(?:draft|wip):\s*/i, ''),
      body: mr.description ?? '',
      head: mr.source_branch,
      base: mr.target_branch,
      state: mr.state === 'merged' ? 'merged' : mr.state === 'opened' ? 'open' : 'closed',
      url: mr.web_url,
      createdAt: new Date(mr.created_at),
      updatedAt: new Date(mr.updated_at),
      ...(mr.merged_at ? { mergedAt: new Date(mr.merged_at) } : {}),
      ...(mr.closed_at ? { closedAt: new Date(mr.closed_at) } : {}),
      author: mr.author?.username ?? '',
      reviewers: (mr.reviewers ?? []).map(user => user.username),
      assignees: (mr.assignees ?? []).map(user => user.username),
      labels: mr.labels ?? [],
      draft: isDraft,
      ...(mr.source_project_id !== undefined && mr.target_project_id !== undefined
        ? { isFromFork: mr.source_project_id !== mr.target_project_id }
        : {}),
      ...(mr.sha ? { headSha: mr.sha } : {}),
      ...(mr.merge_when_pipeline_succeeds !== undefined ? { isQueuedToMerge: mr.merge_when_pipeline_succeeds } : {}),
    }
  }

  private toIssue(issue: GitLabIssue): Issue {
    return {
      number: issue.iid,
      title: issue.title,
      body: issue.description ?? '',
      state: issue.state === 'closed' ? 'closed' : 'open',
      url: issue.web_url,
      createdAt: new Date(issue.created_at),
      updatedAt: new Date(issue.updated_at),
      ...(issue.closed_at ? { closedAt: new Date(issue.closed_at) } : {}),
      author: issue.author?.username ?? '',
      assignees: (issue.assignees ?? []).map(user => user.username),
      labels: issue.labels ?? [],
    }
  }
}
