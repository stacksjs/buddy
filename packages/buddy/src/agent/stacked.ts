import type { AiClient } from '../ai/types'
import type { GitProvider } from '../git/provider'
import type { BuddyConfig, PullRequest } from '../types'
import type { Logger } from '../utils/logger'
import type { ChangedEntry, WorkspaceBaseline } from './changes'
import type { FinishingTouch } from './tasks'
import type { AgentRunResult } from './types'
import { redact } from '../ai/redact'
import { parseFindingMarker } from '../review/marker'
import { loadReviewState } from '../review/tracking'
import { formatError } from '../utils/errors'
import { getDefaultLogger } from '../utils/logger'
import { inertText } from '../utils/markdown'
import { assertSafeToInstall, changedSince, readChangedFiles, renderChanges, setAside, takeBaseline, withoutChanges } from './changes'
import { proposeChange } from './publish'
import { runAgent, wrapUntrusted } from './runner'
import { IsolationUnavailableError, runIsolated } from './sandbox'
import { buildShellEnv } from './tools/shell'

/** How long a repository's tests may take. */
const VERIFY_TIMEOUT_MS = 15 * 60 * 1000

/** How a finishing touch was delivered. */
export type DeliveryMode = 'stacked-pr' | 'suggestions' | 'none'

/** What running a finishing touch produced. */
export interface StackedResult {
  mode: DeliveryMode
  /** The stacked pull request, when one was opened */
  pullRequest?: PullRequest
  /** Files the agent changed */
  changedFiles: string[]
  /** Whether the repository's tests passed after the change */
  verified: boolean
  /** What to say back on the original pull request */
  comment: string
}

/** Commands that run a repository's tests, in preference order. */
export const TEST_COMMANDS: string[][] = [
  ['bun', 'run', 'test'],
  ['npm', 'test', '--silent'],
]

/** What `npm init` writes for a project without tests, which always fails. */
const NO_TESTS = /no test specified/i

/** What verifying a change found. */
export interface Verification {
  ran: boolean
  passed: boolean
  output: string
  /** Why the tests did not run although there are some */
  blocked?: string
  /** Whether they already failed without the change, so that their failing says nothing about it */
  failedBefore?: boolean
}

/** Say why a change is unverified, as a sentence without its full stop. */
export function unverifiedReason(verification: Verification): string {
  if (verification.failedBefore)
    return 'The tests already failed without this change'
  return verification.blocked
    ? 'The tests could not be run isolated from Buddy\'s credentials'
    : 'No test script was found'
}

/**
 * How to run a repository's tests, when somebody said how.
 *
 * @param config - Buddy's configuration
 * @param override - A command for this run only
 * @returns The command, or undefined to go by the project's test script
 */
export function testCommandOf(config: BuddyConfig, override?: string): string[] | undefined {
  const command = (override ?? config.ai?.testCommand)?.trim()
  return command ? ['sh', '-c', command] : undefined
}

/**
 * Run the repository's tests.
 *
 * Reports `ran: false` rather than `passed: false` when there is no test
 * script: a repository without tests has not failed verification, it has
 * declined it, and treating the two the same would downgrade every finishing
 * touch in every untested repository.
 *
 * @param dir - Repository root
 * @param command - Explicit command, else the first that applies
 * @param options - Limits, and whether the tests may run without isolation
 * @param options.allowUnisolatedCommands - Run them even where they could reach
 * Buddy's credentials. They execute what the agent wrote.
 * @param options.timeoutMs - Time the tests get; running out of it is a failure
 * @returns Whether tests ran and whether they passed
 */
export async function verifyChanges(
  dir: string,
  command?: string[],
  options: { allowUnisolatedCommands?: boolean, timeoutMs?: number } = {},
): Promise<Verification> {
  const timeoutMs = options.timeoutMs ?? VERIFY_TIMEOUT_MS
  const candidates = command ? [command] : await applicableCommands(dir)

  for (const candidate of candidates) {
    // Not installed, e.g. bun on a Node runner; the next one may be.
    if (!Bun.which(candidate[0]!))
      continue

    try {
      const result = await runIsolated(candidate, {
        workspace: dir,
        timeoutMs,
        env: { ...buildShellEnv(), CI: '1' },
        maxOutputBytes: 4_000_000,
        ...(options.allowUnisolatedCommands ? { allowUnisolated: true } : {}),
      })
      const note = result.timedOut ? `\n[stopped after ${Math.round(timeoutMs / 1000)}s]` : ''

      return {
        ran: true,
        passed: result.exitCode === 0 && !result.timedOut,
        output: `${`${result.stdout}\n${result.stderr}`.trim().slice(-4000)}${note}`,
      }
    }
    catch (error) {
      if (!(error instanceof IsolationUnavailableError))
        throw error
      return { ran: false, passed: false, output: '', blocked: error.message }
    }
  }

  return { ran: false, passed: false, output: '' }
}

/**
 * Run the repository's tests, and when they fail, once more without the change.
 *
 * Tests that need a service this machine lacks, or that the branch had broken
 * already, would otherwise count against whatever was changed.
 *
 * @param workspace - Repository root, holding the change
 * @param baseline - Where the workspace started
 * @param options - As for {@link verifyChanges}, with the command to run
 */
export async function verifyAgainst(
  workspace: string,
  baseline: WorkspaceBaseline,
  options: { testCommand?: string[], allowUnisolatedCommands?: boolean } = {},
): Promise<Verification> {
  const verification = await verifyChanges(workspace, options.testCommand, options)
  if (!verification.ran || verification.passed)
    return verification

  const before = await withoutChanges(workspace, baseline, () => verifyChanges(workspace, options.testCommand, options))
  return before?.ran && !before.passed ? { ...verification, failedBefore: true } : verification
}

/** Which test commands this repository actually supports. */
async function applicableCommands(dir: string): Promise<string[][]> {
  const manifest = Bun.file(`${dir}/package.json`)
  if (!(await manifest.exists()))
    return []

  try {
    const parsed = await manifest.json() as { scripts?: Record<string, string> }
    // Only run a command the repository declared. Guessing `bun test` at a
    // project with no test script runs zero tests and reports success, which
    // would let an unverified change through as verified.
    const script = parsed.scripts?.test
    return script && !NO_TESTS.test(script) ? TEST_COMMANDS : []
  }
  catch {
    return []
  }
}

/** Inputs to a stacked finishing touch. */
export interface StackedOptions {
  provider: GitProvider
  /** The pull request the touch was requested on */
  pullRequest: PullRequest
  touch: FinishingTouch
  ai: AiClient
  workspace: string
  /** Explicit test command, else detected */
  testCommand?: string[]
  /** Let commands run where they cannot be isolated from Buddy's credentials */
  allowUnisolatedCommands?: boolean
  /** Files the agent may consider, for context */
  files?: string[]
  /** Whether another touch follows in the same workspace, which must not see this one's changes */
  hasNext?: boolean
  logger?: Logger
}

/** Room for the diff in a comment, which GitHub limits to 65,536 characters in all. */
const MAX_DIFF_CHARS = 45_000

/** Room for what the agent says. */
const MAX_ANSWER_CHARS = 60_000

/**
 * What the review found and nobody has fixed or dismissed yet.
 *
 * Read from Buddy's own comments, in full where the finding has one.
 *
 * @returns The findings as text, or null when there are none
 */
async function openFindings(provider: GitProvider, prNumber: number): Promise<string | null> {
  const findings = (await loadReviewState(provider, prNumber))?.findings.filter(finding => finding.status === 'open') ?? []
  if (findings.length === 0)
    return null

  const comments = new Map((await provider.listOwnComments?.(prNumber) ?? []).map(body => [parseFindingMarker(body), body]))
  return findings
    .map(({ id, path, severity, category, message }) => `- ${path} (${severity}, ${category}): ${comments.get(id) ?? message}`)
    .join('\n\n')
}

/**
 * Branch name for a touch stacked on a pull request.
 *
 * Uses a `-buddy-` suffix rather than `/buddy-` because git stores refs
 * hierarchically: when `refs/heads/contributor/feature` exists as a ref,
 * git refuses to create `refs/heads/contributor/feature/buddy-docstrings`.
 */
export function stackedBranchName(pullRequest: PullRequest, touch: string): string {
  return `${pullRequest.head}-buddy-${touch}`
}

/**
 * Run a finishing touch and deliver it as a stacked pull request.
 *
 * The delivery is what makes this safe. Buddy never commits to the
 * contributor's branch — it opens a pull request *targeting* that branch, so
 * the contributor reviews and merges it themselves. Writing directly would
 * mean agent-authored commits appearing under someone else's name on a branch
 * they are responsible for, which is not a trade worth making for convenience.
 *
 * When verification fails, the change is not published as a branch at all: it
 * comes back as committable suggestions on the original pull request, clearly
 * marked as unverified. A stacked PR that does not build is worse than a
 * comment, because it looks finished.
 *
 * @param options - Provider, pull request, touch and clients
 * @returns How it was delivered and what to say back
 * @example
 * ```ts
 * const result = await runStackedTouch({ provider, pullRequest, touch, ai, workspace })
 * await provider.createComment(pullRequest.number, result.comment)
 * ```
 */
export async function runStackedTouch(options: StackedOptions): Promise<StackedResult> {
  const logger = options.logger ?? getDefaultLogger()
  const { provider, pullRequest, touch } = options

  const findings = touch.needsFindings ? await openFindings(provider, pullRequest.number) : undefined
  if (findings === null) {
    return {
      mode: 'none',
      changedFiles: [],
      verified: false,
      comment: `**${touch.description}** — my review has no open findings on this pull request. Ask for one with \`@buddy review\`.`,
    }
  }

  logger.info(`✨ Running finishing touch '${touch.name}' on PR #${pullRequest.number}`)

  const baseline = await takeBaseline(options.workspace)
  const agentResult = await runAgent(options.ai, {
    mode: touch.mode,
    task: touch.buildTask({
      summary: wrapUntrusted(findings ?? `${pullRequest.title}\n\n${pullRequest.body}`.trim()),
      files: options.files ?? [],
    }),
    context: {
      workspace: options.workspace,
      baseBranch: pullRequest.base,
      branch: pullRequest.head,
      ...(options.allowUnisolatedCommands ? { allowUnisolatedCommands: true } : {}),
    },
    logger,
  })

  try {
    return await deliver(options, agentResult, baseline, logger)
  }
  finally {
    if (options.hasNext)
      await setAside(options.workspace, baseline.commit, await baseline.changes(), `buddy ${touch.name} on #${pullRequest.number}`)
  }
}

/** Turn what the agent left in the workspace into a pull request or a comment. */
async function deliver(
  options: StackedOptions,
  agentResult: AgentRunResult,
  baseline: WorkspaceBaseline,
  logger: Logger,
): Promise<StackedResult> {
  const { provider, pullRequest, touch } = options

  const changedEntries = await baseline.changes()
  const changedFiles = changedEntries.map(entry => entry.path)

  const text = inertText(redact(agentResult.output)).trim()
  const answer = text.length > MAX_ANSWER_CHARS ? `${text.slice(0, MAX_ANSWER_CHARS)}…` : text

  if (changedFiles.length === 0) {
    return {
      mode: 'none',
      changedFiles: [],
      verified: false,
      comment: agentResult.stopReason === 'completed'
        // The answer is the result of a plan, and the reason when nothing changed.
        ? answer ? `**${touch.description}**\n\n${answer}` : `**${touch.description}** — nothing to change.`
        : [`**${touch.description}** — stopped before finishing (${agentResult.stopReason}), and left nothing behind.`, answer].filter(Boolean).join('\n\n'),
    }
  }

  // An agent that hit a limit mid-edit has left the tree in a state it did not
  // choose. Publishing that as a branch would present an interrupted change as
  // a considered one, so it degrades to suggestions regardless of the tests.
  const completed = agentResult.stopReason === 'completed'

  // Read before the tests run, because a test can write files too.
  const files = await readChangedFiles(options.workspace, changedEntries)
  const verification = await verifyAgainst(options.workspace, baseline, options)

  // A touch that declares itself suggestion-only never opens a branch, and an
  // unverified change never does either.
  const shouldStack = completed
    && touch.defaultOutput !== 'suggestion'
    && (verification.passed || !verification.ran || verification.failedBefore === true)

  const suggest = async (reason?: string): Promise<StackedResult> => ({
    mode: 'suggestions',
    changedFiles,
    verified: verification.passed,
    comment: renderSuggestionComment(touch, {
      changedFiles,
      verification,
      stopReason: agentResult.stopReason,
      diff: await renderChanges(options.workspace, baseline.commit, changedEntries),
      reason,
    }),
  })

  if (!shouldStack)
    return await suggest()
  // The branch is in somebody else's repository, and the same name here is
  // some other branch.
  if (pullRequest.isFromFork)
    return await suggest('This pull request comes from a fork, where I cannot open a branch.')
  // The tests ran with all of it, so that is what has to be published.
  const unreadable = changedFiles.filter(path => !files.some(file => file.path === path))
  if (unreadable.length > 0)
    return await suggest(`I opened no pull request, because I can only commit ordinary files and this also changes ${unreadable.map(path => `\`${path}\``).join(', ')}.`)

  const branch = stackedBranchName(pullRequest, touch.name)

  try {
    await assertSafeToInstall(options.workspace, baseline.commit, changedEntries)
    // Branched from the pull request's head, and targeting it: the stack sits
    // on top of the contributor's work rather than beside it.
    const { pullRequest: stacked, updated } = await proposeChange(provider, {
      branch,
      base: pullRequest.head,
      message: `chore: ${touch.description.toLowerCase()} for #${pullRequest.number}`,
      files,
      pullRequest: {
        title: `${touch.description} for #${pullRequest.number}`,
        body: renderStackedBody(touch, pullRequest, changedEntries, verification),
        labels: ['buddy', 'finishing-touch'],
      },
    })

    return {
      mode: 'stacked-pr',
      pullRequest: stacked,
      changedFiles,
      verified: verification.passed,
      comment: `**${touch.description}** — ${updated ? 'updated' : 'opened'} [#${stacked.number}](${stacked.url}) targeting this branch.`
        + (verification.passed ? '' : ` ${unverifiedReason(verification)}, so this is unverified.`),
    }
  }
  catch (error) {
    // Falling back to suggestions rather than failing: the work is done, and
    // losing it because a branch could not be pushed would waste it.
    logger.warn(`⚠️ Could not open a stacked pull request: ${error}`)
    return await suggest(`I could not open a pull request for this: ${redact(formatError(error)).split('\n')[0]}`)
  }
}

/**
 * Files that differ from the last commit, deletions aside.
 *
 * @param workspace - Repository directory
 * @returns Repository-relative paths, none outside a repository
 */
export async function detectChangedFiles(workspace: string): Promise<string[]> {
  const entries = await changedSince(workspace, 'HEAD').catch(() => [])
  return entries.filter(entry => entry.type !== 'delete').map(entry => entry.path)
}

/** Body for a stacked pull request. */
function renderStackedBody(
  touch: FinishingTouch,
  target: PullRequest,
  changedEntries: ChangedEntry[],
  verification: Verification,
): string {
  return [
    `${touch.description}, requested on #${target.number}.`,
    '',
    `This targets \`${target.head}\` rather than \`${target.base}\`, so merging it`,
    'adds these changes to that pull request.',
    '',
    verification.passed
      ? '✅ The repository\'s tests pass with these changes.'
      : `ℹ️ ${unverifiedReason(verification)}, so these changes are unverified.`,
    '',
    '### Files changed',
    '',
    ...changedEntries.map(({ path, type }) => `- \`${path}\`${type === 'delete' ? ' (deleted)' : ''}`),
  ].join('\n')
}

/** Comment for a touch delivered as suggestions rather than a branch. */
function renderSuggestionComment(
  touch: FinishingTouch,
  { changedFiles, verification, stopReason, diff, reason }: {
    changedFiles: string[]
    verification: Verification
    stopReason: string
    diff: string
    /** Why this is not a pull request, when it would normally be one */
    reason?: string
  },
): string {
  const lines = [`**${touch.description}**`, '']

  if (reason)
    lines.push(reason, '')

  if (stopReason !== 'completed') {
    lines.push(
      `The agent stopped before finishing (${stopReason}), so what follows is`,
      'partial work rather than a complete change.',
      '',
    )
  }

  if (verification.ran && !verification.passed) {
    // Said plainly. A change that does not build, presented as finished, costs
    // more than one presented as a starting point.
    lines.push(
      'The repository\'s tests do not pass with these changes, so no branch was',
      'opened. Treat what follows as a starting point rather than a result.',
      '',
    )
  }

  const safeDiff = redact(diff)
  // Cut at the end of a line; a reader can at least see where it stops.
  const shown = safeDiff.length > MAX_DIFF_CHARS ? safeDiff.slice(0, safeDiff.lastIndexOf('\n', MAX_DIFF_CHARS)) : safeDiff.trimEnd()

  lines.push('Files that would change:', '', ...changedFiles.slice(0, 100).map(file => `- \`${file}\``))
  if (changedFiles.length > 100)
    lines.push(`- … and ${changedFiles.length - 100} more`)
  lines.push('', '<details><summary>The change</summary>', '', ...fenced(shown, 'diff'), '')
  if (safeDiff.length > MAX_DIFF_CHARS)
    lines.push('The rest is too long for a comment.', '')
  lines.push('</details>')

  if (verification.output) {
    lines.push('', '<details><summary>Test output</summary>', '', ...fenced(redact(verification.output)), '', '</details>')
  }

  return lines.join('\n')
}

/** A code block whose fence is longer than any inside it. */
function fenced(text: string, language = ''): string[] {
  const longest = Math.max(2, ...(text.match(/`{3,}/g) ?? []).map(run => run.length))
  const fence = '`'.repeat(longest + 1)
  return [`${fence}${language}`, text, fence]
}
