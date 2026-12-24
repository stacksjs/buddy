import type { Finding, Rule, WorkflowStep } from '../types'
import type { PrivilegedEvent } from './conditions'
import type { Place, SourceFinder } from './sources'
import { escapeRegex } from '../../ecosystems/shared'
import { createLocator } from '../parser'
import { reaches, reachesJob } from './conditions'
import { createSourceFinder, EXPRESSION, referencesIn } from './sources'
import { walkSteps } from './walk'

const PRIVILEGED_EVENTS: PrivilegedEvent[] = ['pull_request_target', 'workflow_run', 'issue_comment']

/**
 * Refs an outside contributor controls, by the event that carries them.
 *
 * `workflow_run.head_branch` is not one: without a `repository:` it names a
 * branch of the base repository, which only people with write access can push.
 */
const UNTRUSTED_REFS: Array<[RegExp, PrivilegedEvent[]]> = [
  [/refs\/pull\//, PRIVILEGED_EVENTS],
  [/pull_request\.(?:head|merge_commit_sha|number)|github\.head_ref|github\.event\.number/, ['pull_request_target']],
  [/workflow_run\.(?:head_sha|head_commit|pull_requests\[\d+\]\.head\.sha)/, ['workflow_run']],
  // A fallback for refs that reach the step through an output or a variable.
  [/\bhead[._](?:sha|ref)\b/, ['pull_request_target', 'issue_comment']],
]

const UNTRUSTED_REPOSITORY = /pull_request\.head|head\.repo|workflow_run\.head_repository/

/**
 * `pull_request_target`, `workflow_run` and `issue_comment` run in the context
 * of the *base* repository, with its secrets and a token that can write. A job
 * that checks out the code of a pull request there runs whatever its author
 * wrote with those credentials. This is the single most exploited
 * misconfiguration in GitHub Actions.
 *
 * We flag a checkout of a ref the author controls, through `actions/checkout`,
 * `gh pr checkout` or git itself, and running files from an artifact such code
 * uploaded, unless an `if:` limits it to trusted people.
 */
export const dangerousPullRequestTarget: Rule = {
  id: 'dangerous-pull-request-target',
  defaultSeverity: 'error',
  description: 'Avoid running PR-author code in a workflow that has access to secrets.',
  check(wf): Finding[] {
    const events = PRIVILEGED_EVENTS.filter(event => triggersOn(wf.data.on, event))
    if (events.length === 0)
      return []

    const locate = createLocator(wf.raw)
    const sources = createSourceFinder(wf)
    const findings: Finding[] = []
    /** Where the files of an untrusted run are, by job; an empty path is the workspace. */
    const artifacts = new Map<string, string>()

    for (const { jobId, job, step, stepIndex } of walkSteps(wf)) {
      const reachable = events.filter(event => reachesJob(event, job, wf) && reaches(event, [step.if], wf))
      const place = { job, step, stepIndex }

      const executed = executesArtifact(step, artifacts.get(jobId))
      if (executed && reachable.includes('workflow_run')) {
        findings.push({
          ruleId: this.id,
          severity: this.defaultSeverity,
          message: `Job \`${jobId}\` runs files from an artifact of another run under \`workflow_run\`.`,
          detail: 'A pull request decides what its own run uploads, so this runs its author\'s code with repository secrets and a write token.',
          file: wf.file,
          line: locate(executed, jobId),
          fix: 'Read the artifact as data only: unpack it outside the workspace, check what is in it, and run nothing from there. Or limit the job to runs of trusted events in its `if:`.',
        })
      }
      const downloaded = downloadedTo(step)
      if (downloaded !== null && !artifacts.has(jobId))
        artifacts.set(jobId, downloaded)

      const found = checkoutOf(step, reachable, ref => expand(ref, place, sources))
      if (!found)
        continue

      findings.push({
        ruleId: this.id,
        severity: this.defaultSeverity,
        message: `Job \`${jobId}\` checks out PR-author code under \`${found.event}\`.`,
        detail: 'This grants attacker-controlled code access to repository secrets and write tokens. Move the build to `pull_request` or run untrusted code in a sandboxed second workflow without secrets.',
        file: wf.file,
        line: locate(found.needle, jobId),
        fix: found.event === 'pull_request_target'
          ? 'Either switch the trigger to `pull_request`, or split into two workflows: one privileged (no checkout of head) and one unprivileged (checkout of head, no secrets).'
          : 'Do not check out the pull request here, or require a trusted author in the job\'s `if:`.',
      })
    }
    return findings
  },
}

/** A git command that puts other code in the working directory, past options such as `-C dir`. */
const GIT_CHECKOUT = /\bgit(?:\s+-\S+(?:\s+[^-\s]\S*)?)*?\s+(?:checkout|switch|merge|reset|worktree|pull)\b/

/** What a step checks out that an outside contributor controls, if anything. */
function checkoutOf(
  step: WorkflowStep,
  events: PrivilegedEvent[],
  expandRef: (ref: string) => string,
): { event: PrivilegedEvent, needle: string } | null {
  if (events.length === 0)
    return null

  if (typeof step.uses === 'string' && step.uses.toLowerCase().startsWith('actions/checkout@')) {
    const ref = typeof step.with?.ref === 'string' ? step.with.ref : ''
    const repository = typeof step.with?.repository === 'string' ? step.with.repository : ''
    const event = eventOf(expandRef(ref), events)
    if (event)
      return { event, needle: ref }
    return UNTRUSTED_REPOSITORY.test(expandRef(repository).toLowerCase()) ? { event: events[0]!, needle: repository } : null
  }

  if (typeof step.run !== 'string')
    return null

  const lines = step.run.replace(/\\\r?\n/g, ' ').split('\n').filter(line => !line.trimStart().startsWith('#'))
  const switchesTo = lines.find(line => GIT_CHECKOUT.test(line))
  for (const line of lines) {
    // Fetching a pull request to compare it is fine until something checks it out.
    const isFetch = /\bgit\s.*\bpull\/\S+\/(?:head|merge)\b/.test(line) && switchesTo !== undefined
    const isDirect = GIT_CHECKOUT.test(line)
    const event = isDirect ? eventOf(expandRef(line), events) : null
    if (/\bgh\s+pr\s+checkout\b/.test(line) || isFetch)
      return { event: events[0]!, needle: line.trim() }
    if (event)
      return { event, needle: line.trim() }
  }
  return null
}

function eventOf(ref: string, events: PrivilegedEvent[]): PrivilegedEvent | null {
  const lower = ref.toLowerCase().replace(/pull_request\.base\.[\w.]+/g, '')
  for (const [pattern, carriers] of UNTRUSTED_REFS) {
    const event = events.find(candidate => carriers.includes(candidate))
    if (event && pattern.test(lower))
      return event
  }
  return null
}

/** A ref with everything its variables and outputs stand for added to it. */
function expand(ref: string, place: Place, { sourcesOf, sourcesInScript }: SourceFinder): string {
  const inExpressions = [...ref.matchAll(EXPRESSION)].flatMap(match => referencesIn(match[1]!)).flatMap(name => sourcesOf(name, place))
  return [ref, ...inExpressions, ...sourcesInScript(ref, place)].join(' ')
}

/** Where a step puts the artifact of the run that triggered this one, or `null` when it does not. */
function downloadedTo(step: WorkflowStep): string | null {
  const input = (name: string): string => typeof step.with?.[name] === 'string' ? step.with[name] : ''
  const uses = typeof step.uses === 'string' ? step.uses.toLowerCase() : ''
  const isOfOtherRun = uses.startsWith('actions/download-artifact@')
    ? /workflow_run/i.test(input('run-id'))
    : uses.includes('/action-download-artifact@')
  if (isOfOtherRun)
    return input('path').replace(/^\.?\/+|\/+$/g, '')

  const command = typeof step.run === 'string' ? /\bgh\s+run\s+download\b[^\n]*/.exec(step.run)?.[0] : undefined
  return command === undefined ? null : (/(?:--dir|-D)[\s=]+["']?([^\s"']+)/.exec(command)?.[1] ?? '').replace(/^\.\/|\/$/g, '')
}

/** Commands that run what they find in the workspace. */
const RUNS_WORKSPACE = /^\s*(?:sudo\s+)?(?:(?:npm|pnpm|yarn|bun)\s+(?:i|ci|install|run|test|exec|build)\b|yarn\s*$|make\b|cargo\s+(?:build|run|test)\b|go\s+(?:run|test|generate)\b|pip3?\s+install\s+(?:-r|\.|-e)|(?:bash|sh|zsh|source|\.|node|python3?|ruby|perl)\s+(?:-\w+\s+)*[\w./$]|\.\/)/

/** The line of a step that runs something out of an artifact, if any does. */
function executesArtifact(step: WorkflowStep, path: string | undefined): string | null {
  if (path === undefined || typeof step.run !== 'string')
    return null

  // Next to the code an artifact can replace any file, elsewhere only its own.
  const directory = path.split('/').at(-1)!
  const runsOwn = new RegExp(`^\\s*(?:(?:sudo\\s+)?(?:bash|sh|zsh|source|\\.|node|bun|python3?|ruby|perl)\\s+(?:-\\w+\\s+)*)?["']?[^\\s"'=]*${escapeRegex(directory)}["']?/`)
  const entersIt = typeof step['working-directory'] === 'string' && step['working-directory'].includes(directory)
  let isInside = path === '' || entersIt
  for (const line of step.run.replace(/\\\r?\n/g, ' ').split('\n')) {
    for (const command of line.split(/&&|\|\||[;|]/)) {
      if (path !== '' && new RegExp(`^\\s*cd\\s+\\S*${escapeRegex(directory)}`).test(command))
        isInside = true
      if (isInside ? RUNS_WORKSPACE.test(command) : runsOwn.test(command))
        return line.trim()
    }
  }
  return null
}

function triggersOn(triggers: unknown, event: string): boolean {
  if (typeof triggers === 'string')
    return triggers === event
  if (Array.isArray(triggers))
    return triggers.includes(event)
  if (triggers && typeof triggers === 'object')
    return event in triggers
  return false
}
