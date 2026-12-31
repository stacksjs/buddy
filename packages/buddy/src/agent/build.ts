import type { AiClient } from '../ai/types'
import type { GitProvider } from '../git/provider'
import type { Issue, PullRequest } from '../types'
import type { Logger } from '../utils/logger'
import type { Verification } from './stacked'
import { redact } from '../ai/redact'
import { formatError } from '../utils/errors'
import { runGit } from '../utils/git'
import { getDefaultLogger } from '../utils/logger'
import { inertText } from '../utils/markdown'
import { assertSafeToInstall, readChangedFiles, takeBaseline, UnsafeInstallError } from './changes'
import { implementMode } from './modes'
import { proposeChange } from './publish'
import { runAgent } from './runner'
import { unverifiedReason, verifyAgainst } from './stacked'
import { BUILTIN_TOOLS } from './toolbelt'
import { createReadIssueTool } from './tools/issue'

/** Inputs to building an issue. */
export interface BuildOptions {
  provider: GitProvider
  /** The issue to implement */
  issue: Pick<Issue, 'number' | 'title'>
  ai: AiClient
  /** Checkout of the base branch the agent works in */
  workspace: string
  baseBranch: string
  /** Explicit test command, else detected */
  testCommand?: string[]
  /** Let commands run where they cannot be isolated from Buddy's credentials */
  allowUnisolatedCommands?: boolean
  logger?: Logger
}

/** What building an issue produced. */
export interface BuildResult {
  /** The draft pull request, when there was something to propose */
  pullRequest?: PullRequest
  /** Files the agent changed */
  changedFiles: string[]
  /** What to say back on the issue */
  comment: string
}

/** Branch for an issue's implementation; the same one every time it is asked for. */
export function buildBranchName(issueNumber: number): string {
  return `buddy/issue-${issueNumber}`
}

/**
 * Implement an issue and propose the result as a draft pull request.
 *
 * Always a draft, whatever the tests say: nobody has read it yet, and its
 * description states whether they passed.
 *
 * @param options - Provider, issue and workspace
 * @returns The pull request, and what to say back on the issue
 * @example
 * ```ts
 * const { comment } = await runBuild({ provider, issue, ai, workspace, baseBranch: 'main' })
 * await provider.createIssueComment(issue.number, comment)
 * ```
 */
export async function runBuild(options: BuildOptions): Promise<BuildResult> {
  const logger = options.logger ?? getDefaultLogger()
  const { provider, issue, workspace, baseBranch } = options
  const baseline = await takeBaseline(workspace)

  const result = await runAgent(options.ai, {
    mode: implementMode,
    task: [
      `Implement what issue #${issue.number} of this repository asks for.`,
      '',
      'Call `read_issue` first to see the request, then read enough of the code to',
      'follow its conventions. Make the smallest change that fully answers it, with',
      'tests where the project has them.',
      '',
      'Run the project\'s tests or build before reporting the work done. Finish with a',
      'short summary of what you changed and anything a reviewer should look at; it',
      'becomes the pull request description. If the request is too vague to implement,',
      'change nothing and say what you would need to know.',
    ].join('\n'),
    tools: [...BUILTIN_TOOLS, createReadIssueTool(provider, issue.number, false)],
    context: { workspace, baseBranch, ...(options.allowUnisolatedCommands ? { allowUnisolatedCommands: true } : {}) },
    logger,
  })

  const entries = await baseline.changes()
  const changedFiles = entries.map(entry => entry.path)
  const summary = inertText(redact(result.output)).trim()

  if (result.stopReason !== 'completed') {
    return {
      changedFiles,
      comment: [`I could not finish this (${result.stopReason}), so I opened no pull request.`, summary].filter(Boolean).join('\n\n'),
    }
  }
  if (entries.length === 0) {
    return {
      changedFiles,
      comment: summary || 'I read the issue and found nothing to change.',
    }
  }

  const moved = await changedOnBase(workspace, baseline.commit, baseBranch, changedFiles)
  if (moved.length > 0) {
    return {
      changedFiles,
      comment: `${baseBranch} changed ${moved.map(path => `\`${path}\``).join(', ')} while I was working on the same files, so I opened no pull request over it. Tick the box again to start from the current state.`,
    }
  }

  try {
    await assertSafeToInstall(workspace, baseline.commit, entries)
  }
  catch (error) {
    if (!(error instanceof UnsafeInstallError))
      throw error
    return { changedFiles, comment: `I opened no pull request. ${error.message}` }
  }

  const files = await readChangedFiles(workspace, entries)
  const verification = await verifyAgainst(workspace, baseline, options)
  const leftOut = changedFiles.filter(path => !files.some(file => file.path === path))
  const branch = buildBranchName(issue.number)
  const title = `${issue.title} (#${issue.number})`
  const body = [
    `Closes #${issue.number}.`,
    '',
    ...(summary ? [summary, ''] : []),
    describeVerification(verification),
    '',
    ...(leftOut.length > 0 ? [`⚠️ Not included, because I can only commit ordinary files: ${leftOut.map(path => `\`${path}\``).join(', ')}.`, ''] : []),
    'Written by Buddy at a maintainer\'s request. It is a draft because nobody has reviewed it yet.',
  ].join('\n')

  const { pullRequest, updated } = await proposeChange(provider, {
    branch,
    base: baseBranch,
    message: title,
    files,
    pullRequest: { title, body, draft: true },
  })
  logger.success(`✅ ${updated ? 'Updated' : 'Opened'} draft PR #${pullRequest.number} for issue #${issue.number}`)

  return {
    pullRequest,
    changedFiles,
    comment: `I ${updated ? 'updated' : 'opened'} a draft pull request for this: [#${pullRequest.number}](${pullRequest.url}). ${describeVerification(verification)}`,
  }
}

/** Say what the tests did, without letting "not run" read as "passed". */
function describeVerification(verification: Verification): string {
  if (!verification.ran)
    return `ℹ️ ${unverifiedReason(verification)}, so this is unverified.`
  return verification.passed
    ? '✅ The repository\'s tests pass with these changes.'
    : `⚠️ The repository's tests do **not** pass with these changes${verification.failedBefore ? ', and did not without them either' : ''}.`
}

/**
 * Files that moved on the base branch since the workspace was checked out.
 *
 * The commit replaces whole files, so writing over one of these would quietly
 * undo somebody else's change.
 */
async function changedOnBase(workspace: string, start: string, baseBranch: string, paths: string[]): Promise<string[]> {
  try {
    await runGit(['fetch', '--quiet', 'origin', `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`], workspace)
    const changed = await runGit(['diff', '--name-only', '--no-ext-diff', '-z', start, `refs/remotes/origin/${baseBranch}`, '--', ...paths], workspace)
    return changed.split('\0').filter(Boolean)
  }
  catch (error) {
    getDefaultLogger().debug(`Could not compare the workspace with ${baseBranch}: ${formatError(error)}`)
    return []
  }
}
