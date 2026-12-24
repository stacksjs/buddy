import type { ParsedWorkflow, WorkflowJob } from '../types'

/** Events that hand a job the base repository's secrets and write token. */
export type PrivilegedEvent = 'pull_request_target' | 'workflow_run' | 'issue_comment'

/** What a condition is for an event an outside contributor caused; `null` when they decide, or nobody can tell. */
type Outcome = boolean | null

/** People who can push to the repository anyway. A contributor may have fixed one typo. */
const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR'])

/** Runs of these events are only started by the project's own people. */
const OWN_EVENTS = new Set(['push', 'schedule', 'workflow_dispatch', 'release'])

/** Names for the repository the workflow is in. */
const OWN_REPOSITORY = /^github\.(?:repository|event\.(?:repository|workflow_run\.repository|pull_request\.base\.repo)\.full_name)$/

/**
 * Whether an outside contributor can get past these conditions with an event.
 *
 * @param event - The event they cause
 * @param conditions - `if:` of the job and the step; all have to hold
 * @param workflow - Tells whether a label can outlive the review it stands for
 */
export function reaches(event: PrivilegedEvent, conditions: unknown[], workflow: ParsedWorkflow): boolean {
  return conditions.every(condition =>
    condition === undefined || condition === null || evaluate(unwrap(String(condition)), event, workflow) !== false)
}

/** {@link reaches} for a job, which is skipped as well when a job it needs is. */
export function reachesJob(event: PrivilegedEvent, job: WorkflowJob, workflow: ParsedWorkflow, seen: Set<WorkflowJob> = new Set()): boolean {
  if (seen.has(job))
    return true
  seen.add(job)
  if (!reaches(event, [job.if], workflow))
    return false
  if (/\b(?:always|cancelled|failure)\s*\(/i.test(String(job.if ?? '')))
    return true

  return [job.needs].flat().every((name) => {
    const needed = typeof name === 'string' ? workflow.data.jobs?.[name] : undefined
    return !needed || reachesJob(event, needed, workflow, seen)
  })
}

function unwrap(condition: string): string {
  return condition.trim().replace(/^\$\{\{([\s\S]*)\}\}$/, '$1').trim()
}

function evaluate(expression: string, event: PrivilegedEvent, workflow: ParsedWorkflow): Outcome {
  const text = expression.trim()
  const either = splitTopLevel(text, '||')
  if (either.length > 1) {
    const outcomes = either.map(part => evaluate(part, event, workflow))
    return outcomes.includes(true) ? true : outcomes.includes(null) ? null : false
  }

  const both = splitTopLevel(text, '&&')
  if (both.length > 1) {
    const outcomes = both.map(part => evaluate(part, event, workflow))
    return outcomes.includes(false) ? false : outcomes.includes(null) ? null : true
  }

  if (text.startsWith('!') && !text.startsWith('!=')) {
    const [left, right] = comparison(text)
    if (right === undefined) {
      const outcome = evaluate(left.slice(1), event, workflow)
      return outcome === null ? null : !outcome
    }
  }
  if (text.startsWith('(') && closingOf(text) === text.length - 1)
    return evaluate(text.slice(1, -1), event, workflow)

  return evaluateAtom(text, event, workflow)
}

function evaluateAtom(text: string, event: PrivilegedEvent, workflow: ParsedWorkflow): Outcome {
  if (/^(?:true|false)$/i.test(text))
    return text.toLowerCase() === 'true'

  const [first, second, isEqual] = comparison(text)
  if (second === undefined)
    return evaluateFlag(text, workflow)

  // Either side may be the constant.
  const [left, right] = /^['\d]|^(?:true|false)$/i.test(first) ? [second, first] : [first, second]
  const outcome = isEqualFor(left.toLowerCase(), right, event)
  return outcome === null || isEqual ? outcome : !outcome
}

/** Whether `left == right` holds for an outside contributor. */
function isEqualFor(left: string, right: string, event: PrivilegedEvent): Outcome {
  const constant = /^'(.*)'$/s.exec(right)?.[1]
  const isTrue = /^true$/i.test(right)

  if (left === 'github.event_name')
    return constant === undefined ? null : constant === event
  if (left.endsWith('author_association'))
    return constant !== undefined && TRUSTED_ASSOCIATIONS.has(constant.toUpperCase()) ? false : null
  if (left.endsWith('workflow_run.event'))
    return constant !== undefined && OWN_EVENTS.has(constant) ? false : null
  if (left.endsWith('head.repo.fork') && /^(?:true|false)$/i.test(right))
    return isTrue
  if (left.endsWith('pull_request.merged') && isTrue)
    return false
  // A name is worth something, a bot's is not: anybody can have one act on their branch.
  if (/(?:\.(?:user|sender)\.login|^github\.(?:actor|triggering_actor))$/.test(left))
    return constant !== undefined && !constant.endsWith('[bot]') ? false : null

  const sides = [left, right.toLowerCase()]
  const isOwnBranch = sides.some(side => /head(?:\.repo|_repository)\.full_name$/.test(side)) && sides.some(side => OWN_REPOSITORY.test(side))
  return isOwnBranch ? false : null
}

function evaluateFlag(text: string, workflow: ParsedWorkflow): Outcome {
  const lower = text.toLowerCase()
  if (/^github\.event\.pull_request\.merged$/.test(lower))
    return false
  if (/head\.repo\.fork$/.test(lower))
    return true

  if (/^contains\s*\(/.test(lower) && lower.includes('author_association')) {
    const names = [...text.matchAll(/["']?\b([A-Z_]{4,})\b["']?/g)].map(match => match[1]!)
    return names.length > 0 && names.every(name => TRUSTED_ASSOCIATIONS.has(name)) ? false : null
  }

  // Only people with triage rights can label, but the label stays when the
  // author pushes something else afterwards.
  if (/^contains\s*\(\s*github\.event\.pull_request\.labels\b/.test(lower))
    return isOnlyLabeled(workflow) ? false : null
  return null
}

/** Whether nothing but adding a label starts the workflow for a pull request. */
function isOnlyLabeled(workflow: ParsedWorkflow): boolean {
  const triggers = workflow.data.on
  const target = triggers && typeof triggers === 'object' && !Array.isArray(triggers)
    ? triggers.pull_request_target as { types?: unknown } | null | undefined
    : undefined
  const types = [target?.types].flat()
  return types.length > 0 && types.every(type => type === 'labeled')
}

/** `a == b` as both sides and whether it asks for equality; the right side is missing when it is no comparison. */
function comparison(text: string): [left: string, right?: string, isEqual?: boolean] {
  for (const operator of ['==', '!=']) {
    const parts = splitTopLevel(text, operator)
    if (parts.length === 2)
      return [parts[0]!.trim(), parts[1]!.trim(), operator === '==']
  }
  return [text]
}

/** Splits outside of quotes and brackets. */
function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = []
  let depth = 0
  let isQuoted = false
  let start = 0
  for (let index = 0; index < text.length; index++) {
    const character = text[index]!
    if (character === '\'')
      isQuoted = !isQuoted
    if (isQuoted)
      continue
    if (character === '(' || character === '[')
      depth++
    if (character === ')' || character === ']')
      depth--
    if (depth === 0 && text.startsWith(separator, index)) {
      parts.push(text.slice(start, index))
      start = index + separator.length
      index = start - 1
    }
  }
  return [...parts, text.slice(start)]
}

/** Position of the bracket that closes the one the text starts with. */
function closingOf(text: string): number {
  let depth = 0
  let isQuoted = false
  for (let index = 0; index < text.length; index++) {
    const character = text[index]!
    if (character === '\'')
      isQuoted = !isQuoted
    if (isQuoted)
      continue
    if (character === '(')
      depth++
    if (character === ')' && --depth === 0)
      return index
  }
  return -1
}
