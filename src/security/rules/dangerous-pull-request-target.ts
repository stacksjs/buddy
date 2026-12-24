import type { Finding, Rule } from '../types'
import { createLocator } from '../parser'
import { walkSteps } from './walk'

/** Events that hand a job the base repository's secrets and write token. */
type PrivilegedEvent = 'pull_request_target' | 'workflow_run' | 'issue_comment'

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

/** `if:` conditions that only let the project's own people through. */
const TRUST_CHECKS = [
  /head\.repo\.full_name\s*==\s*github\.repository|github\.repository\s*==\s*[\w.]*head\.repo\.full_name/,
  /head_repository\.full_name\s*==\s*github\.repository|github\.repository\s*==\s*[\w.]*head_repository\.full_name/,
  /head\.repo\.fork\s*==\s*false|!\s*[\w.]*head\.repo\.fork/,
  /workflow_run\.event\s*==\s*'(?:push|schedule|workflow_dispatch|release)'/,
  /author_association/,
]

/**
 * `pull_request_target`, `workflow_run` and `issue_comment` run in the context
 * of the *base* repository, with its secrets and a token that can write. A job
 * that checks out the code of a pull request there runs whatever its author
 * wrote with those credentials. This is the single most exploited
 * misconfiguration in GitHub Actions.
 *
 * We flag a checkout of a ref the author controls, through `actions/checkout`,
 * `gh pr checkout` or git itself, unless an `if:` limits it to trusted people.
 */
export const dangerousPullRequestTarget: Rule = {
  id: 'dangerous-pull-request-target',
  defaultSeverity: 'error',
  description: 'Avoid checking out PR-author code in a workflow that has access to secrets.',
  check(wf): Finding[] {
    const events = PRIVILEGED_EVENTS.filter(event => triggersOn(wf.data.on, event))
    if (events.length === 0)
      return []

    const locate = createLocator(wf.raw)
    const findings: Finding[] = []
    for (const { jobId, job, step } of walkSteps(wf)) {
      const reachable = events.filter(event => reaches(event, [job.if, step.if]))
      const found = checkoutOf(step, reachable)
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
  step: { uses?: unknown, run?: unknown, with?: Record<string, unknown> },
  events: PrivilegedEvent[],
): { event: PrivilegedEvent, needle: string } | null {
  if (events.length === 0)
    return null

  if (typeof step.uses === 'string' && step.uses.toLowerCase().startsWith('actions/checkout@')) {
    const ref = typeof step.with?.ref === 'string' ? step.with.ref : ''
    const repository = typeof step.with?.repository === 'string' ? step.with.repository : ''
    const event = eventOf(ref, events)
    if (event)
      return { event, needle: ref }
    return UNTRUSTED_REPOSITORY.test(repository.toLowerCase()) ? { event: events[0]!, needle: repository } : null
  }

  if (typeof step.run !== 'string')
    return null

  const lines = step.run.replace(/\\\r?\n/g, ' ').split('\n').filter(line => !line.trimStart().startsWith('#'))
  const switchesTo = lines.find(line => GIT_CHECKOUT.test(line))
  for (const line of lines) {
    // Fetching a pull request to compare it is fine until something checks it out.
    const isFetch = /\bgit\s.*\bpull\/\S+\/(?:head|merge)\b/.test(line) && switchesTo !== undefined
    const isDirect = GIT_CHECKOUT.test(line)
    const event = isDirect ? eventOf(line, events) : null
    if (/\bgh\s+pr\s+checkout\b/.test(line) || isFetch)
      return { event: events[0]!, needle: line.trim() }
    if (event)
      return { event, needle: line.trim() }
  }
  return null
}

function eventOf(ref: string, events: PrivilegedEvent[]): PrivilegedEvent | null {
  const lower = ref.toLowerCase()
  if (lower.includes('pull_request.base'))
    return null
  for (const [pattern, carriers] of UNTRUSTED_REFS) {
    const event = events.find(candidate => carriers.includes(candidate))
    if (event && pattern.test(lower))
      return event
  }
  return null
}

/** Whether an outside contributor can get past these conditions with an event. */
function reaches(event: PrivilegedEvent, conditions: unknown[]): boolean {
  return conditions.every((condition) => {
    if (typeof condition !== 'string')
      return true
    const names = [...condition.matchAll(/github\.event_name\s*==\s*'([^']+)'/g)].map(match => match[1])
    if (names.length > 0 && !names.includes(event))
      return false
    // One branch of an `||` being strict says nothing about the other.
    return condition.includes('||') || !TRUST_CHECKS.some(check => check.test(condition))
  })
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
