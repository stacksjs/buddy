import type { RunContext } from '../run-context'
import type { FileChange, PackageUpdate, PullRequest, PullRequestOptions, UpdateGroup } from '../types'
import type { BaseSnapshot } from '../utils/worktree'
import { lstat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { activeRules, groupEffectsFor } from '../rules/policy'
import { onBaseBranch } from '../run-context'
import { isPackageJson, mergeManifest } from '../upgrades/manifest'
import { appendUpgradeReport } from '../upgrades/wire'
import { baseBranchOf } from '../utils/base-branch'
import { listTrackedFiles } from '../utils/git'
import { getAllLockFilePaths } from '../utils/lock-file'
import { carriedBy } from './body'
import { refreshedLabels } from './lifecycle'
import { AUTOMATIC_LABELS, PullRequestGenerator } from './pr-generator'
import { parseManifest } from './pr-manifest'
import { applyTemplate, templateTokensForGroup } from './templates'

export async function createPrGenerator(context: RunContext): Promise<PullRequestGenerator> {
  const { repository } = context.config
  // Links to files need the branch, which the config may leave to be detected.
  const config = repository
    ? { ...context.config, repository: { ...repository, baseBranch: await baseBranchOf(context.config, context.projectPath) } }
    : context.config
  return new PullRequestGenerator(config, context.logger, context.projectPath)
}

/**
 * Apply `pullRequest.titleFormat` to a group's generated title.
 *
 * @param group - Group backing the pull request
 * @returns The configured title, or the generated one when no template is set
 */
export function prTitleFor(context: RunContext, group: UpdateGroup): string {
  const template = context.config.pullRequest?.titleFormat
  if (!template)
    return group.title

  return applyTemplate(
    template,
    templateTokensForGroup(group, { title: group.title }, context.config.packages?.strategy),
  )
}

/**
 * Apply `pullRequest.commitMessageFormat` to a group's commit message.
 *
 * @param group - Group backing the commit
 * @param suffix - Lifecycle marker such as `(rebased)`, appended after the
 * template so a custom format cannot lose it
 */
export function commitMessageFor(context: RunContext, group: UpdateGroup, suffix?: string): string {
  const template = context.config.pullRequest?.commitMessageFormat
  const base = template
    ? applyTemplate(
        template,
        templateTokensForGroup(group, { message: group.title, title: group.title }, context.config.packages?.strategy),
      )
    : group.title

  return suffix ? `${base} ${suffix}` : base
}

/** Union configured values with rule-supplied ones, dropping duplicates. */
export function mergeUnique(configured: string[] | undefined, fromRules: string[]): string[] | undefined {
  const merged = [...new Set([...(configured ?? []), ...fromRules])]
  // Undefined rather than empty: the provider treats an empty array as an
  // explicit request for no reviewers.
  return merged.length > 0 ? merged : undefined
}

/**
 * Every label a pull request for this group should carry.
 *
 * Four sources union here: the automatic set derived from the update types
 * and manifests in the group, `security.label` when the group resolves a
 * published advisory, whatever `pullRequest.labels` declares, and the labels
 * any matching rule asked for.
 *
 * The security label matters beyond decoration: the `security-only`
 * auto-merge condition tests for it, so a group that resolves an advisory
 * could never satisfy that condition while nothing applied the label.
 *
 * Centralised because the five call sites had drifted — only the creation
 * path folded in rule labels, so refreshing an existing pull request quietly
 * dropped them, and `pullRequest.labels` was read by nothing at all despite
 * being declared and validated.
 *
 * @param group - Updates the pull request will contain
 * @param prGenerator - Generator supplying the automatic labels
 * @returns Labels to set on the pull request
 */
export function labelsFor(context: RunContext, group: UpdateGroup, prGenerator: PullRequestGenerator): string[] {
  // Label groups that actually resolve a published advisory. This once
  // matched a hardcoded list of security-adjacent package names, which both
  // missed every real vulnerability outside that list and mislabelled
  // routine updates to packages that merely sound security-related.
  const resolvesAdvisory = group.updates.some(update => (update.securityAdvisories?.length ?? 0) > 0)

  return [...new Set([
    ...prGenerator.generateLabels(group),
    ...(resolvesAdvisory ? [context.config.security?.label ?? 'security'] : []),
    ...(context.config.pullRequest?.labels ?? []),
    ...groupEffectsFor(context, group.updates).labels,
  ])]
}

/**
 * Labels for a pull request that already exists: what the group calls for
 * now, and whatever people have added to it.
 */
export function labelsForRefresh(context: RunContext, pr: PullRequest, group: UpdateGroup, prGenerator?: PullRequestGenerator): string[] {
  const generator = prGenerator ?? new PullRequestGenerator(context.config, context.logger, context.projectPath)
  return refreshedLabels(pr.labels, labelsFor(context, group, generator), [
    ...AUTOMATIC_LABELS,
    context.config.security?.label ?? 'security',
    ...activeRules(context).flatMap(rule => rule.labels ?? []),
    // One update on its own is labelled with the package's name.
    ...carriedBy(pr).map(({ name }) => name.slice(0, 50)),
  ])
}

/** Everything about a group's pull request apart from its text and branch. */
export function metadataFor(context: RunContext, group: UpdateGroup): Pick<PullRequestOptions, 'reviewers' | 'teamReviewers' | 'assignees'> {
  const effects = groupEffectsFor(context, group.updates)
  return {
    reviewers: mergeUnique(context.config.pullRequest?.reviewers, effects.reviewers),
    teamReviewers: context.config.pullRequest?.teamReviewers,
    assignees: mergeUnique(context.config.pullRequest?.assignees, effects.assignees),
  }
}

/**
 * Generate a deterministic branch name for a group
 * This ensures the same group always gets the same branch name,
 * preventing duplicate PRs from being created
 */
export function generateBranchName(group: UpdateGroup): string {
  // Normalize group name to create a stable branch name
  const normalizedName = group.name
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9-]/g, '') // Remove any special characters
    .replace(/-+/g, '-') // Collapse multiple hyphens
    .replace(/^-|-$/g, '') // Trim leading/trailing hyphens

  return `buddy/update-${normalizedName}`
}

/**
 * The branch for a group's pull request.
 *
 * Names that differ only in punctuation make the same branch. The second
 * group to want it gets a name of its own instead of the first one's pull
 * request.
 */
export function branchFor(group: UpdateGroup, openPRs: PullRequest[]): string {
  const branch = generateBranchName(group)
  const isTaken = openPRs.some((pr) => {
    const owner = pr.head === branch && !pr.isFromFork ? parseManifest(pr.body)?.group : undefined
    return owner !== undefined && owner !== group.name
  })
  return isTaken ? `${branch}-${Bun.hash.crc32(group.name).toString(16)}` : branch
}

/**
 * Work out what a group's pull request says and commits.
 *
 * @param group - Updates the pull request carries
 * @param fileUpdates - Manifest changes generated for the group
 * @param prGenerator - Renderer configured for this repository
 */
export async function describeGroup(
  context: RunContext,
  group: UpdateGroup,
  fileUpdates: FileChange[],
  prGenerator: PullRequestGenerator,
): Promise<{ prBody: string, draft: boolean, changes: FileChange[] }> {
  const startTime = Date.now()
  const generatedBody = await prGenerator.generateBody(group)
  context.logger.info(`⏱️  PR body generation took ${Date.now() - startTime}ms`)

  // Returns nothing without an AI provider, so the body is byte-identical to
  // the generated one in that case.
  const upgrade = await analyzeMajors(context, group.updates, fileUpdates)

  return {
    prBody: appendUpgradeReport(generatedBody, upgrade.report),
    draft: upgrade.draft,
    changes: [...fileUpdates.filter(({ path }) => !upgrade.migrated.some(change => change.path === path)), ...upgrade.migrated],
  }
}

/**
 * Analyse the major updates in a group before its pull request is opened.
 *
 * Everything here is opt-in and failure-tolerant: without
 * `ai.majorUpgrades.enabled` and a provider key it returns nothing and the
 * pull request is byte-identical to what it would have been. A failed
 * analysis is reported as skipped rather than raised, because a missing
 * report is a far smaller problem than a blocked dependency update.
 *
 * @param updates - Every update in the group, majors and otherwise
 * @param manifests - Manifest changes generated for the group
 * @returns The report, the draft decision, and what a migration changed
 */
export async function analyzeMajors(
  context: RunContext,
  updates: PackageUpdate[],
  manifests: FileChange[],
): Promise<{ report: string, draft: boolean, migrated: FileChange[] }> {
  if (!context.config.ai?.majorUpgrades?.enabled || !updates.some(update => update.updateType === 'major'))
    return { report: '', draft: false, migrated: [] }

  // A checkout of its own: a migration writes to it, and the next group's
  // pull request must not pick that up.
  return onBaseBranch(context, snapshot => migrateMajors(context, updates, manifests, snapshot))
}

export async function migrateMajors(
  context: RunContext,
  updates: PackageUpdate[],
  manifests: FileChange[],
  { path: root, isolated }: BaseSnapshot,
): Promise<{ report: string, draft: boolean, migrated: FileChange[] }> {

  const { analyzeGroupMajors } = await import('../upgrades/wire')
  const { createUpgradeTrial } = await import('../upgrades/verify')
  const { createAiClient } = await import('../ai')
  const { testCommandOf } = await import('../agent/stacked')

  const { ReleaseNotesFetcher } = await import('../services/release-notes-fetcher')
  const fetcher = new ReleaseNotesFetcher(context.logger, context.config, context.projectPath)

  const outcome = await analyzeGroupMajors({
    updates,
    config: context.config,
    workspace: root,
    baseBranch: await baseBranchOf(context.config, context.projectPath),
    files: await listTrackedFiles(root),
    // One client for all groups, so that a token budget covers the whole run.
    ai: context.upgradeAi ??= createAiClient(context.config, context.logger),
    fetchReleases: (name, from, to) => fetcher.fetchSpanReleases(name, from, to),
    // Installing writes to the directory, so only into a throwaway one.
    ...(isolated
      ? { trial: majors => createUpgradeTrial(root, majors, manifests, { allowUnisolatedCommands: context.config.ai?.allowUnisolatedCommands === true, testCommand: testCommandOf(context.config) }) }
      : {}),
    logger: context.logger,
  })

  const { readChangedFiles } = await import('../agent/changes')
  const migrated: FileChange[] = []
  const dropped: string[] = []
  const unreadable: string[] = []
  for (const path of new Set(outcome.results.flatMap(entry => entry.result.outcome?.changedFiles ?? []))) {
    // Lock files are regenerated from the manifests when those are committed.
    if (getAllLockFilePaths().includes(basename(path)))
      continue

    const isPresent = await lstat(join(root, path)).then(() => true, () => false)
    const generated = manifests.find(change => change.path === path)
    if (!generated) {
      const files = await readChangedFiles(root, [{ path, type: isPresent ? 'create' : 'delete' }])
      migrated.push(...files)
      if (files.length === 0)
        unreadable.push(path)
      continue
    }

    const content = isPresent && isPackageJson(path) ? mergeManifest(generated.content, await Bun.file(join(root, path)).text()) : generated.content
    if (content !== generated.content)
      migrated.push({ ...generated, content })
    else if (!isPackageJson(path))
      dropped.push(path)
  }

  const listed = (paths: string[]): string => paths.map(path => `\`${path}\``).join(', ')
  const warnings = [
    ...(dropped.length > 0 ? [`⚠️ The migration also edited ${listed(dropped)}, which this pull request updates itself. Those edits are not included, so check whether the file needs more than the new version.`] : []),
    ...(unreadable.length > 0 ? [`⚠️ The migration also changed ${listed(unreadable)}, which is not included because only ordinary files can be.`] : []),
  ]
  return { report: [outcome.report, ...warnings].join('\n\n'), draft: outcome.draft || warnings.length > 0, migrated }
}
