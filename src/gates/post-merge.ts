import type { GitProvider } from '../git/provider'
import type { PullRequest } from '../types'
import type { Logger } from '../utils/logger'
import { editFileOnBranch } from '../git/edit-file'
import { isProtectedBranchRefusal } from '../git/provider'
import { getDefaultLogger } from '../utils/logger'
import { inertText } from '../utils/markdown'
import { findLinkedIssues } from './ai-checks'

/** What to do after a pull request merges. */
export interface PostMergeConfig {
  /** Append the merged change to a changelog file */
  changelog?: { enabled?: boolean, path?: string }
  /** Comment on issues the pull request closed */
  commentOnIssues?: boolean
  /** Refresh the dependency dashboard */
  refreshDashboard?: boolean
}

/** What a post-merge pass did. */
export interface PostMergeOutcome {
  /** Actions that ran, named */
  performed: string[]
  /** Actions that were skipped, and why — never silently dropped */
  skipped: Array<{ action: string, reason: string }>
  /** The skipped actions that were tried and did not work, named */
  failed: string[]
}

/** Where the changelog's unreleased section heading ends (including optional link targets). */
const UNRELEASED_HEADING = /^##\s+\[?unreleased\]?[^\r\n]*/im

export function appendChangelogEntry(content: string, entry: string): string {
  const cleanEntry = entry.replace(/[\r\n]+/g, ' ').trim()
  const bullet = `- ${cleanEntry}`
  const eol = content.includes('\r\n') ? '\r\n' : '\n'
  const normalized = content.replace(/\r\n/g, '\n')

  // Already recorded — match full line so `- fix: a` does not suppress `- fix: abc`.
  if (normalized.split('\n').some(line => line.trim() === bullet))
    return content

  const match = UNRELEASED_HEADING.exec(normalized)
  let updated: string
  if (!match) {
    const firstH2 = /^[ \t]*##\s+/m.exec(normalized)
    if (firstH2) {
      // Insert `## Unreleased` immediately before the first release heading so
      // both Keep-a-Changelog preambles and H2-only changelogs stay intact.
      const before = normalized.slice(0, firstH2.index)
      const after = normalized.slice(firstH2.index)
      const sep = before.length === 0 ? '' : before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n'
      updated = `${before}${sep}## Unreleased\n\n${bullet}\n\n${after}`
    }
    else if (/^[ \t]*#\s+/m.test(normalized)) {
      updated = normalized.replace(
        /^([ \t]*#\s+[^\n]*)(?:\n|$)/m,
        (_full, heading: string) => `${heading}\n\n## Unreleased\n\n${bullet}\n`,
      )
    }
    else {
      updated = `# Changelog\n\n## Unreleased\n\n${bullet}\n\n${normalized}`
    }
  }
  else {
    const insertAt = match.index + match[0].length
    const before = normalized.slice(0, insertAt)
    const after = normalized.slice(insertAt)

    // Placed directly under the heading, so the newest entry reads first.
    updated = `${before}\n\n${bullet}${after.replace(/^\n+/, '\n')}`
  }

  return eol === '\r\n' ? updated.replace(/\n/g, '\r\n') : updated
}

/**
 * Run the configured post-merge actions.
 *
 * Every action is independent and failure-tolerant: the pull request has
 * already merged, so nothing here can be undone by failing, and a changelog
 * that could not be written must not stop the linked issues from being
 * notified.
 *
 * @param provider - Provider to act through
 * @param pr - The merged pull request
 * @param config - Which actions to run
 * @param options - Base branch and logger
 * @returns What ran and what did not
 * @example
 * ```ts
 * const outcome = await runPostMerge(provider, pr, config.postMerge, { baseBranch: 'main' })
 * ```
 */
export async function runPostMerge(
  provider: GitProvider,
  pr: PullRequest,
  config: PostMergeConfig = {},
  options: {
    baseBranch?: string
    /** Where the pull request is, to tell its issues from another repository's */
    repository?: { owner?: string, name?: string }
    logger?: Logger
    /**
     * Refresh the dependency dashboard.
     *
     * A hook rather than something this module does, because refreshing means
     * a full scan and this file only knows about a provider. Absent means the
     * caller cannot refresh, which is reported as a skip rather than passed
     * off as done.
     */
    refreshDashboard?: () => Promise<void>
  } = {},
): Promise<PostMergeOutcome> {
  const logger = options.logger ?? getDefaultLogger()
  const baseBranch = options.baseBranch ?? pr.base ?? 'main'

  const performed: string[] = []
  const skipped: PostMergeOutcome['skipped'] = []
  const failed: string[] = []
  const fail = (action: string, reason: string): void => {
    skipped.push({ action, reason })
    failed.push(action)
  }

  if (config.changelog?.enabled) {
    const path = config.changelog.path ?? 'CHANGELOG.md'

    try {
      // Other merges land around the same time, and each has an entry to add.
      const isRecorded = await editFileOnBranch(provider, {
        branch: baseBranch,
        path,
        message: `docs(changelog): record #${pr.number}`,
        edit: current => appendChangelogEntry(current ?? '', `${pr.title} (#${pr.number})`),
      })
      if (isRecorded)
        performed.push('changelog')
      else
        skipped.push({ action: 'changelog', reason: 'already recorded' })
    }
    catch (error) {
      logger.warn(`⚠️ Could not update the changelog: ${error}`)
      fail('changelog', isProtectedBranchRefusal(error) ? `${baseBranch} takes no direct commits` : 'write failed')
    }
  }

  if (config.commentOnIssues) {
    const linked = findLinkedIssues(pr.body, options.repository)

    if (linked.length === 0) {
      skipped.push({ action: 'comment-on-issues', reason: 'no linked issues' })
    }
    else {
      for (const number of linked) {
        try {
          // Prefer the dedicated issue-comment endpoint so GitLab/Bitbucket do
          // not cross-post onto a PR/MR that shares the issue number.
          const postIssueComment = provider.createIssueComment
            ? (n: number, body: string) => provider.createIssueComment!(n, body)
            : (n: number, body: string) => provider.createComment(n, body)
          await postIssueComment(number, `Resolved by [#${pr.number}](${pr.url}) — ${inertText(pr.title)}`)
          performed.push(`comment-on-issue-${number}`)
        }
        catch (error) {
          logger.warn(`⚠️ Could not comment on #${number}: ${error}`)
          fail(`comment-on-issue-${number}`, 'comment failed')
        }
      }
    }
  }

  if (config.refreshDashboard) {
    // This branch used to push `refresh-dashboard` onto `performed` and do
    // nothing at all — the one action here that reported success without
    // having any work behind it.
    if (!options.refreshDashboard) {
      skipped.push({ action: 'refresh-dashboard', reason: 'no dashboard refresher was supplied' })
    }
    else {
      try {
        await options.refreshDashboard()
        performed.push('refresh-dashboard')
      }
      catch (error) {
        logger.warn(`⚠️ Could not refresh the dashboard: ${error}`)
        fail('refresh-dashboard', 'refresh failed')
      }
    }
  }

  return { performed, skipped, failed }
}

/**
 * Whether a webhook payload describes a merged pull request.
 *
 * `pull_request: [closed]` fires for both merges and abandonments, and the
 * post-merge actions must not run for a pull request somebody gave up on.
 *
 * @param event - The webhook payload
 * @returns Whether this is a merge
 */
export function isMergeEvent(event: unknown): boolean {
  if (typeof event !== 'object' || event === null)
    return false

  const payload = event as {
    action?: string
    pull_request?: { merged?: boolean }
    object_kind?: string
    object_attributes?: { state?: string, action?: string }
    pullrequest?: { state?: string }
    comment?: unknown
    approval?: unknown
  }

  // GitHub pull_request webhook
  if (payload.action === 'closed' && payload.pull_request?.merged === true)
    return true

  // GitLab merge_request webhook (ignore label/title `update` events on already-merged MRs)
  if (
    payload.object_kind === 'merge_request'
    && (payload.object_attributes?.action !== undefined
      ? payload.object_attributes.action === 'merge'
      : payload.object_attributes?.state === 'merged')
  ) {
    return true
  }

  // Bitbucket pullrequest:fulfilled webhook (ignore comment/approval events on already-merged PRs)
  if (payload.pullrequest?.state === 'MERGED' && payload.comment === undefined && payload.approval === undefined)
    return true

  return false
}
