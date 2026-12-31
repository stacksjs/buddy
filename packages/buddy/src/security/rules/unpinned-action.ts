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
 *
 * The same goes for the image a job or a step runs in. Images Docker itself
 * publishes may be named by version. Services are only asked for a version.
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
      if (uses.startsWith('./'))
        return
      if (uses.startsWith('docker://')) {
        checkImage(uses.slice('docker://'.length), jobId)
        return
      }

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

    const checkImage = (value: unknown, jobId: string, isService = false): void => {
      const image = typeof value === 'object' && value !== null ? (value as { image?: unknown }).image : value
      if (typeof image !== 'string' || !image || image.includes('${{') || image.includes('@sha256:'))
        return

      const tag = /:([^/:]+)$/.exec(image)?.[1]
      const isVersioned = tag !== undefined && tag !== 'latest'
      if (isVersioned && (isService || isOfficialImage(image)))
        return

      findings.push({
        ruleId: this.id,
        severity: this.defaultSeverity,
        message: `Image \`${image}\` ${tag === undefined ? 'has no version' : `is pinned to a mutable tag (\`${tag}\`)`}.`,
        file: wf.file,
        line: locate(image, jobId),
        fix: isService || isOfficialImage(image)
          ? 'Name the version to use, such as `postgres:18`.'
          : `Replace with a digest: \`${tag === undefined ? image : image.slice(0, -tag.length - 1)}@sha256:<digest>  # ${tag ?? 'version'}\``,
      })
    }

    if (wf.kind === 'action' && /^docker$/i.test(String(wf.data.runs?.using)) && wf.data.runs?.image?.startsWith('docker://'))
      checkImage(wf.data.runs.image.slice('docker://'.length), 'runs')

    for (const { job, jobId } of walkJobs(wf)) {
      checkUses(job.uses, jobId)
      checkImage(job.container, jobId)
      for (const service of Object.values(job.services ?? {}))
        checkImage(service, jobId, true)
    }
    for (const { step, jobId } of walkSteps(wf))
      checkUses(step.uses, jobId)

    return findings
  },
}

/** Images Docker publishes itself have no owner in their name. */
function isOfficialImage(image: string): boolean {
  return !image.replace(/^(?:docker\.io\/)?(?:library\/)?/, '').includes('/')
}
