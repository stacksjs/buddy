import type { FileChange, Issue, IssueOptions, PullRequest, PullRequestOptions } from '../types'
import type { Logger } from '../utils/logger'
import type {
  GitProvider,
  ProviderBranch,
  ProviderCapabilities,
  ReviewComment,
  ReviewSubmission,
  ReviewSubmissionResult,
} from './provider'
import { Buffer } from 'node:buffer'
import { basename } from 'node:path'
import process from 'node:process'
import { BUDDY_BRANCH_PREFIXES, isBuddyBranch } from '../utils/branches'
import { BranchMovedError } from './provider'
import { formatError } from '../utils/errors'
import { fileChangeBytes, normalizeRepositoryPath } from '../utils/file-changes'
import { fetchWithTimeout } from '../utils/http'
import { getDefaultLogger } from '../utils/logger'
import { withLockFiles } from './lock-files'
import { rebuildBranch } from './rebuild-branch'

class BitbucketApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
    this.name = 'BitbucketApiError'
  }
}

/** An account, the way Bitbucket accepts one. */
type BitbucketAccountRef = { uuid: string } | { account_id: string }

/** Bitbucket's pull request, as much of it as buddy reads. */
interface BitbucketPullRequest {
  id: number
  title: string
  description?: string
  source?: {
    branch?: { name?: string }
    commit?: { hash?: string }
    repository?: { full_name?: string }
  }
  destination?: {
    branch?: { name?: string }
    repository?: { full_name?: string }
  }
  state: string
  links?: { html?: { href?: string } }
  created_on: string
  updated_on: string
  author?: { nickname?: string, display_name?: string, uuid?: string, account_id?: string }
  reviewers?: Array<{ nickname?: string, display_name?: string, uuid?: string, account_id?: string }>
}

/** Bitbucket's issue, from the optional issue tracker. */
interface BitbucketIssue {
  id: number
  title: string
  content?: { raw?: string }
  state: string
  links?: { html?: { href?: string } }
  created_on: string
  updated_on: string
  reporter?: { nickname?: string, display_name?: string }
  kind?: string
}

/** A paginated Bitbucket response. */
interface Paged<T> {
  values?: T[]
  next?: string
}

/**
 * Bitbucket Cloud, through the 2.0 REST API.
 *
 * The most capability-constrained provider, and deliberately honest about it:
 * Bitbucket has no check runs, no merge queue, no issue pinning and no
 * reactions. Those flags are `false`, and every call site already gates on
 * them — a feature that cannot work here degrades with a note rather than
 * failing halfway through a run.
 *
 * It no longer has an issue tracker either: Atlassian removed it, API included,
 * on 20 August 2026. The issue methods remain for the interface and fail there.
 *
 * @example
 * ```ts
 * const provider = new BitbucketProvider(token, 'workspace', 'repo')
 * ```
 */
export class BitbucketProvider implements GitProvider {
  private readonly apiUrl: string
  private readonly logger: Logger
  private readonly slug: string

  constructor(
    private readonly token: string,
    private readonly workspace: string,
    repo: string,
    apiUrl?: string,
    logger?: Logger,
    private readonly projectPath: string = process.cwd(),
  ) {
    this.apiUrl = (apiUrl ?? 'https://api.bitbucket.org/2.0').replace(/\/+$/, '')
    this.logger = logger ?? getDefaultLogger()
    this.slug = `${encodeURIComponent(workspace)}/${encodeURIComponent(repo)}`
  }

  capabilities(): ProviderCapabilities {
    return {
      issues: false,
      pinIssues: false,
      // Bitbucket has commit statuses ("build statuses"), which is what
      // `createCheckRun` maps onto.
      checkRuns: true,
      inlineReviewComments: true,
      // Bitbucket renders no suggestion blocks a reviewer can apply.
      reviewSuggestions: false,
      nativeAutoMerge: false,
      commentReactions: false,
      ciLogs: false,
      // Bitbucket Pipelines is a separate product with its own API surface,
      // and this provider reads none of it.
      ciRuns: false,
      // Bitbucket resolves comment threads in its own UI only; the API
      // exposes no way to mark one resolved.
      reviewThreads: false,
      teamReviewers: false,
      // Bitbucket has no draft state at all.
      draftPullRequests: false,
      permissionLookup: true,
      branchHousekeeping: true,
      reopenPullRequests: false,
      labels: false,
    }
  }

  // -- Transport -----------------------------------------------------------

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    options: { raw?: boolean, form?: Record<string, string> | URLSearchParams | FormData } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      Accept: options.raw ? 'text/plain' : 'application/json',
      'User-Agent': 'buddy',
    }

    let payload: string | FormData | undefined

    if (options.form instanceof FormData) {
      // fetch sets the content type itself, with the boundary it picked.
      payload = options.form
    }
    else if (options.form) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded'
      payload = options.form instanceof URLSearchParams
        ? options.form.toString()
        : new URLSearchParams(options.form).toString()
    }
    else if (body) {
      headers['Content-Type'] = 'application/json'
      payload = JSON.stringify(body)
    }

    const response = await fetchWithTimeout(`${this.apiUrl}${path}`, {
      method,
      headers,
      ...(payload ? { body: payload } : {}),
    })

    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new BitbucketApiError(`Bitbucket ${method} ${path} failed: ${response.status} ${detail.slice(0, 200)}`, response.status)
    }

    const text = await response.text()

    // An empty body is a successful response with nothing to say — a 204 from
    // a delete, a 201 from a write endpoint. Parsing it as JSON would make
    // every one of those throw on success.
    if (options.raw)
      return text as T

    return (text.trim() ? JSON.parse(text) : undefined) as T
  }

  /** A request whose 404 is an answer rather than an error. */
  private async optional<T>(method: string, path: string): Promise<T | null> {
    try {
      return await this.request<T>(method, path)
    }
    catch (error) {
      if (error instanceof BitbucketApiError && error.status === 404)
        return null
      throw error
    }
  }

  /** Walk every page of a paginated collection. */
  private async collect<T>(path: string, maxPages = 10): Promise<T[]> {
    const values: T[] = []
    const baseUrl = new URL(this.apiUrl)
    const baseOrigin = baseUrl.origin
    const basePath = baseUrl.pathname.replace(/\/$/, '')
    let next: string | undefined = `${this.apiUrl}${path}`

    for (let page = 0; page < maxPages && next; page++) {
      let nextPath: string
      try {
        const parsed = new URL(next, this.apiUrl)
        // Always validate origin via URL parsing so a prefix collision like
        // `https://bb.corp.evil.com` can never leak the Bearer token.
        if (parsed.origin !== baseOrigin)
          break
        if (basePath && parsed.pathname !== basePath && !parsed.pathname.startsWith(`${basePath}/`))
          break
        nextPath = basePath
          ? `${parsed.pathname.slice(basePath.length)}${parsed.search}`
          : `${parsed.pathname}${parsed.search}`
        if (!nextPath.startsWith('/'))
          break
      }
      catch {
        break
      }

      const response: Paged<T> | null = await this.optional<Paged<T>>('GET', nextPath)
      if (!response)
        break

      values.push(...(response.values ?? []))
      next = response.next
    }

    return values
  }

  // -- Branches ------------------------------------------------------------

  async branchExists(branchName: string): Promise<boolean> {
    const branch = await this.optional<unknown>(
      'GET',
      `/repositories/${this.slug}/refs/branches/${encodeURIComponent(branchName)}`,
    )

    return branch !== null
  }

  async createBranch(branchName: string, baseBranch: string): Promise<void> {
    await this.request('POST', `/repositories/${this.slug}/refs/branches`, {
      name: branchName,
      target: { hash: baseBranch },
    })
  }

  async deleteBranch(branchName: string): Promise<void> {
    await this.request(
      'DELETE',
      `/repositories/${this.slug}/refs/branches/${encodeURIComponent(branchName)}`,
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

    const baseHead = await this.headOf(baseBranch)
    const existingHead = branchName === baseBranch ? null : await this.headOf(branchName)
    if (existingHead && existingHead !== baseHead) {
      // `/src` only adds to the tip of a branch, and nothing in the API moves one.
      const isPushed = await rebuildBranch({
        projectPath: this.projectPath,
        branchName,
        expectedHead: existingHead,
        baseBranch,
        message,
        files: normalized,
        auth: this.gitAuth(),
        logger: this.logger,
      }).catch((error) => {
        throw new Error(`Could not rebuild ${branchName} from ${baseBranch}. This needs a checkout of the repository and a token that may push. ${formatError(error)}`)
      })
      if (isPushed)
        this.logger.info(`✅ Recreated ${branchName} from ${baseBranch}: ${message}`)
      return
    }

    const parentHead = existingHead ?? baseHead
    // Bitbucket's `/src` endpoint creates the branch implicitly when `parents`
    // names a commit on the base. Prefixing file paths with `/` avoids
    // collisions with reserved form keys (`message`, `branch`, `parents`, `files`).
    // Binary content does not survive URL encoding, so it goes as a form upload.
    const params = normalized.some(file => file.encoding) ? new FormData() : new URLSearchParams()
    params.append('message', message)
    params.append('branch', branchName)

    for (const file of normalized) {
      if (file.type === 'delete')
        params.append('files', file.path)
      else if (file.encoding && params instanceof FormData)
        params.append(`/${file.path}`, new Blob([fileChangeBytes(file)]), basename(file.path))
      else
        params.append(`/${file.path}`, file.content)
    }

    if (parentHead)
      params.append('parents', parentHead)

    // The commit names its parent, so what is compared here is what it builds on.
    for (const file of branchName === baseBranch ? normalized : []) {
      if (file.previous !== undefined && await this.getFileContent(file.path, parentHead ?? baseBranch) !== file.previous)
        throw new BranchMovedError(branchName)
    }

    await this.request('POST', `/repositories/${this.slug}/src`, undefined, {
      form: params,
    })
  }

  /**
   * `git -c` arguments that authenticate with this token.
   *
   * Pipelines reaches the repository through a proxy of its own, over plain
   * http, and the https key leaves that alone.
   */
  private gitAuth(): string[] {
    const credentials = Buffer.from(`x-token-auth:${this.token}`).toString('base64')
    const key = 'http.https://bitbucket.org/.extraheader'
    return ['-c', `${key}=`, '-c', `${key}=AUTHORIZATION: basic ${credentials}`]
  }

  /** Head commit hash of a branch. */
  private async headOf(branch: string): Promise<string | null> {
    const ref = await this.optional<{ target?: { hash?: string } }>(
      'GET',
      `/repositories/${this.slug}/refs/branches/${encodeURIComponent(branch)}`,
    )

    return ref?.target?.hash ?? null
  }

  async getFileContent(path: string, ref: string): Promise<string | null> {
    // File content comes back as the file, not as JSON wrapping it — reading
    // it through the ordinary JSON path turns every text file into a parse
    // error and every parse error into a missing file.
    try {
      const cleanPath = normalizeRepositoryPath(path)
      const encodedPath = cleanPath.split('/').map(segment => encodeURIComponent(segment)).join('/')
      return await this.request<string>(
        'GET',
        `/repositories/${this.slug}/src/${encodeURIComponent(ref)}/${encodedPath}`,
        undefined,
        { raw: true },
      )
    }
    catch (error) {
      if (error instanceof BitbucketApiError && error.status === 404)
        return null
      throw error
    }
  }

  async getMergeBase(base: string, head: string): Promise<string | null> {
    const commit = await this.request<{ hash?: string }>(
      'GET',
      `/repositories/${this.slug}/merge-base/${encodeURIComponent(`${base}..${head}`)}`,
    )
    return commit?.hash ?? null
  }

  // -- Pull requests -------------------------------------------------------

  async createPullRequest(options: PullRequestOptions): Promise<PullRequest> {
    // Bitbucket has no draft state and no labels. Both are dropped rather
    // than approximated — a "[Draft]" title prefix nothing understands is
    // worse than an honest absence.
    if (options.draft)
      this.logger.debug('Bitbucket has no draft pull requests; opening as ready')

    const reviewers = await this.resolveReviewers(options.reviewers ?? [])
    const open = (withReviewers: BitbucketAccountRef[]): Promise<BitbucketPullRequest> => this.request<BitbucketPullRequest>(
      'POST',
      `/repositories/${this.slug}/pullrequests`,
      {
        title: options.title,
        description: options.body,
        source: { branch: { name: options.head } },
        destination: { branch: { name: options.base } },
        close_source_branch: true,
        ...(withReviewers.length > 0 ? { reviewers: withReviewers } : {}),
      },
    )

    const created = await open(reviewers).catch((error) => {
      // One reviewer it does not accept, such as the author, refuses the whole
      // pull request. The update matters more than who is asked about it.
      if (reviewers.length === 0 || !(error instanceof BitbucketApiError) || error.status !== 400)
        throw error
      this.logger.warn(`⚠️ Bitbucket refused the pull request with its reviewers; opening it without them: ${formatError(error)}`)
      return open([])
    })

    return this.toPullRequest(created)
  }

  /**
   * Turn configured reviewers into the accounts Bitbucket accepts.
   *
   * It identifies people by uuid or account ID only. Anything else is looked
   * up among the workspace's members by nickname.
   */
  private async resolveReviewers(reviewers: string[]): Promise<BitbucketAccountRef[]> {
    const isUuid = (value: string): boolean => /^\{[\da-f-]{36}\}$/i.test(value)
    const isAccountId = (value: string): boolean => /^(?:\d+:[\da-f-]{36}|[\da-f]{24})$/i.test(value)
    const names = reviewers.filter(value => !isUuid(value) && !isAccountId(value))
    const members = names.length === 0
      ? []
      : await this.collect<{ user?: { nickname?: string, uuid?: string } }>(`/workspaces/${encodeURIComponent(this.workspace)}/members?pagelen=100`)
        .catch((error) => {
          this.logger.warn(`⚠️ Could not list the workspace's members to find reviewers: ${formatError(error)}`)
          return []
        })

    return reviewers.flatMap((reviewer): BitbucketAccountRef[] => {
      if (isUuid(reviewer))
        return [{ uuid: reviewer }]
      if (isAccountId(reviewer))
        return [{ account_id: reviewer }]
      const matches = members.filter(({ user }) => user?.uuid && user.nickname?.toLowerCase() === reviewer.toLowerCase())
      // Nicknames are not unique, and asking the wrong person is worse than nobody.
      if (matches.length === 1)
        return [{ uuid: matches[0]!.user!.uuid! }]
      this.logger.warn(`⚠️ ${matches.length === 0 ? 'No' : 'More than one'} workspace member is called ${reviewer}; use their account ID to request a review`)
      return []
    })
  }

  async getPullRequests(state: 'open' | 'closed' | 'all' = 'open'): Promise<PullRequest[]> {
    const states = state === 'open'
      ? ['OPEN']
      : state === 'closed'
        ? ['MERGED', 'DECLINED', 'SUPERSEDED']
        : ['OPEN', 'MERGED', 'DECLINED', 'SUPERSEDED']

    const query = states.map(value => `state=${value}`).join('&')
    const all = await this.collect<BitbucketPullRequest>(
      `/repositories/${this.slug}/pullrequests?${query}&pagelen=50`,
    )

    return all.map(pr => this.toPullRequest(pr))
  }

  async getPullRequest(prNumber: number): Promise<PullRequest | null> {
    const pr = await this.optional<BitbucketPullRequest>('GET', `/repositories/${this.slug}/pullrequests/${prNumber}`)
    return pr && this.toPullRequest(pr)
  }

  async updatePullRequest(prNumber: number, options: Partial<PullRequestOptions>): Promise<PullRequest> {
    // Bitbucket Cloud's PUT /pullrequests/{id} requires `title` and replaces
    // `reviewers` when omitted, so always read the current PR to preserve them.
    const current = await this.request<BitbucketPullRequest>(
      'GET',
      `/repositories/${this.slug}/pullrequests/${prNumber}`,
    )
    const title = options.title ?? current.title
    const preservedReviewers = (current.reviewers ?? [])
      .map(reviewer => reviewer.uuid ? { uuid: reviewer.uuid } : reviewer.account_id ? { account_id: reviewer.account_id } : null)
      .filter((r): r is BitbucketAccountRef => r !== null)

    const updated = await this.request<BitbucketPullRequest>(
      'PUT',
      `/repositories/${this.slug}/pullrequests/${prNumber}`,
      {
        title,
        ...(options.body !== undefined ? { description: options.body } : {}),
        ...(options.base !== undefined ? { destination: { branch: { name: options.base } } } : {}),
        ...(preservedReviewers.length > 0 ? { reviewers: preservedReviewers } : {}),
      },
    )

    return this.toPullRequest(updated)
  }

  async closePullRequest(prNumber: number): Promise<void> {
    await this.request('POST', `/repositories/${this.slug}/pullrequests/${prNumber}/decline`)
  }

  async reopenPullRequest(prNumber: number): Promise<void> {
    // Bitbucket cannot reopen a declined pull request through the API. Failing
    // loudly beats a silent no-op that leaves a caller believing the pull
    // request is open again.
    throw new Error(
      `Bitbucket cannot reopen declined pull request #${prNumber}; open a new one from the same branch.`,
    )
  }

  async mergePullRequest(
    prNumber: number,
    strategy: 'merge' | 'squash' | 'rebase' = 'squash',
    expectedHead?: string,
  ): Promise<void> {
    // The merge endpoint takes no commit to pin to, so compare just before.
    if (expectedHead) {
      const head = await this.getPullRequestHeadSha(prNumber)
      if (head !== expectedHead)
        throw new Error(`Pull request #${prNumber} moved from ${expectedHead} to ${head} since it was checked`)
    }

    const strategies: Record<string, string> = {
      merge: 'merge_commit',
      squash: 'squash',
      rebase: 'fast_forward',
    }

    await this.request('POST', `/repositories/${this.slug}/pullrequests/${prNumber}/merge`, {
      merge_strategy: strategies[strategy] ?? 'squash',
      close_source_branch: true,
    })
  }

  async getPullRequestDiff(prNumber: number): Promise<string> {
    return await this.request<string>(
      'GET',
      `/repositories/${this.slug}/pullrequests/${prNumber}/diff`,
      undefined,
      { raw: true },
    )
  }

  async getPullRequestHeadSha(prNumber: number): Promise<string> {
    const pr = await this.request<BitbucketPullRequest>(
      'GET',
      `/repositories/${this.slug}/pullrequests/${prNumber}`,
    )

    return pr.source?.commit?.hash ?? ''
  }

  async createComment(prNumber: number, comment: string): Promise<void> {
    await this.request('POST', `/repositories/${this.slug}/pullrequests/${prNumber}/comments`, {
      content: { raw: comment },
    })
  }

  // -- Issues --------------------------------------------------------------

  async createIssue(options: IssueOptions): Promise<Issue> {
    const created = await this.request<BitbucketIssue>('POST', `/repositories/${this.slug}/issues`, {
      title: options.title,
      content: { raw: options.body },
      kind: 'task',
    })

    return this.toIssue(created)
  }

  async getIssues(state: 'open' | 'closed' | 'all' = 'open'): Promise<Issue[]> {
    // Bitbucket's issue tracker is optional per repository. A repository with
    // it disabled answers 404, which is not an error — there are simply no
    // issues.
    const issues = await this.collect<BitbucketIssue>(
      `/repositories/${this.slug}/issues?pagelen=50`,
    )

    const mapped = issues.map(issue => this.toIssue(issue))

    return state === 'all' ? mapped : mapped.filter(issue => issue.state === state)
  }

  async getIssue(issueNumber: number): Promise<Issue | null> {
    const issue = await this.optional<BitbucketIssue>('GET', `/repositories/${this.slug}/issues/${issueNumber}`)
    return issue && this.toIssue(issue)
  }

  async updateIssue(issueNumber: number, options: Partial<IssueOptions>): Promise<Issue> {
    const updated = await this.request<BitbucketIssue>(
      'PUT',
      `/repositories/${this.slug}/issues/${issueNumber}`,
      {
        ...(options.title !== undefined ? { title: options.title } : {}),
        ...(options.body !== undefined ? { content: { raw: options.body } } : {}),
      },
    )

    return this.toIssue(updated)
  }

  async closeIssue(issueNumber: number): Promise<void> {
    await this.request('PUT', `/repositories/${this.slug}/issues/${issueNumber}`, {
      state: 'closed',
    })
  }

  async unpinIssue(_issueNumber: number): Promise<boolean> {
    return false
  }

  // -- Capability-gated ----------------------------------------------------

  async getPullRequestChecksState(prNumber: number): Promise<'success' | 'failure' | 'pending' | 'none'> {
    try {
      const sha = await this.getPullRequestHeadSha(prNumber)
      if (!sha)
        return 'none'

      const statuses = await this.collect<{ state?: string }>(
        `/repositories/${this.slug}/commit/${sha}/statuses?pagelen=50`,
      )

      if (statuses.length === 0)
        return 'none'

      if (statuses.some(status => status.state === 'FAILED' || status.state === 'STOPPED'))
        return 'failure'
      if (statuses.some(status => status.state === 'INPROGRESS'))
        return 'pending'
      if (statuses.every(status => status.state === 'SUCCESSFUL'))
        return 'success'

      return 'pending'
    }
    catch (error) {
      this.logger.warn(`⚠️ Could not read build status for PR #${prNumber}: ${formatError(error)}`)
      return 'pending'
    }
  }

  async createReview(prNumber: number, review: ReviewSubmission): Promise<ReviewSubmissionResult> {
    // Bitbucket has no review object: the summary is a comment, and inline
    // comments are comments with an `inline` anchor.
    await this.createComment(prNumber, review.body)

    if (!review.comments?.length)
      return { posted: true, inlineComments: 0, unplaced: [] }

    const unplaced: ReviewComment[] = []

    for (const comment of review.comments) {
      try {
        await this.request('POST', `/repositories/${this.slug}/pullrequests/${prNumber}/comments`, {
          content: { raw: comment.body },
          inline: {
            path: comment.path,
            // `to` anchors on the new file, `from` on the old one.
            ...(comment.side === 'RIGHT'
              ? { to: comment.line, start_to: comment.startLine }
              : { from: comment.line, start_from: comment.startLine }),
          },
        })
      }
      catch (error) {
        this.logger.warn(`⚠️ Could not place a comment on ${comment.path}:${comment.line}: ${formatError(error)}`)
        unplaced.push(comment)
      }
    }

    return { posted: true, inlineComments: review.comments.length - unplaced.length, unplaced }
  }

  /**
   * Bodies of the comments this token's account wrote on a pull request, oldest
   * first.
   *
   * @param prNumber - Pull request to read
   */
  async listOwnComments(prNumber: number): Promise<string[]> {
    // A repository's own token has no account. Any other failure says nothing
    // about that, and taking it for a pull request nobody reviewed would post it all again.
    const viewer = await this.request<{ uuid?: string }>('GET', '/user').catch((error: unknown) => {
      if (error instanceof BitbucketApiError && [401, 403, 404].includes(error.status))
        return null
      throw error
    })
    if (!viewer?.uuid) {
      this.logger.warn('⚠️ Could not tell which account this token belongs to, so earlier reviews are not read')
      return []
    }

    // Newest first, so a pull request with more comments than are read loses
    // the oldest rather than the latest.
    const comments = await this.collect<{ content?: { raw?: string }, user?: { uuid?: string } }>(
      `/repositories/${this.slug}/pullrequests/${prNumber}/comments?sort=-created_on&pagelen=100`,
    )
    return comments
      .filter(comment => comment.user?.uuid === viewer.uuid)
      .map(comment => comment.content?.raw ?? '')
      .reverse()
  }

  async createCheckRun(
    name: string,
    headSha: string,
    result: { conclusion: 'success' | 'failure' | 'neutral', title: string, summary: string },
  ): Promise<void> {
    try {
      await this.request('POST', `/repositories/${this.slug}/commit/${headSha}/statuses/build`, {
        key: name.replace(/[^\w-]/g, '-').slice(0, 40),
        state: result.conclusion === 'failure' ? 'FAILED' : 'SUCCESSFUL',
        name: result.title.slice(0, 100),
        description: result.summary.slice(0, 300),
        url: 'https://buddy.sh',
      })
    }
    catch (error) {
      this.logger.warn(`⚠️ Could not report build status ${name}: ${formatError(error)}`)
    }
  }

  async createIssueComment(issueNumber: number, comment: string): Promise<void> {
    await this.request('POST', `/repositories/${this.slug}/issues/${issueNumber}/comments`, {
      content: { raw: comment },
    })
  }

  async hasWriteAccess(username: string): Promise<boolean> {
    const target = username.trim()
    if (!target)
      return false

    try {
      const entries = await this.collect<{
        permission?: string
        user?: { account_id?: string, uuid?: string, nickname?: string }
      }>(
        `/repositories/${this.slug}/permissions-config/users?pagelen=50`,
      )
      // Prefer immutable Bitbucket identifiers (`account_id` / `uuid`), falling
      // back to `nickname` only when neither immutable identifier is present.
      const entry = entries.find(value =>
        (value.user?.account_id && value.user.account_id === target)
        || (value.user?.uuid && value.user.uuid === target)
        || (!value.user?.account_id && !value.user?.uuid && value.user?.nickname === target),
      )
      return entry?.permission === 'write' || entry?.permission === 'admin'
    }
    catch (error) {
      this.logger.debug(`Could not check Bitbucket write access for ${username}: ${formatError(error)}`)
      return false
    }
  }

  // -- Housekeeping --------------------------------------------------------

  async getBuddyBranches(): Promise<ProviderBranch[]> {
    const filter = BUDDY_BRANCH_PREFIXES.map(prefix => `name ~ "${prefix}"`).join(' OR ')
    const branches = await this.collect<{
      name?: string
      target?: { hash?: string, date?: string }
    }>(`/repositories/${this.slug}/refs/branches?q=${encodeURIComponent(filter)}&pagelen=50`)

    return branches
      .filter(branch => isBuddyBranch(branch.name))
      .map(branch => ({
        name: branch.name!,
        sha: branch.target?.hash ?? '',
        lastCommitDate: branch.target?.date ? new Date(branch.target.date) : new Date(),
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

  private toPullRequest(pr: BitbucketPullRequest): PullRequest {
    const state = pr.state === 'MERGED'
      ? 'merged'
      : pr.state === 'OPEN' ? 'open' : 'closed'

    return {
      number: pr.id,
      title: pr.title,
      body: pr.description ?? '',
      head: pr.source?.branch?.name ?? '',
      base: pr.destination?.branch?.name ?? '',
      state,
      url: pr.links?.html?.href ?? '',
      createdAt: new Date(pr.created_on),
      updatedAt: new Date(pr.updated_on),
      // Bitbucket records no merge timestamp separate from the last update, so
      // the update time is the closest true statement available.
      ...(state === 'merged' ? { mergedAt: new Date(pr.updated_on) } : {}),
      author: pr.author?.nickname ?? pr.author?.display_name ?? '',
      reviewers: (pr.reviewers ?? [])
        .map(user => user.nickname ?? user.display_name ?? '')
        .filter(Boolean),
      assignees: [],
      // Bitbucket pull requests have no labels.
      labels: [],
      draft: false,
      ...(pr.source?.repository?.full_name && pr.destination?.repository?.full_name
        ? {
            isFromFork: pr.source.repository.full_name.toLowerCase()
              !== pr.destination.repository.full_name.toLowerCase(),
          }
        : {}),
      ...(pr.source?.commit?.hash ? { headSha: pr.source.commit.hash } : {}),
    }
  }

  private toIssue(issue: BitbucketIssue): Issue {
    // Bitbucket has several closed-ish states; anything not actively open is
    // closed for buddy's purposes.
    const isOpen = ['new', 'open', 'on hold'].includes(issue.state)

    return {
      number: issue.id,
      title: issue.title,
      body: issue.content?.raw ?? '',
      state: isOpen ? 'open' : 'closed',
      url: issue.links?.html?.href ?? '',
      createdAt: new Date(issue.created_on),
      updatedAt: new Date(issue.updated_on),
      ...(isOpen ? {} : { closedAt: new Date(issue.updated_on) }),
      author: issue.reporter?.nickname ?? issue.reporter?.display_name ?? '',
      assignees: [],
      labels: [],
    }
  }
}
