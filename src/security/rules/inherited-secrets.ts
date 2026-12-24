import type { Finding, Rule } from '../types'
import { createLocator } from '../parser'
import { walkJobs } from './walk'

/**
 * `secrets: inherit` hands every secret of the repository to the workflow it
 * calls. Within one repository that changes nothing, but a workflow of another
 * one gets keys it never asked for, and so does whoever changes it.
 */
export const inheritedSecrets: Rule = {
  id: 'inherited-secrets',
  defaultSeverity: 'warning',
  description: 'Workflows of other repositories should get the secrets they need, not all of them.',
  check(wf): Finding[] {
    const locate = createLocator(wf.raw)
    return [...walkJobs(wf)].flatMap(({ job, jobId }) => {
      if (job.secrets !== 'inherit' || typeof job.uses !== 'string' || job.uses.startsWith('./'))
        return []
      return [{
        ruleId: this.id,
        severity: this.defaultSeverity,
        message: `Job \`${jobId}\` passes every secret of this repository to \`${job.uses}\`.`,
        file: wf.file,
        line: locate('secrets:', jobId),
        fix: 'List the ones it needs: `secrets:` with `NAME: ${{ secrets.NAME }}` for each.',
      }]
    })
  },
}
