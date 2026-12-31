import type { AiClient } from '../ai/types'
import type { BuddyConfig, PackageUpdate } from '../types'
import type { Logger } from '../utils/logger'
import type { UnverifiedUpgrade, UpgradeOptions, UpgradeResult } from './migrate'
import type { UpgradeTrial, UpgradeVerification } from './verify'
import { extractManifestComment, stripManifest } from '../pr/pr-manifest'
import { groupsToRules, resolveRuleEffects } from '../rules/engine'
import { formatError } from '../utils/errors'
import { getDefaultLogger } from '../utils/logger'
import { migrateMajorUpgrade } from './migrate'
import { collectSpanNotes, describeSpanGaps } from './span'
import { isTestable, NOT_TESTABLE } from './verify'

/** What analysing a group's majors produced. */
export interface GroupUpgradeOutcome {
  /** Report to splice into the pull request body */
  report: string
  /** Whether the pull request should open as a draft */
  draft: boolean
  /** Per-package results, for callers that need the detail */
  results: Array<{ update: PackageUpdate, result: UpgradeResult }>
  /** Majors skipped, and why — reported rather than silently passed over */
  skipped: Array<{ name: string, reason: string }>
}

/** Everything the wiring needs to analyse a group. */
export interface GroupUpgradeOptions {
  updates: PackageUpdate[]
  config: BuddyConfig
  workspace: string
  baseBranch: string
  /** Optional working branch name forwarded to the migration agent */
  branch?: string
  /** Repository-relative paths to search for usage */
  files: string[]
  ai: AiClient | null
  /** Fetches releases spanning a version range; injected for testing */
  fetchReleases: (name: string, from: string, to: string) => Promise<Array<{
    version: string
    body: string
    htmlUrl?: string
    isPrerelease?: boolean
  }>>
  /** Sets up trying the given majors out, before and after they are migrated */
  trial?: (updates: PackageUpdate[]) => UpgradeTrial
  /** Runs the migration; injected for testing */
  agent?: UpgradeOptions['agent']
  logger?: Logger
}

/**
 * Whether a package name matches one of a set of globs.
 *
 * Only `*` is supported, matching any run of characters, which covers the
 * `@scope/*` and `eslint*` shapes configuration actually uses. Anchored at
 * both ends so `react` does not match `react-dom`.
 */
export function matchesGlobs(name: string, globs: string[] | undefined): boolean {
  // No globs configured means every major qualifies.
  if (!globs?.length)
    return true

  return globs.some((glob) => {
    // Linear-time wildcard matching (no regex backtracking / ReDoS on `**`).
    let p = 0
    let v = 0
    let starIdx = -1
    let matchIdx = 0
    while (v < name.length) {
      if (p < glob.length && glob[p] === '*') {
        while (p < glob.length && glob[p] === '*')
          p++
        starIdx = p - 1
        matchIdx = v
      }
      else if (p < glob.length && glob[p] === name[v]) {
        p++
        v++
      }
      else if (starIdx !== -1) {
        p = starIdx + 1
        matchIdx++
        v = matchIdx
      }
      else {
        return false
      }
    }
    while (p < glob.length && glob[p] === '*')
      p++
    return p === glob.length
  })
}

/**
 * Analyse the major updates in a group and produce a body section.
 *
 * The ladder is deliberate: with no AI configured this returns nothing and the
 * caller opens exactly the pull request it always did. With AI it adds a
 * per-package migration report and may ask for the PR to open as a draft. It
 * never fails the pull request — an analysis that errored is reported as
 * skipped, because a missing report is a much smaller problem than a blocked
 * dependency update.
 *
 * @param options - Group updates, config, repository context and clients
 * @returns The report, draft decision, and what was skipped
 * @example
 * ```ts
 * const outcome = await analyzeGroupMajors({ updates: group.updates, config, ... })
 * const body = appendUpgradeReport(prBody, outcome.report)
 * ```
 */
export async function analyzeGroupMajors(options: GroupUpgradeOptions): Promise<GroupUpgradeOutcome> {
  const logger = options.logger ?? getDefaultLogger()
  const settings = options.config.ai?.majorUpgrades
  const empty: GroupUpgradeOutcome = { report: '', draft: false, results: [], skipped: [] }

  if (!settings?.enabled || !options.ai)
    return empty

  const rawMajors = options.updates.filter(update => update.updateType === 'major')
  if (rawMajors.length === 0)
    return empty

  // Deduplicate by package name so monorepos declaring the same major upgrade
  // across N workspace manifests do not run N identical analyses/migrations.
  const majorsByName = new Map<string, PackageUpdate[]>()
  for (const update of rawMajors) {
    const list = majorsByName.get(update.name)
    if (list)
      list.push(update)
    else
      majorsByName.set(update.name, [update])
  }

  const migrations: Array<{ update: PackageUpdate, gaps: string, migration: UnverifiedUpgrade }> = []
  const skipped: GroupUpgradeOutcome['skipped'] = []

  // `autoMigrate` on a package rule was resolved into the effects and read by
  // nobody, so only the repository-wide setting ever reached the migration.
  const rules = [...groupsToRules(options.config.packages?.groups), ...(options.config.packages?.rules ?? [])]

  const selected = [...majorsByName].filter(([name]) => {
    if (matchesGlobs(name, settings.packages))
      return true
    skipped.push({ name, reason: 'not matched by ai.majorUpgrades.packages' })
    return false
  })
  const shouldMigrate = (pkgUpdates: PackageUpdate[]): boolean | undefined => {
    // Merge per-manifest rule effects: explicit `false` blocks, otherwise any `true` enables.
    const decisions = rules.length > 0
      ? pkgUpdates.map(item => resolveRuleEffects(item, rules).autoMigrate).filter((v): v is boolean => v !== undefined)
      : []
    return decisions.length > 0 ? !decisions.includes(false) : settings.autoMigrate
  }

  // Installed up front, so that the agent works against the new versions.
  const migrating = selected.flatMap(([, pkgUpdates]) => shouldMigrate(pkgUpdates) ? pkgUpdates : [])
  const trial = migrating.length > 0 ? options.trial?.(migrating) : undefined
  const problem = await trial?.install().catch(error => formatError(error))
  if (problem)
    logger.warn(`⚠️ The migration cannot be tested: ${problem}`)

  for (const [, pkgUpdates] of selected) {
    const update = pkgUpdates[0]
    try {
      const releases = await options.fetchReleases(update.name, update.currentVersion, update.newVersion)
      const span = collectSpanNotes(releases, update.currentVersion, update.newVersion)
      const gaps = describeSpanGaps(span)

      const autoMigrate = shouldMigrate(pkgUpdates)

      const migration = await migrateMajorUpgrade({
        update,
        releaseNotes: span.notes,
        files: options.files,
        workspace: options.workspace,
        baseBranch: options.baseBranch,
        ...(options.branch ? { branch: options.branch } : {}),
        ai: options.ai,
        ...(options.config.ai?.allowUnisolatedCommands ? { allowUnisolatedCommands: true } : {}),
        ...(autoMigrate !== undefined ? { autoMigrate } : {}),
        ...(settings.maxAttempts !== undefined ? { maxAttempts: settings.maxAttempts } : {}),
        ...(settings.draftBelowConfidence ? { draftBelowConfidence: settings.draftBelowConfidence } : {}),
        ...(options.agent ? { agent: options.agent } : {}),
        logger,
      })

      migrations.push({ update, gaps, migration })
    }
    catch (error) {
      // An analysis failure must never block the dependency update itself.
      logger.warn(`⚠️ Could not analyse the ${update.name} major upgrade: ${error}`)
      skipped.push({ name: update.name, reason: 'analysis failed' })
    }
  }

  // Once, with everything migrated: that is what the pull request contains.
  let verification: UpgradeVerification | null = null
  if (trial && migrations.some(entry => entry.migration.applied)) {
    verification = await trial.verify().catch((error): UpgradeVerification => ({
      ran: false,
      passed: false,
      output: '',
      reason: `Running the tests failed: ${formatError(error)}`,
    }))
  }

  const results = migrations.map(({ update, gaps, migration }) => {
    // Its neighbours' tests say nothing about a package that was not installed.
    const result = migration.conclude(trial && !isTestable(update) ? { ran: false, passed: false, output: '', reason: NOT_TESTABLE } : verification)
    // The gap note rides with the report so a partial analysis never reads
    // as a complete one.
    return { update, result: gaps ? { ...result, report: `${gaps}\n\n${result.report}` } : result }
  })

  return {
    report: renderGroupReport(results, skipped),
    draft: results.some(entry => entry.result.draft),
    results,
    skipped,
  }
}

/** Render every package's report into one body section. */
function renderGroupReport(
  results: GroupUpgradeOutcome['results'],
  skipped: GroupUpgradeOutcome['skipped'],
): string {
  const sections = results
    .filter(entry => entry.result.report)
    .map(entry => `### ${entry.update.name} ${entry.update.currentVersion} → ${entry.update.newVersion}\n\n${entry.result.report}`)

  if (sections.length === 0 && skipped.length === 0)
    return ''

  const parts = ['## Major upgrade analysis', '', ...sections]

  if (skipped.length > 0) {
    // Saying which packages were not analysed keeps the section from reading
    // as complete coverage of the group's majors.
    parts.push(
      '',
      `Not analysed: ${skipped.map(entry => `\`${entry.name}\` (${entry.reason})`).join(', ')}.`,
    )
  }

  return parts.join('\n')
}

/**
 * Splice an upgrade report into a pull request body.
 *
 * The report goes after the rendered tables and before the manifest, so the
 * manifest stays the last thing in the body where the parser expects it.
 *
 * @param body - Generated pull request body, manifest included
 * @param report - Report section, empty to leave the body untouched
 * @returns The body with the report inserted
 */
export function appendUpgradeReport(body: string, report: string): string {
  if (!report.trim())
    return body

  const withoutManifest = stripManifest(body)
  const manifestComment = extractManifestComment(body)
  const manifest = manifestComment ? `\n\n${manifestComment}` : ''

  return `${withoutManifest}\n\n---\n\n${report}${manifest}`
}
