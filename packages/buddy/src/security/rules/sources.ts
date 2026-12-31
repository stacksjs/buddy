import type { ParsedWorkflow, WorkflowJob, WorkflowStep } from '../types'

/**
 * Where a value in a workflow comes from.
 *
 * A pull request title is as dangerous after a detour through `env:`, a step
 * output or a job output as it is directly, so the rules ask for the sources of
 * a reference instead of judging it by its first word.
 */

/** A place in a workflow, which decides what `env.X` or `steps.x` means there. */
export interface Place {
  job: WorkflowJob
  /** Position in the job; the steps before it are the ones it can read from */
  stepIndex: number
  /** The step itself, for its own `env:`; leave out for values of the job */
  step?: WorkflowStep
}

/** Matches `${{ ... }}`, also with quoted strings and single `}` in it, such as `format('{0}', x)`. */
export const EXPRESSION: RegExp = /\$\{\{\s*((?:'(?:''|[^'])*'|[^}]|\}(?!\}))+?)\s*\}\}/g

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

/** Every context an expression reads, such as `github.event.pull_request.title`. */
export function referencesIn(expression: string): string[] {
  // Words inside quotes are text, not contexts.
  const withoutStrings = expression.replace(/'(?:''|[^'])*'/g, ' ')
  return (withoutStrings.match(/\b[A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*|\[\d+\])*/g) ?? [])
    .filter(reference => !EXPRESSION_KEYWORDS.has(reference.toLowerCase()))
}

/** What comes out of these holds a count, a hash or a cleaned value, not the text that went in. */
const CLEANS = /\|\s*(?:tr|sed|wc|sha\d+sum|md5sum|grep\s+-\w*[cq]\w*)\b/

/** Fields of a pull request or issue that a command or a script asked the API for. */
const API_FIELDS: Array<[RegExp, string]> = [
  [/headRefOid|\bhead\.sha\b/, 'github.event.pull_request.head.sha'],
  [/headRefName|\bhead\.ref\b/, 'github.event.pull_request.head.ref'],
  [/\btitle\b/, 'github.event.pull_request.title'],
  [/\bbody\b/, 'github.event.pull_request.body'],
]

const ASKS_API = /\bgh\s+(?:pr|issue)\s+(?:view|list)\b|\bgh\s+api\b[^\n]*\b(?:pulls|issues)\b/

export interface SourceFinder {
  /** The contexts a reference gets its value from; itself, when that is all there is to know. */
  sourcesOf: (reference: string, place: Place) => string[]
  /** The same for everything a piece of shell script expands: `${{ }}` and its variables. */
  sourcesInScript: (text: string, place: Place) => string[]
}

/** Build a {@link SourceFinder} for one workflow. */
export function createSourceFinder(workflow: ParsedWorkflow): SourceFinder {
  const visiting = new Set<string>()

  /** Guards against values that are defined through each other. */
  function once(key: string, find: () => string[]): string[] {
    if (visiting.has(key))
      return []
    visiting.add(key)
    try {
      return find()
    }
    finally {
      visiting.delete(key)
    }
  }

  function sourcesInText(text: string, place: Place): string[] {
    return [...text.matchAll(EXPRESSION)].flatMap(match => referencesIn(match[1]!)).flatMap(ref => sourcesOf(ref, place))
  }

  function sourcesInScript(text: string, place: Place): string[] {
    if (CLEANS.test(text))
      return []
    const variables = [...text.matchAll(/\$\{?([A-Za-z_]\w*)/g)].map(match => match[1]!)
    return [
      ...sourcesInText(text, place),
      ...variables.flatMap(name => variable(name, place)),
      ...(ASKS_API.test(text) ? apiFields(text) : []),
    ]
  }

  /** A shell variable: one the script sets, or one from the environment. */
  function variable(name: string, place: Place): string[] {
    return once(`$${name}@${place.stepIndex}`, () => {
      const script = typeof place.step?.run === 'string' ? place.step.run : ''
      const assigned = valuesNamed(script, name)
      return assigned.length > 0
        ? assigned.flatMap(value => sourcesInScript(value, place))
        : environment(name, place)
    })
  }

  function environment(name: string, place: Place): string[] {
    return once(`env.${name}@${place.stepIndex}${place.step ? '' : 'j'}`, () => {
      const own = lookUp(place.step?.env, name)
      if (own !== undefined)
        return sourcesInText(own, { ...place, step: undefined })

      for (const { step, index } of stepsBefore(place)) {
        const written = writtenBy(step, 'GITHUB_ENV', name)
        if (written.length > 0)
          return written.flatMap(value => sourcesInScript(value, { ...place, step, stepIndex: index }))
      }
      const inherited = lookUp(place.job.env, name) ?? lookUp(workflow.data.env, name)
      return inherited === undefined ? [] : sourcesInText(inherited, { ...place, step: undefined })
    })
  }

  function stepOutput(id: string, name: string, place: Place): string[] {
    const found = stepsBefore(place).find(({ step }) => typeof step.id === 'string' && step.id.toLowerCase() === id)
    if (!found)
      return []

    const { step, index } = found
    const script = step.with?.script
    if (typeof step.uses === 'string' && /^actions\/github-script@/i.test(step.uses) && typeof script === 'string') {
      const values = name === 'result'
        ? [...script.matchAll(/\breturn\b([^\n]*)/g)].map(match => match[1]!)
        : [...script.matchAll(/\bsetOutput\(\s*['"`]([\w-]+)['"`]\s*,([^\n]*)/g)].filter(match => match[1]!.toLowerCase() === name).map(match => match[2]!)
      return values.flatMap(apiFields)
    }
    return writtenBy(step, 'GITHUB_OUTPUT', name).flatMap(value => sourcesInScript(value, { ...place, step, stepIndex: index }))
  }

  function sourcesOf(reference: string, place: Place): string[] {
    const [context, first, second, third] = reference.toLowerCase().split('.')
    if (context === 'env' && first)
      return environment(first, place)
    if (context === 'steps' && first)
      return second === 'outputs' && third ? once(`${reference}@${place.stepIndex}`, () => stepOutput(first, third, place)) : []
    if (context === 'needs' && first) {
      const needed = lookUpValue(workflow.data.jobs, first)
      const output = isRecord(needed) ? lookUp(needed.outputs, third ?? '') : undefined
      return output === undefined
        ? []
        : once(reference, () => sourcesInText(output, { job: needed as WorkflowJob, stepIndex: Number.POSITIVE_INFINITY }))
    }
    if (context === 'matrix') {
      const strategy = place.job.strategy
      const matrix = isRecord(strategy) ? strategy.matrix : undefined
      const values = isRecord(matrix) ? [lookUpValue(matrix, first ?? ''), matrix.include] : [matrix]
      return sourcesInText(JSON.stringify(values), { ...place, step: undefined, stepIndex: 0 })
    }
    return [reference]
  }

  return { sourcesOf, sourcesInScript }
}

/** The steps a place can read from, latest first. */
function stepsBefore(place: Place): Array<{ step: WorkflowStep, index: number }> {
  const steps = Array.isArray(place.job.steps) ? place.job.steps : []
  return steps
    .map((step, index) => ({ step, index }))
    .filter(({ step, index }) => index < place.stepIndex && isRecord(step))
    .reverse()
}

/** What a step writes under a name to `$GITHUB_ENV` or `$GITHUB_OUTPUT`. */
function writtenBy(step: WorkflowStep, file: 'GITHUB_ENV' | 'GITHUB_OUTPUT', name: string): string[] {
  return typeof step.run === 'string' && step.run.includes(file) ? valuesNamed(step.run, name) : []
}

/** Every `NAME=value` and multi-line `NAME<<EOF` in a script, whatever writes it. */
function valuesNamed(script: string, name: string): string[] {
  const joined = script.replace(/\\\r?\n/g, ' ')
  const single = [...joined.matchAll(new RegExp(`(?<![\\w-])${name}=(?!=)([^\\n]*)`, 'gi'))].map(match => match[1]!)
  const multiple = [...joined.matchAll(new RegExp(`(?<![\\w-])${name}<<([^\\n]*)\\n([\\s\\S]*)`, 'gi'))].map(match => match[2]!)
  return [...single, ...multiple]
}

function apiFields(text: string): string[] {
  return API_FIELDS.filter(([pattern]) => pattern.test(text)).map(([, field]) => field)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Context names are case-insensitive. */
function lookUpValue(record: unknown, name: string): unknown {
  if (!isRecord(record))
    return undefined
  const key = Object.keys(record).find(candidate => candidate.toLowerCase() === name.toLowerCase())
  return key === undefined ? undefined : record[key]
}

function lookUp(record: unknown, name: string): string | undefined {
  const value = lookUpValue(record, name)
  return value === undefined || value === null ? undefined : String(value)
}
