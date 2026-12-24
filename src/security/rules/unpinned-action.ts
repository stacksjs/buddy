import type { Finding, Rule } from '../types'
import { createLocator } from '../parser'
import { walkJobs, walkSteps } from './walk'

const SHA_RE = /^[0-9a-f]{40}$/i

/**
 * Flag third-party actions and reusable workflows referenced by a mutable tag
 * (`@v4`, `@main`).
 * The canonical defence against the Shai-Hulud-style worm is to pin to a
 * full commit SHA so a malicious release/branch push can't silently swap
 * the binary you're running. We exempt actions owned by `actions/` and
 * `github/` because GitHub itself controls those orgs — the rest of the
 * world should be SHA-pinned.
 */
export const unpinnedAction: Rule = {
  id: 'unpinned-action',
  defaultSeverity: 'warning',
  description: 'Third-party actions should be pinned to a full commit SHA, not a tag or branch.',
  check(wf): Finding[] {
    const findings: Finding[] = []
    const locate = createLocator(wf.raw)
    const checkUses = (uses: unknown, jobId: string): void => {
      if (typeof uses !== 'string' || !uses)
        return
      // Local actions/workflows (`./.github/...`) and docker images
      // (`docker://...`) aren't subject to the SHA-pin advice.
      if (uses.startsWith('./') || uses.startsWith('docker://'))
        return

      const at = uses.lastIndexOf('@')
      if (at < 0) {
        findings.push({
          ruleId: this.id,
          severity: this.defaultSeverity,
          message: `Action \`${uses}\` is missing a version reference.`,
          file: wf.file,
          line: locate(uses, jobId),
          fix: `Pin to a commit SHA: \`${uses}@<full-sha>  # vX.Y.Z\``,
        })
        return
      }

      const slash = uses.indexOf('/')
      const owner = (slash >= 0 ? uses.slice(0, slash) : '').toLowerCase()
      const ref = uses.slice(at + 1)

      if (owner === 'actions' || owner === 'github')
        return
      if (SHA_RE.test(ref))
        return

      findings.push({
        ruleId: this.id,
        severity: this.defaultSeverity,
        message: `Action \`${uses}\` is pinned to a mutable ref (\`${ref}\`).`,
        file: wf.file,
        line: locate(uses, jobId),
        fix: `Replace with a SHA-pinned reference: \`${uses.slice(0, at)}@<full-sha>  # ${ref}\``,
      })
    }

    for (const { job, jobId } of walkJobs(wf))
      checkUses(job.uses, jobId)
    for (const { step, jobId } of walkSteps(wf))
      checkUses(step.uses, jobId)

    return findings
  },
}
