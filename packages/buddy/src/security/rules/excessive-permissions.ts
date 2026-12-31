import type { Finding, Rule, WorkflowPermissions } from '../types'
import type { Locator } from '../parser'
import { createLocator } from '../parser'
import { walkJobs } from './walk'

/**
 * Flag two distinct hazards under the same rule because the fix shape is
 * the same:
 *
 * 1. `permissions: write-all` — grants every scope, defeating GitHub's
 *    least-privilege model. A compromised step can do anything the token
 *    can do.
 * 2. No `permissions` block for a job, neither its own nor a top-level one —
 *    it inherits the repository default, which is `write-all` on most repos
 *    created before 2023. Explicit `permissions: contents: read` or similar
 *    is the safer default.
 */
export const excessivePermissions: Rule = {
  id: 'excessive-permissions',
  defaultSeverity: 'warning',
  description: 'Workflows and jobs should declare a least-privilege `permissions:` block.',
  check(wf): Finding[] {
    // An action runs with the permissions of the job that uses it.
    if (wf.kind === 'action')
      return []

    const findings: Finding[] = []
    const top = wf.data.permissions

    const locate = createLocator(wf.raw)
    // A job's own block replaces the default, so only jobs without one inherit it.
    const jobs = [...walkJobs(wf)]
    const inheriting = jobs.filter(({ job }) => job.permissions === undefined).map(({ jobId }) => `\`${jobId}\``)

    if (top === undefined && (inheriting.length > 0 || jobs.length === 0)) {
      findings.push({
        ruleId: this.id,
        severity: this.defaultSeverity,
        message: inheriting.length === jobs.length
          ? 'Workflow does not declare top-level `permissions:`.'
          : `Workflow does not declare \`permissions:\` for ${inheriting.join(', ')}.`,
        detail: 'Without an explicit `permissions:` block, jobs inherit the repository default — historically `write-all`. Add a least-privilege block at the workflow root.',
        file: wf.file,
        line: 1,
        fix: 'Add `permissions:\\n  contents: read` at the top of the workflow, then narrow per-job as needed.',
      })
    }
    else if (top === 'write-all') {
      findings.push({
        ruleId: this.id,
        severity: 'error',
        message: 'Workflow grants `permissions: write-all`.',
        file: wf.file,
        line: locate('write-all'),
        fix: 'Replace with explicit per-scope grants (e.g. `contents: read`, `pull-requests: write`).',
      })
    }
    else if (top !== undefined && top !== 'read-all' && typeof top === 'object') {
      findings.push(...flagDangerousScopes(this.id, wf.file, locate, top, 'workflow'))
    }

    for (const { jobId, job } of walkJobs(wf)) {
      const perms = job.permissions
      if (perms === undefined)
        continue
      if (perms === 'write-all') {
        findings.push({
          ruleId: this.id,
          severity: 'error',
          message: `Job \`${jobId}\` grants \`permissions: write-all\`.`,
          file: wf.file,
          line: locate('write-all', jobId),
          fix: 'Replace with explicit per-scope grants.',
        })
      }
      else if (perms !== 'read-all' && typeof perms === 'object') {
        findings.push(...flagDangerousScopes(this.id, wf.file, locate, perms, `job \`${jobId}\``, jobId))
      }
    }

    return findings
  },
}

function flagDangerousScopes(
  ruleId: string,
  file: string,
  locate: Locator,
  perms: Exclude<WorkflowPermissions, 'read-all' | 'write-all'>,
  context: string,
  jobId?: string,
): Finding[] {
  // Plain map form. We don't have anything to flag yet beyond `write-all`
  // sneaking in via individual scopes — but the structure is here so we
  // can add (e.g.) "actions: write" warnings later without restructuring.
  const findings: Finding[] = []
  if (typeof perms !== 'object' || perms === null)
    return findings
  for (const [scope, value] of Object.entries(perms)) {
    if (value === 'write' && (scope === 'actions' || scope === 'id-token')) {
      findings.push({
        ruleId,
        severity: 'warning',
        message: `${context} grants \`${scope}: write\` — verify this is required.`,
        detail: scope === 'id-token'
          ? '`id-token: write` is needed for OIDC federation but should never be combined with running untrusted code.'
          : '`actions: write` allows the workflow to dispatch other workflows, increasing blast radius if compromised.',
        file,
        line: locate(`${scope}: write`, jobId),
      })
    }
  }
  return findings
}
