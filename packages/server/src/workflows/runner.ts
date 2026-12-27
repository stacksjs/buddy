import type { DriverKind } from '@harness/contract'
import type { WorkflowAgent, WorkflowAgentAttempt, WorkflowAgentEnding, WorkflowAgentOptions, WorkflowAgentResult, WorkflowAgentRuntime } from './agent'
import type { WorkflowDuration } from './duration'
import type { WaitOutcome, WorkflowAnswer, WorkflowJson, WorkflowQuestionOptions, WorkflowWaitOptions } from './signals'
import type { HarnessState } from '@harness/engine'
import type { LoadedWorkflow, WorkflowContext, WorkflowDefinition, WorkflowInvocationOutcome, WorkflowIssueInput, WorkflowOutcome, WorkflowRetryFailure, WorkflowRetrySchedule, WorkflowStepAttempt, WorkflowStepOptions, WorkflowStepWork } from './definitions'
import type { WorkflowSchedule } from './schedules'
import type { ScheduledTask, ScheduledTaskInput, ScheduledTaskProblem } from './scheduled-tasks'
import type { WorkflowWebhook, WorkflowWebhookRequest } from './webhooks'
import type { TrackerStatus, WorkflowTrackerItem, WorkflowTrackerTrigger } from './tracker-triggers'
import { AsyncLocalStorage } from 'node:async_hooks'
import { rename, unlink } from 'node:fs/promises'
import { hashesMatch, hashToken } from '../access'
import { createIssue, issueCreationScope } from '../issue-create'
import { trustedIssueProjects } from '../issue-repositories'
import { PullRequestReplyReceipts } from '../pull-request-reply-receipts'
import { agentWait } from './agent-store'
import { cleanupStep, loadWorkflowDefinitions, workflowName, workflowSourceHash } from './definitions'
import { sleepDuration } from './duration'
import { scheduleKey, schedulePauseKey } from './schedules'
import { matchesScheduledTaskFilter, readScheduledTaskFields, readScheduledTaskPayload, readScheduledTaskSchedule, scheduledTaskId, shouldFireScheduledTask, verifyScheduledTaskSignature } from './scheduled-tasks'
import { signalValidator } from './signal-schema'
import { questionRequest, signalAddress, validWaitTimeout, waitName } from './signals'
import { presentRun, WorkflowStore } from './store'
import { openTrackerFeed, readTrackerBatch, trackerKey, trackerRepository, workflowProject } from './tracker-triggers'
import { sleepWait, stepRetryWait } from './wait-store'
import { webhookDeliveryKey, workflowHookId, workflowHookPrefix } from './webhooks'

const leaseMs = 30_000
/** A definition is a hand-written file, so this only guards against a pathological one. */
const maxDefinitionSource = 400_000

export type DefinitionSourceResult =
  | { error: 'invalid' | 'missing' | 'unreadable' }
  | { workflow: string, file: string, revision: string, changed: boolean, truncated: boolean, baseline: string, source: string }

/** A task as the app reads it: the times as instants, like every other view here. */
export type ScheduledTaskView = Omit<ScheduledTask, 'createdAt' | 'updatedAt' | 'nextAt' | 'lastFiredAt' | 'problemAt' | 'webhookSecret'> & {
  createdAt: string
  updatedAt: string
  nextAt: string | null
  lastFiredAt: string | null
  problemAt: string | null
  webhookPath: string | null
  hasWebhookSecret: boolean
}

export type ScheduledTaskResult =
  | { error: ScheduledTaskProblem | 'missing' }
  | { task: ScheduledTaskView }

function presentScheduledTask(task: ScheduledTask, webhook: { hookId: string, token: string } | null): ScheduledTaskView {
  const iso = (at: number | null) => at === null ? null : new Date(at).toISOString()
  const { webhookSecret, ...rest } = task
  return {
    ...rest,
    createdAt: new Date(task.createdAt).toISOString(),
    updatedAt: new Date(task.updatedAt).toISOString(),
    nextAt: iso(task.nextAt),
    lastFiredAt: iso(task.lastFiredAt),
    problemAt: iso(task.problemAt),
    webhookPath: task.schedule.mode === 'webhook' && webhook ? workflowHookPrefix + webhook.hookId + '/' + webhook.token : null,
    hasWebhookSecret: Boolean(webhookSecret),
  }
}

export type DefinitionSaveResult =
  | { error: 'invalid' | 'missing' | 'stale' | 'unwritable' }
  | { workflow: string, file: string }
const scanInterval = 2_000
const concurrency = 4
const trackerInterval = 60_000
const trackerConcurrency = 4
const contentsLimit = 450_000
const suspended = Symbol('workflow wait')
const stepExecution = new AsyncLocalStorage<string>()
const message = {
  changed: 'The issue project or account changed. Restore the original connection and resume.',
  denied: 'The issue tracker refused this write for the selected account.',
  unavailable: 'The issue tracker is unavailable. Restore the connection and resume.',
  'unknown-label': 'The issue tracker does not recognize a label.',
  'unknown-assignee': 'The issue tracker does not recognize an assignee.',
  refused: 'The issue tracker refused the requested fields.',
  pending: 'The issue tracker has yet to confirm the write. Resume to check the original request.',
}

type TrackerPoll = {
  key: string
  definition: LoadedWorkflow
  trigger: WorkflowTrackerTrigger
  nextAt: number
  status: TrackerStatus
}

type RegisteredHook = { definition: LoadedWorkflow, hook: WorkflowWebhook, token: string, tokenHash: string }

class WorkflowProblem extends Error {}
class WorkflowEnd extends Error {
  constructor(readonly status: 'stopped' | 'skipped', reason: string) { super(reason) }
}

function json(value: unknown) {
  const encoded = JSON.stringify(value ?? null)
  if (typeof encoded !== 'string' || Buffer.byteLength(encoded) > contentsLimit)
    throw new WorkflowProblem('Workflow data needs to be JSON under 450 KB.')
  return encoded
}

function readStepRetry(options: WorkflowStepOptions) {
  if (!options || typeof options !== 'object' || Array.isArray(options) || Object.keys(options).some(key => key !== 'retry'))
    throw new WorkflowProblem('Step options only accept retry.')
  const retry = options.retry === undefined ? { times: 0 } : options.retry
  if (!retry || typeof retry !== 'object' || Array.isArray(retry))
    throw new WorkflowProblem('Step retries need a count and optional delays.')
  if (!Number.isSafeInteger(retry.times) || retry.times < 0
    || Object.keys(retry).some(key => key !== 'times' && key !== 'delayMs' && key !== 'schedule'))
    throw new WorkflowProblem('Step retries need a nonnegative count and a delay or schedule.')
  if (retry.schedule !== undefined) {
    if (typeof retry.schedule !== 'function' || retry.delayMs !== undefined)
      throw new WorkflowProblem('Choose a synchronous retry schedule or fixed delays.')
    return { times: retry.times, schedule: retry.schedule }
  }
  const delay = retry.delayMs ?? 0
  const delays = typeof delay === 'number' ? [delay] : delay
  const now = Date.now()
  if (retry.delayMs === null || !Array.isArray(delays) || !delays.length || [...delays].some(value =>
    !Number.isSafeInteger(value) || sleepDuration(value, now) === null))
    throw new WorkflowProblem('Step retries need valid millisecond delays.')
  const savedDelays: number[] = [...delays]
  const schedule: WorkflowRetrySchedule = ({ attempt }) => ({ after: savedDelays[Math.min(attempt - 1, savedDelays.length - 1)]! })
  return { times: retry.times, schedule }
}

function scheduleStepRetry(name: string, schedule: WorkflowRetrySchedule, failure: WorkflowRetryFailure, previous: string | null) {
  let decision: ReturnType<WorkflowRetrySchedule>
  try { decision = schedule(failure) }
  catch { throw new WorkflowProblem('The retry schedule for ' + name + ' threw an error.') }
  if (decision === null) return null
  if (decision instanceof Promise) void decision.catch(() => {})
  const duration = decision && typeof decision === 'object' && Object.hasOwn(decision, 'after')
    ? sleepDuration(decision.after, failure.failedAt) : null
  if (duration === null || Object.keys(decision).some(key => key !== 'after' && key !== 'state'))
    throw new WorkflowProblem('The retry schedule for ' + name + ' needs a duration in after, or null to stop.')
  try {
    return { at: failure.failedAt + duration, state: decision.state === undefined ? previous : json(decision.state) }
  }
  catch { throw new WorkflowProblem('The retry schedule state for ' + name + ' needs to be JSON under 450 KB.') }
}

const genericStepFailure = 'A workflow step failed. Review the definition and resume.'

function stepFailureReason(error: unknown) {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return message.replace(/\p{Cc}/gu, ' ').trim().slice(0, 2000) || genericStepFailure
}

export class WorkflowRunner {
  private readonly owner = crypto.randomUUID()
  private readonly active = new Map<string, { controller: AbortController, cleanup: WorkflowOutcome | null }>()
  private readonly waitChecks = new Map<string, () => void>()
  private readonly store: WorkflowStore
  private recoveryVersions = '[]'
  private readonly receipts: PullRequestReplyReceipts
  private trackers: TrackerPoll[] = []
  private readonly trackerAbort = new AbortController()
  private activeTrackerPolls = 0
  private readonly webhooks = new Map<string, RegisteredHook>()
  private schedules: { key: string, pauseKey: string, definition: LoadedWorkflow, schedule: WorkflowSchedule }[] = []
  private readonly zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  private readonly timer: ReturnType<typeof setInterval>
  private deadlineTimer?: ReturnType<typeof setTimeout>
  private nextDeadline?: number
  private stopped = false
  private sweepingAgents = false
  private firingTasks = false

  private constructor(
    private readonly location: string,
    databasePath: string,
    private readonly state: () => HarnessState,
    private loaded: Awaited<ReturnType<typeof loadWorkflowDefinitions>>,
    private readonly agents?: WorkflowAgentRuntime,
  ) {
    this.store = new WorkflowStore(databasePath)
    this.applyLoaded(loaded)
    this.receipts = new PullRequestReplyReceipts(databasePath)
    this.timer = setInterval(() => this.wake(), scanInterval)
    this.timer.unref()
  }

  private applyLoaded(loaded: Awaited<ReturnType<typeof loadWorkflowDefinitions>>) {
    this.loaded = loaded
    this.recoveryVersions = JSON.stringify([...loaded.definitions.values()].flatMap(versions =>
      [...versions.values()].map(definition => [definition.name, definition.version, definition.revision])))
    const current = [...loaded.definitions.values()].map(versions => this.latest(versions))
    // A schedule the host paused stays in this list. Whether it fires is asked
    // at scan time, so turning one off or on takes effect without a restart.
    this.schedules = current.flatMap(definition => definition.schedules.filter(schedule => schedule.enabled !== false)
      .map(schedule => ({ key: scheduleKey(definition.name, schedule, this.zone),
        pauseKey: schedulePauseKey(definition.name, schedule), definition, schedule })))
    // A read error can hide an existing definition. Keep its cursor until a file loads or is removed.
    const loadedNames = loaded.problems.length ? [...loaded.definitions.keys()] : undefined
    this.store.keepSchedules(this.schedules.map(item => item.key), loadedNames)
    this.store.keepSchedulePauses(this.schedules.map(item => item.pauseKey), loadedNames)
    this.trackers = current.flatMap(definition => definition.trackerTriggers.map(trigger => ({
      key: trackerKey(definition.name, trigger), definition, trigger, nextAt: 0, status: 'waiting' as const,
    })))
    this.store.registerTrackers(this.trackers.map(({ key, definition }) => ({ key, name: definition.name })), loadedNames, Date.now())
    this.webhooks.clear()
    for (const definition of current) {
      for (const hook of definition.webhooks) {
        const id = workflowHookId(definition.name, hook)
        const token = this.store.webhookToken(id)
        this.webhooks.set(id, { definition, hook, token, tokenHash: hashToken(token) })
      }
    }
  }

  static async open(location: string, databasePath: string, state: () => HarnessState, agents?: WorkflowAgentRuntime) {
    return new WorkflowRunner(location, databasePath, state, await loadWorkflowDefinitions(location), agents)
  }

  /** Reload workflow definitions from disk without restarting the host process. */
  async reloadDefinitions() {
    const next = await loadWorkflowDefinitions(this.location, crypto.randomUUID())
    this.applyLoaded(next)
    queueMicrotask(() => this.wake())
    return {
      workflows: [...next.definitions.keys()].sort(),
      problems: next.problems,
    }
  }

  private latest(versions: Map<number, LoadedWorkflow>) {
    return [...versions.values()].reduce((latest, definition) => definition.version > latest.version ? definition : latest)
  }

  private registered(row: Parameters<typeof presentRun>[0]) {
    const definition = this.loaded.definitions.get(row.name)?.get(row.version)
    return definition?.revision === row.revision ? definition : undefined
  }

  private runView(row: Parameters<typeof presentRun>[0]) {
    const run = presentRun(row)
    const unavailable = (run.status === 'paused' || (run.status === 'cancelled' && run.cleanup?.status === 'failed'))
      && !this.registered(row)
    return unavailable ? { ...run, resumesAt: null, definitionUnavailable: true } : { ...run, definitionUnavailable: false }
  }

  list(profile: number, includeSkipped = false) {
    const paused = this.store.pausedSchedules()
    return {
      workflows: [...this.loaded.definitions.values()].map(versions => {
        const current = this.latest(versions)
        const triggers = current.schedules.filter(schedule => schedule.profile === profile).map(schedule => {
          const { id, everyMs, timeOfDay, weekdays } = schedule
          // A schedule its own definition disabled cannot be turned on from
          // here: that is the file's decision and the file is where it changes.
          const inCode = schedule.enabled !== false
          const held = paused.has(schedulePauseKey(current.name, schedule))
          const enabled = inCode && !held
          const due = enabled ? this.store.scheduleDue(scheduleKey(current.name, schedule, this.zone)) : undefined
          return {
            id, enabled, paused: held, pausable: inCode, everyMs, timeOfDay, weekdays, timeZone: timeOfDay ? this.zone : undefined,
            nextAt: due === undefined ? null : new Date(due).toISOString(),
          }
        })
        const trackerTriggers = this.trackers
          .filter(item => item.definition === current && item.trigger.profile === profile)
          .map(({ trigger, status }) => ({ id: trigger.id, kind: trigger.kind, status }))
        return { name: current.name, version: current.version, file: current.file, revision: current.revision, triggers, trackerTriggers }
      }),
      runs: this.store.list(profile, includeSkipped).map(row => this.runView(row)),
      problems: this.loaded.problems,
    }
  }

  listWebhooks(profile: number) {
    return [...this.webhooks].flatMap(([id, { definition, hook, token }]) => hook.profile === profile
      ? [{ workflow: definition.name, name: hook.name, path: workflowHookPrefix + id + '/' + token }]
      : [])
  }

  webhookDelivery(id: string, token: string) {
    if (this.stopped) return null
    if (id.startsWith('st-')) {
      const found = this.store.tasks.findWebhook(id)
      if (!found || !hashesMatch(hashToken(found.token), hashToken(token))
        || !this.state().profiles.has(found.task.profile)) return null
      return async (request: WorkflowWebhookRequest) => {
        if (this.stopped) return { error: 'hook_not_found' as const }
        const current = this.store.tasks.readById(found.task.id)
        if (!current || !current.enabled || current.schedule.mode !== 'webhook'
          || !this.state().profiles.has(current.profile)) return { error: 'hook_not_found' as const }
        if (current.webhookSecret && !verifyScheduledTaskSignature(current.webhookSecret, request.body, request.headers))
          return { error: 'invalid_signature' as const }
        if (!matchesScheduledTaskFilter(current.deliveryFilter, request.headers, readScheduledTaskPayload(request.headers, request.body)))
          return { taskId: current.id, filtered: true as const, sessionId: null, replayed: false }
        const deliveryHeaders = ['x-github-delivery', 'x-gitea-delivery', 'x-gitlab-event-uuid', 'linear-delivery', 'webhook-id', 'idempotency-key']
        const coalesceHeader = current.coalesceKey?.toLowerCase()
        const coalesceValue = coalesceHeader ? request.headers[coalesceHeader] : undefined
        const sentHeader = deliveryHeaders.find(name => request.headers[name])
        const deliveryKey = coalesceValue
          ? hashToken('coalesce:' + coalesceHeader + ':' + coalesceValue)
          : sentHeader
            ? hashToken('sender:' + sentHeader + ':' + request.headers[sentHeader])
            : hashToken('request:' + crypto.randomUUID())
        const agents = this.agents
        if (!agents) return { error: 'launch_failed' as const }
        const claimed = this.store.tasks.claimWebhookDelivery(current.id, deliveryKey, Date.now())
        if (!claimed.accepted)
          return { taskId: current.id, filtered: false as const, sessionId: claimed.sessionId, replayed: true }
        const payloadNote = request.body.trim() ? `\n\nWebhook payload (${request.method}):\n${request.body.slice(0, 16_000)}` : ''
        const brief = current.prompt + payloadNote
        try {
          const launched = await agents.prepare({
            key: 'scheduled-task-hook/' + current.id + '/' + deliveryKey,
            profile: current.profile,
            project: current.project ?? undefined,
            title: current.title,
            options: this.scheduledTaskAgentOptions(current, brief),
            brief,
            ensureAlive: () => {},
          })
          this.store.tasks.recordWebhookSession(current.id, deliveryKey, launched.sessionId)
          launched.launch()
          return { taskId: current.id, filtered: false as const, sessionId: launched.sessionId, replayed: false }
        }
        catch (error) {
          this.store.tasks.releaseWebhookDelivery(current.id, deliveryKey)
          this.recordTaskProblem(current, error)
          return { error: 'launch_failed' as const }
        }
      }
    }
    const registered = this.webhooks.get(id)
    if (!registered || !hashesMatch(registered.tokenHash, hashToken(token))
      || !this.state().profiles.has(registered.hook.profile)) return null
    const { definition, hook } = registered
    return (request: WorkflowWebhookRequest) => {
      if (this.stopped || !this.state().profiles.has(hook.profile)) return { error: 'hook_not_found' as const }
      const payload = JSON.stringify(request)
      let key: string
      try { key = webhookDeliveryKey(hook, request) }
      catch { return { error: 'invalid_request' as const } }
      const result = this.store.startWebhook(hook.profile, definition, { id, name: hook.name }, key, payload, Date.now())
      if ('runId' in result) queueMicrotask(() => this.wake())
      return result
    }
  }

  show(profile: number, id: string) {
    const row = this.store.run(profile, id)
    if (!row) return null
    const questions = this.store.waits.questions(profile, Date.now(), id)
    return { run: this.runView(row), steps: this.store.steps(id), references: this.store.references(id), questions }
  }

  agentOrigin(profile: number, sessionId: number) {
    return this.store.agents.origin(profile, sessionId)
  }

  agentThread(profile: number, runId: string, sessionId: number) {
    return this.store.agents.thread(profile, runId, sessionId)
  }

  questions(profile: number) {
    return this.store.waits.questions(profile, Date.now())
  }

  signal(profile: number, input: Record<string, unknown>, openQuestionOnly = false) {
    const invalid = { error: 'invalid' as const }
    const address = signalAddress(input)
    const key = input.key === undefined ? crypto.randomUUID() : input.key
    if (!address || (openQuestionOnly && !('runId' in address)) || !Object.hasOwn(input, 'value')
      || typeof key !== 'string' || !key.trim() || key.length > 200 || /\p{Cc}/u.test(key)) return invalid
    if ('workflow' in address && !this.loaded.definitions.has(address.workflow)) return { error: 'missing' as const }
    let serialized: string
    try { serialized = json(input.value) }
    catch { return invalid }
    const result = this.store.waits.signal(profile, address, key, serialized, Date.now(), openQuestionOnly)
    if (!('error' in result)) queueMicrotask(() => this.wake())
    return result
  }

  start(profile: number, value: unknown) {
    const input = value as { workflow?: unknown, key?: unknown, payload?: unknown } | null
    if (typeof input?.workflow !== 'string' || !workflowName.test(input.workflow) || typeof input.key !== 'string'
      || !input.key.trim() || input.key.length > 200 || /\p{Cc}/u.test(input.key)) return { error: 'invalid' as const }
    const existing = this.store.findStart(profile, input.workflow, input.key)
    if (existing) return { run: this.runView(this.store.run(profile, existing.id) ?? existing), replayed: true }
    const versions = this.loaded.definitions.get(input.workflow)
    if (!versions) return { error: 'missing' as const }
    let payload: string
    try { payload = json(input.payload) }
    catch { return { error: 'invalid' as const } }
    const definition = this.latest(versions)
    const started = this.store.start(profile, definition, input.key, payload, Date.now())
    queueMicrotask(() => this.wake())
    return { run: this.runView(started.row), replayed: started.replayed }
  }

  /**
   * The source the host loaded for a workflow, read from disk at the moment it
   * is asked for. The revision is the one in force, so a file edited since the
   * host started reads back as changed on disk: Bun caches a module by its
   * filename, so the host runs the source it started with until it restarts.
   */
  async definitionSource(workflow: unknown): Promise<DefinitionSourceResult> {
    if (typeof workflow !== 'string' || !workflowName.test(workflow)) return { error: 'invalid' as const }
    const versions = this.loaded.definitions.get(workflow)
    if (!versions) return { error: 'missing' as const }
    const current = this.latest(versions)
    const source = await Bun.file(current.path).text().catch(() => null)
    if (source === null) return { error: 'unreadable' as const }
    // Bun resolves a module by its path and keeps it, and offers no way to drop
    // one, so the host runs the source it started with however the file changes.
    // Comparing the file against the load is how the app can say a restart is owed.
    const changed = workflowSourceHash(source) !== current.contentHash
    // The baseline is the whole file, not the slice shown, so a save is checked
    // against what is really there even when the view had to cut it short.
    return { workflow, file: current.file, revision: current.revision, changed,
      truncated: source.length > maxDefinitionSource, baseline: workflowSourceHash(source),
      source: source.slice(0, maxDefinitionSource) }
  }

  /**
   * Write a definition back to the file the host loaded it from. The path is the
   * host's own: a request names a workflow, which is resolved against what is
   * loaded, so it can never reach a file this host does not already run.
   *
   * The baseline is the file as the editor was handed it. A file that has moved
   * on since is refused rather than overwritten, so an edit made outside the app
   * is not quietly lost to one made inside it.
   */
  async saveDefinitionSource(workflow: unknown, source: unknown, baseline: unknown): Promise<DefinitionSaveResult> {
    if (typeof workflow !== 'string' || !workflowName.test(workflow) || typeof source !== 'string'
      || source.length > maxDefinitionSource || typeof baseline !== 'string') return { error: 'invalid' as const }
    const versions = this.loaded.definitions.get(workflow)
    if (!versions) return { error: 'missing' as const }
    const current = this.latest(versions)
    const onDisk = await Bun.file(current.path).text().catch(() => null)
    // A file that has gone is also not the file the editor was shown, so it is
    // refused the same way rather than written back into existence.
    if (onDisk === null || workflowSourceHash(onDisk) !== baseline) return { error: 'stale' as const }
    // Written beside the file and renamed over it, so a write that fails part way
    // leaves no half-saved definition for the next host start to load. The
    // temporary name does not end in .ts, which is all a load looks at.
    const scratch = current.path + '.harness-save'
    try {
      await Bun.write(scratch, source)
      await rename(scratch, current.path)
    }
    catch {
      await unlink(scratch).catch(() => {})
      return { error: 'unwritable' as const }
    }
    return { workflow, file: current.file }
  }

  /**
   * Turns a schedule off or on without editing the workflow file. The
   * definition stays the source of truth for what the schedule is and when it
   * runs; this says only whether the host should be running it now.
   */
  setSchedulePaused(profile: number, workflow: unknown, schedule: unknown, paused: unknown) {
    if (typeof workflow !== 'string' || typeof schedule !== 'string' || typeof paused !== 'boolean')
      return { error: 'invalid' as const }
    const found = this.schedules.find(item => item.definition.name === workflow
      && item.schedule.id === schedule && item.schedule.profile === profile)
    if (!found) return { error: 'missing' as const }
    this.store.setSchedulePaused(found.pauseKey, found.key, found.definition.name, paused)
    if (!paused) queueMicrotask(() => this.wake())
    return { workflow, schedule, paused }
  }

  private scheduledTaskAgentOptions(task: ScheduledTask, brief: string): WorkflowAgentOptions {
    if (task.threadId !== null)
      return { brief, thread: { sessionId: task.threadId } }
    return {
      brief,
      ...(task.project === null ? {} : { project: task.project }),
      ...(task.driver === null ? {} : { driver: task.driver as DriverKind }),
      ...(task.model === null ? {} : { model: task.model }),
      ...(task.worktree === 'new' ? { isolate: true } : task.worktree === 'none' ? { isolate: false } : {}),
    }
  }

  private presentTask(task: ScheduledTask): ScheduledTaskView {
    const hook = task.schedule.mode === 'webhook' ? this.store.tasks.webhookFor(task.id) : null
    return presentScheduledTask(task, hook)
  }

  /**
   * Every task saved in this profile, newest firing state included. The host's
   * zone comes with them, because a fixed time is stored without one: the clock
   * it is read against is the host's, and only the host can say which that is.
   */
  listScheduledTasks(profile: number) {
    return { tasks: this.store.tasks.list(profile).map(task => this.presentTask(task)), timeZone: this.zone }
  }

  /**
   * Save a prompt against a schedule, new or edited. Unlike a workflow, nothing
   * about this lives in a file, so the save is the whole definition of the task.
   */
  saveScheduledTask(profile: number, input: ScheduledTaskInput): ScheduledTaskResult {
    const fields = readScheduledTaskFields(input)
    if ('error' in fields) return fields
    const schedule = readScheduledTaskSchedule(input)
    if ('error' in schedule) return schedule
    const saved = this.store.tasks.save(profile, { ...fields, schedule }, Date.now())
    if (!saved) return { error: 'missing' as const }
    queueMicrotask(() => this.wake())
    return { task: this.presentTask(saved) }
  }

  setScheduledTaskEnabled(profile: number, id: unknown, enabled: unknown): ScheduledTaskResult {
    if (typeof id !== 'string' || !scheduledTaskId.test(id) || typeof enabled !== 'boolean') return { error: 'id' as const }
    const task = this.store.tasks.setEnabled(profile, id, enabled, Date.now())
    if (!task) return { error: 'missing' as const }
    if (enabled) queueMicrotask(() => this.wake())
    return { task: this.presentTask(task) }
  }

  removeScheduledTask(profile: number, id: unknown) {
    if (typeof id !== 'string' || !scheduledTaskId.test(id)) return { error: 'id' as const }
    return this.store.tasks.remove(profile, id) ? { id } : { error: 'missing' as const }
  }

  resume(profile: number, id: string) {
    const row = this.store.run(profile, id)
    if (!row) return { error: 'missing' as const }
    if (!this.registered(row)) return { error: 'conflict' as const }
    const resumed = this.store.resume(profile, id, Date.now())
    if (!resumed) return { error: 'conflict' as const }
    queueMicrotask(() => this.wake())
    return { run: this.runView(resumed) }
  }

  cancel(profile: number, id: string, reason = 'Cancelled by the host user.') {
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 2000) return { error: 'invalid' as const }
    const { row, cancelled } = this.store.cancel(profile, id, Date.now(), reason.trim())
    if (!row) return { error: 'missing' as const }
    if (row.status !== 'cancelled') return { error: 'conflict' as const }
    for (const run of cancelled) this.active.get(run)?.controller.abort()
    queueMicrotask(() => this.wake())
    return { run: this.runView(row) }
  }

  wake() {
    if (this.stopped) return
    try {
      const now = Date.now()
      this.store.waits.sweep(now)
      void this.sweepAgentTurns(now)
      this.armDeadline(now)
      for (const [id, task] of this.active) {
        const status = this.store.renew(id, this.owner, now, now + leaseMs)
        if (!status || (status === 'cancelled' && task.cleanup !== 'cancelled')) task.controller.abort()
      }
      for (const check of this.waitChecks.values()) check()
      if (this.schedules.length) {
        const { profiles } = this.state()
        const paused = this.store.pausedSchedules()
        for (const { key, pauseKey, definition, schedule } of this.schedules) {
          if (profiles.has(schedule.profile) && !paused.has(pauseKey)) this.store.scanSchedule(key, definition, schedule, now)
        }
      }
      this.scanTrackers(now)
      void this.fireScheduledTasks(now)
      const remaining = concurrency - this.active.size
      if (remaining < 1) return
      this.store.resumeDue(now, this.recoveryVersions, remaining)
      for (const row of this.store.eligible(now, remaining)) {
        const cleanup = row.cleanup_outcome
        if (this.active.has(row.id) || !this.store.claim(row.id, this.owner, now, now + leaseMs, cleanup)) continue
        const controller = new AbortController()
        this.active.set(row.id, { controller, cleanup })
        const definition = this.registered(row)
        const tracked = row.start_key.startsWith('\ntracker:')
        const project = row.project_id ?? undefined
        const task = cleanup
          ? this.executeCleanup(row.id, row.profile, row.payload, definition, controller.signal, cleanup, tracked, project)
          : this.execute(row.id, row.profile, row.payload, definition, controller, tracked, project)
        let releaseLease = true
        void task.catch(() => {
          releaseLease = false
          console.warn('[workflows] Could not update a run. Its lease will expire.')
        }).finally(() => {
          controller.abort()
          try { if (releaseLease) this.store.releaseRun(row.id, this.owner) }
          catch { console.warn('[workflows] Could not release the lease. It will expire.') }
          this.active.delete(row.id)
          if (this.stopped) {
            if (!this.active.size) this.store.close()
          }
          else queueMicrotask(() => this.wake())
        })
      }
    }
    catch { console.warn('[workflows] Could not scan for runnable workflows. Retrying.') }
  }

  /**
   * Start a thread for every task whose time has come.
   *
   * The thread is the whole point of a scheduled task, so a firing is claimed
   * before it is started: the claim moves the row to its next time, and only the
   * host that moved it starts the prompt. A thread that then fails to start
   * costs that one firing rather than a scan that keeps trying it.
   */
  private async fireScheduledTasks(now: number) {
    const agents = this.agents
    if (this.firingTasks || !agents) return
    const due = this.store.tasks.due(now)
    if (!due.length) return
    this.firingTasks = true
    try {
      const { profiles } = this.state()
      for (const task of due) {
        if (this.stopped) return
        // A task whose profile has gone is left where it is: the profile may come
        // back, and advancing it would spend firings nobody can see.
        if (!profiles.has(task.profile)) continue
        if (!shouldFireScheduledTask(task.schedule, task.nextAt!, now)) {
          this.store.tasks.skip(task, now)
          continue
        }
        // A run that outlasts its interval would otherwise pile up threads, all
        // changing the same project.
        const previous = [task.lastSessionId, task.threadId].some(id => id !== null && this.state().sessions.get(id)?.state === 'running')
        if (previous) {
          if (this.store.tasks.skip(task, now))
            this.store.tasks.recordProblem(task.id, 'Skipped because the previous run was still working.', now)
          continue
        }
        if (!this.store.tasks.claim(task, now)) continue
        try {
          const launched = await agents.prepare({
            key: 'scheduled-task/' + task.id + '/' + task.nextAt,
            profile: task.profile,
            project: task.project ?? undefined,
            title: task.title,
            options: this.scheduledTaskAgentOptions(task, task.prompt),
            brief: task.prompt,
            ensureAlive: () => {},
          })
          this.store.tasks.recordThread(task.id, launched.sessionId)
          launched.launch()
        }
        catch (error) { this.recordTaskProblem(task, error) }
      }
    }
    catch { console.warn('[workflows] Could not check the scheduled tasks. Retrying.') }
    finally {
      this.firingTasks = false
    }
  }

  private recordTaskProblem(task: ScheduledTask, error: unknown) {
    console.warn(`[workflows] Could not start the scheduled task ${task.id}:`, error)
    const reason = error instanceof Error && error.message ? error.message : 'The agent could not start.'
    this.store.tasks.recordProblem(task.id, 'Could not start: ' + reason, Date.now())
  }

  private async sweepAgentTurns(now: number) {
    if (this.sweepingAgents || !this.agents) return
    this.sweepingAgents = true
    let changed = false
    try {
      for (const agent of this.store.agents.pending()) {
        if (this.stopped) return
        const sessionId = agent.session_id!
        const turnId = agent.turn_id!
        const cancelled = agent.ended !== null
        const expired = agent.deadline !== null && agent.deadline <= now
        let result = await this.agents.ending(sessionId, turnId)
        const state = this.state()
        const workspace = state.workspaces.get(state.sessions.get(sessionId)?.workspaceId ?? 0)
        const outOfScope = workspace?.profileId !== agent.profile || !workspace.trusted
        if (!result && (cancelled || expired || outOfScope)) {
          await this.agents.interrupt(sessionId, turnId, agent.run_id + '/' + agentWait(agent))
          result = cancelled ? { ending: 'interrupted', reason: 'The workflow ended.' }
            : expired ? { ending: 'timeout', reason: 'The agent ran out of time.' }
              : { ending: 'interrupted', reason: 'The agent lost access to its trusted project.' }
        }
        if (this.stopped || !result) continue
        if (result.ending === 'completed' && Buffer.byteLength(JSON.stringify(result)) > contentsLimit - 1024)
          result = { ending: 'failed', reason: 'The agent result exceeds the workflow size limit.' }
        changed = this.store.agents.resolve(agent, result, Date.now()) || changed
      }
    }
    catch { console.warn('[workflows] Could not check an agent turn. Retrying.') }
    finally {
      this.sweepingAgents = false
      if (changed && !this.stopped) queueMicrotask(() => this.wake())
    }
  }

  private armDeadline(now: number) {
    const next = this.store.waits.nextDeadline()
    const deadline = next !== undefined && next - now < scanInterval ? next : undefined
    if (deadline === this.nextDeadline) return
    clearTimeout(this.deadlineTimer)
    this.nextDeadline = deadline
    if (deadline === undefined) return
    this.deadlineTimer = setTimeout(() => {
      this.nextDeadline = undefined
      if (Date.now() >= deadline) this.wake()
    }, Math.max(0, deadline - now))
    this.deadlineTimer.unref()
  }

  private scanTrackers(now: number) {
    const slots = trackerConcurrency - this.activeTrackerPolls
    if (slots <= 0 || !this.trackers.length) return
    const ready = this.trackers.filter(item => item.status !== 'polling' && item.nextAt <= now
      && this.state().profiles.has(item.trigger.profile)).sort((a, b) => a.nextAt - b.nextAt)
    for (const item of ready.slice(0, slots)) {
      item.nextAt = now + trackerInterval
      item.status = 'polling'
      this.activeTrackerPolls++
      void this.pollTracker(item).then((status) => {
        item.status = status
      }, () => {
        item.status = 'unavailable'
      }).finally(() => {
        this.activeTrackerPolls--
        if (!this.stopped) queueMicrotask(() => this.wake())
      })
    }
  }

  private async pollTracker(item: TrackerPoll): Promise<TrackerStatus> {
    const signal = AbortSignal.any([this.trackerAbort.signal, AbortSignal.timeout(45_000)])
    const { key, definition, trigger } = item
    const repository = await trackerRepository(this.state(), trigger, signal)
    if (!repository) return 'unavailable'
    const feed = await openTrackerFeed(repository, trigger, signal)
    signal.throwIfAborted()
    const cursor = this.store.bindTracker(key, feed.scope)
    if (!cursor || cursor.scope !== feed.scope) return 'account-changed'
    const batch = await readTrackerBatch(feed, repository, trigger, cursor.floor)
    if (await feed.verify() !== feed.scope) return 'account-changed'
    signal.throwIfAborted()
    const current = workflowProject(this.state(), trigger.profile, trigger.project)
    if (!current || current.id !== repository.workspace.id || current.path !== repository.workspace.path) return 'unavailable'
    this.store.acceptTrackerBatch(key, feed.scope, definition, trigger, batch, Date.now())
    return batch.complete ? 'ready' : 'backlog'
  }

  private async execute(id: string, profile: number, payload: string, definition: LoadedWorkflow | undefined,
    controller: AbortController, triggeredByTracker: boolean, projectId?: number,
  ) {
    const { signal } = controller
    const alive = () => {
      signal.throwIfAborted()
      this.requireScope(profile, projectId)
      if (!this.store.owns(id, this.owner, Date.now())) throw new WorkflowProblem('This run lost its lease.')
    }
    const used = new Set<string>(definition?.onEnd ? [cleanupStep] : [])
    const pending = new Set<Promise<unknown>>()
    const wakes = new Map<string, PromiseWithResolvers<WorkflowJson | undefined>>()
    const barrier = Promise.withResolvers<typeof suspended>()
    let activeSteps = 0
    let parking: ReturnType<typeof setTimeout> | undefined
    const observe = <T>(operation: Promise<T>) => {
      pending.add(operation)
      void operation.catch(error => barrier.reject(error))
      return operation
    }
    const valueOf = (outcome: WaitOutcome) => outcome.expired ? undefined : outcome.value
    const check = (readyToPark = false) => {
      if (signal.aborted || !wakes.size) return
      try {
        let delivered = false
        for (const [name, outcome] of wakes) {
          const result = this.store.waits.outcome(id, name)
          if (!result) continue
          wakes.delete(name)
          outcome.resolve(valueOf(result))
          delivered = true
        }
        if (delivered) {
          queueMicrotask(check)
          return
        }
        if (activeSteps > 0 || !wakes.size) return
        // Recheck on the next turn so sibling promise failures can pause the run before it parks.
        if (!readyToPark) {
          parking ??= setTimeout(() => {
            parking = undefined
            check(true)
          }, 0)
          return
        }
        const status = this.store.waits.park(id, this.owner, [...wakes.keys()], Date.now())
        if (status === 'parked') barrier.resolve(suspended)
        else if (status === 'ready') queueMicrotask(check)
        else controller.abort()
      }
      catch (error) { barrier.reject(error) }
    }
    signal.addEventListener('abort', () => {
      if (parking !== undefined) clearTimeout(parking)
      for (const outcome of wakes.values()) outcome.reject(signal.reason)
      wakes.clear()
    }, { once: true })
    this.waitChecks.set(id, check)
    const awaitOutcome = (name: string, saved: WaitOutcome | null) => {
      if (saved) return Promise.resolve(valueOf(saved))
      const outcome = Promise.withResolvers<WorkflowJson | undefined>()
      wakes.set(name, outcome)
      queueMicrotask(check)
      return outcome.promise
    }
    const wait = async (name: string, options: WorkflowWaitOptions & { request?: string }) => {
      alive()
      if (stepExecution.getStore() === id) throw new WorkflowProblem('Call ask or wait from the workflow body, outside code steps.')
      if (!waitName(name) || used.has(name) || !validWaitTimeout(options.timeoutMs)
        || (options.channel !== undefined && !waitName(options.channel)))
        throw new WorkflowProblem('Each wait needs a unique name, a valid channel, and a positive timeout if supplied.')
      used.add(name)
      const schema = options.returns === undefined ? undefined : json(options.returns)
      const opened = this.store.waits.open(profile, definition!.name, id, this.owner, name, { ...options, schema }, Date.now())
      if (!opened) throw new WorkflowProblem('This run lost its lease.')
      if ('error' in opened) throw new WorkflowProblem('The wait needs a valid, synchronous JSON Schema (Draft 2020-12).')
      return awaitOutcome(name, opened.outcome)
    }
    const sleep = async (name: string, duration: WorkflowDuration) => {
      alive()
      if (stepExecution.getStore() === id) throw new WorkflowProblem('Call sleep from the workflow body, outside code steps.')
      if (!waitName(name) || used.has(name)) throw new WorkflowProblem('Each sleep needs a unique name in this run.')
      const now = Date.now()
      const delay = sleepDuration(duration, now)
      if (delay === null) throw new WorkflowProblem('Supply a finite, nonnegative sleep duration, such as 5000 or "5 seconds".')
      used.add(name)
      const key = sleepWait(name)
      const opened = this.store.waits.openSleep(id, this.owner, key, now, delay)
      if (!opened) throw new WorkflowProblem('This run lost its lease.')
      if (!opened.outcome) this.armDeadline(now)
      await awaitOutcome(key, opened.outcome)
    }
    const invoke = async (name: string, child: WorkflowDefinition, input: unknown, options?: { key?: string }) => {
      alive()
      if (stepExecution.getStore() === id) throw new WorkflowProblem('Call invoke from the workflow body, outside code steps.')
      if (!waitName(name) || used.has(name)) throw new WorkflowProblem('Each workflow invocation needs a unique name in this run.')
      if (!child || typeof child !== 'object' || typeof child.name !== 'string'
        || !workflowName.test(child.name) || !Number.isSafeInteger(child.version) || child.version < 1
        || typeof child.run !== 'function')
        throw new WorkflowProblem('Invoke takes a workflow definition with its version, not its name.')
      const key = options?.key ?? name
      if (!waitName(key)) throw new WorkflowProblem('Choose a valid key for the workflow invocation.')
      used.add(name)
      const registered = this.loaded.definitions.get(child.name)?.get(child.version)
      const started = this.store.startChild({ id, profile, owner: this.owner, projectId }, name, registered, key, json(input), Date.now())
      if (started === 'lost') throw new WorkflowProblem('This run lost its lease.')
      if (started === 'unavailable') throw new WorkflowProblem('The child workflow version is unavailable. Restore its definition and resume.')
      if (started === 'conflict') throw new WorkflowProblem('An invocation already used this key for the same workflow.')
      const outcome = awaitOutcome(name, this.store.waits.outcome(id, name))
      queueMicrotask(() => this.wake())
      return await outcome as WorkflowInvocationOutcome
    }
    const end = (status: 'stopped' | 'skipped', reason: string): never => {
      alive()
      if (typeof reason !== 'string' || !reason.trim() || reason.length > 2000)
        throw new WorkflowProblem('Supply a reason of up to 2,000 characters for the workflow outcome.')
      throw new WorkflowEnd(status, reason.trim())
    }
    const ask = async (name: string, options: WorkflowQuestionOptions) => {
      const question = questionRequest(options)
      if (!question) throw new WorkflowProblem('Each question needs a title and unique choices.')
      const request = json(question)
      if (Buffer.byteLength(request) > 32_000) throw new WorkflowProblem('Question data needs to be under 32 KB.')
      return await wait(name, { request, timeoutMs: options.timeoutMs }) as WorkflowAnswer | undefined
    }
    const awaitRetry = async (name: string) => {
      activeSteps--
      try {
        this.armDeadline(Date.now())
        await awaitOutcome(stepRetryWait(name), null)
      }
      finally { activeSteps++ }
    }
    const startStep = <T>(name: string, options: WorkflowStepOptions | WorkflowStepWork<T>, work: WorkflowStepWork<T> | undefined, settle: boolean) => {
      activeSteps++
      const operation = stepExecution.run(id, () => this.step(id, profile, name, options, work, settle, alive, signal, used, awaitRetry)).finally(() => {
        activeSteps--
        queueMicrotask(check)
      })
      return observe(operation)
    }
    const steps: WorkflowContext['step'] = Object.assign(
      <T>(name: string, options: WorkflowStepOptions | WorkflowStepWork<T>, work?: WorkflowStepWork<T>) =>
        startStep(name, options, work, false) as Promise<T>,
      { try: <T>(name: string, options: WorkflowStepOptions | WorkflowStepWork<T>, work?: WorkflowStepWork<T>) =>
        startStep(name, options, work, true) as Promise<WorkflowStepAttempt<T>> },
    )
    const startAgent = (name: string, options: WorkflowAgentOptions, settle: boolean) => observe(this.runAgent({
      id, profile, name, options, settle, workflow: definition?.name ?? 'Workflow', project: projectId,
      ensureAlive: alive, used,
      prepare: async (prepare) => {
        activeSteps++
        try { return await prepare() }
        finally {
          activeSteps--
          queueMicrotask(check)
        }
      },
      wait: (key) => awaitOutcome(key, this.store.waits.outcome(id, key)),
    }))
    const agent: WorkflowAgent = Object.assign(
      (name: string, options: WorkflowAgentOptions) => startAgent(name, options, false) as Promise<WorkflowAgentResult>,
      { try: (name: string, options: WorkflowAgentOptions) => startAgent(name, options, true) as Promise<WorkflowAgentAttempt> },
    )
    const context: WorkflowContext = {
      signal,
      agent,
      title: (title) => {
        alive()
        if (typeof title !== 'string' || !title.trim() || title.length > 256 || /\p{Cc}/u.test(title))
          throw new WorkflowProblem('Workflow titles need one line and at most 256 characters.')
        this.store.title(id, this.owner, Date.now(), title.trim())
      },
      ask: <const Choices extends readonly string[]>(name: string, options: WorkflowQuestionOptions & { choices: Choices }) =>
        observe(ask(name, options)) as Promise<WorkflowAnswer<Choices[number]> | undefined>,
      sleep: (name, duration) => observe(sleep(name, duration)),
      wait: (name, options = {}) => observe(wait(name, options)),
      invoke: (name, child, input, options) => observe(invoke(name, child, input, options)),
      stop: reason => end('stopped', reason),
      skip: reason => end('skipped', reason),
      step: steps,
    }
    try {
      const input = JSON.parse(payload) as unknown
      if (triggeredByTracker) projectId = (input as WorkflowTrackerItem).projectId
      alive()
      if (!definition) throw new WorkflowProblem('The workflow version is unavailable. Restore its definition and resume.')
      const run = async () => {
        const result = await definition.run(input, context)
        await Promise.all(pending)
        return result
      }
      const result = await Promise.race([run(), barrier.promise])
      if (result === suspended) return
      alive()
      this.store.finish(id, this.owner, 'completed', Date.now(), null, json(result))
    }
    catch (error) {
      if (!signal.aborted) {
        const reason = error instanceof WorkflowProblem || error instanceof WorkflowEnd
          ? error.message : genericStepFailure
        this.store.finish(id, this.owner, error instanceof WorkflowEnd ? error.status : 'paused', Date.now(), reason, null, definition?.resumeAfterMs)
      }
    }
    finally {
      controller.abort()
      this.waitChecks.delete(id)
      // Keep the lease until any active steps have finished unwinding.
      await Promise.allSettled(pending)
    }
  }

  private async runAgent(input: {
    id: string
    profile: number
    name: string
    options: WorkflowAgentOptions
    settle: boolean
    workflow: string
    project?: number
    ensureAlive: () => void
    used: Set<string>
    prepare: <T>(work: () => Promise<T>) => Promise<T>
    wait: (name: string) => Promise<WorkflowJson | undefined>
  }) {
    const { id, profile, name, options, settle, workflow, project, ensureAlive, used, prepare, wait } = input
    ensureAlive()
    const agents = this.agents
    if (!agents) throw new WorkflowProblem('The workflow agent runtime is unavailable.')
    if (stepExecution.getStore() === id) throw new WorkflowProblem('Call agent from the workflow body, outside code steps.')
    if (!waitName(name) || used.has(name)) throw new WorkflowProblem('Each agent needs a unique name in this run.')
    if (!options || typeof options.brief !== 'string' || !options.brief.trim() || options.brief.length > 100_000
      || (options.title !== undefined && (typeof options.title !== 'string' || !options.title.trim() || options.title.length > 256 || /\p{Cc}/u.test(options.title))))
      throw new WorkflowProblem('An agent step needs a brief and a valid title if supplied.')
    if (Object.keys(options).some(key => !['brief', 'thread', 'project', 'driver', 'providerInstanceId', 'model', 'title',
      'isolate', 'issue', 'codexTurnOptions', 'timeout', 'returns'].includes(key)))
      throw new WorkflowProblem('The agent step has an unsupported option.')
    if (options.thread !== undefined && (!options.thread || !Number.isSafeInteger(options.thread.sessionId)
      || Object.keys(options).some(key => !['brief', 'thread', 'returns', 'timeout'].includes(key))))
      throw new WorkflowProblem('A continued agent step keeps its thread’s project, model, and launch options.')
    const now = Date.now()
    const timeout = options.timeout === undefined ? null : sleepDuration(options.timeout, now)
    if (options.timeout !== undefined && (timeout === null || timeout === 0))
      throw new WorkflowProblem('An agent timeout needs a positive finite duration.')
    let validate
    try { validate = options.returns === undefined ? undefined : signalValidator(json(options.returns)) }
    catch { throw new WorkflowProblem('Agent results need a valid, synchronous JSON Schema (Draft 2020-12).') }
    used.add(name)
    const entry = this.store.agents.open(id, this.owner, name, now, timeout)
    if (!entry) throw new WorkflowProblem('This run lost its lease.')
    const unwrap = (attempt: WorkflowAgentAttempt) => {
      if (settle) return attempt
      if (attempt.outcome === 'failed') throw new WorkflowProblem(attempt.reason)
      return { value: attempt.value, thread: attempt.thread }
    }
    if (entry.result) return unwrap(JSON.parse(entry.result) as WorkflowAgentAttempt)

    const finish = (attempt: WorkflowAgentAttempt) => {
      ensureAlive()
      const reason = attempt.outcome === 'failed' ? attempt.reason : null
      if (!this.store.agents.finish(id, this.owner, name, json(attempt), reason && !settle ? 'failed' : 'completed', reason, Date.now()))
        throw new WorkflowProblem('This run lost its lease.')
      return unwrap(attempt)
    }
    const schemaInstruction = validate ? '\n\nReturn only a JSON value that matches this schema:\n' + json(options.returns) : ''
    const title = options.title?.trim() ?? (workflow + ': ' + name).slice(0, 256)
    let position = 0
    for (let round = 0; round < 2; round++) {
      let thread = options.thread
      let brief = options.brief + schemaInstruction
      let retry = false
      for (let correction = 0; correction < 3; correction++) {
        ensureAlive()
        const turn = this.store.agents.reserve(entry, this.owner, position++, Date.now())
        if (!turn) throw new WorkflowProblem('This run lost its lease.')
        const key = id + '/' + name + '/' + turn.cycle + '/' + turn.position
        if (turn.turn_id === null) {
          if (entry.deadline !== null && entry.deadline <= Date.now())
            return finish({ outcome: 'failed', reason: 'The agent ran out of time.', ...(thread && { thread }) })
          let launched
          try {
            launched = await prepare(() => agents.prepare({
              key, profile, project, title, options: thread ? { brief, thread } : options, brief, ensureAlive,
            }))
          }
          catch (error) {
            ensureAlive()
            return finish({ outcome: 'failed', reason: stepFailureReason(error), ...(thread && { thread }) })
          }
          if (!this.store.agents.watch(turn, this.owner, launched.sessionId, launched.turnId, launched.created, Date.now())) {
            await agents.interrupt(launched.sessionId, launched.turnId, key).catch(() => {})
            throw new WorkflowProblem('This run lost its lease.')
          }
          turn.session_id = launched.sessionId
          turn.turn_id = launched.turnId
          if (entry.deadline === null || entry.deadline > Date.now()) launched.launch()
          else queueMicrotask(() => this.wake())
        }
        thread = { sessionId: turn.session_id! }
        const outcome = await wait(agentWait(turn)) as WorkflowAgentEnding
        if (outcome.ending !== 'completed') {
          if (outcome.ending === 'failed' && round === 0) {
            retry = true
            break
          }
          return finish({ outcome: 'failed', reason: outcome.reason, thread })
        }
        if (!validate) return finish({ outcome: 'done', value: outcome.reply, thread })
        const text = outcome.reply.trim()
        const fenced = /^```(?:json)?\s+([\s\S]*?)\s*```$/iu.exec(text)
        let value: WorkflowJson | undefined
        try { value = JSON.parse(fenced?.[1] ?? text) as WorkflowJson }
        catch {}
        if (value !== undefined && validate(value)) return finish({ outcome: 'done', value, thread })
        const issue = value === undefined ? 'The reply did not contain JSON.' : validate.errors?.[0]?.message
        brief = 'Your last reply did not match the requested result. ' + (issue ? issue + ' ' : '')
          + 'Return the corrected result from the same work.' + schemaInstruction
      }
      if (!retry) return finish({ outcome: 'failed', reason: 'The agent did not return a result that matches the schema.', ...(thread && { thread }) })
    }
    throw new WorkflowProblem('The agent exhausted its attempts.')
  }

  private requireScope(profile: number, projectId: number | undefined) {
    const state = this.state()
    if (!state.profiles.has(profile)) throw new WorkflowProblem('The workflow profile is unavailable.')
    if (projectId !== undefined) {
      const project = state.workspaces.get(projectId)
      if (project?.profileId !== profile || !project.trusted || project.scratch)
        throw new WorkflowProblem('Restore trust in the source project to resume this run.')
    }
  }

  private async executeCleanup(id: string, profile: number, payload: string, definition: LoadedWorkflow | undefined,
    signal: AbortSignal, outcome: WorkflowOutcome, tracked: boolean, project: number | undefined,
  ) {
    if (!definition?.onEnd) {
      this.store.finishCleanup(id, this.owner, outcome, Date.now(), {
        detail: 'The cleanup version is unavailable. Restore its original definition and resume.',
        retryable: false,
      })
      return
    }
    try {
      const input = JSON.parse(payload)
      const projectId = tracked ? (input as WorkflowTrackerItem).projectId : project
      const alive = () => {
        signal.throwIfAborted()
        this.requireScope(profile, projectId)
        if (!this.store.ownsCleanup(id, this.owner, outcome, Date.now())) throw new WorkflowProblem('This run lost its lease.')
      }
      alive()
      const end = this.store.beginCleanup(id, this.owner, outcome, Date.now())
      if (!end) return
      await this.withStepContext(id, profile, cleanupStep, context => definition.onEnd!(input, end, context), alive, signal, outcome)
      alive()
      this.store.finishCleanup(id, this.owner, outcome, Date.now())
    }
    catch (error) {
      if (!signal.aborted) this.store.finishCleanup(id, this.owner, outcome, Date.now(), {
        detail: error instanceof WorkflowProblem ? error.message : 'Workflow cleanup failed. Check its definition before retrying.',
        retryable: true,
        resumeAfterMs: definition.resumeAfterMs,
      })
    }
  }

  private async step(id: string, profile: number, name: string, options: WorkflowStepOptions | WorkflowStepWork,
    work: WorkflowStepWork | undefined, settle: boolean, alive: () => void, signal: AbortSignal, used: Set<string>,
    awaitRetry: (name: string) => Promise<void>,
  ) {
    alive()
    if (!waitName(name) || used.has(name))
      throw new WorkflowProblem('Each step needs a unique name in this run.')
    const execute = typeof options === 'function' ? options : work
    if (!execute || typeof execute !== 'function') throw new WorkflowProblem('A step needs a function.')
    const { times, schedule } = readStepRetry(typeof options === 'function' ? {} : options)
    used.add(name)
    let result: unknown
    let handledFailure: string | null = null
    while (true) {
      alive()
      const row = this.store.beginStep(id, this.owner, name, Date.now())
      if (!row) throw new WorkflowProblem('This run lost its lease.')
      if (row.kind === 'saved') return JSON.parse(row.result) as unknown
      if (row.kind === 'exhausted') throw new WorkflowProblem(row.reason)
      if (row.kind === 'wait') {
        await awaitRetry(name)
        continue
      }
      try {
        const value = await this.withStepContext(id, profile, name, execute, alive, signal)
        result = settle ? { outcome: 'done', value: value ?? null } : value
      }
      catch (error) {
        alive()
        if (error instanceof WorkflowEnd) throw error
        const reason = settle || times > 0 || error instanceof WorkflowProblem ? stepFailureReason(error) : genericStepFailure
        const now = Date.now()
        if (row.retries < times) {
          const retry = scheduleStepRetry(name, schedule, {
            attempt: row.retries + 1, remaining: times - row.retries, failedAt: now, error, reason,
            state: row.retryState === null ? null : JSON.parse(row.retryState) as WorkflowJson,
          }, row.retryState)
          if (retry) {
            if (!this.store.failStepAttempt(id, this.owner, name, Date.now(), reason, retry))
              throw new WorkflowProblem('This run lost its lease.')
            continue
          }
        }
        if (settle) {
          handledFailure = reason
          result = { outcome: 'failed', reason }
        }
        else {
          if (!this.store.failStepAttempt(id, this.owner, name, now, reason, null))
            throw new WorkflowProblem('This run lost its lease.')
          throw new WorkflowProblem(reason)
        }
      }
      break
    }
    alive()
    let serialized: string
    try { serialized = json(result) }
    catch { throw new WorkflowProblem('The result of ' + name + ' needs to be JSON under 450 KB.') }
    if (!this.store.completeStep(id, this.owner, name, Date.now(), serialized, handledFailure))
      throw new WorkflowProblem('This run lost its lease.')
    return JSON.parse(serialized) as unknown
  }

  private async withStepContext(id: string, profile: number, name: string, work: WorkflowStepWork,
    alive: () => void, signal: AbortSignal, cleanup?: WorkflowOutcome,
  ) {
    let position = 0
    let interpreting = true
    const writes: Promise<unknown>[] = []
    try {
      const result = await work({ signal, issues: { create: (input) => {
        alive()
        if (!interpreting) return Promise.reject(new WorkflowProblem('Issue creation needs an active step.'))
        const operation = this.fileIssue(id, profile, name, position++, input, alive, signal, cleanup)
        writes.push(operation)
        void operation.catch(() => {})
        return operation
      } } })
      await Promise.all(writes)
      return result
    }
    finally {
      interpreting = false
      await Promise.allSettled(writes)
    }
  }

  private async fileIssue(id: string, profile: number, step: string, position: number, input: WorkflowIssueInput,
    alive: () => void, signal: AbortSignal, cleanup?: WorkflowOutcome,
  ) {
    if (!input || (typeof input.project !== 'number' && typeof input.project !== 'string') || typeof input.title !== 'string')
      throw new WorkflowProblem('Issue creation needs a project and title.')
    const workspace = workflowProject(this.state(), profile, input.project)
    if (!workspace) throw new WorkflowProblem('Choose one trusted project in the workflow’s profile.')
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(60_000)])
    const [project] = await trustedIssueProjects([workspace], profile, requestSignal)
    const repository = input.repository ? project?.repositories.get(input.repository) : project?.repositories.values().next().value
    if (!repository) throw new WorkflowProblem('The workflow’s project has no selected issue repository.')
    const query = new URLSearchParams({ profile: String(profile), workspace: String(workspace.id), repository: repository.key })
    const target = query.toString()
    const intentStep = cleanup ? step + '\n' + cleanup : step
    alive()
    let intent = this.store.issueIntent(id, intentStep, position)
    if (!intent) {
      const scope = await issueCreationScope(this.state(), query, requestSignal)
      alive()
      if (!scope) throw new WorkflowProblem('Could not confirm the issue tracker account.')
      intent = this.store.saveIssueIntent(id, this.owner, intentStep, position, Date.now(), target, scope, cleanup)
    }
    if (!intent || intent.target !== target) throw new WorkflowProblem('The workflow’s issue repository changed.')
    alive()
    const result = await createIssue(this.state(), query, { scope: intent.scope, intent: intent.intent, title: input.title,
      body: input.body ?? '', labels: input.labels ?? [], assignees: input.assignees ?? [],
    }, requestSignal, this.receipts)
    alive()
    if (!result) throw new WorkflowProblem('The workflow supplied invalid issue fields.')
    if (result.status !== 'created') throw new WorkflowProblem(message[result.status])
    if (!this.store.recordIssue(id, this.owner, intentStep, position, Date.now(), result.issue, cleanup))
      throw new WorkflowProblem('This run lost its lease.')
    return result.issue
  }

  stop() {
    if (this.stopped) return
    this.stopped = true
    clearInterval(this.timer)
    clearTimeout(this.deadlineTimer)
    this.trackerAbort.abort()
    for (const task of this.active.values()) task.controller.abort()
    if (!this.active.size) this.store.close()
  }
}
