import type { GitProvider } from '../git/provider'
import type { BuddyConfig, Issue } from '../types'
import type { Logger } from '../utils/logger'
import { supports } from '../git/provider'

/** Hidden tag on every dashboard Buddy writes, whatever its title or template. */
export const DASHBOARD_MARKER = '<!-- buddy:dashboard -->'

/** How dashboards opened before {@link DASHBOARD_MARKER} existed begin. */
const DASHBOARD_INTRO = 'This issue lists Buddy updates and detected dependencies'

/**
 * How surely an issue is Buddy's dashboard: 2 when Buddy wrote it, 1 when it
 * is only set up like one, 0 when it is not one.
 *
 * What Buddy wrote is enough without labels: a dashboard whose labels a
 * maintainer removed is still the dashboard. A title on its own is not enough,
 * because another tool's "Dependency Dashboard" is not Buddy's to overwrite.
 */
function likeness(issue: Pick<Issue, 'title' | 'body' | 'labels'>): number {
  if (issue.body.includes(DASHBOARD_MARKER) || issue.body.includes(DASHBOARD_INTRO))
    return 2
  const hasLabels = issue.labels.includes('dashboard') && issue.labels.includes('dependencies')
  return hasLabels && issue.title.toLowerCase().includes('dependency dashboard') ? 1 : 0
}

/**
 * Find the open issue that is this repository's dependency dashboard.
 *
 * Ticking a box on the dashboard starts work, and anyone may open an issue on
 * a public repository. An issue that looks like the dashboard counts only when
 * an app or somebody with write access opened it.
 *
 * @param provider - Provider to read issues through
 * @param config - Configuration, which may name the issue
 * @param logger - Logger for what was found
 * @returns The dashboard, or null when there is none
 * @throws When the issues could not be read: that is not the same as there
 * being no dashboard, and a caller would open a second one
 */
export async function findDashboard(
  provider: GitProvider,
  config: Pick<BuddyConfig, 'dashboard'>,
  logger: Logger,
): Promise<Issue | null> {
  const issues = await provider.getIssues('open')

  const configured = config.dashboard?.issueNumber
  if (configured) {
    const issue = issues.find(candidate => candidate.number === configured) ?? null
    if (!issue)
      logger.warn(`Specified dashboard issue #${configured} not found`)
    return issue
  }

  const candidates = issues
    .filter(issue => likeness(issue) > 0)
    .sort((a, b) => likeness(b) - likeness(a))
  for (const issue of candidates) {
    if (await isAuthorTrusted(provider, issue)) {
      logger.info(`Found existing dashboard issue #${issue.number}: ${issue.title}`)
      return issue
    }
    logger.warn(`⚠️ Ignoring issue #${issue.number}: it looks like the dashboard, but @${issue.author} cannot write to this repository`)
  }

  logger.info('No existing dashboard issue found')
  return null
}

/** Whether the person or app behind an issue belongs to the repository. */
async function isAuthorTrusted(provider: GitProvider, issue: Issue): Promise<boolean> {
  if (issue.isAuthorTrusted)
    return true
  return supports(provider, 'permissionLookup', 'hasWriteAccess') && await provider.hasWriteAccess(issue.author)
}
