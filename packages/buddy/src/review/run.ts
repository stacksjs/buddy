import type { AiClient } from '../ai/types'
import type { GitProvider, ReviewSubmission, ReviewSubmissionResult } from '../git/provider'
import { findPullRequest } from '../git/lookup'
import { assertSupports } from '../git/provider'
import type { BuddyConfig } from '../types'
import type { Logger } from '../utils/logger'
import { createAiClient, loadLearnings, renderLearnings, selectLearnings } from '../ai'
import { analyzeHead } from '../analysis/head-tree'
import type { AnalysisResult } from '../analysis/types'
import { baseBranchOf } from '../utils/base-branch'
import { formatError } from '../utils/errors'
import { isRefusedToFork, writeJobSummary } from '../utils/job-summary'
import { getDefaultLogger } from '../utils/logger'
import { createPathMatcher } from '../utils/globs'
import { openCommit } from '../utils/repository-view'
import { parseUnifiedDiff } from './diff'
import { defaultIncludePath, findingsAboutChange, reviewDiff } from './engine'
import { composeInstructions, loadGuidelines } from './guidelines'
import type { ReviewProfile } from './engine'
import type { ReviewFinding, ReviewPass, ReviewResult } from './findings'
import { SEVERITY_ORDER } from './findings'
import type { ReviewTrigger } from './filters'
import { changeSkipReason, reviewSkipReason } from './filters'
import type { ReviewStateInput, TrackedFinding } from './marker'
import { needsReview } from './marker'
import type { PreparedReview } from './poster'
import { commentLines, prepareReview, renderUnplaced } from './poster'
import type { DiffFiles } from './tracking'
import { applyDismissals, isSameFinding, loadReviewState, patchHash, trackFinding, unreportedFindings } from './tracking'
import { previewReviewFixes, renderProposedFix, type ReviewFixPreview } from './preview'

/** Inputs to a full review of a pull request. */
export interface RunReviewOptions {
  config: BuddyConfig
  provider: GitProvider
  prNumber: number
  /** Ignore previously reported findings and review the whole diff again */
  full?: boolean
  /** Post only the summary and walkthrough */
  summaryOnly?: boolean
  /** Skip when the head commit was already reviewed */
  skipIfReviewed?: boolean
  /** Override the configured review profile */
  profile?: ReviewProfile
  /** Report what would be posted without posting it */
  dryRun?: boolean
  /** Include proposed patches based on the reviewed diff. Implies a dry run. */
  previewFixes?: boolean
  /**
   * Client to review with; omitted means build one from config.
   *
   * Injectable for the same reason `attemptFix` takes one: an orchestration
   * that constructs its own client cannot be tested without a key, and this
   * one drifted from its second caller for exactly that long.
   */
  ai?: AiClient | null
  /**
   * Whether Buddy chose to review or was asked to (default: `requested`).
   *
   * Defaults to the permissive value so a caller that has not been taught the
   * distinction keeps working: an unasked-for filter should never silently
   * swallow a review someone requested.
   */
  trigger?: ReviewTrigger
  logger?: Logger
}

/**
 * Review a pull request end to end and post the result.
 *
 * Shared by the CLI, the `@buddy review` command and the automatic
 * trigger, so all three assemble context — guidelines, learnings, analyzer
 * findings — the same way rather than drifting apart.
 *
 * @param options - Repository context and review settings
 * @returns A short status line describing what happened
 */
/** What a pull request review produced, for callers that need more than a status line. */
export interface ReviewOutcome {
  /** A short status line describing what happened */
  status: string
  /** The review, when one was computed — absent when skipped, paused or empty */
  result?: ReviewResult
  /**
   * Every finding still standing on the pull request, whichever review raised
   * it. This is what a gate judges: a finding does not go away because a later
   * run had nothing new to add.
   */
  openFindings: TrackedFinding[]
  /** Nothing was reviewed or posted, though somebody asked for it */
  hasFailed?: boolean
  fixPreview?: ReviewFixPreview
}

/**
 * Review a pull request and report both the status and the findings.
 *
 * `runReviewForPR` returns only the status line, which is all a comment reply
 * needs. The CLI needs the findings too: `--format` renders them and
 * `--fail-on` gates the exit code on them, and both were accepted on the pull
 * request path and then never applied, because the findings never came back.
 *
 * @param options - Repository context and review settings
 * @returns The status, and the review when one was computed
 */
export async function reviewPullRequest(options: RunReviewOptions): Promise<ReviewOutcome> {
  const logger = options.logger ?? getDefaultLogger()
  const { config, provider, prNumber } = options
  const isDryRun = Boolean(options.dryRun || options.previewFixes)
  // A full review deliberately forgets what was already reported, which is the
  // only way to get a dismissed finding back.
  const isFull = Boolean(options.full || options.previewFixes)

  const pr = await findPullRequest(provider, prNumber)
  if (!pr)
    // One closed since the event is no failure of the workflow that reacts to it.
    return { status: `Could not find open pull request #${prNumber}.`, openFindings: [], hasFailed: options.trigger !== 'automatic' }

  // Checked before the diff is fetched or a model is contacted, so an ignored
  // pull request costs one API call rather than a review's worth of tokens.
  const skip = reviewSkipReason(config, pr, options.trigger ?? 'requested')
  if (skip) {
    logger.info(`🔍 Skipping PR #${prNumber}: ${skip}`)
    return { status: skip, openFindings: [] }
  }

  const state = await loadReviewState(provider, prNumber)
  // Whatever ends this run early, findings nobody has dealt with still stand.
  const earlier = await applyDismissals(provider, prNumber, state?.findings ?? [], logger)
  const stopWith = (status: string): ReviewOutcome => ({ status, openFindings: earlier.filter(isOpen) })

  if (state?.paused && !options.full)
    return stopWith('Reviews are paused on this pull request. Say `@buddy resume` to restart them.')

  const summaryOnly = options.summaryOnly ?? config.ai?.review?.summaryOnly ?? false

  const headSha = await provider.getPullRequestHeadSha(prNumber)
  if (options.skipIfReviewed && headSha && !needsReview(state, headSha)) {
    logger.info(`🔍 PR #${prNumber} already reviewed at ${headSha}`)
    return stopWith('Already reviewed at this commit.')
  }

  const diff = await provider.getPullRequestDiff(prNumber)
  if (!diff.trim())
    return stopWith('There are no changes to review.')
  if (options.previewFixes && (!headSha || headSha !== await provider.getPullRequestHeadSha(prNumber)))
    throw new Error('The pull request head changed while loading the diff. Run the preview again.')

  const parsed = parseUnifiedDiff(diff)
  const files = new Map(parsed.files.map(file => [file.path, file]))
  const outOfScope = changeSkipReason(config, parsed.files.flatMap(file => file.previousPath ? [file.path, file.previousPath] : [file.path]), options.trigger ?? 'requested')
  if (outOfScope) {
    logger.info(`🔍 Skipping PR #${prNumber}: ${outOfScope}`)
    return stopWith(outOfScope)
  }
  const configured = createPathMatcher(config.ai?.review?.pathFilters)
  const inScope = parsed.files.filter(file => defaultIncludePath(file.path) && configured.matches(file.path))

  const ai = options.ai === undefined ? createAiClient(config, logger) : options.ai

  // Analyzers run whether or not AI is configured, so a repository without a
  // key still gets secret scanning and workflow auditing on its pull requests.
  const analysis = config.analysis?.enabled === false
    ? { findings: [], ran: [], skipped: [] }
    : await analyzeHead({
        files: parsed.files.filter(file => file.status !== 'deleted').map(file => file.path),
        root: process.cwd(),
        provider,
        headSha,
        ...(config.analysis?.tools ? { enabled: config.analysis.tools } : {}),
        logger,
      })
  if (analysis.skipped.length > 0)
    logger.info(`⏭️  Skipped ${analysis.skipped.length} analyzer(s): ${analysis.skipped.map(entry => entry.name).join(', ')}`)

  const analyzed = findingsAboutChange(analysis.findings, parsed.files, config.ai?.review?.pathFilters)

  const known = isFull ? [] : earlier
  const hashes = new Map(inScope.map(file => [file.path, patchHash(file)]))
  const previousFiles = isFull || summaryOnly ? {} : state?.files ?? {}
  const startAt = new Map(inScope.flatMap(({ path }): Array<[string, number]> => {
    const line = resumeLine(previousFiles[path], hashes.get(path)!)
    return line === undefined ? [] : [[path, line]]
  }))
  const pending = new Set(inScope.map(file => file.path).filter(path => previousFiles[path] !== hashes.get(path)))

  let hasModelFailed = false
  const pass = ai && (pending.size > 0 || summaryOnly)
    ? await reviewWithModel(ai, options, { diff, headSha, baseRef: pr.base, pending, startAt, summaryOnly, known, changedFiles: [...files.keys()], logger })
        .catch((error) => {
          // What the analyzers found is worth having without the model. These
          // two asked for the model's part and nothing else.
          if (summaryOnly || options.previewFixes)
            throw error
          logger.error(`❌ The AI review failed; reporting static analysis only: ${formatError(error)}`)
          hasModelFailed = true
          return null
        })
    : null

  const findings = summaryOnly
    ? []
    // The model's were compared with the earlier ones already. A second time,
    // an earlier finding could claim another new one on the same line.
    : unreportedFindings([...unreportedFindings(analyzed.anchored, known, files), ...(pass?.findings ?? [])], [], files)
        .sort((x, y) => SEVERITY_ORDER.indexOf(x.severity) - SEVERITY_ORDER.indexOf(y.severity))

  const unplaced = summaryOnly
    ? []
    : [...unreportedFindings(analyzed.unplaced, known, files), ...(pass?.unplaced ?? [])]
  const reported = [...findings, ...unplaced]

  const settled = settleFindings(known, { analyzed: [...analyzed.anchored, ...analyzed.unplaced], analysis, pass, files })
  const hasSettled = !summaryOnly && settled.some((finding, index) => finding.status !== known[index]!.status)
  const tracked = [
    ...settled,
    ...reported.map(finding => trackFinding(finding, files)),
  ]
  const openFindings = summaryOnly ? earlier.filter(isOpen) : tracked.filter(isOpen)

  const result: ReviewResult = {
    summary: pass?.summary ?? (hasModelFailed
      ? 'The AI review could not run, so this covers static analysis only. The next review looks at the whole change.'
      : 'Static analysis only.'),
    walkthrough: pass?.walkthrough ?? [],
    findings,
    unplaced,
    effort: pass?.effort ?? 1,
    omittedFiles: pass?.omittedFiles ?? [],
    partialFiles: pass?.partialFiles ?? [],
    remainingFiles: pass?.remainingFiles ?? [],
  }

  // A finding that is gone has to be recorded: if it comes back, it is posted
  // again only when it was known to be resolved.
  if (!pass && reported.length === 0 && !hasSettled) {
    return {
      status: hasModelFailed
        ? 'The AI review could not run, and static analysis found nothing to report.'
        : ai ? 'Nothing has changed since the last review.' : 'Static analysis found nothing to report.',
      openFindings,
    }
  }

  // Files the model was not shown in full are recorded with how far it got, so
  // the next review goes on from there. Asking again for one the platform withholds would not help.
  // A summary is not a review: recording it would make the next one skip.
  const withheld = pass ? inScope.filter(file => file.unavailable !== undefined).map(file => file.path) : []
  const reviewed = new Set([...pass?.reviewedFiles ?? [], ...withheld])
  const nextState: ReviewStateInput | undefined = summaryOnly
    ? undefined
    : {
        // A commit the model never saw is still to be reviewed.
        reviewedSha: hasModelFailed ? state?.reviewedSha ?? '' : headSha,
        reviewedAt: new Date().toISOString(),
        findings: tracked,
        files: Object.fromEntries([...hashes].flatMap(([path, hash]) => {
          const line = pass?.resumeAt.get(path) ?? startAt.get(path)
          if (reviewed.has(path) || previousFiles[path] === hash)
            return [[path, hash]]
          return line === undefined ? [] : [[path, `${hash}@${line}`]]
        })),
        // Read again because a maintainer may have paused while this ran.
        ...((await loadReviewState(provider, prNumber))?.paused ? { paused: true } : {}),
      }

  const prepared = prepareReview(result, {
    state: nextState,
    requestChangesOn: config.ai?.review?.requestChangesOn,
    suggestions: provider.capabilities().reviewSuggestions,
  })
  const kind = pass ? 'finding(s)' : 'static-analysis finding(s)'

  if (isDryRun) {
    reportDryRun(prepared, logger)
    let fixPreview: ReviewFixPreview | undefined
    if (options.previewFixes && ai) {
      const fixes = await previewReviewFixes(ai, parsed, findings)
      fixPreview = { headSha, fixes }
      logger.info(fixes.length
        ? `\nFix preview for PR #${prNumber} at ${headSha.slice(0, 12)}\n\n${fixes.map(renderProposedFix).join('\n\n')}`
        : '\nFix preview: the review had no line replacement to propose.')
    }
    return {
      status: `Would post ${reported.length} ${kind}.`,
      result,
      openFindings,
      ...(fixPreview ? { fixPreview } : {}),
    }
  }

  assertSupports(provider, 'inlineReviewComments', 'createReview', 'posting a review')
  // The state is part of the review itself, so a review that never landed is
  // never recorded as this commit's.
  const submission = await provider.createReview(prNumber, {
    ...prepared,
    ...(headSha ? { commitId: headSha } : {}),
  }).catch(async (error) => {
    if (!await isRefusedToFork(error))
      throw error
    return null
  })
  if (!submission) {
    logger.warn('⚠️ GitHub does not let a run for a fork write to the pull request, so the review is in this job\'s summary')
    await writeJobSummary(renderForSummary(prepared))
    return { status: `Wrote ${reported.length} ${kind} to the job summary.`, result, openFindings }
  }
  if (!submission.posted)
    return { status: 'The review could not be posted.', result, openFindings, hasFailed: true }

  if (submission.unplaced?.length)
    await provider.createComment(prNumber, renderUnplaced(submission.unplaced))

  return {
    status: reported.length === 0
      ? 'Reviewed — nothing new to report.'
      : `Posted ${submission.inlineComments + unplaced.length} ${kind}.${placementNote(submission, prepared, logger)}`,
    result,
    openFindings,
  }
}

/** The review as one page, for when it cannot be put on the pull request. */
function renderForSummary({ body, comments = [] }: Pick<ReviewSubmission, 'body' | 'comments'>): string {
  return [body, ...comments.map(comment => `### \`${comment.path}:${commentLines(comment)}\`\n\n${comment.body}`)].join('\n\n')
}

function isOpen(finding: TrackedFinding): boolean {
  return finding.status === 'open'
}

/** Where an earlier review of the same patch stopped, recorded as `hash@line`. */
function resumeLine(recorded: string | undefined, hash: string): number | undefined {
  if (!recorded?.startsWith(`${hash}@`))
    return undefined
  const line = Number(recorded.slice(hash.length + 1))
  return Number.isSafeInteger(line) && line > 0 ? line : undefined
}

/** Run the model over the files that need it. */
async function reviewWithModel(
  ai: AiClient,
  options: RunReviewOptions,
  scope: {
    diff: string
    headSha: string
    baseRef: string
    pending: ReadonlySet<string>
    startAt: ReadonlyMap<string, number>
    summaryOnly: boolean
    known: TrackedFinding[]
    changedFiles: string[]
    logger: Logger
  },
): Promise<ReviewPass> {
  const { config, provider } = options
  const { logger } = scope
  const review = config.ai?.review

  // Guidelines and learnings are read from the base branch: both are inlined
  // into the prompt as trusted context, so reading them from the pull
  // request's own branch would let it rewrite its own review instructions.
  const baseRef = scope.baseRef || await baseBranchOf(config)
  const readAtRef = (path: string, ref: string): Promise<string | null> => provider.getFileContent(path, ref)
  const [guidelines, learnings] = await Promise.all([
    loadGuidelines(readAtRef, baseRef, review?.guidelineFiles, logger),
    loadLearnings(readAtRef, baseRef, undefined, logger),
  ])

  // The checkout is often not the pull request: a comment command runs on the
  // default branch. Looking something up there would answer about other code.
  const repository = review?.maxLookups !== 0 && !scope.summaryOnly && ai.acceptsTools !== false
    ? await openCommit(process.cwd(), scope.headSha)
    : null
  if (!repository)
    logger.debug('🔍 Reviewing the diff without access to the rest of the repository')

  return reviewDiff(ai, {
    diff: scope.diff,
    ...(repository ? { repository, maxLookups: review?.maxLookups } : {}),
    profile: options.profile ?? review?.profile,
    summaryOnly: scope.summaryOnly,
    instructions: composeInstructions({ global: review?.instructions, guidelines }),
    learnings: renderLearnings(selectLearnings(learnings, scope.changedFiles)),
    pathFilters: review?.pathFilters,
    pathInstructions: review?.pathInstructions,
    only: scope.pending,
    startAt: scope.startAt,
    maxPasses: review?.maxPasses,
    reported: scope.known.filter(finding => scope.pending.has(finding.path)),
    logger,
  })
}

/**
 * Work out what became of earlier findings.
 *
 * An analyzer's finding is resolved when the analyzer ran and no longer reports
 * it. The model's is resolved when the model says so. Either is resolved when
 * its file is no longer part of the change.
 */
function settleFindings(
  known: readonly TrackedFinding[],
  outcome: {
    analyzed: ReviewFinding[]
    analysis: AnalysisResult
    pass: ReviewPass | null
    files: DiffFiles
  },
): TrackedFinding[] {
  const current = outcome.analyzed.map(finding => trackFinding(finding, outcome.files))
  const notRun = new Set(outcome.analysis.skipped.map(entry => entry.name))
  const fixed = new Set(outcome.pass?.resolved)

  const isResolved = (finding: TrackedFinding): boolean => {
    if (!outcome.files.has(finding.path))
      return true
    if (!finding.tool)
      return fixed.has(finding.id)
    return !notRun.has(finding.tool) && !current.some(candidate => isSameFinding(candidate, finding))
  }

  return known.map(finding => finding.status === 'open' && isResolved(finding)
    ? { ...finding, status: 'resolved' as const }
    : finding)
}

/**
 * Describe inline comments the platform dropped, or nothing.
 *
 * `createReview` reports how many line-anchored comments were actually
 * placed. A comment anchored to a line outside the diff is dropped by the
 * platform, and a review that silently loses findings reads as cleaner than
 * it is.
 *
 * @param submission - What the provider reports it published
 * @param prepared - What was asked for
 * @param logger - Logger for the warning
 * @returns A sentence to append to the status, or an empty string
 */
function placementNote(
  submission: ReviewSubmissionResult,
  prepared: PreparedReview,
  logger: Logger,
): string {
  const dropped = prepared.comments.length - submission.inlineComments
  if (dropped <= 0)
    return ''

  logger.warn(`⚠️ ${dropped} of ${prepared.comments.length} inline comment(s) could not be placed on the diff`)
  const where = submission.unplaced?.length ? ', so I posted them as a comment' : ''
  return ` ${dropped} of ${prepared.comments.length} inline comment(s) could not be placed on the diff${where}.`
}

/**
 * Review a pull request end to end and post the result.
 *
 * Shared by the CLI, the `@buddy review` command and the automatic
 * trigger, so all three assemble context — guidelines, learnings, analyzer
 * findings — the same way rather than drifting apart.
 *
 * @param options - Repository context and review settings
 * @returns A short status line describing what happened
 */
export async function runReviewForPR(options: RunReviewOptions): Promise<string> {
  return (await reviewPullRequest(options)).status
}



/**
 * Print a review instead of posting it.
 *
 * @param prepared - The review that would have been posted
 * @param logger - Where to print
 */
function reportDryRun(prepared: PreparedReview, logger: Logger): void {
  logger.info(`\n${prepared.body}\n`)

  for (const comment of prepared.comments)
    logger.info(`${comment.path}:${commentLines(comment)}\n${comment.body}\n`)
}
