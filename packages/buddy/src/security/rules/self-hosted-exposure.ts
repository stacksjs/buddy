import type { Finding, Rule } from '../types'
import { createLocator } from '../parser'
import { walkJobs } from './walk'

/**
 * `runs-on: self-hosted` without an additional label restriction lets any
 * job in the repo (and, on a public repo, any PR) land on a self-hosted
 * runner. That runner persists state between jobs by default — a single
 * malicious checkout can implant tools that affect every subsequent job.
 *
 * The advice from GitHub's own hardening guide: never use bare
 * `self-hosted` on a public repo, and always combine it with at least one
 * scoping label (project name, environment, etc.) so the matching pool
 * is explicit.
 */
const DEFAULT_SELF_HOSTED_LABELS = new Set([
  'self-hosted',
  'linux',
  'macos',
  'windows',
  'x64',
  'arm',
  'arm64',
  'x86',
])

export const selfHostedExposure: Rule = {
  id: 'self-hosted-exposure',
  defaultSeverity: 'warning',
  description: 'Self-hosted runners should be scoped with additional labels, not used bare.',
  check(wf): Finding[] {
    const locate = createLocator(wf.raw)
    const findings: Finding[] = []
    for (const { jobId, job } of walkJobs(wf)) {
      const runsOn = job['runs-on']
      if (!runsOn)
        continue

      let labels: string[] = []
      if (typeof runsOn === 'string') {
        labels = [runsOn]
      }
      else if (Array.isArray(runsOn)) {
        labels = runsOn.filter((l): l is string => typeof l === 'string')
      }
      else if (typeof runsOn === 'object' && runsOn !== null) {
        const obj = runsOn as { group?: unknown, labels?: unknown }
        if (typeof obj.group === 'string' && obj.group.trim().length > 0)
          continue
        if (typeof obj.labels === 'string')
          labels = [obj.labels]
        else if (Array.isArray(obj.labels))
          labels = obj.labels.filter((l): l is string => typeof l === 'string')
      }

      const normalized = labels.map(l => l.trim().toLowerCase()).filter(Boolean)
      if (!normalized.includes('self-hosted'))
        continue

      const hasScopingLabel = normalized.some(label => !DEFAULT_SELF_HOSTED_LABELS.has(label))
      if (!hasScopingLabel) {
        findings.push({
          ruleId: this.id,
          severity: this.defaultSeverity,
          message: `Job \`${jobId}\` uses \`self-hosted\` without a custom scoping label.`,
          file: wf.file,
          line: locate('self-hosted', jobId),
          fix: 'Add at least one custom scoping label (e.g. `runs-on: [self-hosted, my-project]`) or a runner `group:`, and disable persistence on the runner.',
        })
      }
    }
    return findings
  },
}
