import type { Finding, Rule } from '../types'
import { createLocator } from '../parser'
import { walkSteps } from './walk'

/**
 * `${{ ... }}` interpolation inside a `run:` block is evaluated by the
 * runner *before* the shell sees it — the resulting string becomes part
 * of the command line. When the source is attacker-controlled (PR title,
 * branch name, issue body, …), this is shell injection by design.
 *
 * Allowlist of known-safe contexts: anything from `secrets.*`, `vars.*`,
 * `runner.*`, `env.*` (the env was set by the workflow, not the
 * attacker), `github.repository`, `github.workflow`, `github.run_id`,
 * `github.run_number`, `github.event_name`, `github.actor` (still risky
 * but commonly accepted), `github.sha` (commit SHA, hex only).
 *
 * Anything else triggers a finding. We're deliberately noisy here — the
 * cost of a false positive is low (move the value into `env:` and
 * reference it as `"$VAR"`), the cost of a miss is RCE.
 */
export const bashInjection: Rule = {
  id: 'bash-injection',
  defaultSeverity: 'error',
  description: 'Avoid `${{ }}` interpolation of untrusted input inside `run:` or `github-script` blocks.',
  check(wf): Finding[] {
    const locate = createLocator(wf.raw)
    const findings: Finding[] = []
    const workflowEnv = (wf.data.env && typeof wf.data.env === 'object') ? wf.data.env as Record<string, unknown> : {}

    for (const { jobId, job, step, stepIndex } of walkSteps(wf)) {
      const jobEnv = (job.env && typeof job.env === 'object') ? job.env as Record<string, unknown> : {}
      const stepEnv = (step.env && typeof step.env === 'object') ? step.env as Record<string, unknown> : {}
      const taintedEnvKeys = collectTaintedEnvKeys(workflowEnv, jobEnv, stepEnv)

      const targets: Array<{ script: string, kind: 'shell' | 'github-script' }> = []
      if (typeof step.run === 'string')
        targets.push({ script: step.run, kind: 'shell' })

      const uses = typeof step.uses === 'string' ? step.uses.toLowerCase() : ''
      const withBlock = step.with && typeof step.with === 'object' ? step.with as Record<string, unknown> : null
      if (uses.startsWith('actions/github-script@') && typeof withBlock?.script === 'string')
        targets.push({ script: withBlock.script, kind: 'github-script' })

      for (const { script, kind } of targets) {
        // Match `${{ ... }}` expressions even when they contain single-quoted
        // strings or single `}` characters like `format('{0}', ...)`.
        const matches = [...script.matchAll(/\$\{\{\s*((?:\u0027(?:\u0027\u0027|[^\u0027])*\u0027|[^}]|\}(?!\}))+?)\s*\}\}/g)]
        const lineOf = new Map<number, number | undefined>()
        for (const m of matches) {
          const expr = m[1].trim()
          if (isSafeExpression(expr, taintedEnvKeys))
            continue

          // The line of script, because `env:` may name the same expression safely.
          const start = script.lastIndexOf('\n', m.index) + 1
          const scriptLine = script.slice(start).split('\n')[0]!.trim()
          if (!lineOf.has(start))
            lineOf.set(start, locate(scriptLine, jobId) ?? locate(m[0], jobId))

          const surface = kind === 'github-script' ? 'an `actions/github-script` script' : 'a shell'
          findings.push({
            ruleId: this.id,
            severity: this.defaultSeverity,
            message: `Job \`${jobId}\`, step ${stepIndex + 1}: \`${expr}\` is interpolated into ${surface}.`,
            detail: 'GitHub evaluates `${{ ... }}` before the script runs, so attacker-controlled values become executable code. Move the value into `env:` and reference it from the environment.',
            file: wf.file,
            line: lineOf.get(start),
            fix: kind === 'github-script'
              ? 'Put the value in `env:` and read `process.env.NAME` inside `script:` instead.'
              : 'Put the value in `env:` and reference it with `"$NAME"` instead.',
          })
        }
      }
    }
    return findings
  },
}

const SAFE_PREFIXES = [
  'secrets.',
  'vars.',
  'runner.',
  'env.',
  'inputs.', // Workflow-call/dispatch inputs are configured by the caller
  'matrix.',
  'strategy.',
  'job.',
  'steps.',
  'needs.',
]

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

const EXPRESSION_KEYWORDS = new Set([
  'true',
  'false',
  'null',
  'contains',
  'startswith',
  'endswith',
  'format',
  'join',
  'tojson',
  'fromjson',
  'hashfiles',
  'success',
  'always',
  'cancelled',
  'failure',
])

const EXPR_RE = /\$\{\{\s*((?:\u0027(?:\u0027\u0027|[^\u0027])*\u0027|[^}]|\}(?!\}))+?)\s*\}\}/g

function collectTaintedEnvKeys(...scopes: Array<Record<string, unknown>>): Set<string> {
  const tainted = new Set<string>()
  for (const scope of scopes) {
    for (const [key, value] of Object.entries(scope)) {
      const lowerKey = key.toLowerCase()
      if (typeof value !== 'string') {
        tainted.delete(lowerKey)
        continue
      }
      const exprs = [...value.matchAll(EXPR_RE)]
      const isTainted = exprs.some(m => !isSafeExpression(m[1].trim(), tainted))
      if (isTainted)
        tainted.add(lowerKey)
      else
        tainted.delete(lowerKey)
    }
  }
  return tainted
}

function isSafeReference(ref: string, taintedEnvKeys: Set<string>): boolean {
  const lower = ref.toLowerCase()
  if (SAFE_GITHUB_FIELDS.has(lower) || SAFE_EVENT_FIELD.test(lower))
    return true
  if (lower.startsWith('env.')) {
    const key = lower.slice(4).split(/[.[]/)[0]
    return !taintedEnvKeys.has(key)
  }
  return SAFE_PREFIXES.some(p => lower.startsWith(p))
}

function isSafeExpression(expr: string, taintedEnvKeys: Set<string> = new Set()): boolean {
  // Strip single-quoted string literals (`'foo''bar'`) so words inside quotes
  // are not misclassified as context references.
  const withoutStrings = expr.replace(/\u0027(?:\u0027\u0027|[^\u0027])*\u0027/g, ' ')
  const refs = withoutStrings.match(/\b[A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*|\[\d+\])*/g) ?? []
  const contextRefs = refs.filter(ref => !EXPRESSION_KEYWORDS.has(ref.toLowerCase()))

  if (contextRefs.length === 0)
    return true

  // Every context reference in a compound expression (e.g. `env.A || github.head_ref`)
  // must be safe — matching only the leading prefix lets untrusted fallbacks slip past.
  return contextRefs.every(ref => isSafeReference(ref, taintedEnvKeys))
}
