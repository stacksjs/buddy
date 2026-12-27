import type { HarnessState } from '@harness/engine'
import type { DefinitionSourceResult, ScheduledTaskView, WorkflowRunner } from './runner'
import { issueRepositoryKey, parseForgejoIssueUrl, parseIssueUrl } from '@harness/contract'
import { basename } from 'node:path'
import { readRepositoryBody } from '../repository-commit'
import { workflowName } from './definitions'
import { scheduledTaskId, writeLocalDateTime } from './scheduled-tasks'
import { workflowRunId } from './signals'

const statuses = [
  { key: 'needs-you', label: 'Needs you', empty: 'Nothing waits on you.' },
  { key: 'running', label: 'Running', empty: 'Nothing is running.' },
  { key: 'all', label: 'All', empty: 'No runs yet.' },
]
const words: Record<string, string> = {
  running: 'Running', waiting: 'Waiting', paused: 'Paused', completed: 'Completed',
  cancelled: 'Cancelled', stopped: 'Stopped', skipped: 'Skipped', failed: 'Failed',
}
const trackerStates = {
  waiting: 'Waiting for the host', polling: 'Checking', ready: 'Watching', unavailable: 'Check project and account access',
  'account-changed': 'Restore the original account or repository', backlog: 'More items than this poll can read',
} as const
const date = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' })
const retryDate = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'medium' })
const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const intervalUnits = [[86_400_000, 'day'], [3_600_000, 'hour'], [60_000, 'minute'], [1000, 'second']] as const

function workflowInterval(milliseconds: number) {
  const [duration, unit] = intervalUnits.find(([duration]) => milliseconds % duration === 0) ?? intervalUnits[3]
  return 'Every ' + new Intl.NumberFormat('en', { style: 'unit', unit, unitDisplay: 'long' }).format(milliseconds / duration)
}

type StartDraft = { workflow: string, key: string, payload: string, message?: string }

/**
 * The task form's fields as the page carries them: text, because that is what
 * the inputs send, so a refused save can be handed straight back with the
 * person's own words still in it.
 */
export type TaskDraft = {
  id: string
  title: string
  prompt: string
  project: string
  enabled: boolean
  mode: string
  timeOfDay: string
  runAt: string
  everyMinutes: string
  weekdays: string[]
  driver: string
  model: string
  worktree: string
  threadId: string
  webhookSecret: string
  deliveryFilter: string
  coalesceKey: string
  message: string
}

const taskModes = [
  { key: 'fixed', label: 'At a time of day' },
  { key: 'once', label: 'Once, at a date and time' },
  { key: 'interval', label: 'Every so often' },
  { key: 'webhook', label: 'When its webhook is called' },
]
const taskWorktrees = [
  { key: 'default', label: 'Workspace default' },
  { key: 'new', label: 'New isolated worktree' },
  { key: 'none', label: 'Direct project checkout' },
]
const emptyTaskDraft: TaskDraft = {
  id: '', title: '', prompt: '', project: '', enabled: true,
  mode: 'fixed', timeOfDay: '09:00', runAt: '', everyMinutes: '15', weekdays: ['0', '1', '2', '3', '4', '5', '6'],
  driver: '', model: '', worktree: 'default', threadId: '', webhookSecret: '', deliveryFilter: '', coalesceKey: '',
  message: '',
}
const taskProblems: Record<string, string> = {
  id: 'That task is no longer here. Open it again from the list.',
  missing: 'That task is no longer here. Open it again from the list.',
  title: 'Give the task a title.',
  prompt: 'Write the prompt the task should run.',
  project: 'Choose a project the task can run in.',
  mode: 'Choose when the task should run.',
  'time-of-day': 'Enter a time of day, such as 09:00.',
  weekdays: 'Choose days from Sunday to Saturday.',
  'run-at': 'Enter a date and time for the single run.',
  'run-at-missing': 'The host’s clock skips that hour, so nothing could run in it. Pick another time.',
  interval: 'Enter whole minutes, at least one and at most a year.',
  driver: 'Choose a valid provider name.',
  model: 'Enter a valid model identifier.',
  worktree: 'Choose a valid worktree strategy.',
  thread: 'Enter a valid existing thread ID.',
  'webhook-secret': 'Enter a webhook secret under 256 characters.',
  'delivery-filter': 'Enter a valid delivery filter.',
  'coalesce-key': 'Enter a valid coalesce header name.',
}

/** The form filled in from a task that is being edited. */
function taskDraftFrom(task: ScheduledTaskView): TaskDraft {
  const { schedule } = task
  return {
    ...emptyTaskDraft,
    id: task.id,
    title: task.title,
    prompt: task.prompt,
    project: task.project === null ? '' : String(task.project),
    enabled: task.enabled,
    mode: schedule.mode,
    // A time input shows nothing for an unpadded hour, which the endpoint accepts.
    timeOfDay: schedule.mode === 'fixed' ? schedule.timeOfDay.padStart(5, '0') : emptyTaskDraft.timeOfDay,
    runAt: schedule.mode === 'once' ? writeLocalDateTime(schedule.runAt) : '',
    everyMinutes: schedule.mode === 'interval' ? String(schedule.everyMs / 60_000) : emptyTaskDraft.everyMinutes,
    weekdays: schedule.mode === 'fixed' && schedule.weekdays.length
      ? schedule.weekdays.map(String) : emptyTaskDraft.weekdays,
    driver: task.driver ?? '',
    model: task.model ?? '',
    worktree: task.worktree ?? 'default',
    threadId: task.threadId === null ? '' : String(task.threadId),
    webhookSecret: '',
    deliveryFilter: task.deliveryFilter ?? '',
    coalesceKey: task.coalesceKey ?? '',
  }
}

/**
 * When the task runs, in the host's own words. A fixed time carries the host's
 * zone, because the person entering it did not: the field has no offset, so the
 * page says which clock the time is read against.
 */
function taskCadence(task: ScheduledTaskView, zone: string) {
  const { schedule } = task
  if (schedule.mode === 'webhook') return 'When its address is called'
  if (schedule.mode === 'once') return 'Once, ' + date.format(new Date(schedule.runAt))
  if (schedule.mode === 'interval') return workflowInterval(schedule.everyMs)
  return (schedule.weekdays.length ? schedule.weekdays.map(day => weekdays[day]).join(', ') : 'Daily')
    + ' at ' + schedule.timeOfDay + ' (' + zone + ')'
}

/** The thread a firing started, linked only while it is still this profile's. */
function taskThreadHref(state: HarnessState, profile: number, sessionId: number | null) {
  if (sessionId === null) return ''
  const session = state.sessions.get(sessionId)
  return session && state.workspaces.get(session.workspaceId)?.profileId === profile ? '/s/' + sessionId : ''
}

function preview(result: unknown) {
  if (result === null || result === undefined) return ''
  const value = JSON.stringify(result, null, 2)
  return value.length <= 24_000 ? value : value.slice(0, 24_000) + '\n…'
}

function issueLink(profile: number, url: string) {
  const ref = parseIssueUrl(url) ?? parseForgejoIssueUrl(url)
  return ref ? '/issues?' + new URLSearchParams({
    profile: String(profile), selected: issueRepositoryKey(ref), issue: String(ref.number),
  }) : ''
}

function workflowHref(profile: number, values: Record<string, string> = {}) {
  return '/workflows?' + new URLSearchParams({ view: 'workspace', profile: String(profile), ...values })
}

export function workflowThreadId(value: string | null) {
  const id = Number(value)
  return /^[1-9]\d*$/u.test(value ?? '') && Number.isSafeInteger(id) ? id : 0
}

function agentTab(state: HarnessState, profile: number, run: string, id: number, step: string, turnId: number | null) {
  const session = state.sessions.get(id)
  if (!session || state.workspaces.get(session.workspaceId)?.profileId !== profile) return null
  const anchor = turnId === null ? '' : '#turn-' + turnId
  const query = new URLSearchParams({ profile: String(profile), run, session: String(id) })
  return { id, label: step, href: '/s/' + id + anchor, source: '/workflows/thread?' + query }
}

function activeFilter(query: URLSearchParams) {
  const filter = query.get('filter') ?? ''
  return statuses.some(status => status.key === filter) ? filter : ''
}

function selectedWorkflow(query: URLSearchParams) {
  const workflow = query.get('workflow') ?? ''
  return workflowName.test(workflow) ? workflow : ''
}

function selection(query: URLSearchParams) {
  const supplied = query.get('run') ?? ''
  const filter = activeFilter(query)
  const workflow = selectedWorkflow(query)
  return { filter, workflow, run: workflowRunId.test(supplied) ? supplied : '', requested: Boolean(supplied), skipped: query.get('skipped') === '1' }
}

function queryFields(values: { filter: string, workflow: string, skipped?: boolean }) {
  return { ...(values.filter && { filter: values.filter }), ...(values.workflow && { workflow: values.workflow }),
    ...(values.skipped && { skipped: '1' }),
  }
}

function modeFromQuery(query: URLSearchParams) {
  const page = query.get('page')
  return page === 'definitions' || page === 'start' || page === 'tasks' ? page : 'runs'
}

/**
 * Which definition's source the page is asking to read, if any. The caller
 * resolves it, because reading the file is the one part of this view that
 * touches the disk and the rest of it answers from memory.
 */
export function requestedDefinitionSource(query: URLSearchParams) {
  const workflow = query.get('source') ?? ''
  return modeFromQuery(query) === 'definitions' && workflowName.test(workflow) ? workflow : ''
}

export type { DefinitionSourceResult as DefinitionSource } from './runner'

function sourceProblem(error: 'invalid' | 'missing' | 'unreadable') {
  if (error === 'invalid') return 'That is not a workflow name.'
  return error === 'unreadable' ? 'The file could not be read. Check it is still on the host.'
    : 'This host has no workflow by that name.'
}

/**
 * What the file on disk means for what is running. The notice is only worth
 * reading when it is specific, so it says a restart is owed when the file really
 * has changed, rather than warning about an edit nobody made.
 */
function sourceNote(changed: boolean) {
  return changed
    ? 'This file has changed since the host loaded it. The host still runs the revision above, so restart it to pick the edit up.'
    : 'Editing the file takes effect when the host restarts.'
}

export function workflowWorkspace(runner: WorkflowRunner, state: HarnessState, profile: number, query: URLSearchParams, draft?: StartDraft, read?: DefinitionSourceResult, taskDraft?: TaskDraft) {
  const { filter, workflow, run, requested, skipped } = selection(query)
  const mode = modeFromQuery(query)
  const fields = queryFields({ filter, workflow, skipped })
  const snapshot = runner.list(profile, true)
  const available = [...new Set([...snapshot.workflows.map(definition => definition.name), ...snapshot.runs.map(item => item.workflow)])].sort()
  const referenced = run ? runner.show(profile, run) : null
  const visible = new Map(snapshot.runs.filter(item => skipped || item.status !== 'skipped').map(item => [item.runId, item]))
  if (referenced) visible.set(referenced.run.runId, referenced.run)
  type Run = typeof snapshot.runs[number]
  const topRun = (item: Run) => {
    let root = item
    while (root.parentRunId && visible.has(root.parentRunId)) root = visible.get(root.parentRunId)!
    return root.runId
  }
  const groups = new Map<string, Run[]>()
  for (const item of visible.values()) {
    const key = topRun(item)
    const group = groups.get(key)
    if (group) group.push(item)
    else groups.set(key, [item])
  }
  const questionsByRun = new Map(runner.questions(profile).map(question => [question.runId, question.request.title]))
  const cleanupNeedsYou = (item: Run) => item.cleanup?.status === 'failed' && !item.cleanup.retryAt
  const attention = (item: Run) => questionsByRun.has(item.runId) || item.status === 'paused' || cleanupNeedsYou(item)
  const primary = [...groups].filter(([, members]) => !workflow || members.some(item => item.workflow === workflow))
    .map(([id, members]) => {
      const root = visible.get(id)!
      const needsYou = members.some(attention)
      const running = members.some(item => item.status === 'running' || item.status === 'waiting')
      return { ...root, bucket: needsYou ? 'needs-you' : running ? 'running' : 'all',
        word: cleanupNeedsYou(root) ? 'Cleanup failed'
          : members.some(item => questionsByRun.has(item.runId) || (item.runId !== id && attention(item))) ? 'Needs you' : root.sleepingOn ? 'Sleeping' : words[root.status],
      }
    })
  const inferred = referenced ? primary.find(item => item.runId === topRun(referenced.run))
    : primary.find(item => item.bucket === 'needs-you') ?? primary.find(item => item.bucket === 'running')
  const chosen = statuses.find(item => item.key === filter) ?? statuses.find(item => item.key === inferred?.bucket) ?? statuses[2]!
  const rows = chosen.key === 'all' ? primary : primary.filter(item => item.bucket === chosen.key)
  const detail = requested ? referenced : rows[0] ? runner.show(profile, rows[0].runId) : null
  const threadTabs = detail && requested && mode === 'runs'
    ? [...new Set(query.getAll('transcript').map(workflowThreadId).filter(Boolean))].flatMap((id) => {
        const thread = runner.agentThread(profile, detail.run.runId, id)
        const tab = thread && agentTab(state, profile, detail.run.runId, id, thread.step, thread.turnId)
        return tab ? [tab] : []
      })
    : []
  const requestedTab = workflowThreadId(query.get('tab'))
  const activeThread = threadTabs.some(tab => tab.id === requestedTab) ? requestedTab : threadTabs.at(-1)?.id ?? 0
  const selectedRoot = detail && topRun(detail.run)
  const rootNeedsYou = primary.find(item => item.runId === detail?.run.runId)?.word === 'Needs you'
  const retryCleanup = Boolean(detail && cleanupNeedsYou(detail.run))
  const failedCleanup = detail?.steps.find(step => step.kind === 'cleanup' && step.status === 'failed')
  const paused = detail?.run.status === 'paused'
  const pausedStep = paused ? detail.steps.findLast(step => (step.kind === 'step' || step.kind === 'agent') && step.status === 'failed') : undefined
  const recovery = detail && (paused || failedCleanup) ? {
    label: failedCleanup ? 'Cleanup failure' : 'Paused workflow',
    title: failedCleanup ? 'Cleanup failed' : pausedStep ? 'Paused at ' + pausedStep.name : 'Paused',
    detail: failedCleanup?.detail ?? detail.run.detail,
    action: detail.run.definitionUnavailable ? '' : retryCleanup ? 'Retry cleanup' : paused ? 'Resume' : '',
    time: detail.run.resumesAt,
    formattedTime: detail.run.resumesAt ? retryDate.format(new Date(detail.run.resumesAt)) : '',
    hint: detail.run.definitionUnavailable ? 'Restore the original workflow version to resume.'
      : paused && !detail.run.resumesAt ? 'Waiting for manual resume.' : '',
  } : null
  const { tasks, timeZone } = runner.listScheduledTasks(profile)
  const editing = query.get('task') ?? ''
  // The form is whatever the person last had in it: a refused save hands its own
  // fields back, and otherwise the task named in the address fills it in.
  const taskForm = taskDraft ?? (scheduledTaskId.test(editing)
    ? tasks.filter(task => task.id === editing).map(taskDraftFrom)[0] ?? emptyTaskDraft
    : emptyTaskDraft)
  const skippedCount = snapshot.runs.filter(item => item.status === 'skipped' && (!workflow || item.workflow === workflow)).length
  const listHref = workflowHref(profile, fields)
  const notice = query.get('notice')
  const messages: Record<string, string> = {
    resumed: 'Run resumed.', 'cleanup-resumed': 'Cleanup queued.', answered: 'Answer recorded.',
    'answer-unavailable': 'This question changed or closed. Check the current run before answering again.', cancelled: 'Run cancelled.', reused: 'This start key already has a run.',
    'schedule-paused': 'Schedule paused. It will not run until you resume it.', 'schedule-resumed': 'Schedule resumed. Its next run is timed from now.',
    'schedule-missing': 'That schedule is no longer loaded for this project. Check the workflow file on the host.',
    'definition-saved': 'Saved to the file on the host.',
    'definition-reloaded': 'Definitions reloaded from disk.',
    'definition-stale': 'The file changed on the host since you opened it, so nothing was written. Reopen the source and apply your edit to the current file.',
    'definition-unwritable': 'The file could not be written. Check its permissions on the host.',
    'definition-missing': 'This host has no workflow by that name.',
    'task-saved': 'Task saved.',
    'task-removed': 'Task removed.',
    'task-paused': 'Task paused. It will not run until you resume it.',
    'task-resumed': 'Task resumed. Its next run is timed from now.',
    'task-missing': 'That task is no longer here. Check the list for this profile.',
    conflict: 'The run changed or its original definition is unavailable. Refresh and check its status.',
    missing: 'This run is unavailable in the selected profile.',
  }
  const tracker = detail?.run.tracker
  const trackerSource = tracker && {
    text: (tracker.kind === 'issue' ? 'Issue ' : 'Pull request ') + tracker.displayKey,
    href: tracker.kind === 'issue' ? issueLink(profile, tracker.url)
      : tracker.tracker === 'github' ? '/pull-requests?' + new URLSearchParams({ profile: String(profile), selectedUrl: tracker.url }) : tracker.url,
    title: tracker.title,
  }
  const references = detail?.references.flatMap(reference => {
    const href = issueLink(profile, reference.url)
    return href ? [{ ...reference, issueHref: href }] : []
  }) ?? []
  return {
    mode, profile, workflow, skipped, threadTabs, activeThread, showDetail: requested, missingRun: requested && !detail,
    skippedToggle: skippedCount || skipped ? {
      label: skipped ? 'Hide skipped' : 'Show ' + skippedCount + ' skipped',
      href: workflowHref(profile, { ...queryFields({ filter: 'all', workflow, skipped: !skipped }), ...(run && { run }) }),
    } : null,
    profiles: [...state.profiles.values()].map(item => ({ id: item.id, name: item.name })),
    definitionSource: read && 'error' in read
      ? { workflow: requestedDefinitionSource(query), file: '', revision: '', source: '', changed: false, truncated: false,
          baseline: '', editable: false, state: '', note: '', message: sourceProblem(read.error) }
      // A file too long to show whole is read-only here: saving back what the
      // page could display would cut the rest of the file off.
      : read ? { ...read, editable: !read.truncated, state: read.changed ? 'changed' : 'loaded',
          note: sourceNote(read.changed), message: '' }
      : null,
    definitions: snapshot.workflows.map(definition => ({
      ...definition,
      sourceOpen: definition.name === requestedDefinitionSource(query),
      sourceLabel: definition.name === requestedDefinitionSource(query) ? 'Hide source' : 'Show source',
      sourceAria: (definition.name === requestedDefinitionSource(query) ? 'Hide' : 'Show')
        + ' the source of ' + definition.name,
      sourceHref: workflowHref(profile, { ...fields, page: 'definitions',
        ...(definition.name === requestedDefinitionSource(query) ? {} : { source: definition.name }),
      }),
      trackerTriggers: definition.trackerTriggers.map(trigger => ({ ...trigger, status: trackerStates[trigger.status],
        kind: trigger.kind === 'issue' ? 'New issue' : 'New pull request',
      })),
      triggers: definition.triggers.map(trigger => ({
        ...trigger,
        cadence: trigger.everyMs !== undefined ? workflowInterval(trigger.everyMs)
          : (trigger.weekdays?.length ? trigger.weekdays.map(day => weekdays[day]).join(', ') : 'Daily')
          + ' at ' + trigger.timeOfDay + ' (' + trigger.timeZone + ')',
        next: trigger.nextAt ? date.format(new Date(trigger.nextAt)) : '',
        // A schedule the workflow file disabled carries no button: that is the
        // file's decision, so the page says where it changes instead.
        pauseLabel: trigger.paused ? 'Resume schedule' : 'Pause schedule',
        pauseValue: trigger.paused ? '' : '1',
        state: !trigger.pausable ? 'Off in the workflow file' : trigger.paused ? 'Paused' : '',
      })),
    })),
    problems: snapshot.problems,
    workflowChoices: available,
    tabs: statuses.map(item => ({
      key: item.key, label: item.label, current: chosen.key === item.key,
      count: item.key === 'all' ? primary.length : primary.filter(run => run.bucket === item.key).length,
      href: workflowHref(profile, { ...fields, filter: item.key }),
    })),
    emptyText: chosen.empty,
    rows: rows.map(row => ({
      key: row.runId, title: row.title, workflow: row.workflow,
      status: cleanupNeedsYou(row) ? 'failed' : row.status, word: row.word, updatedAt: row.updatedAt, updated: date.format(new Date(row.updatedAt)),
      current: selectedRoot === row.runId, href: workflowHref(profile, { ...fields, filter: chosen.key, run: row.runId }),
    })),
    detail: detail && {
      ...detail.run, word: detail.questions.length || rootNeedsYou ? 'Needs you' : detail.run.sleepingOn ? 'Sleeping' : words[detail.run.status],
      started: date.format(new Date(detail.run.startedAt)),
      detail: paused || detail.steps.some(step => step.kind === 'invoke' && step.name === detail.run.detail && step.status === 'running')
        || (failedCleanup && detail.run.status === 'running') ? null : detail.run.detail,
      parentHref: detail.run.parentRunId ? workflowHref(profile, { ...fields, run: detail.run.parentRunId }) : '',
      scheduled: detail.run.schedule ? date.format(new Date(detail.run.schedule.scheduledAt)) : '',
      result: preview(detail.run.result), references, trackerSource, recovery,
      canCancel: ['paused', 'running', 'waiting'].includes(detail.run.status),
      questions: detail.questions.map(question => ({
        ...question,
        key: 'answer:' + question.runId + ':' + question.name,
        choices: question.request.choices.map((choice, index) => ({ label: choice, first: index === 0 })),
        text: typeof question.request.data === 'string' ? question.request.data : '',
        data: typeof question.request.data !== 'string' ? preview(question.request.data) : '',
        expires: question.deadline ? date.format(new Date(question.deadline)) : '',
      })),
      steps: detail.steps.map((step) => {
        const agent = step.kind === 'agent' && step.sessionId !== null
          ? agentTab(state, profile, detail.run.runId, step.sessionId, step.name, step.turnId) : null
        return {
          ...step,
          label: step.kind === 'cleanup' ? 'Cleanup' : step.name,
          handledFailure: (step.kind === 'step' || step.kind === 'agent') && step.status === 'completed' && Boolean(step.detail),
          word: step.kind === 'agent' && step.status === 'running' ? 'Agent working'
            : step.kind === 'agent' && step.status === 'completed' && step.detail ? 'Failure handled'
            : step.kind === 'sleep' && step.status === 'running' ? 'Sleeping'
            : step.kind === 'sleep' && step.status === 'completed' ? 'Slept'
            : step.kind === 'step' && step.retryAt ? 'Retry scheduled'
            : step.kind === 'step' && step.status === 'completed' && step.detail ? 'Failure handled'
            : step.kind === 'cleanup' && step.status === 'waiting' ? 'Queued'
            : step.kind !== 'step' && step.kind !== 'cleanup' && step.status === 'running' ? 'Waiting' : words[step.status],
          wakeAt: 'wakesAt' in step && step.status === 'running' ? step.wakesAt : null,
          wakeLabel: 'wakesAt' in step && step.wakesAt ? retryDate.format(new Date(step.wakesAt)) : '',
          retryAt: 'retryAt' in step ? step.retryAt : null,
          retryLabel: 'retryAt' in step && step.retryAt ? retryDate.format(new Date(step.retryAt)) : '',
          child: step.kind === 'invoke' && step.childRun && step.childRunId ? {
            ...step.childRun, word: questionsByRun.has(step.childRunId) ? 'Needs you' : words[step.childRun.status],
            question: questionsByRun.get(step.childRunId) ?? '',
            href: workflowHref(profile, { ...fields, run: step.childRunId }),
          } : null,
          agent, agentHref: agent?.href ?? '',
          result: preview(step.result),
          references: references.filter(reference => reference.step === step.name),
        }
      }),
    },
    workspaceHref: '/?profile=' + profile,
    listHref,
    definitionsHref: workflowHref(profile, { ...fields, page: 'definitions' }),
    startHref: workflowHref(profile, { ...fields, page: 'start' }),
    tasksHref: workflowHref(profile, { ...fields, page: 'tasks' }),
    // The template asks one question per link, so this answers the one that
    // takes two modes rather than putting the condition in the markup.
    showRunsLink: mode === 'definitions' || mode === 'tasks',
    tasks: tasks.map(task => ({
      id: task.id, title: task.title, prompt: task.prompt,
      cadence: taskCadence(task, timeZone),
      state: !task.enabled ? 'Paused' : task.schedule.mode === 'webhook' && !task.webhookPath ? 'No address issued yet' : '',
      webhookPath: task.webhookPath ?? '',
      hasWebhookSecret: task.hasWebhookSecret,
      model: task.model ?? '',
      worktree: task.worktree,
      nextAt: task.nextAt ?? '', next: task.nextAt ? date.format(new Date(task.nextAt)) : '',
      lastFiredAt: task.lastFiredAt ?? '', lastFired: task.lastFiredAt ? date.format(new Date(task.lastFiredAt)) : '',
      problem: task.problem ?? '', problemAt: task.problemAt ?? '', problemTime: task.problemAt ? date.format(new Date(task.problemAt)) : '',
      threadHref: taskThreadHref(state, profile, task.lastSessionId),
      editHref: workflowHref(profile, { ...fields, page: 'tasks', ...(task.id === taskForm.id ? {} : { task: task.id }) }),
      editLabel: task.id === taskForm.id ? 'Stop editing' : 'Edit',
      editAria: (task.id === taskForm.id ? 'Stop editing ' : 'Edit ') + task.title,
      editing: task.id === taskForm.id,
      enableLabel: task.enabled ? 'Pause task' : 'Resume task',
      enableValue: task.enabled ? '' : '1',
    })),
    taskModes: taskModes.map(item => ({ ...item, value: item.key, current: item.key === taskForm.mode })),
    taskWorktrees: taskWorktrees.map(item => ({ ...item, value: item.key, current: item.key === taskForm.worktree })),
    taskWeekdays: weekdays.map((label, day) => ({ value: String(day), label, checked: taskForm.weekdays.includes(String(day)) })),
    taskProjects: [...state.workspaces.values()].filter(workspace => workspace.profileId === profile && workspace.trusted && !workspace.scratch)
      .map(workspace => ({ id: String(workspace.id), name: basename(workspace.path), path: workspace.path,
        current: String(workspace.id) === taskForm.project })),
    taskForm,
    taskHeading: taskForm.id ? 'Edit task' : 'New task',
    taskSubmit: taskForm.id ? 'Save task' : 'Add task',
    taskZone: timeZone,
    pollHref: '/workflows/view?' + new URLSearchParams({ profile: String(profile), ...fields, ...(requested && { run: run || '_' }) }),
    action: '/workflows/action?' + new URLSearchParams({ profile: String(profile), ...fields }),
    pending: snapshot.runs.some(item => item.status === 'running' || item.cleanup?.status === 'running'
      || item.cleanup?.status === 'waiting' || item.cleanup?.retryAt),
    message: notice ? messages[notice] ?? '' : '',
    draft: draft ?? { workflow: workflow || snapshot.workflows[0]?.name || '', key: crypto.randomUUID(), payload: '{}' },
  }
}

export async function workflowForm(runner: WorkflowRunner, profile: number, request: Request, query: URLSearchParams) {
  const contentType = request.headers.get('content-type')?.split(';')[0]
  if (request.method !== 'POST') return { response: new Response(null, { status: 405, headers: { allow: 'POST' } }) }
  if (contentType !== 'application/x-www-form-urlencoded') return { response: new Response(null, { status: 415 }) }
  const raw = await readRepositoryBody(request, 460_000)
  if (raw === null) return { response: new Response(null, { status: 400 }) }
  const form = new URLSearchParams(raw)
  const fields = queryFields(selection(query))
  const redirect = (values: Record<string, string>) => ({
    response: new Response(null, {
      status: 303, headers: { 'location': workflowHref(profile, { ...fields, ...values }), 'cache-control': 'private, no-store' },
    }),
  })
  const action = form.get('action')
  if (action === 'start') {
    const draft = { workflow: form.get('workflow') ?? '', key: form.get('key') ?? '', payload: form.get('payload') ?? '' }
    let payload: unknown
    try { payload = JSON.parse(draft.payload || 'null') }
    catch { return { draft: { ...draft, message: 'Enter valid JSON for the input.' } } }
    const started = runner.start(profile, { ...draft, payload })
    if (!('error' in started)) return redirect({ run: started.run.runId, ...(started.replayed && { notice: 'reused' }) })
    return { draft: { ...draft, message: started.error === 'missing' ? 'Choose a registered workflow.' : 'Choose a valid workflow and enter a start key.' } }
  }
  const id = form.get('id') ?? ''
  if (action === 'answer' && workflowRunId.test(id)) {
    const reason = form.get('reason')?.trim()
    const choice = form.get('choice')
    const result = runner.signal(profile, { runId: id, wait: form.get('wait'), key: form.get('key'),
      value: { choice, ...(reason && { reason }) },
    }, true)
    return redirect({ run: id, notice: 'error' in result ? 'answer-unavailable' : 'answered' })
  }
  if (action === 'schedule') {
    const paused = form.get('paused') === '1'
    const result = runner.setSchedulePaused(profile, form.get('workflow') ?? '', form.get('schedule') ?? '', paused)
    if ('error' in result && result.error === 'invalid') return { response: new Response(null, { status: 400 }) }
    return redirect({ page: 'definitions',
      notice: 'error' in result ? 'schedule-missing' : paused ? 'schedule-paused' : 'schedule-resumed',
    })
  }
  if (action === 'task-remove' || action === 'task-enable') {
    const task = form.get('task') ?? ''
    const enabled = form.get('enabled') === '1'
    const result = action === 'task-remove'
      ? runner.removeScheduledTask(profile, task)
      : runner.setScheduledTaskEnabled(profile, task, enabled)
    if ('error' in result && result.error !== 'missing') return { response: new Response(null, { status: 400 }) }
    return redirect({ page: 'tasks',
      notice: 'error' in result ? 'task-missing' : action === 'task-remove' ? 'task-removed' : enabled ? 'task-resumed' : 'task-paused',
    })
  }
  if (action === 'task') {
    const draft: TaskDraft = {
      id: form.get('task') ?? '', title: form.get('title') ?? '', prompt: form.get('prompt') ?? '',
      project: form.get('project') ?? '',
      // An unchecked box sends nothing at all, so the value is what says yes.
      enabled: form.getAll('enabled').includes('1'),
      mode: form.get('mode') ?? '', timeOfDay: form.get('timeOfDay') ?? '', runAt: form.get('runAt') ?? '',
      everyMinutes: form.get('everyMinutes') ?? '', weekdays: form.getAll('weekdays'),
      driver: form.get('driver') ?? '', model: form.get('model') ?? '',
      worktree: form.get('worktree') ?? 'default', threadId: form.get('threadId') ?? '',
      webhookSecret: form.get('webhookSecret') ?? '', deliveryFilter: form.get('deliveryFilter') ?? '',
      coalesceKey: form.get('coalesceKey') ?? '', message: '',
    }
    const result = runner.saveScheduledTask(profile, { ...draft, id: draft.id || undefined })
    // A refused save keeps the form as it was typed. A prompt is too long to
    // carry in an address, so it goes back through the page rather than a redirect.
    if ('error' in result) return { taskDraft: { ...draft, message: taskProblems[result.error] ?? 'Check the task and try again.' }, page: 'tasks' as const }
    return redirect({ page: 'tasks', notice: 'task-saved' })
  }
  if (action === 'reload') {
    await runner.reloadDefinitions()
    const workflow = form.get('workflow') ?? ''
    return redirect({ page: 'definitions', ...(workflowName.test(workflow) && { source: workflow }), notice: 'definition-reloaded' })
  }
  if (action === 'definition') {
    const workflow = form.get('workflow') ?? ''
    const result = await runner.saveDefinitionSource(workflow, form.get('source') ?? '', form.get('baseline') ?? '')
    if ('error' in result && result.error === 'invalid') return { response: new Response(null, { status: 400 }) }
    // The source stays open either way: a save shows the file it just wrote, and
    // a refusal shows the file as it now is, which is what the edit has to meet.
    return redirect({ page: 'definitions', source: workflow,
      notice: 'error' in result ? 'definition-' + result.error : 'definition-saved',
    })
  }
  if ((action !== 'resume' && action !== 'cancel') || !workflowRunId.test(id)) return { response: new Response(null, { status: 400 }) }
  const result = action === 'resume' ? runner.resume(profile, id) : runner.cancel(profile, id)
  const notice = 'error' in result ? result.error ?? 'conflict' : action === 'cancel' ? 'cancelled'
    : result.run.cleanup?.status === 'waiting' ? 'cleanup-resumed' : 'resumed'
  return redirect({ run: id, notice })
}
