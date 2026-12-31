import type { Finding, ParsedWorkflow, Rule } from '../types'
import type { Place } from './sources'
import { createLocator } from '../parser'
import { createSourceFinder, EXPRESSION, referencesIn } from './sources'
import { walkSteps } from './walk'

/**
 * `${{ ... }}` interpolation inside a `run:` block is evaluated by the
 * runner *before* the shell sees it — the resulting string becomes part
 * of the command line. When the source is attacker-controlled (PR title,
 * branch name, issue body, …), this is shell injection by design.
 *
 * A value that arrives through `env.*`, a step or job output or the matrix is
 * judged by where it was taken from. Known-safe contexts are `secrets.*`,
 * `vars.*`, `runner.*`, `github.repository`, `github.workflow`, `github.run_id`,
 * `github.run_number`, `github.event_name`, `github.actor` (still risky
 * but commonly accepted), `github.sha` (commit SHA, hex only).
 *
 * Anything else triggers a finding. We're deliberately noisy here — the
 * cost of a false positive is low (move the value into `env:` and
 * reference it as `"$VAR"`), the cost of a miss is RCE. Inputs of an action
 * or a reusable workflow are a warning, because it depends on the caller.
 *
 * Text that may hold line breaks is just as dangerous in `$GITHUB_ENV`: its
 * second line sets a variable of its own, such as `BASH_ENV`.
 */
export const bashInjection: Rule = {
  id: 'bash-injection',
  defaultSeverity: 'error',
  description: 'Avoid `${{ }}` interpolation of untrusted input inside `run:` or `github-script` blocks.',
  check(wf): Finding[] {
    const locate = createLocator(wf.raw)
    const findings: Finding[] = []
    const { sourcesOf, sourcesInScript } = createSourceFinder(wf)

    for (const { jobId, job, step, stepIndex, owner } of walkSteps(wf)) {
      const place: Place = { job, step, stepIndex }

      const targets: Array<{ script: string, kind: 'shell' | 'github-script' }> = []
      if (typeof step.run === 'string')
        targets.push({ script: step.run, kind: 'shell' })

      const uses = typeof step.uses === 'string' ? step.uses.toLowerCase() : ''
      const withBlock = step.with && typeof step.with === 'object' ? step.with as Record<string, unknown> : null
      if (uses.startsWith('actions/github-script@') && typeof withBlock?.script === 'string')
        targets.push({ script: withBlock.script, kind: 'github-script' })

      for (const { script, kind } of targets) {
        const matches = [...script.matchAll(EXPRESSION)]
        const lineOf = new Map<number, number | undefined>()
        for (const m of matches) {
          const expr = m[1]!.trim()
          // Every reference counts: `env.A || github.head_ref` is as unsafe as its last part.
          const unsafe = referencesIn(expr).flatMap(reference => sourcesOf(reference, place)).filter(source => !isSafeSource(source, wf))
          if (unsafe.length === 0)
            continue
          const isUpToCaller = unsafe.every(source => source.toLowerCase().startsWith('inputs.'))

          // The line of script, because `env:` may name the same expression safely.
          const start = script.lastIndexOf('\n', m.index) + 1
          const scriptLine = script.slice(start).split('\n')[0]!.trim()
          if (!lineOf.has(start))
            lineOf.set(start, locate(scriptLine, jobId) ?? locate(m[0], jobId))

          const surface = kind === 'github-script' ? 'an `actions/github-script` script' : 'a shell'
          findings.push({
            ruleId: this.id,
            severity: isUpToCaller ? 'warning' : this.defaultSeverity,
            message: `${owner}, step ${stepIndex + 1}: \`${expr}\` is interpolated into ${surface}.`,
            detail: isUpToCaller ? 'Whoever calls this may pass on a pull request title or a branch name, which then becomes executable code. Move the value into `env:` and reference it from the environment.' : 'GitHub evaluates `${{ ... }}` before the script runs, so attacker-controlled values become executable code. Move the value into `env:` and reference it from the environment.',
            file: wf.file,
            line: lineOf.get(start),
            fix: kind === 'github-script'
              ? 'Put the value in `env:` and read `process.env.NAME` inside `script:` instead.'
              : 'Put the value in `env:` and reference it with `"$NAME"` instead.',
          })
        }
      }

      const line = typeof step.run === 'string'
        ? unsafeEnvironmentLine(step.run, text => sourcesInScript(text, place))
        : null
      if (line) {
        findings.push({
          ruleId: this.id,
          severity: this.defaultSeverity,
          message: `${owner}, step ${stepIndex + 1}: text that may hold line breaks is written to \`$GITHUB_ENV\`.`,
          detail: 'Its second line can set any variable for the steps that follow, such as `BASH_ENV` or `NODE_OPTIONS`, and with it run code.',
          file: wf.file,
          line: locate(line, jobId),
          fix: 'Pass the value through a step output and `env:`, or use a multi-line value with a random delimiter.',
        })
      }
    }
    return findings
  },
}

/** Set by the project's own people, or by the runner. */
const SAFE_PREFIXES = ['secrets.', 'vars.', 'runner.', 'strategy.', 'job.']

const SAFE_GITHUB_FIELDS = new Set([
  'github.repository',
  'github.repository_owner',
  'github.workflow',
  'github.run_id',
  'github.run_number',
  'github.run_attempt',
  'github.event_name',
  'github.sha',
  'github.token',
  'github.actor', // Author-controllable; intentionally accepted with a known caveat
  'github.actor_id',
  'github.api_url',
  'github.server_url',
  'github.graphql_url',
  'github.workspace',
  'github.action',
  'github.action_path',
  'github.action_ref',
  'github.action_repository',
  'github.action_status',
  'github.job',
  'github.job_workflow_sha',
  'github.base_ref', // A branch of this repository
])

/**
 * Event fields GitHub fills in itself: numbers, hashes and flags have no room
 * for a command. `client_payload` and `inputs` hold whatever the caller sent.
 */
const SAFE_EVENT_FIELD = /^github\.event\.(?!client_payload\.|inputs\.)(?:[\w-]+(?:\[\d+\])?\.)*(?:number|id|run_number|sha|head_sha|merge_commit_sha|before|after|draft|merged|fork)$/

/** Fields an author can put line breaks in. Titles and branch names cannot have any. */
const MULTI_LINE_FIELD = /\.(?:body|message|description)$|client_payload/

/** A line that adds such text to `$GITHUB_ENV` without a delimiter nobody can guess. */
function unsafeEnvironmentLine(script: string, sourcesInScript: (text: string) => string[]): string | null {
  if (!script.includes('GITHUB_ENV') || /<<["']?\$/.test(script))
    return null
  const lines = script.split('\n')
  return lines.find(line => /GITHUB_ENV\b/.test(line) && sourcesInScript(line).some(source => MULTI_LINE_FIELD.test(source.toLowerCase())))?.trim() ?? null
}

/** Whether nobody outside the project decides what a context holds. */
function isSafeSource(source: string, workflow: ParsedWorkflow): boolean {
  const lower = source.toLowerCase()
  if (SAFE_GITHUB_FIELDS.has(lower) || SAFE_EVENT_FIELD.test(lower))
    return true
  if (lower.startsWith('inputs.'))
    return !isTextFromCaller(lower.slice('inputs.'.length), workflow)
  return SAFE_PREFIXES.some(prefix => lower.startsWith(prefix))
}

/** Whether an input is free text that another workflow passes in, rather than what a maintainer types. */
function isTextFromCaller(name: string, workflow: ParsedWorkflow): boolean {
  if (workflow.kind === 'action')
    return true
  const { on } = workflow.data
  const call = on && typeof on === 'object' && !Array.isArray(on) ? on.workflow_call as { inputs?: Record<string, { type?: string }> } | null | undefined : undefined
  const input = Object.entries(call?.inputs ?? {}).find(([key]) => key.toLowerCase() === name)?.[1]
  return input !== undefined && input?.type !== 'boolean' && input?.type !== 'number'
}
