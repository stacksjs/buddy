/**
 * Whether the installed provider CLI is a version Buddy can actually drive.
 *
 * This is the other half of the provider release check. That one answers "is
 * there something newer"; this one answers "is what you have usable", which is
 * a different question with a different consequence. A CLI can be installed,
 * signed in, and advertise a model catalog, and still refuse every send: Codex
 * 0.141.0 reported a signed-in account and listed GPT-5.4-Mini, then returned
 * model-not-supported for both the host default and an explicit selection of
 * the model it had just advertised, while 0.171.0-alpha.13.2 completed the
 * same turn (recorded on P11, issue #23). Without an advisory the only way to
 * find that out is to send a prompt and read a failure that names the model
 * rather than the version.
 *
 * Ported from the pinned reference's providerCompatibility.ts, minus the parts
 * Buddy has no use for yet: policies are a table here rather than server
 * configuration with a fallback.
 *
 * A `broken` rating refuses the launch, which the reference does through its
 * own setup error. The other ratings do not: `unsupported` and `graceful` say
 * what may go wrong and leave the choice open, because a version nobody has
 * run failing is a guess, while the one recorded failure is a measurement.
 */
import type { DriverKind } from '@harness/contract'

export type CompatibilityStatus = 'supported' | 'graceful' | 'unsupported' | 'broken' | 'unknown'

export interface CompatibilityPolicy {
  driver: DriverKind
  /** Evaluated in order; the first matching range decides. */
  ranges: Array<{ range: string, status: Exclude<CompatibilityStatus, 'unknown'> }>
  /** A stable version inside a supported range, offered as the thing to install. */
  recommendedVersion?: string
  recommendedRange?: string
}

export interface CompatibilityAdvisory {
  status: Exclude<CompatibilityStatus, 'supported'>
  message: string
  recommendedVersion?: string
  recommendedRange?: string
}

/**
 * What Buddy knows about each CLI, and nothing it does not.
 *
 * A range belongs here only when a version in it has been observed to fail,
 * or when the reference pins one. Rating a version nobody has run would make
 * the advisory a guess wearing the clothes of a measurement.
 */
export const providerCompatibilityPolicies: CompatibilityPolicy[] = [
  {
    driver: 'codex',
    // 0.141.0 advertised a catalog it then refused. 0.171.0 is the first
    // stable release of the line whose prerelease completed Buddy turns.
    //
    // The first match decides, so the one version observed to refuse every
    // send is rated broken and the rest of the old line stays unsupported.
    // Both are true at once and they are not the same claim: 0.141.0 was
    // measured failing, while 0.170.0 is only outside the range Buddy
    // drives, and condemning it on a neighbour's evidence would be a guess.
    ranges: [
      { range: '=0.141.0', status: 'broken' },
      { range: '<0.171.0', status: 'unsupported' },
      { range: '>=0.171.0', status: 'supported' },
    ],
    recommendedVersion: '0.172.0',
    recommendedRange: '>=0.171.0',
  },
]

const stableVersion = /^\d+\.\d+\.\d+$/u
// `Bun.semver.satisfies` answers true for a range it cannot parse, the empty
// string included, so an unchecked typo in the table would rate every version
// as whatever that entry says. Ranges are validated here instead, the way the
// reference validates them in its schema.
const rangeToken = /^(?:\^|>=|>|<=|<|=)?v?\d+(?:\.\d+){0,2}$/u
function usableRange(range: string): boolean {
  const groups = range.split('||')
  return groups.every(group => {
    const tokens = group.trim().split(/\s+/u).filter(Boolean)
    return tokens.length > 0 && tokens.every(token => rangeToken.test(token))
  })
}
const versionToken = /(?:^|\s)v?(\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?)(?=\s|$)/u

/**
 * The version number inside whatever the CLI printed.
 *
 * CLIs print their version with a name in front of it (`codex-cli 0.141.0`) or
 * a `v` on it. The rating reads the number out, so anything that repeats the
 * version back to the user reads it the same way: `Codex codex-cli 0.141.0`
 * names the CLI twice and reads like a mistake, because it is one.
 */
function reportedVersion(raw: string | undefined): string | undefined {
  const match = raw && versionToken.exec(raw.trim())?.[1]
  return match || undefined
}

const explanation: Record<Exclude<CompatibilityStatus, 'supported' | 'unknown'>, string> = {
  broken: 'This version of the CLI does not work with Buddy.',
  unsupported: 'This version of the CLI is older than Buddy supports, and sends may fail on models it advertises.',
  graceful: 'This version of the CLI works with Buddy, with some features unavailable.',
}

/**
 * Rate an installed version against the table.
 *
 * A version that is not a plain `X.Y.Z` stays unrated. Prereleases and build
 * hashes are where a CLI's own line gets ahead of its published releases, and
 * the Codex build Buddy drives today is one of them: calling it unsupported
 * because its number sorts below a stable release would be wrong, and saying
 * nothing is the honest answer for a version nobody has placed.
 */
export function providerCompatibility(
  kind: DriverKind,
  version: string | undefined,
  policies: readonly CompatibilityPolicy[] = providerCompatibilityPolicies,
): CompatibilityAdvisory | undefined {
  const policy = policies.find(entry => entry.driver === kind)
  if (!policy) return
  const reported = reportedVersion(version)
  if (!reported || !stableVersion.test(reported)) return

  let status: CompatibilityStatus = 'unknown'
  for (const entry of policy.ranges) {
    if (!usableRange(entry.range)) continue
    if (Bun.semver.satisfies(reported, entry.range)) {
      status = entry.status
      break
    }
  }
  if (status === 'supported' || status === 'unknown') return

  const recommendation = policy.recommendedVersion ?? policy.recommendedRange
  return {
    status,
    message: recommendation ? `${explanation[status]} Use ${recommendation}.` : explanation[status],
    ...(policy.recommendedVersion ? { recommendedVersion: policy.recommendedVersion } : {}),
    ...(policy.recommendedRange ? { recommendedRange: policy.recommendedRange } : {}),
  }
}

/**
 * The one sentence for refusing a launch, or nothing if the launch may proceed.
 *
 * Only `broken` refuses. The rating already says what is wrong; this says what
 * happens because of it, which is a different sentence and belongs on the
 * thread rather than in Providers: the user is looking at a prompt that is not
 * going to run, not at a list of CLIs.
 *
 * Buddy rates the probe it just ran, so there is nothing to refresh. The
 * reference refuses off a stored snapshot and therefore probes a second time
 * before refusing, in case the last one predates an update.
 */
export function brokenRuntimeRefusal(input: {
  name: string
  version: string | undefined
  advisory: CompatibilityAdvisory | undefined
}): string | undefined {
  const version = reportedVersion(input.version)
  if (!version || input.advisory?.status !== 'broken') return
  const target = input.advisory.recommendedVersion ?? input.advisory.recommendedRange ?? 'a newer version'
  return `${input.name} ${version} does not work with Buddy. Update ${input.name} to ${target}, then send again.`
}
