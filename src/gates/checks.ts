import type { PRManifest } from '../types'
import { isLicenseAllowed } from './licenses'

/** How a failing check behaves. */
export type GateMode = 'off' | 'warning' | 'error'

/** The result of one check. */
export interface GateResult {
  name: string
  /** `error` blocks the merge under branch protection; `warning` does not */
  mode: GateMode
  passed: boolean
  /**
   * The gate did not run — no AI configured, nothing to check against, the
   * assessment failed. Distinct from `passed`, which it used to be folded
   * into: a gate that could not run was rendered with the same green tick as
   * one that ran and found nothing, and a check run made of nothing but
   * skipped gates reported "All checks passed".
   */
  neutral?: boolean
  /** What failed, or what passed */
  summary: string
  /** Extra explanation shown under the summary */
  detail?: string
}

/** Everything the gates need to evaluate a pull request. */
export interface GateInput {
  title: string
  body: string
  /** Manifest for dependency pull requests, when there is one */
  manifest?: PRManifest | null
  /** Dependencies the change introduces or updates, with their metadata */
  dependencies?: Array<{
    name: string
    version: string
    /**
     * What the dependency is (default: `package`). The license policy applies
     * to packages: an action or a base image has no license to look up, and
     * calling it "unknown" would fail every pull request that bumps one.
     */
    kind?: 'package' | 'action' | 'image'
    /** SPDX expression, or whatever the registry reports */
    license?: string
    vulnerable?: boolean
    deprecated?: boolean
    /**
     * Set for a base image whose release cycle no longer receives security
     * fixes. More consequential than any single advisory: an EOL image stops
     * getting patches entirely rather than carrying one known hole.
     */
    eol?: string
    /** Why nothing is known about it, when its registry gave no answer */
    unchecked?: string
  }>
}

/** Configuration for the built-in checks. */
export interface GateConfig {
  titleFormat?: GateMode
  description?: { mode: GateMode, requireSections?: string[] }
  dependencyGate?: {
    mode: GateMode
    licenseAllowlist?: string[]
    blockVulnerable?: boolean
    blockDeprecated?: boolean
    /** Block base images past end of life (default: true) */
    blockEol?: boolean
  }
}

/** Conventional-commit shape, which is what `titleFormat` checks for. */
const CONVENTIONAL_TITLE = /^(?:build|chore|ci|docs|feat|fix|perf|refactor|revert|style|test)(?:\([^)]+\))?!?: .+/

/**
 * Check a pull request title against conventional-commit format.
 *
 * @param title - Pull request title
 * @param mode - How a failure behaves
 */
export function checkTitleFormat(title: string, mode: GateMode): GateResult {
  const passed = CONVENTIONAL_TITLE.test(title.trim())

  return {
    name: 'title-format',
    mode,
    passed,
    summary: passed
      ? 'Title follows conventional commit format'
      : 'Title does not follow conventional commit format',
    ...(passed
      ? {}
      : { detail: 'Expected something like `feat(scope): add the thing` or `fix: correct the off-by-one`.' }),
  }
}

/**
 * Check that a description is present and covers the required sections.
 *
 * @param body - Pull request body
 * @param options - Mode and the sections that must appear
 */
export function checkDescription(
  body: string,
  options: { mode: GateMode, requireSections?: string[] },
): GateResult {
  // Strip HTML comments (e.g. default PR template instructions) before checking
  // length and required headings so an untouched template cannot pass.
  const withoutComments = body.replace(/<!--[\s\S]*?-->/g, '').trim()
  const text = withoutComments

  if (text.length < 20) {
    return {
      name: 'description',
      mode: options.mode,
      passed: false,
      summary: 'Description is missing or too short',
      detail: 'Explain what changed and why, so a reviewer does not have to reconstruct it from the diff.',
    }
  }

  const withoutFences = withoutComments.replace(/(`{3,}|~{3,})[\s\S]*?\1/g, '')
  const missing = (options.requireSections ?? []).filter((section) => {
    const trailingBoundary = /\w$/.test(section) ? '\\b' : '(?=$|[\\s:(\\-–—])'
    return !new RegExp(`^#{1,6}\\s+${escapeRegExp(section)}${trailingBoundary}`, 'im').test(withoutFences)
  })

  return {
    name: 'description',
    mode: options.mode,
    passed: missing.length === 0,
    summary: missing.length === 0
      ? 'Description is complete'
      : `Description is missing ${missing.length} required section(s)`,
    ...(missing.length > 0 ? { detail: `Missing: ${missing.map(section => `\`${section}\``).join(', ')}` } : {}),
  }
}

/**
 * Check the dependencies a change introduces.
 *
 * Runs with no API key and no model: the vulnerability, deprecation and
 * license facts all come from data buddy already collects, which makes
 * this the gate a repository gets for free.
 *
 * @param dependencies - Dependencies introduced or updated
 * @param options - Mode and policy
 */
export function checkDependencies(
  dependencies: GateInput['dependencies'],
  options: NonNullable<GateConfig['dependencyGate']>,
): GateResult {
  const problems: string[] = []
  const unchecked = (dependencies ?? []).filter(dependency => dependency.unchecked)

  for (const dependency of dependencies ?? []) {
    if (options.blockVulnerable !== false && dependency.vulnerable)
      problems.push(`\`${dependency.name}@${dependency.version}\` has a known vulnerability`)

    if (options.blockDeprecated !== false && dependency.deprecated)
      problems.push(`\`${dependency.name}\` is deprecated`)

    if (options.blockEol !== false && dependency.eol)
      problems.push(dependency.eol)

    if (options.licenseAllowlist?.length && !dependency.unchecked && (dependency.kind ?? 'package') === 'package') {
      // An unknown license is reported rather than assumed acceptable: the
      // point of an allowlist is that anything not on it needs a decision.
      const license = dependency.license?.trim()
      if (!license)
        problems.push(`\`${dependency.name}\` has an unknown license, which is not on the allowlist`)
      else if (!isLicenseAllowed(license, options.licenseAllowlist))
        problems.push(`\`${dependency.name}\` is licensed \`${license}\`, which is not on the allowlist`)
    }
  }

  const details = [
    ...problems,
    ...unchecked.map(dependency => `\`${dependency.name}@${dependency.version}\` could not be checked: ${dependency.unchecked}`),
  ]
  return {
    name: 'dependency-gate',
    mode: options.mode,
    passed: problems.length === 0,
    // A violation stands whatever else could not be looked up. Without one,
    // nobody knows whether the policy is met.
    ...(problems.length === 0 && unchecked.length > 0 ? { neutral: true } : {}),
    summary: problems.length > 0
      ? `${problems.length} dependency policy violation(s)`
      : unchecked.length > 0
        ? `${unchecked.length} dependencies could not be checked`
        : 'Dependencies satisfy the configured policy',
    ...(details.length > 0 ? { detail: details.map(detail => `- ${detail}`).join('\n') } : {}),
  }
}

/**
 * Run every configured check.
 *
 * @param input - Pull request under evaluation
 * @param config - Which checks to run and how failures behave
 * @returns Results for the checks that ran, in configuration order
 */
export function runGates(input: GateInput, config: GateConfig): GateResult[] {
  const results: GateResult[] = []

  if (config.titleFormat && config.titleFormat !== 'off')
    results.push(checkTitleFormat(input.title, config.titleFormat))

  if (config.description && config.description.mode !== 'off')
    results.push(checkDescription(input.body, config.description))

  if (config.dependencyGate && config.dependencyGate.mode !== 'off')
    results.push(checkDependencies(input.dependencies, config.dependencyGate))

  return results
}

/**
 * Overall conclusion for a check run.
 *
 * Only an `error`-mode failure blocks; a `warning` failure reports without
 * turning the check red, which is what makes a gate adoptable before a team
 * has agreed to enforce it.
 *
 * @param results - Results from {@link runGates}
 */
export function summarizeGates(results: GateResult[]): {
  conclusion: 'success' | 'failure' | 'neutral'
  title: string
  summary: string
} {
  if (results.length === 0)
    return { conclusion: 'neutral', title: 'No checks configured', summary: 'No pre-merge checks are enabled.' }

  const blocking = results.filter(result => !result.neutral && !result.passed && result.mode !== 'warning' && result.mode !== 'off')
  const warnings = results.filter(result => !result.neutral && !result.passed && result.mode === 'warning')
  const skipped = results.filter(result => result.neutral)

  const lines = results.map((result) => {
    const icon = gateIcon(result)
    return `${icon} **${result.name}** — ${result.summary}${result.detail ? `\n\n${result.detail}\n` : ''}`
  })

  // Every gate skipped is not a pass. It is the "no checks configured" case
  // arrived at a different way, and gets the same conclusion.
  if (skipped.length === results.length) {
    return {
      conclusion: 'neutral',
      title: `${skipped.length} check(s) did not run`,
      summary: lines.join('\n\n'),
    }
  }

  const ran = results.length - skipped.length
  const title = blocking.length > 0
    ? `${blocking.length} check(s) failed`
    : warnings.length > 0
      ? `${warnings.length} warning(s)`
      : skipped.length > 0
        ? `${ran} check(s) passed, ${skipped.length} did not run`
        : 'All checks passed'

  // A check that is meant to block and could not run is not a pass.
  const isInconclusive = skipped.some(result => result.mode === 'error')

  return {
    conclusion: blocking.length > 0 ? 'failure' : isInconclusive ? 'neutral' : 'success',
    title,
    summary: lines.join('\n\n'),
  }
}

/**
 * The icon a gate result renders with.
 *
 * Shared with the CLI so a skipped gate looks the same in a terminal as in
 * the check run.
 *
 * @param result - A gate result
 */
export function gateIcon(result: GateResult): string {
  if (result.neutral)
    return '⏭️'
  return result.passed ? '✅' : result.mode === 'error' ? '❌' : '⚠️'
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
