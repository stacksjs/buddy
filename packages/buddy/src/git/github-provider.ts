import type { FileChange, Issue, IssueOptions, PullRequest, PullRequestOptions } from '../types'
import type { Logger } from '../utils/logger'
import type { Worktree } from '../utils/worktree'
import type {
  ConversationComment,
  GitProvider,
  ListWorkflowRunsOptions,
  ProviderCapabilities,
  ReviewComment,
  ReviewSubmission,
  ReviewSubmissionResult,
  ReviewThread,
  WorkflowRun,
} from './provider'
import { BranchMovedError } from './provider'
import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import process from 'node:process'
import { readLogArchive } from '../ci/log-archive'
import { mapWithConcurrency } from '../utils/concurrency'
import { DEFAULT_GITHUB_API_URL, getGitHubApiUrl, gitHubGraphqlOf, gitHubServerOf } from '../utils/endpoints'
import { formatError, GitHubApiError } from '../utils/errors'
import { assertUpdateTargetsExist, fileChangeBytes, FileChangeValidationError, normalizeRepositoryPath, writeFileChange } from '../utils/file-changes'
import { fetchWithTimeout } from '../utils/http'
import { isLockfileManifest, missingLockFiles, regenerateLockFiles, workspaceManifestsAbove } from '../utils/lock-file'
import { LockfileRegenerationError } from './lock-files'
import { getDefaultLogger } from '../utils/logger'
import { writeJobSummary } from '../utils/job-summary'
import { truncateMarkdown } from '../utils/markdown'
import { joinFileDiffs } from '../review/diff'
import { isBuddyBranch } from '../utils/branches'
import { NO_HOOKS } from '../utils/git'
import { copyRegistryCredentials, openWorktree } from '../utils/worktree'

/** Longest summary GitHub accepts for a check run; a longer one is refused with the whole result. */
const MAX_CHECK_SUMMARY = 65_535

/** Attributes a commit to the Actions bot without touching any git config. */
const BOT_IDENTITY = [
  '-c',
  'user.name=github-actions[bot]',
  '-c',
  'user.email=41898282+github-actions[bot]@users.noreply.github.com',
]

// Match GitHub token formats (ghp_*, gho_*, ghs_*, ghu_*, ghr_*, github_pat_*)
// plus any 40+ char alphanumeric blob that looks like a credential.
const TOKEN_PATTERN = /\b(?:gh[pousr]_[A-Z0-9_]{20,}|github_pat_[A-Z0-9_]{20,}|[A-Z0-9]{40,})\b/gi

/**
 * Map GitHub's run status onto the three this codebase uses.
 *
 * Anything unrecognised reads as `queued` rather than `completed`: an unknown
 * state must not be mistaken for a finished one.
 */
function runStatus(raw: unknown): WorkflowRun['status'] {
  return raw === 'completed' || raw === 'in_progress' ? raw : 'queued'
}

/**
 * Map GitHub's conclusion vocabulary onto the four this codebase uses.
 *
 * `timed_out` and `action_required` collapse into `failure`, which is how
 * `getPullRequestChecksState` already treats them — a run that timed out did
 * not pass, and a caller reasoning about red builds should see it as red.
 */
function runConclusion(raw: unknown): WorkflowRun['conclusion'] {
  if (typeof raw !== 'string')
    return null

  if (raw === 'success' || raw === 'cancelled')
    return raw

  if (raw === 'failure' || raw === 'timed_out' || raw === 'action_required' || raw === 'startup_failure')
    return 'failure'

  return 'skipped'
}

function sanitizeStderr(stderr: string, token?: string): string {
  let out = stderr.replace(TOKEN_PATTERN, '[REDACTED]')
  if (token && token.length >= 8) {
    out = out.split(token).join('[REDACTED]')
    const basicAuth = Buffer.from(`x-access-token:${token}`).toString('base64')
    out = out.split(basicAuth).join('[REDACTED]')
  }
  return out
}

function encodePathSegments(path: string): string {
  return path.split('/').map(segment => encodeURIComponent(segment)).join('/')
}

// Minimal shapes for the GitHub REST responses buddy consumes. These exist
// to replace scattered `as any` casts with narrowed types at the API boundary.
interface GitHubUser { login: string }
interface GitHubLabel { name: string }
interface GitHubRef { ref: string, sha?: string, repo?: { id?: number, full_name?: string } | null }
/** Every file of a commit. */
interface BaseTree {
  truncated: boolean
  tree: Array<{ path: string, type: string, mode?: string }>
}

/** Take GitHub's word that something does not exist, and pass any other error on. */
function nullWhenMissing(error: unknown): null {
  if (error instanceof GitHubApiError && (error.status === 404 || error.status === 410))
    return null
  throw error
}

interface GitHubIssueResponse {
  number: number
  title: string
  body?: string | null
  state: Issue['state']
  html_url: string
  created_at: string
  updated_at: string
  closed_at?: string | null
  user: GitHubUser & { type?: string }
  author_association?: string
  assignees?: GitHubUser[]
  labels?: Array<string | { name: string }>
  /** Present when it is a pull request */
  pull_request?: unknown
}

interface GitHubPullResponse {
  number: number
  title: string
  body: string | null
  head: GitHubRef
  base: GitHubRef
  state: string
  html_url: string
  created_at: string
  updated_at: string
  merged_at: string | null
  closed_at?: string | null
  draft: boolean
  user: GitHubUser
  requested_reviewers?: GitHubUser[]
  assignees?: GitHubUser[]
  labels?: GitHubLabel[]
  auto_merge?: object | null
}

/**
 * Thrown when lockfile regeneration fails. Not a transient git error —
 * must bubble past the API fallback so we don't silently open a PR with
 * stale lockfiles.
 */
class GitBranchUpdateError extends Error {}

/**
 * `git -c` arguments that make git authenticate as `token` against `serverUrl`.
 *
 * actions/checkout persists its token as `http.<server>/.extraheader`, which
 * git sends on every request. Header values accumulate, so the empty value
 * resets the list before the replacement is added.
 */
export function gitAuthConfigArgs(serverUrl: string, token: string): string[] {
  const key = `http.${serverUrl.replace(/\/+$/, '')}/.extraheader`
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64')
  return ['-c', `${key}=`, '-c', `${key}=AUTHORIZATION: basic ${basic}`]
}

/**
 * Thrown when GitHub refuses a push because the token may not touch
 * `.github/workflows/` - a GitHub App without the Workflows permission, or a
 * PAT without the `workflow` scope. The API path is refused for the same
 * reason, so falling back to it only turns a permission gap into a failed run.
 */
export class WorkflowPermissionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WorkflowPermissionError'
  }
}

/** Whether a push was refused for touching workflow files without permission. */
export function isWorkflowPermissionRefusal(error: unknown): boolean {
  const text = `${formatError(error)} ${(error as { message?: string })?.message ?? ''}`
  return /refusing to allow (?:a GitHub App|an OAuth App|a Personal Access Token)[^\n]*workflow/i.test(text)
}


/**
 * Whether GitHub refused to open a pull request because the token is not
 * allowed to, as opposed to anything wrong with the pull request itself.
 */
function isPullRequestCreationForbidden(error: unknown): boolean {
  const text = `${formatError(error)} ${(error as { message?: string })?.message ?? ''}`
  return /not permitted to create or approve pull requests/i.test(text)
    || ((error as { status?: number })?.status === 403 && /pull/i.test(text))
}

/** The object id git gives every empty file. */
const EMPTY_BLOB = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'

export class GitHubProvider implements GitProvider {
  /**
   * REST API base URL. Resolved once per instance from `GITHUB_API_URL` or an
   * explicit override, so the same code path serves github.com and GitHub
   * Enterprise Server.
   */
  private readonly apiUrl: string

  /** The token's own account, resolved once. */
  private viewer?: Promise<string | null>

  // In-memory cache for API responses (reduces redundant API calls within a single workflow run)
  private cache: {
    pullRequests: Map<string, { data: PullRequest[], timestamp: number }>
    issues: Map<string, { data: Issue[], timestamp: number }>
  } = {
    pullRequests: new Map(),
    issues: new Map(),
  }

  // Cache TTL in milliseconds. Kept short (2 minutes) because the cache is
  // per-instance: a different workflow run has its own cache anyway, so a long
  // TTL just risks serving stale data (e.g. missing a PR that another parallel
  // run just created). Duplicate-PR prevention is handled by the workflow-level
  // `concurrency:` group, not by extending this cache.
  private readonly cacheTTL = 2 * 60 * 1000

  /** Where this provider's progress output goes. */
  private readonly logger: Logger

  /**
   * @param token - Token for the API and for pushing
   * @param owner - Repository owner
   * @param repo - Repository name
   * @param hasWorkflowPermissions - Whether the token may change workflow files
   * @param workflowToken - Token to change workflow files with instead
   * @param apiUrl - Overrides the API base URL; defaults to the environment-derived value
   * @param logger - Logger to use; defaults to the process-wide default
   * @param projectPath - Checkout git runs in; defaults to the current directory
   */
  // Comments between the parameters end up inside the published declaration.
  constructor(
    private readonly token: string,
    private readonly owner: string,
    private readonly repo: string,
    private readonly hasWorkflowPermissions: boolean = false,
    private readonly workflowToken?: string,
    apiUrl?: string,
    logger?: Logger,
    private readonly projectPath: string = process.cwd(),
  ) {
    this.apiUrl = apiUrl ? apiUrl.replace(/\/+$/, '') : getGitHubApiUrl()
    this.logger = logger ?? getDefaultLogger()
  }

  /**
   * What this provider supports.
   *
   * Every flag is true: GitHub is the platform the feature set was designed
   * against, so this method exists to let callers gate on capabilities rather
   * than on `provider instanceof GitHubProvider`. `checkRuns` is reported
   * true even though a default `GITHUB_TOKEN` may lack `checks: write` —
   * capability describes the API, and the permission failure is handled where
   * it happens, by logging rather than throwing.
   */
  capabilities(): ProviderCapabilities {
    return {
      issues: true,
      pinIssues: true,
      checkRuns: true,
      inlineReviewComments: true,
      reviewSuggestions: true,
      nativeAutoMerge: true,
      commentReactions: true,
      ciLogs: true,
      ciRuns: true,
      reviewThreads: true,
      teamReviewers: true,
      draftPullRequests: true,
      permissionLookup: true,
      branchHousekeeping: true,
      reopenPullRequests: true,
      labels: true,
    }
  }

  /**
   * Check if cached data is still valid
   */
  private isCacheValid(timestamp: number): boolean {
    return Date.now() - timestamp < this.cacheTTL
  }

  /**
   * Clear all caches (useful when data is modified)
   */
  clearCache(): void {
    this.cache.pullRequests.clear()
    this.cache.issues.clear()
  }

  /**
   * Check if a branch exists in the repository
   */
  async branchExists(branchName: string): Promise<boolean> {
    try {
      const ref = await this.apiRequest(`GET /repos/${this.owner}/${this.repo}/git/ref/heads/${encodePathSegments(branchName)}`)
      // GitHub returns an array of prefix-matching refs when the exact branch
      // does not exist (e.g. `buddy/update-react` matching `buddy/update-react-18`).
      return !Array.isArray(ref) && ref?.ref === `refs/heads/${branchName}`
    }
    catch (error: any) {
      if (error instanceof GitHubApiError && error.isNotFound)
        return false

      // For other errors, log and return false (conservative approach)
      this.logger.warn(`⚠️ Error checking branch ${branchName}: ${formatError(error)}`)
      return false
    }
  }

  async createBranch(branchName: string, baseBranch: string): Promise<void> {
    try {
      // Get the base branch SHA
      const baseRef = await this.apiRequest(`GET /repos/${this.owner}/${this.repo}/git/ref/heads/${encodePathSegments(baseBranch)}`)
      if (Array.isArray(baseRef) || !baseRef?.object?.sha)
        throw new Error(`Base branch ${baseBranch} does not exist`)
      const baseSha = baseRef.object.sha

      // Create new branch
      await this.apiRequest(`POST /repos/${this.owner}/${this.repo}/git/refs`, {
        ref: `refs/heads/${branchName}`,
        sha: baseSha,
      })

      this.logger.info(`✅ Created branch ${branchName} from ${baseBranch}`)
    }
    catch (error) {
      this.logger.error(`❌ Failed to create branch ${branchName}: ${formatError(error)}`)
      throw error
    }
  }

  async commitChanges(branchName: string, message: string, files: FileChange[], baseBranch: string = 'main'): Promise<void> {
    // Try Git CLI first for better compatibility with GitHub Actions permissions
    try {
      await this.commitChangesWithGit(branchName, message, files, baseBranch)
    }
    catch (gitError) {
      // Lockfile regeneration failures must NOT fall through to the API path —
      // the API path can't regenerate lockfiles either, so it would just produce
      // a PR with an updated manifest and stale lockfile. Bubble the error up.
      if (gitError instanceof LockfileRegenerationError || gitError instanceof FileChangeValidationError || gitError instanceof BranchMovedError)
        throw gitError

      // The token cannot write workflow files. Commit what it can write, or
      // report the gap; the API path would be refused too.
      if (isWorkflowPermissionRefusal(gitError)) {
        const isWorkflowPath = (p: string) => p.replaceAll('\\', '/').replace(/^\.\//, '').startsWith('.github/workflows/')
        const nonWorkflowFiles = files.filter(f => !isWorkflowPath(f.path))
        const workflowCount = files.length - nonWorkflowFiles.length
        if (nonWorkflowFiles.length === 0) {
          throw new WorkflowPermissionError(
            `The token may not update workflow files (${workflowCount} in this change). `
            + 'Grant the GitHub App the Workflows permission, or use a PAT with the workflow scope as BUDDY_TOKEN.',
          )
        }
        this.logger.warn(`⚠️ The token may not update workflow files; committing the ${nonWorkflowFiles.length} other file(s) without the ${workflowCount} workflow file(s)`)
        await this.commitChangesWithGit(branchName, message, nonWorkflowFiles, baseBranch)
        return
      }

      // The API fallback cannot retain the Git lease or regenerated lockfiles.
      if (gitError instanceof GitBranchUpdateError)
        throw gitError

      this.logger.warn(`⚠️ Git CLI commit failed, falling back to GitHub API: ${gitError}`)
      await this.commitChangesWithAPI(branchName, message, files, baseBranch)
    }
  }

  private async commitChangesWithGit(branchName: string, message: string, files: FileChange[], baseBranch: string = 'main'): Promise<void> {
    if (!branchName || branchName.startsWith('-') || !baseBranch || baseBranch.startsWith('-'))
      throw new Error(`Refusing to commit with invalid branch name: ${branchName} (base: ${baseBranch})`)

    let checkout: Worktree | undefined
    try {
      // Handle workflow files based on token permissions
      const isWorkflowPath = (p: string) => p.replaceAll('\\', '/').replace(/^\.\//, '').startsWith('.github/workflows/')
      const workflowFiles = files.filter(f => isWorkflowPath(f.path))
      const nonWorkflowFiles = files.filter(f => !isWorkflowPath(f.path))

      if (workflowFiles.length > 0 && !this.hasWorkflowPermissions) {
        this.logger.warn(`⚠️ Detected ${workflowFiles.length} workflow file(s). These require elevated permissions.`)
        this.logger.warn(`⚠️ Workflow files: ${workflowFiles.map(f => f.path).join(', ')}`)
        this.logger.warn(`ℹ️ Workflow files will be skipped in this commit. BUDDY_TOKEN not detected or lacks workflow permissions.`)

        // If we have non-workflow files, commit just those
        if (nonWorkflowFiles.length > 0) {
          this.logger.info(`📝 Committing ${nonWorkflowFiles.length} non-workflow files...`)
          files = nonWorkflowFiles
        }
        else {
          throw new WorkflowPermissionError(
            `The token may not update workflow files (${workflowFiles.length} in this change). `
            + 'Grant the GitHub App the Workflows permission, or use a PAT with the workflow scope as BUDDY_TOKEN.',
          )
        }
      }
      else if (workflowFiles.length > 0) {
        this.logger.info(`✅ Including ${workflowFiles.length} workflow file(s) with elevated permissions`)
      }

      // Fetch latest changes
      await this.runCommand('git', ['fetch', 'origin'])

      const targetRef = `refs/heads/${branchName}`
      const pushToken = this.workflowToken || undefined
      // A main-only checkout may have no remote-tracking ref for the bot branch.
      // Observe the remote before preparing files and use that exact lease.
      const advertised = (await this.runCommand('git', ['ls-remote', '--refs', 'origin', targetRef], pushToken).catch((error: unknown) => {
        throw new GitBranchUpdateError(`Could not read the Git lease for ${targetRef}. ${formatError(error)}`)
      })).trim()
      const [expected = '', remoteRef] = advertised.split(/\s+/)
      if (advertised && (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(expected) || remoteRef !== targetRef))
        throw new GitBranchUpdateError(`Invalid Git lease for ${targetRef}`)

      // Renovate-style branch recreation: start from the base branch tip and
      // apply the dependency changes fresh, so there is nothing to merge and
      // nothing to conflict with. It happens in a throwaway worktree because
      // the caller's checkout may be one somebody is working in.
      // A commit to the base branch itself goes on top of what is there.
      const isBase = branchName === baseBranch
      this.logger.info(isBase
        ? `📝 Committing to ${branchName}...`
        : `🔄 Recreating ${branchName} from origin/${baseBranch} (Renovate-style)...`)
      checkout = await openWorktree(
        this.projectPath,
        `origin/${baseBranch}`,
        this.logger,
        (args, cwd) => this.runCommand('git', args, undefined, cwd),
      )
      const worktree = checkout.root
      await copyRegistryCredentials(this.projectPath, worktree)

      await assertUpdateTargetsExist(files, async (cleanPath) => {
        try {
          await this.runCommand('git', ['cat-file', '-e', `origin/${baseBranch}:${cleanPath}`])
          return true
        }
        catch {
          return false
        }
      })

      const tip = (await this.runCommand('git', ['rev-parse', 'HEAD'], undefined, worktree)).trim()
      const updatedPaths: string[] = []
      // Apply file changes
      for (const file of files) {
        const cleanPath = normalizeRepositoryPath(file.path)
        if (isBase && file.previous !== undefined) {
          const current = await this.runCommand('git', ['cat-file', 'blob', `${tip}:${cleanPath}`]).catch(() => null)
          if (current !== file.previous)
            throw new BranchMovedError(branchName)
        }

        if (file.type === 'delete') {
          try {
            await this.runCommand('git', ['rm', '--', cleanPath], undefined, worktree)
            updatedPaths.push(cleanPath)
          }
          catch {
            // File might not exist, that's ok for delete operations
          }
        }
        else {
          await writeFileChange(worktree, file)
          await this.runCommand('git', ['add', '--', cleanPath], undefined, worktree)
          updatedPaths.push(cleanPath)
        }
      }

      const { lockFiles, failures } = await regenerateLockFiles(updatedPaths, worktree)
      if (failures.length > 0) {
        throw new LockfileRegenerationError(
          `Lock file regeneration failed; refusing to open PR with stale lockfiles.\n${failures.map(failure => `  - ${failure}`).join('\n')}`,
        )
      }
      if (lockFiles.length > 0)
        await this.runCommand('git', ['add', '--', ...lockFiles], undefined, worktree)

      // Check if there are changes to commit against the current branch tip
      // (staged ones only: installing may leave untracked files in the worktree).
      const staged = await this.runCommand('git', ['diff', '--cached', '--name-only'], undefined, worktree)
      if (staged.trim()) {
        // The identity travels with this one commit. Writing it to the
        // repository's config attributed every later commit made there to the bot.
        await this.runCommand('git', [...NO_HOOKS, ...BOT_IDENTITY, 'commit', '-m', message], undefined, worktree)
        const commit = (await this.runCommand('git', ['rev-parse', 'HEAD'], undefined, worktree)).trim()

        // Force-push is required because we recreated the branch from base (Renovate-style).
        // Use --force-with-lease for safety — it will fail if someone else pushed to the
        // branch concurrently, preventing accidental overwrites.
        // Push with BUDDY_TOKEN whenever there is one, not only for workflow
        // files: GitHub runs no workflows for a push made with GITHUB_TOKEN, so
        // a branch buddy refreshed with it never had its CI re-run and kept
        // the old result, or none at all.
        // Pushed from the checkout, which holds the credentials
        // actions/checkout scoped to it; the worktree shares its objects.
        try {
          await this.runCommand('git', [
            'push',
            'origin',
            `${commit}:${targetRef}`,
            // Never forced onto the base branch: the push is refused when
            // somebody else's commit would be lost.
            ...(isBase ? [] : [`--force-with-lease=${targetRef}:${expected}`]),
          ], pushToken)
        }
        catch (error) {
          const now = isBase && await this.runCommand('git', ['ls-remote', '--refs', 'origin', targetRef], pushToken).catch(() => '')
          if (now && !now.startsWith(tip))
            throw new BranchMovedError(branchName)
          throw new GitBranchUpdateError(`Could not update ${targetRef}. ${formatError(error)}`)
        }

        this.logger.info(isBase
          ? `✅ Committed to ${branchName}: ${message}`
          : `✅ Successfully recreated ${branchName} with fresh changes from ${baseBranch}: ${message}`)
      }
      else {
        // SAFETY: Do NOT push when there are no file changes after resetting to base.
        // If we push now, the branch would be at the exact same commit as main,
        // and GitHub would auto-close the PR thinking it was merged.
        // This can happen when:
        //   1. The dependency changes were already merged to main
        //   2. commitChanges was called with an empty file list
        // In both cases, the right thing is to leave the branch alone.
        this.logger.info(`ℹ️ No file changes after resetting to ${baseBranch} — skipping push to prevent PR auto-close`)
      }
    }
    catch (error) {
      this.logger.error(`❌ Failed to commit changes to ${branchName} with Git CLI: ${formatError(error)}`)
      throw error
    }
    finally {
      await checkout?.remove()
    }
  }

  private async commitChangesWithAPI(branchName: string, message: string, files: FileChange[], baseBranch: string = 'main'): Promise<void> {
    try {
      // Handle workflow files based on token permissions
      const isWorkflowPath = (p: string) => p.replaceAll('\\', '/').replace(/^\.\//, '').startsWith('.github/workflows/')
      const workflowFiles = files.filter(f => isWorkflowPath(f.path))
      const nonWorkflowFiles = files.filter(f => !isWorkflowPath(f.path))

      if (workflowFiles.length > 0 && !this.hasWorkflowPermissions) {
        this.logger.warn(`⚠️ Detected ${workflowFiles.length} workflow file(s). These require elevated permissions.`)
        this.logger.warn(`⚠️ Workflow files: ${workflowFiles.map(f => f.path).join(', ')}`)
        this.logger.warn(`ℹ️ Workflow files will be skipped in this commit. Consider using a GitHub App with workflow permissions for workflow updates.`)

        // If we have non-workflow files, commit just those
        if (nonWorkflowFiles.length > 0) {
          this.logger.info(`📝 Committing ${nonWorkflowFiles.length} non-workflow files...`)
          files = nonWorkflowFiles
        }
        else {
          this.logger.warn(`⚠️ All files are workflow files. No files will be committed in this PR.`)
          this.logger.warn(`💡 To update workflow files, consider using a GitHub App with appropriate permissions.`)
          return // Exit early if no non-workflow files to commit
        }
      }
      else if (workflowFiles.length > 0) {
        this.logger.info(`✅ Including ${workflowFiles.length} workflow file(s) with elevated permissions`)
      }

      // Renovate-style: base the new commit on the base branch (e.g. main), not the PR branch.
      // This recreates the branch from scratch, eliminating any merge conflicts.
      this.logger.info(`🔄 Recreating ${branchName} from ${baseBranch} via API (Renovate-style)...`)
      const baseRef = await this.apiRequest(`GET /repos/${this.owner}/${this.repo}/git/ref/heads/${encodePathSegments(baseBranch)}`)
      if (Array.isArray(baseRef) || !baseRef?.object?.sha)
        throw new Error(`Could not resolve exact base branch ref: ${baseBranch}`)
      const baseSha = baseRef.object.sha

      // Get base branch tree
      const baseCommit = await this.apiRequest(`GET /repos/${this.owner}/${this.repo}/git/commits/${baseSha}`)
      const baseTreeSha = baseCommit.tree.sha

      await assertUpdateTargetsExist(files, async (cleanPath) => {
        const encodedPath = cleanPath.split('/').map(segment => encodeURIComponent(segment)).join('/')
        try {
          await this.apiRequest(`GET /repos/${this.owner}/${this.repo}/contents/${encodedPath}?ref=${encodeURIComponent(baseSha)}`)
          return true
        }
        catch (error: any) {
          if ((error instanceof GitHubApiError && error.isNotFound)
            || (error instanceof Error && /\b404\b.*not found|status(?:\s+code)?\s*404|^404\b/i.test(error.message)))
            return false
          throw error
        }
      })

      for (const file of branchName === baseBranch ? files : []) {
        if (file.previous !== undefined && await this.getFileContent(file.path, baseSha) !== file.previous)
          throw new BranchMovedError(branchName)
      }

      // The API cannot run the package managers. Check the exact base tree so
      // a failed Git commit cannot discard the regenerated files on fallback.
      const readBaseTree = (): Promise<BaseTree> => this.apiRequest(`GET /repos/${this.owner}/${this.repo}/git/trees/${baseTreeSha}?recursive=1`)
      let baseTree: BaseTree | undefined
      const changedPaths = files
        .filter(file => file.type !== 'delete' || isLockfileManifest(normalizeRepositoryPath(file.path)))
        .map(file => normalizeRepositoryPath(file.path))
      if (changedPaths.some(isLockfileManifest)) {
        baseTree = await readBaseTree()
        if (baseTree.truncated || !Array.isArray(baseTree.tree))
          throw new LockfileRegenerationError('The base tree is incomplete; use Git to verify and regenerate its lockfiles before publishing.')

        const tracked = new Set(baseTree.tree.filter(entry => entry.type === 'blob').map(entry => entry.path))
        // Whether a lockfile covers a package is up to the manifest beside it.
        const manifests = new Map<string, string | null>()
        for (const path of new Set(changedPaths.filter(isLockfileManifest).flatMap(workspaceManifestsAbove))) {
          const written = files.find(file => normalizeRepositoryPath(file.path) === path)
          if (written)
            manifests.set(path, written.type === 'delete' ? null : fileChangeBytes(written).toString('utf8'))
          else if (tracked.has(path))
            manifests.set(path, await this.getFileContent(path, baseSha))
        }
        const missing = missingLockFiles(changedPaths, '.', {
          exists: path => tracked.has(normalizeRepositoryPath(path)),
          read: path => manifests.get(normalizeRepositoryPath(path)) ?? null,
        })
        if (missing.length > 0)
          throw new LockfileRegenerationError(`Refusing to publish dependency manifests without updated lockfiles: ${missing.join(', ')}. Use Git to regenerate them and retry.`)
      }

      // A tree says of every file whether it can be run, so what a change
      // leaves alone has to be looked up.
      if (files.some(file => file.type !== 'delete' && file.executable === undefined))
        baseTree ??= await readBaseTree()
      const executables = new Set(baseTree?.tree?.filter(entry => entry.mode === '100755').map(entry => entry.path))

      // Create new tree with file changes
      const tree = []
      for (const file of files) {
        const cleanPath = normalizeRepositoryPath(file.path)

        if (file.type === 'delete') {
          tree.push({
            path: cleanPath,
            mode: '100644',
            type: 'blob',
            sha: null,
          })
        }
        else {
          // Create blob for file content
          const blob = await this.apiRequest(`POST /repos/${this.owner}/${this.repo}/git/blobs`, {
            content: fileChangeBytes(file).toString('base64'),
            encoding: 'base64',
          })

          tree.push({
            path: cleanPath,
            mode: file.executable ?? executables.has(cleanPath) ? '100755' : '100644',
            type: 'blob',
            sha: blob.sha,
          })
        }
      }

      const newTree = await this.apiRequest(`POST /repos/${this.owner}/${this.repo}/git/trees`, {
        base_tree: baseTreeSha,
        tree,
      })

      // SAFETY: If the tree matches base, the dependency changes are already in main.
      // Do NOT update the branch ref — pointing it at main's SHA would make GitHub
      // auto-close the PR thinking it was merged.
      if (newTree.sha === baseTreeSha) {
        this.logger.info(`ℹ️ No file changes relative to ${baseBranch} — skipping push to prevent PR auto-close`)
        return
      }

      // Create new commit parented to the base branch SHA (Renovate-style: single commit on top of base)
      const newCommit = await this.apiRequest(`POST /repos/${this.owner}/${this.repo}/git/commits`, {
        message,
        tree: newTree.sha,
        parents: [baseSha],
        author: {
          name: 'github-actions[bot]',
          email: '41898282+github-actions[bot]@users.noreply.github.com',
        },
        committer: {
          name: 'github-actions[bot]',
          email: '41898282+github-actions[bot]@users.noreply.github.com',
        },
      })

      // Update existing ref (fast-forward when targeting baseBranch directly),
      // or create the ref if the branch does not exist yet.
      try {
        await this.apiRequest(`PATCH /repos/${this.owner}/${this.repo}/git/refs/heads/${encodePathSegments(branchName)}`, {
          sha: newCommit.sha,
          force: branchName !== baseBranch,
        })
      }
      catch (refError) {
        // Not a fast-forward any more.
        if (branchName === baseBranch && refError instanceof GitHubApiError && /fast.forward/i.test(`${refError.message} ${refError.responseBody ?? ''}`))
          throw new BranchMovedError(branchName)
        if (branchName !== baseBranch && refError instanceof GitHubApiError && (refError.status === 404 || refError.status === 422)) {
          await this.apiRequest(`POST /repos/${this.owner}/${this.repo}/git/refs`, {
            ref: `refs/heads/${branchName}`,
            sha: newCommit.sha,
          })
        }
        else {
          throw refError
        }
      }

      this.logger.info(`✅ Committed changes to ${branchName}: ${message}`)
    }
    catch (error) {
      this.logger.error(`❌ Failed to commit changes to ${branchName}: ${formatError(error)}`)
      throw error
    }
  }

  async createPullRequest(options: PullRequestOptions): Promise<PullRequest> {
    // Try GitHub CLI first as it might have better permission handling
    try {
      return await this.createPullRequestWithCLI(options)
    }
    catch (cliError) {
      this.logger.warn(`⚠️ GitHub CLI failed, falling back to API: ${cliError}`)
    }

    try {
      return await this.createPullRequestWithAPI(options)
    }
    catch (apiError) {
      if (!isPullRequestCreationForbidden(apiError))
        throw apiError

      // A repository can forbid GITHUB_TOKEN from opening pull requests
      // (Settings > Actions > General > "Allow GitHub Actions to create and
      // approve pull requests", off by default). The branch is already pushed,
      // so the PAT can open the PR instead, and a PR opened by a PAT also runs
      // the repository's CI, which one opened by GITHUB_TOKEN never does.
      if (this.workflowToken && this.workflowToken !== this.token) {
        this.logger.info('🔑 GITHUB_TOKEN may not open pull requests in this repository, retrying with BUDDY_TOKEN')
        return await this.createPullRequestWithAPI(options, this.workflowToken)
      }

      throw new Error(
        'GitHub Actions may not open pull requests in this repository. Either set a BUDDY_TOKEN '
        + 'repository secret (a token with contents, pull requests and workflows write access), or enable '
        + 'Settings > Actions > General > "Allow GitHub Actions to create and approve pull requests".',
        { cause: apiError },
      )
    }
  }

  /**
   * Create pull request using GitHub CLI
   */
  private async createPullRequestWithCLI(options: PullRequestOptions): Promise<PullRequest> {
    try {
      // Prepare the command
      const args = [
        'pr',
        'create',
        '--title',
        options.title,
        '--body',
        options.body,
        '--head',
        options.head,
        '--base',
        options.base,
      ]

      if (options.draft) {
        args.push('--draft')
      }

      const teams = (options.teamReviewers ?? []).map(team => team.includes('/') ? team : `${this.owner}/${team}`)
      const reviewers = [...(options.reviewers ?? []), ...teams]
      if (reviewers.length > 0) {
        this.logger.info(`🔍 Adding reviewers via CLI: ${reviewers.join(', ')}`)
        args.push('--reviewer', reviewers.join(','))
      }

      if (options.assignees && options.assignees.length > 0) {
        args.push('--assignee', options.assignees.join(','))
      }

      // Note: We don't add labels via CLI to avoid failures when labels don't exist
      // Labels will be added via API after PR creation if needed

      // Execute GitHub CLI command
      args.push('--repo', `${this.owner}/${this.repo}`)
      const result = await this.runCommand('gh', args)

      // Parse the PR URL from the output (GitHub.com or GitHub Enterprise host)
      const prUrlMatch = result.match(/https?:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+\/pull\/(\d+)/)
      if (!prUrlMatch) {
        throw new Error('Failed to parse PR number from GitHub CLI output')
      }

      const prNumber = Number.parseInt(prUrlMatch[1])
      const prUrl = prUrlMatch[0]

      this.cache.pullRequests.clear()
      this.logger.info(`✅ Created PR #${prNumber}: ${options.title}`)

      // Add labels via API after PR creation to handle missing labels gracefully
      if (options.labels && options.labels.length > 0) {
        try {
          await this.apiRequest(`POST /repos/${this.owner}/${this.repo}/issues/${prNumber}/labels`, {
            labels: options.labels,
          })
          this.logger.info(`✅ Added labels to PR #${prNumber}: ${options.labels.join(', ')}`)
        }
        catch (labelError) {
          this.logger.warn(`⚠️ Failed to add labels: ${labelError}`)
          // Try to add labels one by one to handle missing labels gracefully
          for (const label of options.labels) {
            try {
              await this.apiRequest(`POST /repos/${this.owner}/${this.repo}/issues/${prNumber}/labels`, {
                labels: [label],
              })
            }
            catch (singleLabelError) {
              this.logger.warn(`⚠️ Failed to add label '${label}': ${singleLabelError}`)
            }
          }
        }
      }

      return {
        number: prNumber,
        title: options.title,
        body: options.body,
        head: options.head,
        base: options.base,
        state: 'open',
        url: prUrl,
        createdAt: new Date(),
        updatedAt: new Date(),
        author: 'github-actions[bot]',
        reviewers: options.reviewers || [],
        assignees: options.assignees || [],
        labels: options.labels || [],
        draft: options.draft || false,
      }
    }
    catch (error) {
      this.logger.error(`❌ Failed to create PR with GitHub CLI: ${options.title}: ${formatError(error)}`)
      throw error
    }
  }

  /**
   * Create pull request using GitHub API (fallback)
   */
  private async createPullRequestWithAPI(options: PullRequestOptions, tokenOverride?: string): Promise<PullRequest> {
    try {
      const response = await this.apiRequest(`POST /repos/${this.owner}/${this.repo}/pulls`, {
        title: options.title,
        body: options.body,
        head: options.head,
        base: options.base,
        draft: options.draft || false,
      }, tokenOverride)

      // Add reviewers / team reviewers if specified
      if ((options.reviewers && options.reviewers.length > 0) || (options.teamReviewers && options.teamReviewers.length > 0)) {
        try {
          this.logger.info(`🔍 Adding reviewers to PR #${response.number}: ${(options.reviewers ?? []).join(', ')}`)
          await this.apiRequest(`POST /repos/${this.owner}/${this.repo}/pulls/${response.number}/requested_reviewers`, {
            reviewers: options.reviewers ?? [],
            team_reviewers: options.teamReviewers ?? [],
          }, tokenOverride)
          this.logger.info(`✅ Successfully added reviewers: ${(options.reviewers ?? []).join(', ')}`)
        }
        catch (reviewerError) {
          this.logger.error(`❌ Failed to add reviewers: ${reviewerError}`)
          this.logger.error(`   Reviewers: ${(options.reviewers ?? []).join(', ')}`)
          this.logger.error(`   Repository: ${this.owner}/${this.repo}`)
          this.logger.error(`   PR: #${response.number}`)
        }
      }

      // Add assignees if specified
      if (options.assignees && options.assignees.length > 0) {
        try {
          await this.apiRequest(`POST /repos/${this.owner}/${this.repo}/issues/${response.number}/assignees`, {
            assignees: options.assignees,
          }, tokenOverride)
        }
        catch (assigneeError) {
          this.logger.warn(`⚠️ Failed to add assignees: ${assigneeError}`)
        }
      }

      // Add labels if specified
      if (options.labels && options.labels.length > 0) {
        try {
          await this.apiRequest(`POST /repos/${this.owner}/${this.repo}/issues/${response.number}/labels`, {
            labels: options.labels,
          }, tokenOverride)
        }
        catch (labelError) {
          this.logger.warn(`⚠️ Failed to add labels: ${labelError}`)
          // Try to add labels one by one to handle missing labels gracefully
          for (const label of options.labels) {
            try {
              await this.apiRequest(`POST /repos/${this.owner}/${this.repo}/issues/${response.number}/labels`, {
                labels: [label],
              }, tokenOverride)
            }
            catch (singleLabelError) {
              this.logger.warn(`⚠️ Failed to add label '${label}': ${singleLabelError}`)
            }
          }
        }
      }

      this.cache.pullRequests.clear()
      this.logger.info(`✅ Created PR #${response.number}: ${options.title}`)

      return {
        number: response.number,
        title: response.title,
        body: response.body || '',
        head: response.head.ref,
        base: response.base.ref,
        state: response.merged_at ? 'merged' : (response.state as 'open' | 'closed'),
        url: response.html_url,
        createdAt: new Date(response.created_at),
        updatedAt: new Date(response.updated_at),
        author: response.user.login,
        reviewers: options.reviewers || [],
        assignees: options.assignees || [],
        labels: options.labels || [],
        draft: response.draft,
      }
    }
    catch (error) {
      this.logger.error(`❌ Failed to create PR with API: ${options.title}: ${formatError(error)}`)
      throw error
    }
  }

  /**
   * Get the effective token for a given operation.
   * Uses the workflow token (PAT) for operations that need elevated permissions,
   * and the primary token (GITHUB_TOKEN) for everything else.
   */
  /** The web origin git talks to: github.com, or a GitHub Enterprise host. */
  private gitServerUrl(): string {
    return gitHubServerOf(this.apiUrl)
  }

  private getEffectiveToken(requireWorkflowPermissions = false): string {
    if (requireWorkflowPermissions && this.workflowToken)
      return this.workflowToken
    return this.token
  }

  /**
   * Run a command and return its output
   *
   * @param command - Executable to run
   * @param args - Arguments, passed without a shell
   * @param tokenOverride - Token to authenticate with instead of the primary one
   * @param cwd - Directory to run in; defaults to the project checkout
   */
  async runCommand(command: string, args: string[], tokenOverride?: string, cwd: string = this.projectPath): Promise<string> {
    const effectiveToken = tokenOverride || this.token
    // git authenticates with the header actions/checkout persisted, not with
    // GITHUB_TOKEN in its environment, so an override only reaches git as its
    // own extraheader. Without this, every "push with the workflow token" went
    // out as GITHUB_TOKEN.
    if (command === 'git' && tokenOverride)
      args = [...gitAuthConfigArgs(this.gitServerUrl(), tokenOverride), ...args]
    const server = new URL(this.gitServerUrl()).host
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        stdio: 'pipe',
        cwd,
        env: {
          ...process.env,
          GITHUB_TOKEN: effectiveToken,
          GH_TOKEN: effectiveToken,
          // gh talks to github.com unless told otherwise, and has a variable of
          // its own for the token of an Enterprise Server.
          ...(server === 'github.com' ? {} : { GH_HOST: server, GH_ENTERPRISE_TOKEN: effectiveToken }),
        },
      })

      const stdoutChunks: Buffer[] = []
      const stderrChunks: Buffer[] = []

      child.stdout?.on('data', (data) => {
        stdoutChunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data))
      })

      child.stderr?.on('data', (data) => {
        stderrChunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data))
      })

      child.on('close', (code) => {
        const stdout = Buffer.concat(stdoutChunks).toString('utf8')
        const stderr = Buffer.concat(stderrChunks).toString('utf8')
        if (code === 0) {
          resolve(stdout)
        }
        else {
          // Scrub any token-shaped strings (including the effective token itself)
          // before surfacing stderr — stderr is logged and can end up in CI output.
          reject(new Error(`Command failed with code ${code}: ${sanitizeStderr(stderr, effectiveToken)}`))
        }
      })

      child.on('error', (error) => {
        reject(error)
      })
    })
  }

  async isBranchBehind(branch: string, base: string): Promise<boolean> {
    const comparison = await this.apiRequestWithRetry(
      `GET /repos/${this.owner}/${this.repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(branch)}`,
    ) as { behind_by?: number }
    return (comparison.behind_by ?? 0) > 0
  }

  async getMergeBase(base: string, head: string): Promise<string | null> {
    const comparison = await this.apiRequestWithRetry(
      `GET /repos/${this.owner}/${this.repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`,
    ) as { merge_base_commit?: { sha?: string } }
    return comparison.merge_base_commit?.sha ?? null
  }

  async getPullRequestFiles(number: number): Promise<string[]> {
    const paths: string[] = []
    // 100 per page, and GitHub caps the list at 3000 files.
    for (let page = 1; page <= 30; page++) {
      const files = await this.apiRequestWithRetry(`GET /repos/${this.owner}/${this.repo}/pulls/${number}/files?per_page=100&page=${page}`) as Array<{ filename: string }>
      paths.push(...files.map(file => file.filename))
      if (files.length < 100)
        break
    }
    return paths
  }

  private toPullRequest(pr: GitHubPullResponse): PullRequest {
    const repoSlug = `${this.owner}/${this.repo}`.toLowerCase()
    return {
    number: pr.number,
    title: pr.title,
    body: pr.body ?? '',
    head: pr.head.ref,
    base: pr.base.ref,
    state: pr.merged_at ? 'merged' : (pr.state as 'open' | 'closed'),
    url: pr.html_url,
    createdAt: new Date(pr.created_at),
    updatedAt: new Date(pr.updated_at),
    mergedAt: pr.merged_at ? new Date(pr.merged_at) : undefined,
    ...(pr.closed_at ? { closedAt: new Date(pr.closed_at) } : {}),
    author: pr.user.login,
    reviewers: pr.requested_reviewers?.map(r => r.login) ?? [],
    assignees: pr.assignees?.map(a => a.login) ?? [],
    labels: pr.labels?.map(l => l.name) ?? [],
    draft: pr.draft,
    ...(pr.head.repo !== undefined
      ? { isFromFork: pr.head.repo === null || pr.head.repo.full_name?.toLowerCase() !== repoSlug }
      : {}),
    ...(pr.head.sha ? { headSha: pr.head.sha } : {}),
    ...(pr.auto_merge !== undefined ? { isQueuedToMerge: pr.auto_merge !== null } : {}),
    }
  }

  async getPullRequest(prNumber: number): Promise<PullRequest | null> {
    const pr = await this.apiRequestWithRetry(`GET /repos/${this.owner}/${this.repo}/pulls/${prNumber}`).catch(nullWhenMissing) as GitHubPullResponse | null
    return pr && this.toPullRequest(pr)
  }

  async getPullRequests(state: 'open' | 'closed' | 'all' = 'open', updatedSince?: Date): Promise<PullRequest[]> {
    // Check cache first
    const cacheKey = `${state}${updatedSince?.toISOString() ?? ''}`
    const cached = this.cache.pullRequests.get(cacheKey)
    if (cached && this.isCacheValid(cached.timestamp)) {
      this.logger.info(`📦 Using cached PRs (state: ${state}, ${cached.data.length} PRs)`)
      return cached.data
    }

    try {
      // GitHub caps per_page at 100. Repos with many buddy PRs would
      // silently truncate at the first page, causing duplicate-PR creation
      // because lookup misses existing entries. Walk pages until we get a
      // short one, or cap after 20 pages (2000 PRs) as a sanity stop.
      const perPage = 100
      const maxPages = 20
      const all: GitHubPullResponse[] = []
      // Newest change first, so the first older one ends the search.
      const order = updatedSince ? '&sort=updated&direction=desc' : ''
      const recent = (pr: GitHubPullResponse): boolean => !updatedSince || new Date(pr.updated_at) >= updatedSince
      for (let page = 1; page <= maxPages; page++) {
        const response = await this.apiRequestWithRetry(
          `GET /repos/${this.owner}/${this.repo}/pulls?state=${state}${order}&per_page=${perPage}&page=${page}`,
        ) as GitHubPullResponse[]
        if (!Array.isArray(response) || response.length === 0)
          break
        all.push(...response.filter(recent))
        if (response.length < perPage || !recent(response.at(-1)!))
          break
      }

      const prs = all.map(pr => this.toPullRequest(pr))

      // Cache the result
      this.cache.pullRequests.set(cacheKey, { data: prs, timestamp: Date.now() })
      this.logger.info(`✅ Fetched and cached ${prs.length} PRs (state: ${state})`)

      return prs
    }
    catch (error) {
      this.logger.error(`❌ Failed to get PRs: ${formatError(error)}`)
      throw error
    }
  }

  async updatePullRequest(prNumber: number, options: Partial<PullRequestOptions>): Promise<PullRequest> {
    // Invalidate PR cache since we're modifying data
    this.cache.pullRequests.clear()

    try {
      const updateData: any = {}
      if (options.title !== undefined)
        updateData.title = options.title
      if (options.body !== undefined)
        updateData.body = options.body
      if (options.base !== undefined)
        updateData.base = options.base

      const response = await this.apiRequest(`PATCH /repos/${this.owner}/${this.repo}/pulls/${prNumber}`, updateData)

      // Update labels if specified
      if (options.labels !== undefined) {
        try {
          await this.apiRequest(`PUT /repos/${this.owner}/${this.repo}/issues/${prNumber}/labels`, {
            labels: options.labels,
          })
          this.logger.info(`✅ Updated labels for PR #${prNumber}: ${options.labels.join(', ')}`)
        }
        catch (labelError) {
          this.logger.warn(`⚠️ Failed to update labels for PR #${prNumber}: ${labelError}`)
          // Try to add labels one by one to handle missing labels gracefully
          for (const label of options.labels) {
            try {
              await this.apiRequest(`POST /repos/${this.owner}/${this.repo}/issues/${prNumber}/labels`, {
                labels: [label],
              })
            }
            catch (singleLabelError) {
              this.logger.warn(`⚠️ Failed to add label '${label}' to PR #${prNumber}: ${singleLabelError}`)
            }
          }
        }
      }

      // Update reviewers / team reviewers if specified
      if ((options.reviewers && options.reviewers.length > 0) || (options.teamReviewers && options.teamReviewers.length > 0)) {
        try {
          this.logger.info(`🔍 Adding reviewers to existing PR #${prNumber}: ${(options.reviewers ?? []).join(', ')}`)
          await this.apiRequest(`POST /repos/${this.owner}/${this.repo}/pulls/${prNumber}/requested_reviewers`, {
            reviewers: options.reviewers ?? [],
            team_reviewers: options.teamReviewers ?? [],
          })
          this.logger.info(`✅ Updated reviewers for PR #${prNumber}: ${(options.reviewers ?? []).join(', ')}`)
        }
        catch (reviewerError) {
          this.logger.error(`❌ Failed to update reviewers for PR #${prNumber}: ${reviewerError}`)
          this.logger.error(`   Reviewers: ${(options.reviewers ?? []).join(', ')}`)
          this.logger.error(`   Repository: ${this.owner}/${this.repo}`)
        }
      }

      // Update assignees if specified
      if (options.assignees && options.assignees.length > 0) {
        try {
          await this.apiRequest(`POST /repos/${this.owner}/${this.repo}/issues/${prNumber}/assignees`, {
            assignees: options.assignees,
          })
          this.logger.info(`✅ Updated assignees for PR #${prNumber}: ${options.assignees.join(', ')}`)
        }
        catch (assigneeError) {
          this.logger.warn(`⚠️ Failed to update assignees for PR #${prNumber}: ${assigneeError}`)
        }
      }

      this.logger.info(`✅ Updated PR #${prNumber}`)

      return {
        number: response.number,
        title: response.title,
        body: response.body ?? '',
        head: response.head.ref,
        base: response.base.ref,
        state: response.merged_at ? 'merged' : response.state,
        url: response.html_url,
        createdAt: new Date(response.created_at),
        updatedAt: new Date(response.updated_at),
        ...(response.merged_at ? { mergedAt: new Date(response.merged_at) } : {}),
        author: response.user.login,
        reviewers: response.requested_reviewers?.map((r: any) => r.login) ?? [],
        assignees: response.assignees?.map((a: any) => a.login) ?? [],
        labels: options.labels ?? response.labels?.map((l: any) => l.name) ?? [],
        draft: response.draft,
      }
    }
    catch (error) {
      this.logger.error(`❌ Failed to update PR #${prNumber}: ${formatError(error)}`)
      throw error
    }
  }

  async closePullRequest(prNumber: number): Promise<void> {
    // Invalidate PR cache since we're modifying data
    this.cache.pullRequests.clear()

    try {
      await this.apiRequest(`PATCH /repos/${this.owner}/${this.repo}/pulls/${prNumber}`, {
        state: 'closed',
      })
      this.logger.info(`✅ Closed PR #${prNumber}`)
      // NOTE: Branch cleanup is the caller's responsibility.
      // Automatically deleting the branch here prevents reopening PRs later.
    }
    catch (error) {
      this.logger.error(`❌ Failed to close PR #${prNumber}: ${formatError(error)}`)
      throw error
    }
  }

  async reopenPullRequest(prNumber: number): Promise<void> {
    // Invalidate PR cache since we're modifying data
    this.cache.pullRequests.clear()

    try {
      await this.apiRequest(`PATCH /repos/${this.owner}/${this.repo}/pulls/${prNumber}`, {
        state: 'open',
      })
      this.logger.info(`✅ Reopened PR #${prNumber}`)
    }
    catch (error) {
      this.logger.error(`❌ Failed to reopen PR #${prNumber}: ${formatError(error)}`)
      throw error
    }
  }

  async createComment(prNumber: number, comment: string): Promise<void> {
    try {
      await this.apiRequest(`POST /repos/${this.owner}/${this.repo}/issues/${prNumber}/comments`, {
        body: comment,
      })
      this.logger.info(`💬 Added comment to PR #${prNumber}`)
    }
    catch (error) {
      this.logger.error(`❌ Failed to add comment to PR #${prNumber}: ${formatError(error)}`)
      throw error
    }
  }

  async mergePullRequest(
    prNumber: number,
    strategy: 'merge' | 'squash' | 'rebase' = 'merge',
    expectedHead?: string,
  ): Promise<void> {
    try {
      const mergeMethod = strategy === 'rebase' ? 'rebase' : strategy === 'squash' ? 'squash' : 'merge'

      // Get PR details to know the branch name and head SHA for safe merge & cleanup
      const prDetails = await this.apiRequest(`GET /repos/${this.owner}/${this.repo}/pulls/${prNumber}`)
      const branchName = prDetails.head.ref
      const headSha = expectedHead ?? prDetails.head?.sha

      await this.apiRequest(`PUT /repos/${this.owner}/${this.repo}/pulls/${prNumber}/merge`, {
        merge_method: mergeMethod,
        ...(headSha ? { sha: headSha } : {}),
      })

      this.cache.pullRequests.clear()
      this.logger.info(`✅ Merged PR #${prNumber} using ${strategy}`)

      // Only delete the branch when it lives in this repository (never delete
      // an upstream branch with the same name as a fork PR's head, or the base branch).
      const repoSlug = `${this.owner}/${this.repo}`.toLowerCase()
      const headRepoFullName = prDetails.head?.repo?.full_name?.toLowerCase()
      const isSameRepo = headRepoFullName === undefined ? true : headRepoFullName === repoSlug
      const isBaseBranch = branchName === prDetails.base?.ref

      if (isSameRepo && !isBaseBranch) {
        try {
          await this.deleteBranch(branchName)
          this.logger.info(`🧹 Cleaned up branch ${branchName} after merge`)
        }
        catch (cleanupError) {
          this.logger.warn(`⚠️ Failed to clean up branch ${branchName}:`, cleanupError)
        }
      }
    }
    catch (error) {
      this.logger.error(`❌ Failed to merge PR #${prNumber}: ${formatError(error)}`)
      throw error
    }
  }

  /**
   * The head commit of a pull request.
   *
   * Exposed as its own method rather than letting callers reach into the
   * provider, because the review state marker keys on this SHA and a wrong
   * one silently re-reviews or silently skips.
   *
   * @param prNumber - Pull request to read
   * @returns The head SHA, or an empty string when it cannot be read
   */
  async getPullRequestHeadSha(prNumber: number): Promise<string> {
    try {
      const response = await this.apiRequest(`GET /repos/${this.owner}/${this.repo}/pulls/${prNumber}`)
      return response?.head?.sha ?? ''
    }
    catch (error) {
      this.logger.debug(`Could not read head SHA for PR #${prNumber}: ${formatError(error)}`)
      return ''
    }
  }

  /**
   * Whether a user may push to this repository.
   *
   * Public repositories accept comments from anyone, so this is what separates
   * a maintainer's command from a stranger's.
   *
   * @param username - Login to check
   * @returns `true` for write, maintain or admin access
   */
  async hasWriteAccess(username: string): Promise<boolean> {
    try {
      const response = await this.apiRequest(
        `GET /repos/${this.owner}/${this.repo}/collaborators/${encodeURIComponent(username)}/permission`,
      )

      return ['write', 'maintain', 'admin'].includes(response?.permission)
    }
    catch (error) {
      // A 404 here means "not a collaborator", which is a definitive no.
      if (error instanceof GitHubApiError && error.isNotFound)
        return false

      // Anything else is unknown, and unknown must not grant access.
      this.logger.warn(`⚠️ Could not resolve permissions for @${username}: ${formatError(error)}`)
      return false
    }
  }

  /**
   * React to a comment, acknowledging that a command was seen.
   *
   * Failures are swallowed: an acknowledgement that did not appear is a worse
   * outcome than a command that did not run, but only slightly, and it must
   * never be the reason the command itself fails.
   *
   * @param commentId - Comment to react to
   * @param reaction - Reaction content
   * @param isInDiff - Whether the comment is on a line of the diff
   */
  async reactToComment(commentId: number, reaction: 'eyes' | '+1' | '-1' | 'rocket' | 'confused', isInDiff = false): Promise<void> {
    try {
      await this.apiRequest(
        `POST /repos/${this.owner}/${this.repo}/${isInDiff ? 'pulls' : 'issues'}/comments/${commentId}/reactions`,
        { content: reaction },
      )
    }
    catch (error) {
      this.logger.debug(`Could not react to comment ${commentId}: ${formatError(error)}`)
    }
  }

  async listConversation(number: number, threadId?: number): Promise<ConversationComment[]> {
    interface Comment { id: number, in_reply_to_id?: number, user?: { login?: string } | null, body?: string | null }
    const path = threadId === undefined
      ? `/repos/${this.owner}/${this.repo}/issues/${number}/comments`
      : `/repos/${this.owner}/${this.repo}/pulls/${number}/comments`

    return (await this.allPages<Comment>(path))
      .filter(comment => threadId === undefined || comment.id === threadId || comment.in_reply_to_id === threadId)
      .map(({ id, user, body }) => ({ id, author: user?.login ?? 'unknown', body: body ?? '' }))
  }

  async replyToThread(prNumber: number, threadId: number, comment: string): Promise<void> {
    await this.apiRequest(`POST /repos/${this.owner}/${this.repo}/pulls/${prNumber}/comments/${threadId}/replies`, { body: comment })
  }

  /** Every item of a paginated list. */
  private async allPages<T>(path: string): Promise<T[]> {
    const items: T[] = []
    for (let page = 1; ; page++) {
      const batch = await this.apiRequestWithRetry(`GET ${path}?per_page=100&page=${page}`) as T[]
      items.push(...batch)
      if (batch.length < 100)
        return items
    }
  }

  /**
   * Fetch the logs of a failed workflow run.
   *
   * Holds the end of each failed job's log, or of every job when none can be
   * told to have failed.
   *
   * @param runId - Workflow run to read
   * @returns Log text, or `null` when the logs are unavailable
   */
  async getWorkflowRunLogs(runId: number): Promise<string | null> {
    try {
      const response = await fetchWithTimeout(
        `${this.apiUrl}/repos/${this.owner}/${this.repo}/actions/runs/${runId}/logs`,
        {
          headers: {
            'Authorization': `Bearer ${this.token}`,
            'Accept': 'application/vnd.github+json',
            'User-Agent': 'buddy',
          },
        },
      )

      if (!response.ok) {
        this.logger.debug(`Could not fetch logs for run ${runId}: ${response.status}`)
        return null
      }

      // The endpoint returns a ZIP archive containing per-job .txt logs.
      const buffer = Buffer.from(await response.arrayBuffer())
      return readLogArchive(buffer)
    }
    catch (error) {
      this.logger.debug(`Could not fetch logs for run ${runId}: ${formatError(error)}`)
      return null
    }
  }

  /**
   * List recent workflow runs for a branch, most recent first.
   *
   * Resolves `[]` rather than throwing when the history cannot be read. The
   * caller asking is deciding whether a failure is pre-existing, and an
   * unreadable history is no evidence either way — treating it as evidence
   * would either mask a real regression or refuse a repair that was wanted.
   *
   * @param branch - Branch to list runs for
   * @param options - State filter and how many runs to return
   * @returns Runs, most recent first; `[]` when unreadable
   * @example
   * ```ts
   * const runs = await provider.listWorkflowRuns('main', { status: 'completed', limit: 10 })
   * ```
   */
  async listWorkflowRuns(branch: string, options: ListWorkflowRunsOptions = {}): Promise<WorkflowRun[]> {
    const query = new URLSearchParams({ branch, per_page: String(options.limit ?? 20) })
    if (options.status)
      query.set('status', options.status)

    try {
      const data = await this.apiRequest(
        `GET /repos/${this.owner}/${this.repo}/actions/runs?${query.toString()}`,
      )

      const runs = (data?.workflow_runs ?? []) as Array<Record<string, unknown>>
      return runs.map(run => ({
        id: Number(run.id),
        name: String(run.name ?? ''),
        headSha: String(run.head_sha ?? ''),
        headBranch: String(run.head_branch ?? branch),
        status: runStatus(run.status),
        conclusion: runConclusion(run.conclusion),
        createdAt: new Date(String(run.created_at ?? new Date().toISOString())),
      }))
    }
    catch (error) {
      this.logger.debug(`Could not list workflow runs for ${branch}: ${formatError(error)}`)
      return []
    }
  }

  /**
   * Re-run a workflow run.
   *
   * GitHub re-runs against the run's *original* commit, so this clears a
   * failure that a retry can clear on its own — a flake. It is not a way to
   * re-check a commit that has since been repaired: that commit needs a run of
   * its own, and this endpoint will not produce one.
   *
   * Requires `actions: write`. A refusal is reported rather than thrown,
   * because the caller is a repair run and losing it over a permission it only
   * wanted opportunistically would be worse than not retrying.
   *
   * @param runId - Run to re-run
   * @param failedJobsOnly - Re-run only the jobs that failed (default true)
   * @returns Whether GitHub accepted the request
   */
  async rerunWorkflowRun(runId: number, failedJobsOnly = true): Promise<boolean> {
    // Deliberately not `apiRequest`: this endpoint answers 201 with an empty
    // body, which that helper would try to parse as JSON.
    const endpoint = failedJobsOnly ? 'rerun-failed-jobs' : 'rerun'

    try {
      const response = await fetchWithTimeout(
        `${this.apiUrl}/repos/${this.owner}/${this.repo}/actions/runs/${runId}/${endpoint}`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${this.token}`,
            'Accept': 'application/vnd.github+json',
            'User-Agent': 'buddy',
          },
        },
      )

      if (!response.ok) {
        this.logger.warn(`Could not re-run workflow run ${runId}: ${response.status} ${response.statusText}`)
        return false
      }

      return true
    }
    catch (error) {
      this.logger.warn(`Could not re-run workflow run ${runId}: ${formatError(error)}`)
      return false
    }
  }

  /**
   * Create or update a check run on a commit.
   *
   * Reported as a check run rather than a comment so branch protection can
   * require it — a gate that cannot block is only advice.
   *
   * @param name - Check name, as it appears in the checks list
   * @param headSha - Commit to attach the result to
   * @param result - Conclusion and the text shown in the checks tab
   */
  async createCheckRun(
    name: string,
    headSha: string,
    result: { conclusion: 'success' | 'failure' | 'neutral', title: string, summary: string },
  ): Promise<void> {
    try {
      await this.apiRequest(`POST /repos/${this.owner}/${this.repo}/check-runs`, {
        name,
        head_sha: headSha,
        status: 'completed',
        conclusion: result.conclusion,
        completed_at: new Date().toISOString(),
        output: { title: result.title, summary: truncateMarkdown(result.summary, MAX_CHECK_SUMMARY, '*Shortened to fit a check run. The log of this job has the rest.*') },
      })

      this.logger.info(`✅ Reported check run ${name}: ${result.conclusion}`)
    }
    catch (error) {
      // Check runs need `checks: write`, which a default GITHUB_TOKEN may
      // lack; a missing gate result must not fail the run that produced it.
      this.logger.warn(`⚠️ Could not report check run ${name}: ${formatError(error)}`)
      await writeJobSummary(`## ${result.title}\n\n${result.summary}`)
    }
  }

  /**
   * Read a repository file at a specific ref.
   *
   * The ref is explicit rather than defaulting to the branch under review:
   * callers that inline file contents into a prompt must read from the base
   * branch, and a defaulted ref makes that easy to get wrong silently.
   *
   * @param path - Repository-relative path
   * @param ref - Branch, tag or SHA to read from
   * @returns File contents, or `null` when the file does not exist there
   */
  async getFileContent(path: string, ref: string): Promise<string | null> {
    try {
      const cleanPath = normalizeRepositoryPath(path)
      const response = await this.apiRequest(
        `GET /repos/${this.owner}/${this.repo}/contents/${encodePathSegments(cleanPath)}?ref=${encodeURIComponent(ref)}`,
      )

      if (!response || Array.isArray(response) || typeof response.content !== 'string')
        return null

      // GitHub's Contents API returns `{ content: "", encoding: "none", size > 0 }`
      // for files > 1 MB (such as large lockfiles). Fall back to the Git Blobs API.
      if (response.content.length === 0) {
        if (response.encoding === 'none' && typeof response.size === 'number' && response.size > 0 && typeof response.sha === 'string') {
          const blob = await this.apiRequest(
            `GET /repos/${this.owner}/${this.repo}/git/blobs/${encodeURIComponent(response.sha)}`,
          )
          if (blob && typeof blob.content === 'string') {
            return Buffer.from(blob.content, blob.encoding === 'base64' ? 'base64' : 'utf-8').toString('utf-8')
          }
        }
        return ''
      }

      return Buffer.from(response.content, response.encoding === 'base64' ? 'base64' : 'utf-8').toString('utf-8')
    }
    catch (error) {
      if (error instanceof GitHubApiError && error.isNotFound)
        return null
      throw error
    }
  }

  /**
   * Fetch a pull request's unified diff.
   *
   * Uses the diff media type rather than assembling per-file patches, so the
   * result is the same shape `git diff` produces and one parser serves both
   * local and pull request review.
   *
   * @param prNumber - Pull request to read
   * @returns Unified diff text
   */
  async getPullRequestDiff(prNumber: number): Promise<string> {
    const response = await fetchWithTimeout(
      `${this.apiUrl}/repos/${this.owner}/${this.repo}/pulls/${prNumber}`,
      {
        headers: {
          'Authorization': `Bearer ${this.token}`,
          'Accept': 'application/vnd.github.v3.diff',
          'User-Agent': 'buddy',
        },
      },
    )

    // GitHub answers 406 to a diff over 20,000 lines or 300 files.
    if (response.status === 406) {
      await response.body?.cancel().catch(() => {})
      this.logger.debug(`PR #${prNumber} is too large for one diff, reading its files instead`)
      return this.pullRequestFilesDiff(prNumber)
    }

    if (!response.ok) {
      throw new GitHubApiError(
        `Failed to fetch diff for PR #${prNumber}: ${response.status} ${response.statusText}`,
        response.status,
        'GET',
        `${this.apiUrl}/repos/${this.owner}/${this.repo}/pulls/${prNumber}`,
        `${this.owner}/${this.repo}`,
      )
    }

    return await response.text()
  }

  /** Build a pull request's diff from its list of files, which has no overall size limit. */
  private async pullRequestFilesDiff(prNumber: number): Promise<string> {
    // GitHub lists at most 3,000 files.
    const maxPages = 30
    const files: Array<{ filename: string, previous_filename?: string, status: string, patch?: string, changes: number, sha?: string }> = []

    for (let page = 1; page <= maxPages; page++) {
      const batch = await this.apiRequest(`GET /repos/${this.owner}/${this.repo}/pulls/${prNumber}/files?per_page=100&page=${page}`) as typeof files
      files.push(...batch)
      if (batch.length < 100)
        break
      if (page === maxPages)
        this.logger.warn(`⚠️ PR #${prNumber} changes more files than GitHub lists, so some are missing from its diff`)
    }

    const statuses: Record<string, 'added' | 'deleted' | 'renamed'> = { added: 'added', removed: 'deleted', renamed: 'renamed' }
    return joinFileDiffs(files.map(file => ({
      path: file.filename,
      previousPath: file.previous_filename,
      status: statuses[file.status] ?? 'modified',
      patch: file.patch ?? '',
      // One that was only renamed, deleted or added empty has no changes to show.
      ...(file.patch === undefined && (file.changes > 0 || file.status === 'modified' || file.status === 'changed' || (file.status === 'added' && file.sha !== EMPTY_BLOB))
        ? { unavailable: file.sha ?? 'too large' }
        : {}),
    })))
  }

  /**
   * Post a review with inline comments.
   *
   * Comments whose anchor GitHub rejects are retried once without them, so a
   * single bad line number costs its own comment rather than the whole review.
   *
   * @param prNumber - Pull request to review
   * @param review - Summary body, inline comments and the review event
   * @returns Whether inline comments survived the post
   */
  async createReview(prNumber: number, review: ReviewSubmission): Promise<ReviewSubmissionResult> {
    const endpoint = `POST /repos/${this.owner}/${this.repo}/pulls/${prNumber}/reviews`
    const comments = review.comments ?? []
    const payload = ({ startLine, ...comment }: ReviewComment): Record<string, unknown> =>
      startLine === undefined ? comment : { ...comment, start_line: startLine, start_side: comment.side }
    const submission = {
      body: review.body,
      event: review.event,
      ...(review.commitId ? { commit_id: review.commitId } : {}),
    }

    try {
      await this.apiRequest(endpoint, { ...submission, ...(comments.length > 0 ? { comments: comments.map(payload) } : {}) })
      this.logger.success(`✅ Posted review on PR #${prNumber} (${comments.length} inline comment(s))`)
      return { posted: true, inlineComments: comments.length, unplaced: [] }
    }
    catch (error) {
      // GitHub validates a review as a unit: one line it cannot anchor rejects
      // every comment with it. Any other failure is not about the anchors.
      if (comments.length === 0 || !(error instanceof GitHubApiError) || error.status !== 422) {
        this.logger.error(`❌ Failed to post review on PR #${prNumber}: ${formatError(error)}`)
        throw error
      }
      this.logger.warn(`⚠️ GitHub rejected the review as a whole (${formatError(error)}); posting its comments one by one`)
    }

    await this.apiRequest(endpoint, submission)

    const commitId = review.commitId ?? await this.getPullRequestHeadSha(prNumber)
    const unplaced: ReviewComment[] = []
    for (const comment of comments) {
      try {
        await this.apiRequest(`POST /repos/${this.owner}/${this.repo}/pulls/${prNumber}/comments`, {
          ...payload(comment),
          commit_id: commitId,
        })
      }
      catch (error) {
        this.logger.warn(`⚠️ Could not place a comment on ${comment.path}:${comment.line}: ${formatError(error)}`)
        unplaced.push(comment)
      }
    }

    return { posted: true, inlineComments: comments.length - unplaced.length, unplaced }
  }

  /**
   * Login of the account this token acts as, or null when GitHub will not say.
   *
   * @throws {Error} When GitHub could not be asked, which says nothing about the token
   */
  private viewerLogin(): Promise<string | null> {
    this.viewer ??= this.graphqlRequest('query { viewer { login } }', {})
      .then(response => typeof response.data?.viewer?.login === 'string' ? response.data.viewer.login : null)
      .catch((error) => {
        this.viewer = undefined
        throw new Error(`Could not tell which account the token belongs to: ${formatError(error)}`, { cause: error })
      })
    return this.viewer
  }

  /**
   * Bodies of the comments and reviews this token's account wrote on a pull
   * request, oldest first.
   *
   * @param prNumber - Pull request to read
   * @returns The bodies, or none when the token has no account
   * @throws {Error} When GitHub could not be asked. Taking that for a pull
   * request nobody has reviewed would post the whole review a second time.
   */
  async listOwnComments(prNumber: number): Promise<string[]> {
    const viewer = await this.viewerLogin()
    if (!viewer) {
      this.logger.warn('⚠️ Could not tell which account this token belongs to, so earlier reviews are not read')
      return []
    }

    interface Authored { body?: string | null, user?: { login?: string, type?: string } | null, created_at?: string, submitted_at?: string }
    // GraphQL and REST disagree on whether an app's login ends in `[bot]`. The
    // suffix is only ignored for accounts REST says are apps, so a person who
    // registered the bare name is not mistaken for one.
    const bare = (login: string): string => login.toLowerCase().replace(/\[bot\]$/, '')
    const isOwn = ({ user }: Authored): boolean => Boolean(user?.login)
      && (user!.login === viewer || (user!.type === 'Bot' && bare(user!.login!) === bare(viewer)))

    const [comments, inline, reviews] = await Promise.all([
      this.allPages<Authored>(`/repos/${this.owner}/${this.repo}/issues/${prNumber}/comments`),
      this.allPages<Authored>(`/repos/${this.owner}/${this.repo}/pulls/${prNumber}/comments`),
      this.allPages<Authored>(`/repos/${this.owner}/${this.repo}/pulls/${prNumber}/reviews`),
    ])

    const writtenAt = (item: Authored): number => Date.parse(item.submitted_at ?? item.created_at ?? '') || 0
    return [...comments, ...inline, ...reviews]
      .filter(isOwn)
      .sort((x, y) => writtenAt(x) - writtenAt(y))
      .map(item => item.body ?? '')
  }

  /**
   * Ask GitHub to merge a pull request itself once its required checks pass.
   *
   * This is the preferred auto-merge path: GitHub owns the waiting, so a
   * workflow run doesn't have to poll. It only works on repositories that
   * have auto-merge enabled and at least one required check — without those,
   * the mutation fails and the caller should fall back to merging directly
   * once checks are observed green.
   *
   * @param prNumber - Pull request to queue
   * @param strategy - Merge method to use
   * @returns `true` when GitHub accepted the request, `false` when the
   * repository cannot queue it (branch protection or auto-merge not set up)
   * @throws {GitHubApiError} When the API call itself fails
   */
  async enableAutoMerge(prNumber: number, strategy: 'merge' | 'squash' | 'rebase' = 'squash'): Promise<boolean> {
    const pr = await this.apiRequest(`GET /repos/${this.owner}/${this.repo}/pulls/${prNumber}`)
    const mutation = `mutation($pullRequestId: ID!, $mergeMethod: PullRequestMergeMethod!) {
      enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId, mergeMethod: $mergeMethod }) {
        pullRequest { number }
      }
    }`

    const response = await this.graphqlRequest(mutation, {
      pullRequestId: pr.node_id,
      mergeMethod: strategy.toUpperCase(),
    })

    if (response.errors?.length) {
      // "Pull request is in clean status" means there is nothing to wait for,
      // so GitHub refuses to queue it. That is a fallback signal, not a bug.
      const message = response.errors.map((error: { message: string }) => error.message).join('; ')
      this.logger.info(`ℹ️ GitHub could not queue auto-merge for PR #${prNumber}: ${message}`)
      return false
    }

    this.logger.success(`✅ Auto-merge queued for PR #${prNumber} (${strategy})`)
    return true
  }

  async cancelAutoMerge(prNumber: number): Promise<boolean> {
    const query = `query($owner: String!, $repo: String!, $number: Int!) {
      viewer { login }
      repository(owner: $owner, name: $repo) {
        pullRequest(number: $number) { id autoMergeRequest { enabledBy { login } } }
      }
    }`
    const { data, errors } = await this.graphqlRequest(query, { owner: this.owner, repo: this.repo, number: prNumber })
    if (errors?.length)
      throw new Error(errors.map((error: { message: string }) => error.message).join('; '))

    // An app is `name[bot]` as the viewer and `name` as an actor.
    const account = (login?: string): string | undefined => login?.replace(/\[bot\]$/, '').toLowerCase()
    const pr = data?.repository?.pullRequest
    const queuedBy = account(pr?.autoMergeRequest?.enabledBy?.login)
    if (!queuedBy || queuedBy !== account(data?.viewer?.login))
      return false

    const response = await this.graphqlRequest(`mutation($pullRequestId: ID!) {
      disablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId }) { pullRequest { number } }
    }`, { pullRequestId: pr.id })
    if (response.errors?.length)
      throw new Error(response.errors.map((error: { message: string }) => error.message).join('; '))
    return true
  }

  /**
   * List the review threads on a pull request, oldest first.
   *
   * REST exposes review comments but not the threads they belong to, nor
   * whether one is resolved — both of which are GraphQL-only. Resolves `[]`
   * rather than throwing, because a caller tidying up should treat an
   * unreadable conversation as nothing to tidy.
   *
   * @param prNumber - Pull request to read
   * @returns Threads, oldest first; `[]` when unreadable
   */
  async listReviewThreads(prNumber: number): Promise<ReviewThread[]> {
    const query = `query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
      repository(owner: $owner, name: $repo) {
        pullRequest(number: $number) {
          reviewThreads(first: 100, after: $cursor) {
            pageInfo { hasNextPage endCursor }
            nodes {
              id
              isResolved
              path
              resolvedBy { login }
              comments(first: 10) { nodes { body author { login } } }
            }
          }
        }
      }
    }`

    try {
      const threads: ReviewThread[] = []
      let cursor: string | null = null
      const maxPages = 10

      for (let page = 0; page < maxPages; page++) {
        const response = await this.graphqlRequest(query, {
          owner: this.owner,
          repo: this.repo,
          number: prNumber,
          cursor,
        })

        if (response.errors?.length) {
          this.logger.debug(`Could not read review threads on #${prNumber}: ${
            response.errors.map((error: { message: string }) => error.message).join('; ')
          }`)
          return threads
        }

        const connection = response.data?.repository?.pullRequest?.reviewThreads
        const nodes = connection?.nodes ?? []
        for (const node of nodes) {
          if (!node)
            continue
          threads.push({
            id: String(node.id),
            isResolved: Boolean(node.isResolved),
            ...(node.path ? { path: String(node.path) } : {}),
            ...(node.comments?.nodes?.[0]?.body ? { body: String(node.comments.nodes[0].body) } : {}),
            ...(node.isResolved && node.resolvedBy?.login ? { resolvedBy: String(node.resolvedBy.login) } : {}),
            // Preserve a deleted opener at index 0 as '' so a later Buddy reply
            // can never shift into index 0 and close a human-opened thread.
            authorLogins: (node.comments?.nodes ?? [])
              .map((comment: { author?: { login?: string } | null }, idx: number) =>
                typeof comment?.author?.login === 'string'
                  ? comment.author.login
                  : (idx === 0 ? '' : undefined),
              )
              .filter((login: unknown): login is string => typeof login === 'string'),
          })
        }

        if (!connection?.pageInfo?.hasNextPage || !connection.pageInfo.endCursor)
          break
        cursor = String(connection.pageInfo.endCursor)
      }

      return threads
    }
    catch (error) {
      this.logger.debug(`Could not read review threads on #${prNumber}: ${formatError(error)}`)
      return []
    }
  }

  /**
   * Mark a review thread resolved.
   *
   * @param _prNumber - Unused; GitHub thread ids are globally addressable
   * @param threadId - Thread to resolve
   * @returns Whether GitHub accepted it
   */
  async resolveReviewThread(_prNumber: number, threadId: string): Promise<boolean> {
    const mutation = `mutation($threadId: ID!) {
      resolveReviewThread(input: { threadId: $threadId }) {
        thread { isResolved }
      }
    }`

    try {
      const response = await this.graphqlRequest(mutation, { threadId })

      if (response.errors?.length) {
        this.logger.warn(`Could not resolve review thread: ${
          response.errors.map((error: { message: string }) => error.message).join('; ')
        }`)
        return false
      }

      return Boolean(response.data?.resolveReviewThread?.thread?.isResolved)
    }
    catch (error) {
      this.logger.warn(`Could not resolve review thread: ${formatError(error)}`)
      return false
    }
  }

  /**
   * Aggregate state of the checks and commit statuses on a PR's head commit.
   *
   * @param prNumber - Pull request to inspect
   * @returns `'success'` when everything passed, `'failure'` when anything
   * failed, `'pending'` while work is outstanding, and `'none'` when the
   * repository reports no checks at all
   */
  async getPullRequestChecksState(prNumber: number): Promise<'success' | 'failure' | 'pending' | 'none'> {
    try {
      const pr = await this.apiRequest(`GET /repos/${this.owner}/${this.repo}/pulls/${prNumber}`)
      const ref = pr.head.sha

      const [status, firstChecks] = await Promise.all([
        this.apiRequest(`GET /repos/${this.owner}/${this.repo}/commits/${ref}/status`),
        this.apiRequest(`GET /repos/${this.owner}/${this.repo}/commits/${ref}/check-runs?per_page=100&page=1`),
      ])

      const runs: Array<{ status: string, conclusion: string | null }> = [...(firstChecks?.check_runs ?? [])]
      const totalCount = typeof firstChecks?.total_count === 'number' ? firstChecks.total_count : runs.length
      for (let page = 2; runs.length < totalCount && page <= 10; page++) {
        const nextChecks = await this.apiRequest(
          `GET /repos/${this.owner}/${this.repo}/commits/${ref}/check-runs?per_page=100&page=${page}`,
        )
        const pageRuns = nextChecks?.check_runs ?? []
        if (pageRuns.length === 0)
          break
        runs.push(...pageRuns)
        if (pageRuns.length < 100)
          break
      }

      const hasLegacyStatuses = (status?.statuses?.length ?? 0) > 0

      if (runs.length === 0 && !hasLegacyStatuses)
        return 'none'

      const failed = runs.some(run =>
        run.conclusion !== null
        && ['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure'].includes(run.conclusion),
      )
      if (failed || (hasLegacyStatuses && (status?.state === 'failure' || status?.state === 'error')))
        return 'failure'

      const running = runs.some(run =>
        run.status !== 'completed'
        || run.conclusion === null
        || run.conclusion === 'stale',
      )
      if (running || (hasLegacyStatuses && status?.state === 'pending'))
        return 'pending'

      return 'success'
    }
    catch (error) {
      // An unreadable check state must not be mistaken for a green one.
      this.logger.warn(`⚠️ Could not read check state for PR #${prNumber}: ${formatError(error)}`)
      return 'pending'
    }
  }

  /**
   * Issue a GraphQL request against the configured GitHub API.
   *
   * Errors are returned in the payload rather than thrown, because GraphQL
   * reports business-level refusals (such as a PR not being auto-mergeable)
   * with HTTP 200 and an `errors` array.
   */
  /** Resolve the GraphQL endpoint for GitHub.com or GitHub Enterprise Server. */
  private graphqlUrl(): string {
    // The runner's own address, unless the configuration points somewhere else.
    const isRunnersServer = this.apiUrl === (process.env.GITHUB_API_URL?.trim().replace(/\/+$/, '') || DEFAULT_GITHUB_API_URL)
    return (isRunnersServer && process.env.GITHUB_GRAPHQL_URL?.trim()) || gitHubGraphqlOf(this.apiUrl)
  }

  private async graphqlRequest(query: string, variables: Record<string, unknown>): Promise<any> {
    const endpoint = this.graphqlUrl()
    const response = await fetchWithTimeout(endpoint, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${this.token}`,
        'Content-Type': 'application/json',
        'User-Agent': 'buddy',
      },
      body: JSON.stringify({ query, variables }),
    })

    if (!response.ok) {
      throw new GitHubApiError(
        `GraphQL request failed: ${response.status} ${response.statusText}`,
        response.status,
        'POST',
        endpoint,
        `${this.owner}/${this.repo}`,
      )
    }

    return await response.json()
  }

  /**
   * Delete a branch using pure git commands (no API calls)
   */
  async deleteBranch(branchName: string): Promise<void> {
    if (!branchName || branchName.startsWith('-'))
      throw new Error(`Refusing to delete invalid branch name: ${branchName}`)

    try {
      // Use pure git to delete the remote branch (no API calls!)
      await this.runCommand('git', ['push', 'origin', '--delete', branchName])
      this.logger.info(`✅ Deleted branch ${branchName} via git`)
    }
    catch (error) {
      // The local tracking branch is tidied either way; it is not what the
      // caller asked about and its absence is not an error.
      try {
        await this.runCommand('git', ['branch', '-D', branchName])
      }
      catch {
        // Ignore local deletion errors - branch might not exist locally
      }

      // A branch that is already gone is the outcome the caller wanted, so
      // that one failure is a success. Every other failure — no push
      // permission, network, protected branch — is reported by throwing, the
      // way the GitLab and Bitbucket providers already do. This used to
      // swallow all of them, which made `cleanupStaleBranches`'s `failed`
      // bucket unreachable: every branch was reported deleted whether the
      // push succeeded or not.
      if (/remote ref does not exist|unable to delete '[^']*': remote ref/i.test(formatError(error))) {
        this.logger.info(`ℹ️ Branch ${branchName} was already gone`)
        return
      }

      this.logger.warn(`⚠️ Failed to delete remote branch ${branchName}: ${formatError(error)}`)
      throw error
    }
  }

  /**
   * Get all buddy branches from the repository using local git commands
   */
  async getBuddyBranches(): Promise<Array<{ name: string, sha: string, lastCommitDate: Date }>> {
    try {
      // Use local git to get all remote branches
      const remoteBranchesOutput = await this.runCommand('git', ['branch', '-r', '--format=%(refname:short) %(objectname) %(committerdate:iso8601)'])

      const branches: Array<{ name: string, sha: string, lastCommitDate: Date }> = []

      for (const line of remoteBranchesOutput.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed)
          continue

        const parts = trimmed.split(' ')
        if (parts.length < 3)
          continue

        const fullBranchName = parts[0] // e.g., "origin/buddy/update-deps"
        const sha = parts[1]
        const dateStr = parts.slice(2).join(' ') // Join back in case date has spaces

        // Extract just the branch name without remote prefix
        const branchName = fullBranchName.replace(/^origin\//, '')

        // Only include buddy branches
        if (!isBuddyBranch(branchName))
          continue

        const lastCommitDate = new Date(dateStr)
        if (Number.isNaN(lastCommitDate.getTime())) {
          this.logger.warn(`⚠️ Failed to parse date for branch ${branchName}: ${dateStr}`)
          branches.push({
            name: branchName,
            sha,
            // Fail safe: unknown dates must not look ancient to stale-branch cleanup.
            lastCommitDate: new Date(),
          })
        }
        else {
          branches.push({
            name: branchName,
            sha,
            lastCommitDate,
          })
        }
      }

      this.logger.info(`🔍 Found ${branches.length} buddy branches using local git`)
      return branches
    }
    catch (error) {
      this.logger.warn('⚠️ Failed to fetch buddy branches via git, falling back to API:', error)

      // Fallback to API method if git fails
      return this.getBuddyBranchesViaAPI()
    }
  }

  /**
   * Fallback method to get buddy branches via API (original implementation)
   */
  private async getBuddyBranchesViaAPI(): Promise<Array<{ name: string, sha: string, lastCommitDate: Date }>> {
    try {
      // Fetch all branches with pagination
      let allBranches: any[] = []
      let page = 1
      const perPage = 100
      const maxPages = 50

      while (page <= maxPages) {
        const branches = await this.apiRequest(`GET /repos/${this.owner}/${this.repo}/branches?per_page=${perPage}&page=${page}`)

        if (!branches || branches.length === 0) {
          break
        }

        allBranches = allBranches.concat(branches)

        // If we got less than perPage results, we've reached the end
        if (branches.length < perPage) {
          break
        }

        page++
      }

      this.logger.info(`🔍 Found ${allBranches.length} total branches in repository`)

      // Filter for buddy branches
      const buddyBranches = allBranches.filter((branch: any) => isBuddyBranch(branch.name))
      this.logger.info(`🤖 Found ${buddyBranches.length} buddy branches`)

      // Get detailed info for each branch with bounded concurrency so large
      // repos do not trip GitHub secondary rate limits.
      const branchDetails = await mapWithConcurrency(
        buddyBranches,
        async (branch: any) => {
          try {
            const commit = await this.apiRequest(`GET /repos/${this.owner}/${this.repo}/commits/${branch.commit.sha}`)
            const parsed = new Date(commit.commit.committer.date)
            return {
              name: branch.name,
              sha: branch.commit.sha,
              lastCommitDate: Number.isNaN(parsed.getTime()) ? new Date() : parsed,
            }
          }
          catch (error) {
            this.logger.warn(`⚠️ Failed to get commit info for branch ${branch.name}: ${formatError(error)}`)
            // Fail-safe: treat unknown age as fresh so cleanup never deletes a live branch.
            return {
              name: branch.name,
              sha: branch.commit.sha,
              lastCommitDate: new Date(),
            }
          }
        },
        6,
      )

      return branchDetails
    }
    catch (error) {
      this.logger.warn('⚠️ Failed to fetch buddy branches:', error)
      return []
    }
  }

  /**
   * Get all buddy branches that don't have associated open PRs
   */
  async getOrphanedBuddyBranches(): Promise<Array<{ name: string, sha: string, lastCommitDate: Date }>> {
    try {
      const buddyBranches = await this.getBuddyBranches()

      const prBranches = await this.getOpenPRBranches()

      // Filter out branches that have active PRs
      const orphanedBranches = buddyBranches.filter(branch => !prBranches.has(branch.name))

      return orphanedBranches
    }
    catch (error) {
      this.logger.warn('⚠️ Failed to identify orphaned branches:', error)
      return []
    }
  }

  /**
   * Get the set of buddy branches that currently have open PRs.
   *
   * Uses the GitHub REST API as the authoritative source. Earlier versions
   * scraped the PR HTML page for `State--open` CSS classes, which silently
   * broke when GitHub removed those classes — every open PR was misreported
   * as closed, causing cleanupStaleBranches to delete the live PR's branch
   * (which in turn auto-closed the PR).
   */
  private async getOpenPRBranches(): Promise<Set<string>> {
    try {
      const openPRs = await this.getPullRequests('open')
      const protectedBranches = new Set<string>(
        openPRs
          .map(pr => pr.head)
          .filter(head => isBuddyBranch(head)),
      )

      this.logger.info(`🔍 GitHub API reports ${openPRs.length} open PR(s); ${protectedBranches.size} are buddy branches`)
      this.logger.info(`🛡️ Protecting ${protectedBranches.size} branches with confirmed open PRs`)
      return protectedBranches
    }
    catch (error) {
      this.logger.warn('⚠️ Failed to fetch open PRs via API, falling back to age-based protection:', error)

      // Conservative fallback: protect branches less than 30 days old
      try {
        const allBuddyBranches = await this.getBuddyBranches()
        const thirtyDaysAgo = new Date()
        thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30)

        const conservativeBranches = new Set<string>()
        for (const branch of allBuddyBranches) {
          if (branch.lastCommitDate > thirtyDaysAgo) {
            conservativeBranches.add(branch.name)
          }
        }

        this.logger.info(`🛡️ Conservative fallback: protecting ${conservativeBranches.size} branches newer than 30 days`)
        return conservativeBranches
      }
      catch {
        // Nothing to protect by name; the age limit of the cleanup still holds.
        this.logger.info('⚠️ Could not enumerate branches for age-based fallback')
        return new Set<string>()
      }
    }
  }

  /**
   * Delete buddy branches without an open pull request.
   *
   * @param olderThanDays - Leave branches with a more recent commit alone
   * @param dryRun - Report what would be deleted without deleting it
   */
  async cleanupStaleBranches(olderThanDays = 7, dryRun = false): Promise<{ deleted: string[], failed: string[] }> {
    this.logger.info(`🔍 Looking for buddy branches without open PRs...`)

    const orphanedBranches = await this.getOrphanedBuddyBranches()
    this.logger.info(`🔍 Found ${orphanedBranches.length} orphaned buddy branches (no associated open PRs)`)

    const cutoff = Date.now() - olderThanDays * 24 * 60 * 60 * 1000
    const branchesToDelete = orphanedBranches.filter(branch => branch.lastCommitDate.getTime() < cutoff)
    this.logger.info(`🔍 ${branchesToDelete.length} of them are older than ${olderThanDays} days`)

    // Show some examples of what we found
    if (branchesToDelete.length > 0) {
      this.logger.info('📋 Sample of branches to delete:')
      branchesToDelete.slice(0, 5).forEach((branch) => {
        const daysOld = Math.floor((Date.now() - branch.lastCommitDate.getTime()) / (1000 * 60 * 60 * 24))
        this.logger.info(`  - ${branch.name} (${daysOld} days old)`)
      })
      if (branchesToDelete.length > 5) {
        this.logger.info(`  ... and ${branchesToDelete.length - 5} more`)
      }
    }

    if (branchesToDelete.length === 0) {
      this.logger.info('✅ No branches to clean up!')
      return { deleted: [], failed: [] }
    }

    const staleBranches = branchesToDelete

    if (dryRun) {
      this.logger.info('🔍 [DRY RUN] Would delete the following branches:')
      staleBranches.forEach((branch) => {
        const daysOld = Math.floor((Date.now() - branch.lastCommitDate.getTime()) / (1000 * 60 * 60 * 24))
        this.logger.info(`  - ${branch.name} (${daysOld} days old, last commit: ${branch.lastCommitDate.toISOString()})`)
      })
      return { deleted: staleBranches.map(b => b.name), failed: [] }
    }

    const deleted: string[] = []
    const failed: string[] = []

    this.logger.info(`🧹 Cleaning up ${staleBranches.length} stale branches...`)

    // Delete branches in smaller batches with longer delays to avoid rate limiting
    const batchSize = 5 // Reduced from 10 to be more conservative
    for (let i = 0; i < staleBranches.length; i += batchSize) {
      const batch = staleBranches.slice(i, i + batchSize)
      const batchNumber = Math.floor(i / batchSize) + 1
      const totalBatches = Math.ceil(staleBranches.length / batchSize)

      this.logger.info(`🔄 Processing batch ${batchNumber}/${totalBatches} (${batch.length} branches)`)

      // Process branches sequentially within batch to avoid overwhelming the API
      for (const branch of batch) {
        try {
          await this.deleteBranch(branch.name)
          deleted.push(branch.name)
          this.logger.info(`✅ Deleted: ${branch.name}`)
        }
        catch (error) {
          failed.push(branch.name)
          this.logger.warn(`❌ Failed to delete ${branch.name}: ${formatError(error)}`)
        }

        // Small delay between individual deletions within batch
        await new Promise(resolve => setTimeout(resolve, 200))
      }

      // Longer delay between batches to be respectful of API limits
      if (i + batchSize < staleBranches.length) {
        const delay = 3000 // 3 seconds between batches
        this.logger.info(`⏳ Waiting ${delay / 1000} seconds before next batch...`)
        await new Promise(resolve => setTimeout(resolve, delay))
      }
    }

    this.logger.info(`🎉 Cleanup complete!`)
    this.logger.info(`  ✅ Successfully deleted: ${deleted.length} branches`)
    this.logger.info(`  ❌ Failed to delete: ${failed.length} branches`)

    if (failed.length > 0) {
      this.logger.info('❌ Failed branches:')
      failed.forEach(branch => this.logger.info(`  - ${branch}`))
    }

    return { deleted, failed }
  }

  /**
   * Make an authenticated API request to GitHub.
   *
   * @param endpoint - `METHOD /path` pair, e.g. `GET /repos/o/r/pulls`
   * @param data - JSON body, sent only for POST/PATCH/PUT
   * @param tokenOverride - Use a different token than the instance default
   * @param retries - Transport-level retry attempts for rate limits
   * @throws {GitHubApiError} On any non-2xx response
   */
  private async apiRequest(endpoint: string, data?: any, tokenOverride?: string, retries?: number): Promise<any> {
    const spaceIdx = endpoint.indexOf(' ')
    const method = spaceIdx === -1 ? 'GET' : endpoint.slice(0, spaceIdx)
    const path = spaceIdx === -1 ? endpoint : endpoint.slice(spaceIdx + 1)
    const url = `${this.apiUrl}${path}`
    const effectiveToken = tokenOverride || this.token

    const options: RequestInit = {
      method,
      headers: {
        'Authorization': `Bearer ${effectiveToken}`,
        'Accept': 'application/vnd.github.v3+json',
        'Content-Type': 'application/json',
        'User-Agent': 'buddy',
      },
    }

    if (data && (method === 'POST' || method === 'PATCH' || method === 'PUT')) {
      options.body = JSON.stringify(data)
    }

    const response = await fetchWithTimeout(url, {
      ...options,
      // Reading again is free, and a single 502 should not decide anything.
      retries: retries ?? (method === 'GET' ? 2 : 0),
      onRetry: ({ delayMs, reason }) =>
        this.logger.info(`⏳ ${reason} on ${method} ${path}, retrying in ${Math.round(delayMs / 1000)}s...`),
    })

    if (!response.ok) {
      const errorBody = await response.text()
      const tokenHint = effectiveToken
        ? 'token present ([REDACTED])'
        : 'NO TOKEN — ensure GITHUB_TOKEN or BUDDY_TOKEN is set'
      throw new GitHubApiError(
        `GitHub API error: ${response.status} ${response.statusText}\n`
        + `  URL: ${method} ${url}\n`
        + `  Auth: ${tokenHint}\n`
        + `  Repo: ${this.owner}/${this.repo}\n`
        + `${errorBody}`,
        response.status,
        method,
        url,
        `${this.owner}/${this.repo}`,
        errorBody,
      )
    }

    if (response.headers.get('content-type')?.includes('application/json')) {
      return response.json()
    }

    return response.text()
  }

  /**
   * Make an authenticated API request, retrying through rate limits.
   *
   * Retry now lives in the transport, which can read `Retry-After` and
   * `x-ratelimit-reset` off the response instead of guessing a backoff from
   * the error message — and which will not replay a POST that the server may
   * already have acted on.
   *
   * @param endpoint - `METHOD /path` pair
   * @param data - JSON body, sent only for POST/PATCH/PUT
   * @param maxRetries - Total attempts allowed, including the first
   */
  private async apiRequestWithRetry(endpoint: string, data?: any, maxRetries = 3): Promise<any> {
    return this.apiRequest(endpoint, data, undefined, Math.max(0, maxRetries - 1))
  }

  async createIssue(options: IssueOptions): Promise<Issue> {
    // Invalidate issue cache since we're creating new data
    this.cache.issues.clear()

    try {
      const response = await this.apiRequestWithRetry(`POST /repos/${this.owner}/${this.repo}/issues`, {
        title: options.title,
        body: options.body,
        assignees: options.assignees || [],
        labels: options.labels || [],
        milestone: options.milestone,
      })

      this.logger.info(`✅ Created issue #${response.number}: ${options.title}`)

      return {
        number: response.number,
        title: response.title,
        body: response.body ?? '',
        state: response.state,
        url: response.html_url,
        createdAt: new Date(response.created_at),
        updatedAt: new Date(response.updated_at),
        closedAt: response.closed_at ? new Date(response.closed_at) : undefined,
        author: response.user.login,
        assignees: response.assignees?.map((a: any) => a.login) || [],
        labels: response.labels?.map((l: any) => typeof l === 'string' ? l : l.name) || [],
        pinned: false, // GitHub API doesn't return pinned status directly
      }
    }
    catch (error) {
      this.logger.error(`❌ Failed to create issue: ${options.title}: ${formatError(error)}`)
      throw error
    }
  }

  private toIssue(issue: GitHubIssueResponse): Issue {
    return {
      number: issue.number,
      title: issue.title,
      body: issue.body ?? '',
      state: issue.state,
      url: issue.html_url,
      createdAt: new Date(issue.created_at),
      updatedAt: new Date(issue.updated_at),
      closedAt: issue.closed_at ? new Date(issue.closed_at) : undefined,
      author: issue.user.login,
      isAuthorTrusted: issue.user.type === 'Bot' || ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(issue.author_association ?? ''),
      assignees: issue.assignees?.map(assignee => assignee.login) ?? [],
      labels: issue.labels?.map(label => typeof label === 'string' ? label : label.name) ?? [],
      pinned: false, // GitHub API doesn't return pinned status directly
    }
  }

  async getIssue(issueNumber: number): Promise<Issue | null> {
    const issue = await this.apiRequestWithRetry(`GET /repos/${this.owner}/${this.repo}/issues/${issueNumber}`).catch(nullWhenMissing) as GitHubIssueResponse | null
    return issue && !issue.pull_request ? this.toIssue(issue) : null
  }

  async getIssues(state: 'open' | 'closed' | 'all' = 'open'): Promise<Issue[]> {
    // Check cache first
    const cacheKey = `${state}`
    const cached = this.cache.issues.get(cacheKey)
    if (cached && this.isCacheValid(cached.timestamp)) {
      this.logger.info(`📦 Using cached issues (state: ${state}, ${cached.data.length} issues)`)
      return cached.data
    }

    try {
      // Paginate — without this, the dashboard issue can be missed on repos
      // with 100+ open issues, causing duplicate dashboard creation.
      const perPage = 100
      const maxPages = 20
      const all: GitHubIssueResponse[] = []
      for (let page = 1; page <= maxPages; page++) {
        const response = await this.apiRequestWithRetry(
          `GET /repos/${this.owner}/${this.repo}/issues?state=${state}&sort=updated&direction=desc&per_page=${perPage}&page=${page}`,
        )
        if (!Array.isArray(response) || response.length === 0)
          break
        all.push(...response)
        if (response.length < perPage)
          break
      }

      // GitHub lists pull requests as issues too.
      const issues = all.filter(issue => !issue.pull_request).map(issue => this.toIssue(issue))

      // Cache the result
      this.cache.issues.set(cacheKey, { data: issues, timestamp: Date.now() })
      this.logger.info(`✅ Fetched and cached ${issues.length} issues (state: ${state})`)

      return issues
    }
    catch (error) {
      this.logger.error('❌ Failed to get issues:', error)
      throw error
    }
  }

  async updateIssue(issueNumber: number, options: Partial<IssueOptions>): Promise<Issue> {
    // Invalidate issue cache since we're modifying data
    this.cache.issues.clear()

    try {
      const updateData: any = {}

      if (options.title !== undefined)
        updateData.title = options.title
      if (options.body !== undefined)
        updateData.body = options.body
      if (options.assignees !== undefined)
        updateData.assignees = options.assignees
      if (options.labels !== undefined)
        updateData.labels = options.labels
      if (options.milestone !== undefined)
        updateData.milestone = options.milestone

      const response = await this.apiRequestWithRetry(`PATCH /repos/${this.owner}/${this.repo}/issues/${issueNumber}`, updateData)

      this.logger.info(`✅ Updated issue #${issueNumber}: ${response.title}`)

      return {
        number: response.number,
        title: response.title,
        body: response.body ?? '',
        state: response.state,
        url: response.html_url,
        createdAt: new Date(response.created_at),
        updatedAt: new Date(response.updated_at),
        closedAt: response.closed_at ? new Date(response.closed_at) : undefined,
        author: response.user.login,
        assignees: response.assignees?.map((a: any) => a.login) || [],
        labels: response.labels?.map((l: any) => typeof l === 'string' ? l : l.name) || [],
        pinned: false, // GitHub API doesn't return pinned status directly
      }
    }
    catch (error) {
      this.logger.error(`❌ Failed to update issue #${issueNumber}: ${formatError(error)}`)
      throw error
    }
  }

  async closeIssue(issueNumber: number): Promise<void> {
    // Invalidate issue cache since we're modifying data
    this.cache.issues.clear()

    try {
      await this.apiRequestWithRetry(`PATCH /repos/${this.owner}/${this.repo}/issues/${issueNumber}`, {
        state: 'closed',
      })

      this.logger.info(`✅ Closed issue #${issueNumber}`)
    }
    catch (error) {
      this.logger.error(`❌ Failed to close issue #${issueNumber}: ${formatError(error)}`)
      throw error
    }
  }

  /**
   * Pin an issue to the top of the repository's issue list.
   *
   * Pinning is a GraphQL-only operation — the REST API has no endpoint for it.
   * GitHub allows at most three pinned issues per repository; exceeding that
   * is reported as a failure and logged rather than thrown, since a dashboard
   * that failed to pin is still a usable dashboard.
   *
   * @param issueNumber - Issue to pin
   * @returns `true` when the issue is now pinned
   */
  async pinIssue(issueNumber: number): Promise<boolean> {
    return await this.setIssuePinned(issueNumber, true)
  }

  /**
   * Remove an issue from the repository's pinned list.
   *
   * @param issueNumber - Issue to unpin
   * @returns `true` when the issue is no longer pinned
   */
  async unpinIssue(issueNumber: number): Promise<boolean> {
    return await this.setIssuePinned(issueNumber, false)
  }

  private async setIssuePinned(issueNumber: number, pinned: boolean): Promise<boolean> {
    const action = pinned ? 'pin' : 'unpin'
    try {
      const issue = await this.apiRequest(`GET /repos/${this.owner}/${this.repo}/issues/${issueNumber}`)
      const mutation = pinned
        ? `mutation($issueId: ID!) { pinIssue(input: { issueId: $issueId }) { issue { number } } }`
        : `mutation($issueId: ID!) { unpinIssue(input: { issueId: $issueId }) { issue { number } } }`

      const response = await this.graphqlRequest(mutation, { issueId: issue.node_id })

      if (response.errors?.length) {
        const message = response.errors.map((error: { message: string }) => error.message).join('; ')
        this.logger.info(`⚠️ Failed to ${action} issue #${issueNumber}: ${message}`)
        return false
      }

      this.logger.info(`📌 ${pinned ? 'Pinned' : 'Unpinned'} issue #${issueNumber}`)
      return true
    }
    catch (error) {
      // Pinning is cosmetic — never fail a dashboard run over it.
      this.logger.info(`⚠️ Failed to ${action} issue #${issueNumber}: ${formatError(error)}`)
      return false
    }
  }
}
