import type { GitProvider } from '../git/provider'
import type { BuddyConfig } from '../types'
import type { Logger } from '../utils/logger'
import type { GateResult } from './checks'
import { createAiClient } from '../ai'
import { emitEvent } from '../events'
import { findIssue, findPullRequest } from '../git/lookup'
import { supports } from '../git/provider'
import { parseManifest } from '../pr/pr-manifest'
import { findLinkedIssues, runAiGates } from './ai-checks'
import { gateIcon, summarizeGates } from './checks'
import { evaluateGates } from './dependencies'

/** Name branch protection can require. */
export const GATE_CHECK_NAME = 'buddy/gates'

export interface GateRun {
  results: GateResult[]
  /** Whether a gate that must pass did not. */
  isBlocking: boolean
  /** Whether the pull request shows the result, rather than only this run. */
  isPublished: boolean
}

/**
 * Run the merge gates of a pull request and publish what they say.
 *
 * @param options - What to check
 * @param options.config - Resolved configuration
 * @param options.provider - Where the pull request is
 * @param options.number - The pull request
 * @param options.dryRun - Report the result without publishing it
 * @param options.logger - Where to report
 * @returns The result of each gate
 * @throws {Error} When there is no such open pull request
 */
export async function runGateChecks(options: {
  config: BuddyConfig
  provider: GitProvider
  number: number
  dryRun?: boolean
  logger: Logger
}): Promise<GateRun> {
  const { config, provider, number, logger } = options
  const pr = await findPullRequest(provider, number)
  if (!pr)
    throw new Error(`Pull request #${number} is not open`)

  const [diff, headSha] = await Promise.all([
    provider.getPullRequestDiff(number),
    provider.getPullRequestHeadSha(number),
  ])

  const deterministic = await evaluateGates(
    provider,
    { title: pr.title, body: pr.body, manifest: parseManifest(pr.body) },
    { head: headSha, base: pr.base, diff },
    config,
    logger,
  )

  // The linked issues are fetched so the assessment reads what the issue
  // actually says rather than only its number.
  const linkedIssues = (await Promise.all(findLinkedIssues(pr.body, config.repository).map(linked => findIssue(provider, linked, 'all'))))
    .flatMap(issue => issue ? [{ number: issue.number, title: issue.title, body: issue.body }] : [])

  const { linkedIssue, custom } = config.gates ?? {}
  const assessed = await runAiGates(
    createAiClient(config, logger),
    { title: pr.title, body: pr.body, diff, linkedIssues },
    { ...(linkedIssue ? { linkedIssue } : {}), ...(custom ? { custom } : {}) },
    logger,
  )

  const results = [...deterministic, ...assessed]
  for (const result of results)
    logger.info(`${gateIcon(result)} ${result.name}: ${result.summary}`)

  const summary = summarizeGates(results)
  const isBlocking = summary.conclusion === 'failure'
  if (isBlocking && !options.dryRun) {
    await emitEvent(config.notifications as Parameters<typeof emitEvent>[0], 'gate.failed', {
      number,
      checks: results.filter(result => !result.passed).map(result => result.name),
    })
  }

  const isPublished = !options.dryRun && supports(provider, 'checkRuns', 'createCheckRun')
  if (isPublished)
    await provider.createCheckRun!(GATE_CHECK_NAME, headSha, summary)
  else
    logger.info(summary.summary)

  return { results, isBlocking, isPublished }
}
