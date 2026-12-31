import type { FileChange, Issue, IssueOptions, PullRequest, PullRequestOptions } from '../types'
import type { Logger } from '../utils/logger'
import process from 'node:process'
import { getGitLabApiUrl } from '../utils/endpoints'
import { formatError } from '../utils/errors'

/**
 * Hosting platforms buddy knows about.
 *
 * A name appearing here does not mean it works — {@link IMPLEMENTED_PROVIDERS}
 * is the list that does. Naming the unimplemented ones lets configuration
 * validation reject them with the issue that tracks the work rather than a
 * generic "unknown value", which is the difference between a user filing a
 * duplicate and finding the thread.
 */
export type GitProviderName = 'github' | 'gitlab' | 'bitbucket'

/** Every provider name the type admits, in preference order. */
export const PROVIDER_NAMES: GitProviderName[] = ['github', 'gitlab', 'bitbucket']

/** Providers with a working implementation today. */
export const IMPLEMENTED_PROVIDERS: GitProviderName[] = ['github', 'gitlab', 'bitbucket']

/**
 * Where to follow the work for a provider that is named but not built.
 *
 * Empty now that every named provider is implemented. Kept because the next
 * provider to be planned needs somewhere to point, and a config naming it
 * should link to the thread rather than say "unknown".
 */
export const PROVIDER_TRACKING_ISSUES: Record<string, string> = {}

/**
 * What a provider can actually do.
 *
 * Buddy's feature surface is wider than any single platform's API, so
 * features degrade against these flags instead of assuming GitHub. A caller
 * that checks a flag before calling the matching optional method gets a
 * documented no-op on platforms that lack it; a caller that does not gets a
 * `TypeError`, which is the intended pressure to check.
 */
export interface ProviderCapabilities {
  /**
   * Open and update issues, which the dependency dashboard lives in.
   *
   * Bitbucket Cloud removed its issue tracker in August 2026.
   */
  issues: boolean
  /** Pin an issue to the top of the issue list (`pinIssue`/`unpinIssue`) */
  pinIssues: boolean
  /** Publish a check run against a commit (`createCheckRun`) */
  checkRuns: boolean
  /** Post a review with line-anchored inline comments (`createReview`) */
  inlineReviewComments: boolean
  /** Render ```suggestion blocks that a reviewer can apply in one click */
  reviewSuggestions: boolean
  /** Hand a pull request to a platform-side merge queue (`enableAutoMerge`) */
  nativeAutoMerge: boolean
  /** React to a comment with an emoji (`reactToComment`) */
  commentReactions: boolean
  /** Read CI logs for a failed run (`getWorkflowRunLogs`) */
  ciLogs: boolean
  /**
   * Read and resolve review threads (`listReviewThreads`, `resolveReviewThread`).
   *
   * Separate from `inlineReviewComments`, which only covers *posting* one. A
   * platform can accept a line-anchored comment without modelling the thread
   * it starts, and resolving needs the thread.
   */
  reviewThreads: boolean
  /**
   * Enumerate and re-run CI runs (`listWorkflowRuns`, `rerunWorkflowRun`).
   *
   * Separate from `ciLogs` because reading one run's log and reasoning about
   * a branch's run history are different APIs — GitLab exposes the first
   * against a job and the second against that job's siblings.
   */
  ciRuns: boolean
  /** Request review from a team as well as individuals */
  teamReviewers: boolean
  /** Open a pull request in a draft/WIP state */
  draftPullRequests: boolean
  /** Look up whether a user can write to the repository (`hasWriteAccess`) */
  permissionLookup: boolean
  /** Enumerate and prune buddy's own branches */
  branchHousekeeping: boolean
  /**
   * Apply labels to pull requests and issues.
   *
   * Bitbucket has none. Labels drive grouping, the dashboard and auto-merge
   * conditions, so a caller that needs them has to know they will not stick
   * rather than discover it from a pull request that looks untagged.
   */
  labels: boolean
  /**
   * Reopen a closed pull request (`reopenPullRequest`).
   *
   * Bitbucket cannot: a declined pull request is final there, and the only way
   * back is a new one from the same branch. Callers that reopen must check
   * this rather than assume it.
   */
  reopenPullRequests: boolean
}

/** Capabilities all false, to spread over in a provider that supports few. */
export const NO_CAPABILITIES: ProviderCapabilities = {
  issues: false,
  pinIssues: false,
  checkRuns: false,
  inlineReviewComments: false,
  reviewSuggestions: false,
  nativeAutoMerge: false,
  commentReactions: false,
  ciLogs: false,
  ciRuns: false,
  reviewThreads: false,
  teamReviewers: false,
  draftPullRequests: false,
  permissionLookup: false,
  branchHousekeeping: false,
  reopenPullRequests: false,
  labels: false,
}

/**
 * A review thread as the provider reports it.
 *
 * `authorLogins` rather than a single author because a thread is a
 * conversation: the caller resolving one needs to know who *started* it, and
 * the first login is that person.
 */
export interface ReviewThread {
  /** Provider-side identifier, accepted by `resolveReviewThread` */
  id: string
  /** Whether the thread is already resolved */
  isResolved: boolean
  /** File the thread is anchored to, when it is anchored */
  path?: string
  /** Logins that commented, oldest first */
  authorLogins: string[]
  /** Text of the comment that opened the thread */
  body?: string
  /** Login that resolved the thread, when it is resolved and the platform says */
  resolvedBy?: string
}

/** A comment, as part of a conversation. */
export interface ConversationComment {
  id: number
  author: string
  body: string
}

/**
 * A CI run as the provider reports it.
 *
 * "Run" is GitHub's word. GitLab has pipelines *and* jobs, and this maps onto
 * jobs, because a job is what `getWorkflowRunLogs` reads there — an `id` that
 * could not be handed straight back to that method would be a trap.
 */
export interface WorkflowRun {
  /** Provider-side identifier, accepted by `getWorkflowRunLogs` */
  id: number
  /** Workflow, pipeline or job name */
  name: string
  /** Commit the run was started against */
  headSha: string
  /** Branch the run was started on */
  headBranch: string
  /** Whether the run has finished */
  status: 'queued' | 'in_progress' | 'completed'
  /** How it finished, or `null` while it is still running */
  conclusion: 'success' | 'failure' | 'cancelled' | 'skipped' | null
  /** When the run was created */
  createdAt: Date
}

/** Narrowing for {@link GitProvider.listWorkflowRuns}. */
export interface ListWorkflowRunsOptions {
  /** Only runs in this state */
  status?: WorkflowRun['status']
  /** Most recent runs to return (default 20) */
  limit?: number
}

/** A branch buddy created, as the provider reports it. */
export interface ProviderBranch {
  name: string
  sha: string
  lastCommitDate: Date
}

/** A comment anchored to a line of the diff. */
export interface ReviewComment {
  path: string
  /** Line to attach it to, the last one when there are several */
  line: number
  /** First of the lines it is about, on the same side, when that is not `line` */
  startLine?: number
  side: 'RIGHT' | 'LEFT'
  body: string
}

/** A review to publish on a pull request. */
export interface ReviewSubmission {
  body: string
  event: 'COMMENT' | 'REQUEST_CHANGES' | 'APPROVE'
  /** Line-anchored comments; requires `inlineReviewComments` */
  comments?: ReviewComment[]
  /**
   * Commit that was reviewed. Anchors are only meaningful against it, and a
   * push may have landed while the review ran.
   */
  commitId?: string
}

/** What publishing a review actually achieved. */
export interface ReviewSubmissionResult {
  posted: boolean
  inlineComments: number
  /** Comments the platform would not anchor, for the caller to post elsewhere */
  unplaced?: ReviewComment[]
}

/** Outcome of a check run. */
export interface CheckRunResult {
  conclusion: 'success' | 'failure' | 'neutral'
  title: string
  summary: string
}

/**
 * Everything buddy needs from a hosting platform.
 *
 * The required members are the ones every code-hosting platform has; the
 * optional ones are gated by {@link ProviderCapabilities}. This split is the
 * contract a new provider implements: satisfy the required half and declare
 * honestly which of the optional half you support.
 *
 * @example
 * ```ts
 * const provider = createProvider({ provider: 'github', owner: 'o', name: 'r', token })
 * if (provider.capabilities().pinIssues)
 *   await provider.pinIssue?.(dashboard.number)
 * ```
 */
export interface GitProvider {
  /** What this provider supports; callers gate optional methods on it */
  capabilities: () => ProviderCapabilities

  // -- Branches ------------------------------------------------------------

  /** Whether a branch exists on the remote */
  branchExists: (branchName: string) => Promise<boolean>

  /** Create a branch from a base branch */
  createBranch: (branchName: string, baseBranch: string) => Promise<void>

  /** Delete a branch */
  deleteBranch: (branchName: string) => Promise<void>

  /**
   * Commit files to a branch.
   *
   * Renovate-style: the branch is reset to `baseBranch` and the files applied
   * fresh, so a re-run produces the same tree rather than stacking fixups.
   *
   * Committing to `baseBranch` itself only ever adds a commit. It throws
   * {@link BranchMovedError} when somebody pushed in between.
   */
  commitChanges: (branchName: string, message: string, files: FileChange[], baseBranch?: string) => Promise<void>

  /** File content at a ref, or null when the path does not exist there */
  getFileContent: (path: string, ref: string) => Promise<string | null>

  /** The commit two branches or commits last had in common, or null when there is none */
  getMergeBase?: (base: string, head: string) => Promise<string | null>

  /**
   * Paths a pull request changes. Optional: a provider without it cannot tell
   * whether an existing pull request is missing a lockfile, so it is trusted.
   */
  getPullRequestFiles?: (number: number) => Promise<string[]>

  /** Whether `branch` lacks commits `base` has. Optional, like the above. */
  isBranchBehind?: (branch: string, base: string) => Promise<boolean>

  // -- Pull requests -------------------------------------------------------

  createPullRequest: (options: PullRequestOptions) => Promise<PullRequest>
  /**
   * Pull requests in a state. With `updatedSince`, a platform that can leaves
   * out the ones untouched since then, which spares a large repository dozens
   * of slow pages; others may still be in the answer.
   */
  getPullRequests: (state?: 'open' | 'closed' | 'all', updatedSince?: Date) => Promise<PullRequest[]>
  /**
   * One pull request in any state, as it is now, or null when there is none.
   * Optional: without it, callers look for it in the list.
   */
  getPullRequest?: (prNumber: number) => Promise<PullRequest | null>
  updatePullRequest: (prNumber: number, options: Partial<PullRequestOptions>) => Promise<PullRequest>
  closePullRequest: (prNumber: number) => Promise<void>
  /**
   * Merge a pull request. `expectedHead` refuses the merge when the head has
   * moved on from the commit the caller inspected.
   */
  mergePullRequest: (prNumber: number, strategy?: 'merge' | 'squash' | 'rebase', expectedHead?: string) => Promise<void>

  /** Unified diff of a pull request */
  getPullRequestDiff: (prNumber: number) => Promise<string>

  /** Head commit SHA of a pull request */
  getPullRequestHeadSha: (prNumber: number) => Promise<string>

  /** Post a comment on a pull request */
  createComment: (prNumber: number, comment: string) => Promise<void>

  /**
   * Bodies of the comments and reviews this token's own account wrote on a pull
   * request, oldest first.
   *
   * Authorship is the point: anyone can write a comment that looks like
   * Buddy's, and state read back from a pull request has to be Buddy's own.
   * Optional: without it every review starts from scratch. It throws when the
   * platform could not be asked, because an empty list means there are none.
   */
  listOwnComments?: (prNumber: number) => Promise<string[]>

  /**
   * Comments on an issue or pull request, oldest first.
   *
   * With `threadId`, the comments of that thread in the diff instead.
   */
  listConversation?: (number: number, threadId?: number) => Promise<ConversationComment[]>

  /** Reply in a thread of the diff, addressed by the comment that opened it */
  replyToThread?: (prNumber: number, threadId: number, comment: string) => Promise<void>

  /** Post a comment on an issue (distinct from PRs on GitLab/Bitbucket) */
  createIssueComment?: (issueNumber: number, comment: string) => Promise<void>

  // -- Issues --------------------------------------------------------------

  createIssue: (options: IssueOptions) => Promise<Issue>
  getIssues: (state?: 'open' | 'closed' | 'all') => Promise<Issue[]>
  /** One issue in any state, or null when there is none. Optional, like `getPullRequest`. */
  getIssue?: (issueNumber: number) => Promise<Issue | null>
  updateIssue: (issueNumber: number, options: Partial<IssueOptions>) => Promise<Issue>
  closeIssue: (issueNumber: number) => Promise<void>

  /**
   * Remove an issue from the pinned list.
   *
   * Required rather than capability-gated because unpinning must be safe to
   * call unconditionally during cleanup; a provider without pinning returns
   * `false`. Pinning is the capability-gated direction.
   */
  unpinIssue: (issueNumber: number) => Promise<boolean>

  // -- Capability-gated ----------------------------------------------------

  /** Requires `reopenPullRequests` */
  reopenPullRequest?: (prNumber: number) => Promise<void>

  /** Requires `pinIssues` */
  pinIssue?: (issueNumber: number) => Promise<boolean>

  /** Requires `nativeAutoMerge`; resolves false when the platform refused */
  enableAutoMerge?: (prNumber: number, strategy?: 'merge' | 'squash' | 'rebase') => Promise<boolean>

  /**
   * Take back a merge this token's own account queued with `enableAutoMerge`.
   * One a person queued is theirs and stays.
   *
   * @returns Whether there was one
   */
  cancelAutoMerge?: (prNumber: number) => Promise<boolean>

  /** Aggregate CI state of a pull request's head commit */
  getPullRequestChecksState?: (prNumber: number) => Promise<'success' | 'failure' | 'pending' | 'none'>

  /** Requires `inlineReviewComments` for the `comments` field */
  createReview?: (prNumber: number, review: ReviewSubmission) => Promise<ReviewSubmissionResult>

  /** Requires `checkRuns` */
  createCheckRun?: (name: string, headSha: string, result: CheckRunResult) => Promise<void>

  /** Requires `commentReactions` */
  reactToComment?: (commentId: number, reaction: 'eyes' | '+1' | '-1' | 'rocket' | 'confused', isInDiff?: boolean) => Promise<void>

  /** Requires `permissionLookup` */
  hasWriteAccess?: (username: string) => Promise<boolean>

  /** Requires `ciLogs`; null when logs are unavailable or expired */
  getWorkflowRunLogs?: (runId: number) => Promise<string | null>

  /**
   * Requires `reviewThreads`; threads on a pull request, oldest first.
   *
   * Resolves `[]` rather than throwing when they cannot be read, so a caller
   * tidying up treats an unreadable conversation as nothing to tidy.
   */
  listReviewThreads?: (prNumber: number) => Promise<ReviewThread[]>

  /**
   * Requires `reviewThreads`; resolves false when the platform refused.
   *
   * Takes the pull request as well as the thread because a thread id is only
   * unique within one on GitLab, where resolving addresses a discussion under
   * its merge request rather than a globally-addressable node.
   */
  resolveReviewThread?: (prNumber: number, threadId: string) => Promise<boolean>

  /**
   * Requires `ciRuns`; most recent first.
   *
   * Resolves `[]` rather than throwing when the history cannot be read. The
   * caller asking is deciding whether a failure is pre-existing, and an
   * unreadable history is no evidence either way — raising it as an error
   * would fail a repair run over a question it only asked in passing.
   */
  listWorkflowRuns?: (branch: string, options?: ListWorkflowRunsOptions) => Promise<WorkflowRun[]>

  /**
   * Requires `ciRuns`; resolves false when the platform refused.
   *
   * Re-runs against the run's *original* commit, so this clears a failure that
   * a retry can clear on its own. It is not a way to re-check a commit that
   * has since been repaired — that needs a new run, not this one again.
   */
  rerunWorkflowRun?: (runId: number, failedJobsOnly?: boolean) => Promise<boolean>

  // -- Housekeeping (requires `branchHousekeeping`) -------------------------

  /** Branches buddy created */
  getBuddyBranches?: () => Promise<ProviderBranch[]>

  /** Buddy branches with no open pull request */
  getOrphanedBuddyBranches?: () => Promise<ProviderBranch[]>

  /** Delete orphaned buddy branches older than a cutoff */
  cleanupStaleBranches?: (olderThanDays?: number, dryRun?: boolean) => Promise<{ deleted: string[], failed: string[] }>
}

/** A commit was worked out from a branch that has moved on since. */
export class BranchMovedError extends Error {
  constructor(branch: string) {
    super(`Somebody else changed ${branch} in the meantime`)
    this.name = 'BranchMovedError'
  }
}

/**
 * Whether a commit was refused because the branch takes changes only through
 * pull requests, or from people Buddy is not one of.
 *
 * @param error - What committing threw
 */
export function isProtectedBranchRefusal(error: unknown): boolean {
  return /GH006|GH013|protected branch|rule violations|through a pull request|not allowed to (?:push|commit)|branch restriction|pre-receive hook declined/i
    .test(`${formatError(error)} ${(error as { responseBody?: string })?.responseBody ?? ''}`)
}

/** Raised when configuration names a provider buddy cannot use. */
export class UnsupportedProviderError extends Error {
  constructor(
    message: string,
    public readonly provider: string,
    public readonly trackingIssue?: string,
  ) {
    super(message)
    this.name = 'UnsupportedProviderError'
  }
}

/**
 * Environment variables consulted for each provider's token, in order.
 *
 * The ambient CI token comes first on purpose. It is not a fallback for the
 * buddy token — the two have different jobs: the ambient token attributes
 * pull requests to the CI bot rather than to a human's personal token, while
 * `BUDDY_TOKEN` is passed separately as the *workflow* token for the
 * elevated scopes CI files need. Preferring the personal token here would
 * change who appears to have opened every pull request.
 */
export const PROVIDER_TOKEN_ENV: Record<GitProviderName, string[]> = {
  github: ['GITHUB_TOKEN', 'BUDDY_TOKEN'],
  // Prefer an explicit GITLAB_TOKEN/BUDDY_TOKEN over CI_JOB_TOKEN: GitLab Runner
  // always injects CI_JOB_TOKEN, which cannot open merge requests or authenticate
  // with PRIVATE-TOKEN.
  gitlab: ['GITLAB_TOKEN', 'BUDDY_TOKEN', 'CI_JOB_TOKEN'],
  bitbucket: ['BITBUCKET_TOKEN', 'BUDDY_TOKEN'],
}

/**
 * Resolve a provider's token from the environment.
 *
 * @param provider - Provider name
 * @param env - Environment to read (defaults to `process.env`)
 * @returns The first token found, with the variable it came from
 */
export function resolveProviderToken(
  provider: GitProviderName,
  env: Record<string, string | undefined> = process.env,
): { token: string, source: string } | null {
  for (const name of PROVIDER_TOKEN_ENV[provider] ?? []) {
    const value = env[name]?.trim()
    if (value)
      return { token: value, source: name }
  }

  return null
}

/**
 * Assert a provider name is one buddy can actually use.
 *
 * @param provider - Name from configuration
 * @throws {UnsupportedProviderError} When unknown, or known but not built
 */
export function assertProviderSupported(provider: string): asserts provider is GitProviderName {
  if (IMPLEMENTED_PROVIDERS.includes(provider as GitProviderName))
    return

  const tracking = PROVIDER_TRACKING_ISSUES[provider]
  if (tracking) {
    throw new UnsupportedProviderError(
      `'${provider}' support is not implemented yet — follow ${tracking}. `
      + `Supported today: ${IMPLEMENTED_PROVIDERS.join(', ')}.`,
      provider,
      tracking,
    )
  }

  throw new UnsupportedProviderError(
    `Unknown git provider '${provider}'. Supported: ${IMPLEMENTED_PROVIDERS.join(', ')}.`,
    provider,
  )
}

/** Repository coordinates a provider is built against. */
export interface ProviderConfig {
  provider?: string
  owner: string
  name: string
  token?: string
  /** Token with permission to write CI workflow files, when distinct */
  workflowToken?: string
  /** API base URL override, for self-hosted instances */
  apiUrl?: string
}

/**
 * Build the provider for a repository configuration.
 *
 * @param config - Repository configuration
 * @param options - Logger, environment and checkout-directory overrides
 * @returns A provider bound to the repository
 * @throws {UnsupportedProviderError} When the provider is unknown or unbuilt
 * @throws {Error} When no token can be resolved
 * @example
 * ```ts
 * const provider = await createProvider(config.repository, { logger })
 * const prs = await provider.getPullRequests('open')
 * ```
 */
export async function createProvider(
  config: ProviderConfig,
  options: { logger?: Logger, env?: Record<string, string | undefined>, projectPath?: string } = {},
): Promise<GitProvider> {
  const name = config.provider ?? 'github'
  assertProviderSupported(name)

  const env = options.env ?? process.env
  const token = config.token?.trim() || resolveProviderToken(name, env)?.token
  if (!token) {
    throw new Error(
      `No token for ${name}. Set one of: ${PROVIDER_TOKEN_ENV[name].join(', ')}.`,
    )
  }

  // Imported lazily so a provider's transport dependencies are only loaded
  // when that provider is the one in use.
  switch (name) {
    case 'gitlab': {
      const { GitLabProvider } = await import('./gitlab-provider')
      return new GitLabProvider(token, config.owner, config.name, getGitLabApiUrl(config.apiUrl, env), options.logger, options.projectPath)
    }

    case 'bitbucket': {
      const { BitbucketProvider } = await import('./bitbucket-provider')
      return new BitbucketProvider(token, config.owner, config.name, config.apiUrl, options.logger, options.projectPath)
    }

    case 'github': {
      const { GitHubProvider } = await import('./github-provider')
      const workflowToken = config.workflowToken?.trim() || env.BUDDY_TOKEN?.trim() || undefined

      return new GitHubProvider(
        token,
        config.owner,
        config.name,
        Boolean(workflowToken),
        workflowToken,
        config.apiUrl,
        options.logger,
        options.projectPath,
      )
    }
  }
}

/**
 * Whether a provider supports a capability *and* exposes its method.
 *
 * Checks both because a flag without the method is a provider bug, and acting
 * on the flag alone would turn that bug into a `TypeError` at the call site.
 *
 * @param provider - The provider to interrogate
 * @param capability - Capability flag to check
 * @param method - Method the capability gates
 */
export function supports<K extends keyof GitProvider>(
  provider: GitProvider,
  capability: keyof ProviderCapabilities,
  method: K,
): provider is GitProvider & Required<Pick<GitProvider, K>> {
  return provider.capabilities()[capability] === true && typeof provider[method] === 'function'
}

/**
 * Assert a provider supports a capability, or explain what is missing.
 *
 * Used where the capability *is* the command — `buddy cleanup` on a
 * provider that cannot enumerate branches has nothing to degrade to, so
 * failing with a clear reason beats a `TypeError` or a silent success.
 *
 * @param provider - The provider to interrogate
 * @param capability - Capability flag to require
 * @param method - Method the capability gates
 * @param purpose - What the caller was trying to do
 * @throws {UnsupportedProviderError} When the capability is absent
 */
export function assertSupports<K extends keyof GitProvider>(
  provider: GitProvider,
  capability: keyof ProviderCapabilities,
  method: K,
  purpose: string,
): asserts provider is GitProvider & Required<Pick<GitProvider, K>> {
  if (supports(provider, capability, method))
    return

  throw new UnsupportedProviderError(
    `This provider does not support ${purpose} (missing capability '${capability}').`,
    'unknown',
  )
}
