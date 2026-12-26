import type { WorkflowAgent } from './agent'
import type { WorkflowDuration } from './duration'
import type { WorkflowAnswer, WorkflowJson, WorkflowQuestionOptions, WorkflowWaitOptions } from './signals'
import type { WorkflowSchedule } from './schedules'
import type { WorkflowTrackerTrigger } from './tracker-triggers'
import type { WorkflowWebhook } from './webhooks'
import { createHash } from 'node:crypto'
import { readdir, stat } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readSchedules } from './schedules'
import { readTrackerTriggers } from './tracker-triggers'
import { readWebhooks } from './webhooks'

export const workflowName = /^(?:[a-z\d][a-z\d._-]{0,79})$/iu

export type WorkflowIssue = { key: string, displayKey: string, url: string }
export type WorkflowOutcome = 'completed' | 'cancelled' | 'stopped' | 'skipped'
export type WorkflowInvocationOutcome = { outcome: 'completed', value: WorkflowJson }
  | { outcome: Exclude<WorkflowOutcome, 'completed'>, reason: string }
export type WorkflowEndContext = { id: string, outcome: WorkflowOutcome, reason?: string }
export const cleanupStep = 'onEnd'

export interface WorkflowIssueInput {
  project: number | string
  repository?: string
  title: string
  body?: string
  labels?: string[]
  assignees?: string[]
}

export interface WorkflowStepContext {
  signal: AbortSignal
  issues: { create: (input: WorkflowIssueInput) => Promise<WorkflowIssue> }
}

export interface WorkflowRetryFailure {
  readonly attempt: number
  readonly remaining: number
  readonly failedAt: number
  readonly error: unknown
  readonly reason: string
  readonly state: WorkflowJson
}

export type WorkflowRetrySchedule = (failure: WorkflowRetryFailure) => { after: WorkflowDuration, state?: WorkflowJson } | null

export interface WorkflowStepOptions {
  retry?: { times: number } & (
    | { delayMs?: number | readonly number[], schedule?: never }
    | { schedule: WorkflowRetrySchedule, delayMs?: never }
  )
}

export type WorkflowStepAttempt<T> = { outcome: 'done', value: T } | { outcome: 'failed', reason: string }
export type WorkflowStepWork<T = unknown> = (context: WorkflowStepContext) => T | Promise<T>

export interface WorkflowSteps {
  <T>(name: string, work: WorkflowStepWork<T>): Promise<T>
  <T>(name: string, options: WorkflowStepOptions, work: WorkflowStepWork<T>): Promise<T>
  try: {
    <T>(name: string, work: WorkflowStepWork<T>): Promise<WorkflowStepAttempt<T>>
    <T>(name: string, options: WorkflowStepOptions, work: WorkflowStepWork<T>): Promise<WorkflowStepAttempt<T>>
  }
}

export interface WorkflowContext {
  signal: AbortSignal
  agent: WorkflowAgent
  title: (value: string) => void
  ask: <const Choices extends readonly string[]>(name: string, options: WorkflowQuestionOptions & { choices: Choices }) => Promise<WorkflowAnswer<Choices[number]> | undefined>
  sleep: (name: string, duration: WorkflowDuration) => Promise<void>
  wait: (name: string, options?: WorkflowWaitOptions) => Promise<WorkflowJson | undefined>
  invoke: (name: string, definition: WorkflowDefinition, payload: unknown, options?: { key?: string }) => Promise<WorkflowInvocationOutcome>
  stop: (reason: string) => never
  skip: (reason: string) => never
  step: WorkflowSteps
}

export interface WorkflowDefinition {
  name: string
  version: number
  schedules?: WorkflowSchedule[]
  webhooks?: WorkflowWebhook[]
  trackerTriggers?: WorkflowTrackerTrigger[]
  resumeAfterMs?: readonly number[]
  run: (input: unknown, context: WorkflowContext) => unknown
  onEnd?: (input: unknown, end: WorkflowEndContext, context: WorkflowStepContext) => unknown
}

export type LoadedWorkflow = WorkflowDefinition & {
  revision: string
  /** Where the host read it from, so the app can show the source it loaded. */
  path: string
  file: string
  /** The file as it was when the host loaded it, so a later edit can be told apart. */
  contentHash: string
  schedules: WorkflowSchedule[]
  webhooks: WorkflowWebhook[]
  trackerTriggers: WorkflowTrackerTrigger[]
  resumeAfterMs: readonly number[]
}

const defaultResumeAfterMs = [5, 20, 80].map(minutes => minutes * 60_000)

class DefinitionProblem extends Error {}

/**
 * Both sides of the comparison hash the file the same way, through here, so the
 * source the app reads back can never look changed only because it was measured
 * differently from the source the host loaded.
 */
export function workflowSourceHash(source: string) {
  return createHash('sha256').update(source).digest('hex')
}

async function readWorkflowSource(path: string) {
  const source = await Bun.file(path).text().catch(() => null)
  if (source === null) throw new DefinitionProblem('The workflow file could not be read.')
  return workflowSourceHash(source)
}

async function readWorkflowModule(path: string, cacheBust?: string) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DefinitionProblem('Loading took more than 20 seconds. Check the file’s top-level code.')), 20_000)
  })
  try {
    const url = pathToFileURL(path).href + (cacheBust ? '?v=' + encodeURIComponent(cacheBust) : '')
    return await Promise.race([import(url), timeout])
  }
  finally { clearTimeout(timer) }
}

export async function loadWorkflowDefinitions(location: string, cacheBust?: string) {
  const definitions = new Map<string, Map<number, LoadedWorkflow>>()
  const problems: { file: string, message: string }[] = []
  const source = resolve(location)
  const info = await stat(source).catch(() => null)
  if (!info) return { definitions, problems: [{ file: basename(source), message: 'Workflow definitions could not be opened.' }] }
  const files = info.isDirectory()
    ? await readdir(source, { withFileTypes: true }).then(entries =>
      entries.filter(entry => entry.isFile() && !entry.name.startsWith('.') && /^[\w.-]+\.ts$/u.test(entry.name))
        .map(entry => join(source, entry.name)).sort(),
    ).catch(() => null)
    : info.isFile() && /^[\w.-]+\.ts$/u.test(basename(source)) ? [source] : null
  if (!files) return { definitions, problems: [{ file: basename(source), message: 'Choose a TypeScript workflow file or directory.' }] }

  for (const path of files) {
    try {
      // Read before importing: the hash is of the file this load is about to
      // evaluate, and a file that cannot be read has nothing to evaluate.
      const contentHash = await readWorkflowSource(path)
      const loaded = (await readWorkflowModule(path, cacheBust)).default as unknown
      const exported = Array.isArray(loaded) ? loaded : [loaded]
      const byName = new Map<string, Set<number>>()
      const validated: LoadedWorkflow[] = []
      for (const candidate of exported) {
        const definition = candidate as Partial<WorkflowDefinition> | null
        if (!definition || typeof definition.name !== 'string' || !workflowName.test(definition.name)
          || typeof definition.version !== 'number' || !Number.isSafeInteger(definition.version) || definition.version < 1
          || typeof definition.run !== 'function') throw new DefinitionProblem('A definition needs a valid name, version, and run function.')
        const seen = byName.get(definition.name) ?? new Set<number>()
        if (seen.has(definition.version) || definitions.get(definition.name)?.has(definition.version))
          throw new DefinitionProblem('A workflow name and version can only be defined once.')
        seen.add(definition.version)
        byName.set(definition.name, seen)
        const hash = createHash('sha256').update(definition.run.toString())
        if (definition.onEnd !== undefined) {
          if (typeof definition.onEnd !== 'function') throw new DefinitionProblem('Workflow cleanup needs an onEnd function.')
          hash.update('\0').update(definition.onEnd.toString())
        }
        const resumeAfterMs = definition.resumeAfterMs ?? defaultResumeAfterMs
        if (!Array.isArray(resumeAfterMs) || [...resumeAfterMs].some(delay =>
          !Number.isSafeInteger(delay) || delay < 0 || !Number.isFinite(new Date(Date.now() + delay).getTime())))
          throw new DefinitionProblem('Workflow resume delays must be nonnegative milliseconds.')
        if (definition.resumeAfterMs !== undefined) hash.update('\0resume-after:').update(JSON.stringify(resumeAfterMs))
        const revision = hash.digest('hex')
        try {
          validated.push({ ...definition as WorkflowDefinition, revision, path, file: basename(path), contentHash, resumeAfterMs: [...resumeAfterMs], schedules: readSchedules(definition.schedules),
            webhooks: readWebhooks(definition.webhooks), trackerTriggers: readTrackerTriggers(definition.trackerTriggers),
          })
        }
        catch (error) { throw new DefinitionProblem((error as Error).message) }
      }
      for (const definition of validated) {
        const versions = definitions.get(definition.name) ?? new Map<number, LoadedWorkflow>()
        versions.set(definition.version, definition)
        definitions.set(definition.name, versions)
      }
    }
    catch (error) {
      problems.push({ file: basename(path), message: error instanceof DefinitionProblem
        ? error.message : 'Could not load the workflow. Check the TypeScript export and its imports.' })
    }
  }
  return { definitions, problems }
}
