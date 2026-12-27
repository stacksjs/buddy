import type { WorkflowAgentOptions, WorkflowAgentRuntime } from '../src/workflows/agent'
import { emptyState } from '@harness/engine'
import { Database } from 'bun:sqlite'
import { expect, it } from 'bun:test'
import { createHmac } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { respondWorkflows } from '../src/workflows/http'
import { WorkflowRunner } from '../src/workflows/runner'
import { respondWorkflowWebhook } from '../src/workflows/webhooks'
import { workflowForm, workflowWorkspace } from '../src/workflows/workspace'
import {
  matchesScheduledTaskFilter,
  nextScheduledTaskAt,
  readLocalDateTime,
  readScheduledTaskSchedule,
  shouldFireScheduledTask,
  verifyScheduledTaskSignature,
  writeLocalDateTime,
} from '../src/workflows/scheduled-tasks'

const definition = `export default { name: 'report', version: 1, run: input => input }\n`

function profileState() {
  const state = emptyState()
  state.profiles.set(1, { id: 1, name: 'Profile 1', icon: '', tint: '', position: 1, workspaceIds: [], mcpServers: [] })
  return state
}

function fakeAgents() {
  const prepared: { key: string, profile: number, project?: number, title: string, brief: string, options: WorkflowAgentOptions }[] = []
  let launches = 0
  let nextSession = 100
  const runtime: WorkflowAgentRuntime = {
    async prepare(input) {
      prepared.push({ key: input.key, profile: input.profile, project: input.project, title: input.title, brief: input.brief, options: input.options })
      return { sessionId: nextSession++, turnId: 1, created: true, launch: () => { launches++ } }
    },
    async ending() { return null },
    async interrupt() {},
  }
  return { runtime, prepared, launches: () => launches }
}

/** Wait for the firing scan, which the wake loop starts without awaiting it. */
async function settle(done: () => boolean) {
  for (let attempt = 0; attempt < 200 && !done(); attempt++) await Bun.sleep(5)
}

async function withRunner(work: (runner: WorkflowRunner, directory: string, agents: ReturnType<typeof fakeAgents>) => Promise<void>) {
  const directory = mkdtempSync(join(tmpdir(), 'harness-scheduled-tasks-'))
  const file = join(directory, 'report.ts')
  writeFileSync(file, definition)
  const agents = fakeAgents()
  let runner: WorkflowRunner | undefined
  try {
    runner = await WorkflowRunner.open(file, join(directory, 'state.sqlite'), profileState, agents.runtime)
    await work(runner, directory, agents)
  }
  finally {
    runner?.stop()
    rmSync(directory, { recursive: true, force: true })
  }
}

const save = {
  action: 'save',
  title: 'Morning triage',
  prompt: 'Summarise what landed overnight.',
  mode: 'fixed',
  timeOfDay: '9:05',
}

it('reads every schedule mode and resolves a fixed time in the host’s own zone', () => {
  expect(readScheduledTaskSchedule({ mode: 'webhook' })).toEqual({ mode: 'webhook' })
  expect(readScheduledTaskSchedule({ mode: 'fixed', timeOfDay: '9:05' })).toEqual({ mode: 'fixed', timeOfDay: '09:05', weekdays: [] })
  expect(readScheduledTaskSchedule({ mode: 'fixed', timeOfDay: '09:05', weekdays: '3,1,1' }))
    .toEqual({ mode: 'fixed', timeOfDay: '09:05', weekdays: [1, 3] })
  // Every weekday named is the same schedule as none named, and is stored that way.
  expect(readScheduledTaskSchedule({ mode: 'fixed', timeOfDay: '09:05', weekdays: [0, 1, 2, 3, 4, 5, 6] }))
    .toMatchObject({ weekdays: [] })
  expect(readScheduledTaskSchedule({ mode: 'interval', everyMinutes: '15' })).toEqual({ mode: 'interval', everyMs: 900_000 })
  expect(readScheduledTaskSchedule({ mode: 'interval', everyMinutes: '0.5' })).toEqual({ error: 'interval' })
  expect(readScheduledTaskSchedule({ mode: 'interval', everyMinutes: 'soon' })).toEqual({ error: 'interval' })
  expect(readScheduledTaskSchedule({ mode: 'fixed', timeOfDay: '24:00' })).toEqual({ error: 'time-of-day' })
  expect(readScheduledTaskSchedule({ mode: 'fixed', timeOfDay: '09:05', weekdays: '9' })).toEqual({ error: 'weekdays' })
  expect(readScheduledTaskSchedule({ mode: 'daily', timeOfDay: '09:05' })).toEqual({ error: 'mode' })
  expect(readScheduledTaskSchedule({ mode: 'once', runAt: '2026-13-01T09:00' })).toEqual({ error: 'run-at' })
  expect(readScheduledTaskSchedule({ mode: 'once', runAt: '2026-01-01T09:00:00Z' })).toEqual({ error: 'run-at' })
  // A day the calendar does not have is a malformed value, not an hour a zone
  // skips, so it is not reported as one.
  expect(readScheduledTaskSchedule({ mode: 'once', runAt: '2026-02-30T09:00' })).toEqual({ error: 'run-at' })

  const zone = process.env.TZ
  try {
    process.env.TZ = 'America/New_York'
    // A time entered without an offset is the host's own clock time.
    expect(readLocalDateTime('2026-06-01T09:00')).toBe(Date.parse('2026-06-01T13:00:00Z'))
    expect(writeLocalDateTime(Date.parse('2026-06-01T13:00:00Z'))).toBe('2026-06-01T09:00')
    // The hour the clocks skip has no instant to fire in, so it is refused rather
    // than moved an hour without saying so.
    expect(readLocalDateTime('2026-03-08T02:30')).toBeNull()
    expect(readScheduledTaskSchedule({ mode: 'once', runAt: '2026-03-08T02:30' })).toEqual({ error: 'run-at-missing' })
    // The hour that repeats when the clocks go back has two, and this takes the
    // first: 01:30 on the way out of daylight time, not on the way back in.
    expect(readLocalDateTime('2026-11-01T01:30')).toBe(Date.parse('2026-11-01T05:30:00Z'))
    expect(readLocalDateTime('2026-11-01T01:30')).not.toBe(Date.parse('2026-11-01T06:30:00Z'))
    const fixed = readScheduledTaskSchedule({ mode: 'fixed', timeOfDay: '01:30' })
    expect(nextScheduledTaskAt(fixed as never, Date.parse('2026-11-01T04:00:00Z')))
      .toBe(Date.parse('2026-11-01T05:30:00Z'))
  }
  finally {
    if (zone === undefined) delete process.env.TZ
    else process.env.TZ = zone
  }

  // A webhook task waits to be called, so nothing is owed; a single run that has
  // passed is owed nothing either.
  const now = Date.parse('2026-06-01T12:00:00Z')
  expect(nextScheduledTaskAt({ mode: 'webhook' }, now)).toBeNull()
  expect(nextScheduledTaskAt({ mode: 'once', runAt: now - 1 }, now)).toBeNull()
  expect(nextScheduledTaskAt({ mode: 'once', runAt: now + 1000 }, now)).toBe(now + 1000)
  expect(nextScheduledTaskAt({ mode: 'interval', everyMs: 60_000 }, now)).toBe(now + 60_000)
  // A fixed time missed by more than ten minutes is let go rather than fired
  // late. An interval has no hour of the day to be late for.
  expect(shouldFireScheduledTask({ mode: 'fixed', timeOfDay: '09:00', weekdays: [] }, now - 60_000, now)).toBe(true)
  expect(shouldFireScheduledTask({ mode: 'fixed', timeOfDay: '09:00', weekdays: [] }, now - 11 * 60_000, now)).toBe(false)
  expect(shouldFireScheduledTask({ mode: 'interval', everyMs: 60_000 }, now - 60 * 60_000, now)).toBe(true)
  expect(shouldFireScheduledTask({ mode: 'webhook' }, now - 1000, now)).toBe(false)
})

it('saves a prompt against a schedule, lists it, pauses it and removes it', async () => {
  await withRunner(async (runner) => {
    const saved = runner.saveScheduledTask(1, save)
    expect(saved).toMatchObject({ task: { title: 'Morning triage', enabled: true, schedule: { mode: 'fixed', timeOfDay: '09:05' } } })
    const id = 'task' in saved ? saved.task.id : ''
    expect(id).toMatch(/^[\da-f]{8}-/u)
    expect('task' in saved && saved.task.nextAt).toMatch(/^\d{4}-/u)
    expect('task' in saved && saved.task.lastFiredAt).toBeNull()

    expect(runner.listScheduledTasks(1).tasks).toHaveLength(1)
    // A task belongs to the profile it was saved in.
    expect(runner.listScheduledTasks(2).tasks).toEqual([])

    // An edit addresses the task it is editing; a save for a task that is not
    // there is refused rather than inserted under a new id.
    expect(runner.saveScheduledTask(1, { ...save, id, prompt: 'Summarise what landed and open the diffs.' }))
      .toMatchObject({ task: { id, prompt: 'Summarise what landed and open the diffs.' } })
    expect(runner.saveScheduledTask(1, { ...save, id: crypto.randomUUID() })).toEqual({ error: 'missing' })
    expect(runner.saveScheduledTask(1, { ...save, id: 'report' })).toEqual({ error: 'id' })
    expect(runner.saveScheduledTask(1, { ...save, title: ' ' })).toEqual({ error: 'title' })
    expect(runner.saveScheduledTask(1, { ...save, prompt: '' })).toEqual({ error: 'prompt' })
    expect(runner.saveScheduledTask(1, { ...save, project: 'main' })).toEqual({ error: 'project' })
    expect(runner.listScheduledTasks(1).tasks).toHaveLength(1)

    // A paused task is owed no firing at all, so it keeps no next time.
    expect(runner.setScheduledTaskEnabled(1, id, false)).toMatchObject({ task: { enabled: false, nextAt: null } })
    expect(runner.setScheduledTaskEnabled(1, id, true)).toMatchObject({ task: { enabled: true } })
    expect('task' in runner.setScheduledTaskEnabled(1, id, true)).toBe(true)
    expect(runner.setScheduledTaskEnabled(1, crypto.randomUUID(), true)).toEqual({ error: 'missing' })
    expect(runner.setScheduledTaskEnabled(1, id, 'yes')).toEqual({ error: 'id' })

    // A webhook task is saved with no next time: it waits for its address.
    const hook = runner.saveScheduledTask(1, { title: 'On push', prompt: 'Review the push.', mode: 'webhook' })
    expect(hook).toMatchObject({ task: { nextAt: null, schedule: { mode: 'webhook' } } })
    expect(runner.listScheduledTasks(1).tasks).toHaveLength(2)

    expect(runner.removeScheduledTask(1, id)).toEqual({ id })
    expect(runner.removeScheduledTask(1, id)).toEqual({ error: 'missing' })
    expect(runner.removeScheduledTask(1, 'report')).toEqual({ error: 'id' })
    expect(runner.listScheduledTasks(1).tasks).toHaveLength(1)
  })
})

it('answers the task endpoints and keeps a save apart from a pause and a removal', async () => {
  await withRunner(async (runner) => {
    const url = (path: string) => new URL('http://127.0.0.1/workflows' + path)
    const post = (body: unknown) => respondWorkflows(runner, 1, new Request(url('/task'), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }), url('/task'))

    const created = await post(save)
    expect(created.status).toBe(200)
    const task = (await created.json()) as { task: { id: string, enabled: boolean } }
    expect(task.task).toMatchObject({ title: 'Morning triage', enabled: true })

    const listed = await respondWorkflows(runner, 1, new Request(url('/tasks')), url('/tasks'))
    expect(listed.status).toBe(200)
    expect(await listed.json()).toMatchObject({ tasks: [{ id: task.task.id }] })

    // What to do is said, not inferred: a body with no action is refused rather
    // than taken for a save.
    expect((await post({ title: 'x', prompt: 'y', mode: 'webhook' })).status).toBe(400)
    expect((await post({ action: 'save', ...save, mode: 'nope' })).status).toBe(400)
    expect((await post({ action: 'enable', id: task.task.id, enabled: false })).status).toBe(200)
    expect(runner.listScheduledTasks(1).tasks[0]).toMatchObject({ enabled: false })
    expect((await post({ action: 'enable', id: crypto.randomUUID(), enabled: false })).status).toBe(404)
    expect((await post({ action: 'remove', id: crypto.randomUUID() })).status).toBe(404)
    expect((await post({ action: 'remove', id: task.task.id })).status).toBe(200)
    expect(runner.listScheduledTasks(1).tasks).toEqual([])

    // A read is a GET and a write is a POST, like the rest of this surface.
    const get = new Request(url('/task'))
    expect((await respondWorkflows(runner, 1, get, url('/task'))).status).toBe(405)
    const write = new Request(url('/tasks'), { method: 'POST' })
    expect((await respondWorkflows(runner, 1, write, url('/tasks'))).status).toBe(405)
  })
})

it('fires a due task into a thread carrying its prompt, and only once', async () => {
  await withRunner(async (runner, directory, agents) => {
    const saved = runner.saveScheduledTask(1, {
      action: 'save', title: 'Hourly sweep', prompt: 'Check the queue.', mode: 'interval', everyMinutes: '60',
    })
    const id = 'task' in saved ? saved.task.id : ''
    const missed = runner.saveScheduledTask(1, { ...save, title: 'Missed triage' })
    const missedId = 'task' in missed ? missed.task.id : ''

    // Stand in for the time passing: the interval is due, and the fixed time was
    // due while the host was off.
    const db = new Database(join(directory, 'state.sqlite'))
    try {
      db.query('UPDATE harness_scheduled_tasks SET next_at = ? WHERE id = ?').run(Date.now() - 1000, id)
      db.query('UPDATE harness_scheduled_tasks SET next_at = ? WHERE id = ?').run(Date.now() - 11 * 60_000, missedId)
    }
    finally {
      db.close()
    }

    runner.wake()
    await settle(() => agents.prepared.length > 0)
    expect(agents.prepared).toHaveLength(1)
    expect(agents.prepared[0]).toMatchObject({ profile: 1, title: 'Hourly sweep', brief: 'Check the queue.' })
    expect(agents.prepared[0]!.key).toContain(id)
    expect(agents.launches()).toBe(1)

    const tasks = runner.listScheduledTasks(1)
    const fired = tasks.tasks.find(item => item.id === id)!
    // The thread is recorded on the task, so a run can be traced back to it.
    expect(fired.lastSessionId).toBe(100)
    expect(fired.lastFiredAt).not.toBeNull()
    expect(Date.parse(fired.nextAt!)).toBeGreaterThan(Date.now())

    // The fixed time the host was off for is let go rather than fired late. Its
    // next time moves on, and it does not read as having run.
    const skipped = tasks.tasks.find(item => item.id === missedId)!
    expect(skipped.lastFiredAt).toBeNull()
    expect(skipped.lastSessionId).toBeNull()
    expect(Date.parse(skipped.nextAt!)).toBeGreaterThan(Date.now())

    // The claim moved the row on, so scanning again does not fire it a second time.
    runner.wake()
    await settle(() => agents.prepared.length > 1)
    expect(agents.prepared).toHaveLength(1)

    // A paused task is passed over even when its time has come.
    const paused = runner.saveScheduledTask(1, {
      action: 'save', title: 'Paused sweep', prompt: 'Check nothing.', mode: 'interval', everyMinutes: '60',
    })
    const pausedId = 'task' in paused ? paused.task.id : ''
    const second = new Database(join(directory, 'state.sqlite'))
    try {
      second.query('UPDATE harness_scheduled_tasks SET next_at = ?, enabled = 0 WHERE id = ?').run(Date.now() - 1000, pausedId)
    }
    finally {
      second.close()
    }
    runner.wake()
    await settle(() => agents.prepared.length > 1)
    expect(agents.prepared).toHaveLength(1)
  })
})

it('saves, edits, pauses and removes a task from the Tasks page', async () => {
  await withRunner(async (runner) => {
    const state = profileState()
    const query = new URLSearchParams({ view: 'workspace', profile: '1', page: 'tasks' })
    const empty = workflowWorkspace(runner, state, 1, query)
    expect(empty.mode).toBe('tasks')
    expect(empty.tasks).toEqual([])
    expect(empty.taskForm).toMatchObject({ id: '', mode: 'fixed', timeOfDay: '09:00', enabled: true })
    // Every day starts checked, which is the same schedule as naming no day.
    expect(empty.taskWeekdays.filter(day => day.checked)).toHaveLength(7)
    expect(empty.taskSubmit).toBe('Add task')

    const post = (values: Record<string, string>) => workflowForm(runner, 1, new Request('http://127.0.0.1/workflows/action', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(values).toString(),
    }), query)

    const saved = await post({ action: 'task', title: 'Morning triage', prompt: 'Summarise overnight.', mode: 'fixed', timeOfDay: '09:05', enabled: '1' })
    expect(saved.response?.status).toBe(303)
    expect(saved.response?.headers.get('location')).toContain('notice=task-saved')

    const listed = workflowWorkspace(runner, state, 1, query)
    expect(listed.tasks).toHaveLength(1)
    const row = listed.tasks[0]!
    expect(row).toMatchObject({ title: 'Morning triage', prompt: 'Summarise overnight.', state: '', editLabel: 'Edit' })
    // A fixed time says which clock it is read against, because the field that
    // sent it carried no zone.
    expect(row.cadence).toBe('Daily at 09:05 (' + listed.taskZone + ')')
    expect(row.next).not.toBe('')
    // Nothing has fired yet, so there is no thread to open.
    expect(row.threadHref).toBe('')

    // Opening a task for editing fills the form from what was stored.
    const editing = workflowWorkspace(runner, state, 1, new URLSearchParams({ ...Object.fromEntries(query), task: row.id }))
    expect(editing.taskForm).toMatchObject({ id: row.id, title: 'Morning triage', mode: 'fixed', timeOfDay: '09:05' })
    expect(editing.taskSubmit).toBe('Save task')
    expect(editing.tasks[0]).toMatchObject({ editing: true, editLabel: 'Stop editing' })

    // An edited task is the same task, and a chosen set of days is kept.
    const edited = await post({ action: 'task', task: row.id, title: 'Morning triage', prompt: 'Summarise overnight and open the diffs.',
      mode: 'fixed', timeOfDay: '09:05', weekdays: '1', enabled: '1' })
    expect(edited.response?.headers.get('location')).toContain('notice=task-saved')
    const after = workflowWorkspace(runner, state, 1, query)
    expect(after.tasks).toHaveLength(1)
    expect(after.tasks[0]).toMatchObject({ id: row.id, prompt: 'Summarise overnight and open the diffs.' })
    expect(after.tasks[0]!.cadence).toBe('Mon at 09:05 (' + after.taskZone + ')')

    // A refused save comes back as the page with the fields still in it, so a
    // long prompt is not lost to a validation message.
    const refused = await post({ action: 'task', title: 'Single run', prompt: 'Run once.', mode: 'once', runAt: 'tomorrow' })
    expect(refused.response).toBeUndefined()
    expect(refused.page).toBe('tasks')
    expect(refused.taskDraft).toMatchObject({ title: 'Single run', prompt: 'Run once.', mode: 'once', runAt: 'tomorrow' })
    const shown = workflowWorkspace(runner, state, 1, query, undefined, undefined, refused.taskDraft)
    expect(shown.taskForm.message).toBe('Enter a date and time for the single run.')
    expect(shown.taskForm.prompt).toBe('Run once.')
    expect(shown.tasks).toHaveLength(1)

    // An unchecked box sends nothing, which saves a task that is paused.
    const paused = await post({ action: 'task', title: 'Later', prompt: 'Not yet.', mode: 'interval', everyMinutes: '30' })
    expect(paused.response?.headers.get('location')).toContain('notice=task-saved')
    const withPaused = workflowWorkspace(runner, state, 1, query)
    const later = withPaused.tasks.find(task => task.title === 'Later')!
    expect(later).toMatchObject({ state: 'Paused', cadence: 'Every 30 minutes', next: '', enableLabel: 'Resume task' })

    const resumed = await post({ action: 'task-enable', task: later.id, enabled: '1' })
    expect(resumed.response?.headers.get('location')).toContain('notice=task-resumed')
    expect(workflowWorkspace(runner, state, 1, query).tasks.find(task => task.id === later.id))
      .toMatchObject({ state: '', enableLabel: 'Pause task' })
    const stopped = await post({ action: 'task-enable', task: later.id, enabled: '' })
    expect(stopped.response?.headers.get('location')).toContain('notice=task-paused')

    const removed = await post({ action: 'task-remove', task: later.id })
    expect(removed.response?.headers.get('location')).toContain('notice=task-removed')
    expect(workflowWorkspace(runner, state, 1, query).tasks).toHaveLength(1)
    // A task that is already gone says so rather than reading as removed again.
    const gone = await post({ action: 'task-remove', task: later.id })
    expect(gone.response?.headers.get('location')).toContain('notice=task-missing')
    expect(workflowWorkspace(runner, state, 1, new URLSearchParams({ ...Object.fromEntries(query), notice: 'task-missing' })).message)
      .toBe('That task is no longer here. Check the list for this profile.')
    // A task addressed with something that is not a task id is a bad request.
    expect((await post({ action: 'task-remove', task: 'report' })).response?.status).toBe(400)
  })
})

it('issues webhook URLs, verifies signatures, filters events, and coalesces duplicate deliveries', async () => {
  await withRunner(async (runner, _directory, agents) => {
    const secret = 'top-secret-hmac-key'
    const saved = runner.saveScheduledTask(1, {
      title: 'Deploy monitor',
      prompt: 'Inspect the latest deployment event.',
      mode: 'webhook',
      driver: 'claude',
      model: 'claude-sonnet-4',
      worktree: 'new',
      webhookSecret: secret,
      deliveryFilter: 'deploy',
      coalesceKey: 'x-deploy-id',
    })
    expect('task' in saved).toBe(true)
    if (!('task' in saved)) return
    expect(saved.task.webhookPath).toMatch(/^\/api\/hooks\/st-[\da-f]{64}\/[A-Z\da-z_-]{43}$/u)
    expect(saved.task.hasWebhookSecret).toBe(true)
    expect(saved.task.model).toBe('claude-sonnet-4')
    expect(saved.task.worktree).toBe('new')

    const hookUrl = new URL('http://127.0.0.1' + saved.task.webhookPath!)
    const body = JSON.stringify({ sha: 'abc123', status: 'ok' })
    const sig = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex')

    expect(verifyScheduledTaskSignature(secret, body, { 'x-harness-signature-256': sig })).toBe(true)
    expect(verifyScheduledTaskSignature(secret, body, { 'x-harness-signature-256': 'sha256=' + '0'.repeat(64) })).toBe(false)
    expect(matchesScheduledTaskFilter('deploy', { 'x-harness-event': 'deploy' })).toBe(true)
    expect(matchesScheduledTaskFilter('x-env=prod', { 'x-env': 'prod' })).toBe(true)
    expect(matchesScheduledTaskFilter('x-env=prod', { 'x-env': 'staging' })).toBe(false)

    // Missing signature is rejected with 401.
    const unsigned = await respondWorkflowWebhook(runner, new Request(hookUrl, {
      method: 'POST', headers: { 'x-harness-event': 'deploy' }, body,
    }), hookUrl, true, true)
    expect(unsigned.status).toBe(401)
    expect(agents.prepared).toHaveLength(0)

    // Non-matching event filter is acknowledged without launching a turn.
    const filtered = await respondWorkflowWebhook(runner, new Request(hookUrl, {
      method: 'POST', headers: { 'x-harness-signature-256': sig, 'x-harness-event': 'ping' }, body,
    }), hookUrl, true, true)
    expect(filtered.status).toBe(200)
    expect(await filtered.json()).toMatchObject({ taskId: saved.task.id, filtered: true, sessionId: null })
    expect(agents.prepared).toHaveLength(0)

    // Matching signed webhook fires once with configured driver, model, and worktree.
    const fired = await respondWorkflowWebhook(runner, new Request(hookUrl, {
      method: 'POST',
      headers: { 'x-harness-signature-256': sig, 'x-harness-event': 'deploy', 'x-deploy-id': 'dep-42' },
      body,
    }), hookUrl, true, true)
    expect(fired.status).toBe(202)
    expect(await fired.json()).toMatchObject({ taskId: saved.task.id, filtered: false, sessionId: 100, replayed: false })
    expect(agents.prepared).toHaveLength(1)
    expect(agents.prepared[0]!.options).toMatchObject({ driver: 'claude', model: 'claude-sonnet-4', isolate: true })
    expect(agents.prepared[0]!.brief).toContain('Inspect the latest deployment event.')
    expect(agents.prepared[0]!.brief).toContain('abc123')

    // Replayed delivery with the same coalesce header returns the existing session without re-firing.
    const replayed = await respondWorkflowWebhook(runner, new Request(hookUrl, {
      method: 'POST',
      headers: { 'x-harness-signature-256': sig, 'x-harness-event': 'deploy', 'x-deploy-id': 'dep-42' },
      body,
    }), hookUrl, true, true)
    expect(replayed.status).toBe(202)
    expect(await replayed.json()).toMatchObject({ taskId: saved.task.id, sessionId: 100, replayed: true })
    expect(agents.prepared).toHaveLength(1)

    // Pausing the task disables webhook firing.
    runner.setScheduledTaskEnabled(1, saved.task.id, false)
    const paused = await respondWorkflowWebhook(runner, new Request(hookUrl, {
      method: 'POST',
      headers: { 'x-harness-signature-256': sig, 'x-harness-event': 'deploy', 'x-deploy-id': 'dep-43' },
      body,
    }), hookUrl, true, true)
    expect(paused.status).toBe(404)
  })
})

it('passes thread continuation and checkout strategy when firing scheduled tasks', async () => {
  await withRunner(async (runner, directory, agents) => {
    const saved = runner.saveScheduledTask(1, {
      title: 'Follow up existing thread',
      prompt: 'Check build status again.',
      mode: 'interval',
      everyMinutes: '10',
      threadId: 77,
    })
    expect('task' in saved).toBe(true)
    if (!('task' in saved)) return

    const db = new Database(join(directory, 'state.sqlite'))
    try {
      db.query('UPDATE harness_scheduled_tasks SET next_at = ? WHERE id = ?').run(Date.now() - 1000, saved.task.id)
    }
    finally {
      db.close()
    }

    runner.wake()
    await settle(() => agents.prepared.length > 0)
    expect(agents.prepared).toHaveLength(1)
    expect(agents.prepared[0]!.options).toEqual({ brief: 'Check build status again.', thread: { sessionId: 77 } })
  })
})

const makeDue = (directory: string, id: string) => {
  const db = new Database(join(directory, 'state.sqlite'))
  try { db.query('UPDATE harness_scheduled_tasks SET next_at = ? WHERE id = ?').run(Date.now() - 1000, id) }
  finally { db.close() }
}

it('says why a firing started nothing, and clears it once one starts', async () => {
  await withRunner(async (runner, directory, agents) => {
    const saved = runner.saveScheduledTask(1, { title: 'Sweep', prompt: 'Check the queue.', mode: 'interval', everyMinutes: '60' })
    if (!('task' in saved)) throw new Error('The task was not saved.')
    const { id } = saved.task
    const task = () => runner.listScheduledTasks(1).tasks[0]!
    const { prepare } = agents.runtime
    agents.runtime.prepare = async () => { throw new Error('Trust this project first.') }
    makeDue(directory, id)
    runner.wake()
    await settle(() => task().problem !== null)
    expect(task().problem).toBe('Could not start: Trust this project first.')
    expect(task().problemAt).not.toBeNull()
    expect(agents.prepared).toHaveLength(0)

    agents.runtime.prepare = prepare
    makeDue(directory, id)
    runner.wake()
    await settle(() => task().lastSessionId !== null)
    expect(task()).toMatchObject({ problem: null, problemAt: null, lastSessionId: 100 })
  })
})

it('skips a firing while the previous run is still working', async () => {
  const state = profileState()
  const directory = mkdtempSync(join(tmpdir(), 'harness-scheduled-tasks-'))
  const file = join(directory, 'report.ts')
  writeFileSync(file, definition)
  const agents = fakeAgents()
  const runner = await WorkflowRunner.open(file, join(directory, 'state.sqlite'), () => state, agents.runtime)
  try {
    const saved = runner.saveScheduledTask(1, { title: 'Sweep', prompt: 'Check the queue.', mode: 'interval', everyMinutes: '60' })
    if (!('task' in saved)) throw new Error('The task was not saved.')
    const task = () => runner.listScheduledTasks(1).tasks[0]!
    makeDue(directory, saved.task.id)
    runner.wake()
    await settle(() => task().lastSessionId === 100)
    const session = { id: 100, state: 'running' }
    state.sessions.set(100, session as never)
    makeDue(directory, saved.task.id)
    runner.wake()
    await settle(() => task().problem !== null)
    expect(task().problem).toContain('previous run was still working')
    expect(Date.parse(task().nextAt!)).toBeGreaterThan(Date.now())
    expect(agents.prepared).toHaveLength(1)

    session.state = 'idle'
    makeDue(directory, saved.task.id)
    runner.wake()
    await settle(() => task().lastSessionId === 101)
    expect(task()).toMatchObject({ lastSessionId: 101, problem: null })
  }
  finally {
    await runner.stop()
    rmSync(directory, { recursive: true, force: true })
  }
})

it('filters a webhook by its body and accepts a retry after a failed start', async () => {
  await withRunner(async (runner, _directory, agents) => {
    const saved = runner.saveScheduledTask(1, { title: 'Triage', prompt: 'Look.', mode: 'webhook', deliveryFilter: 'body.issue.state=open' })
    if (!('task' in saved)) throw new Error('The task was not saved.')
    const url = new URL('http://127.0.0.1' + saved.task.webhookPath!)
    const deliver = (body: string, headers: Record<string, string> = {}) => respondWorkflowWebhook(runner, new Request(url, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body,
    }), url, true, true)
    const open = JSON.stringify({ issue: { state: 'open' } })
    expect(await (await deliver(JSON.stringify({ issue: { state: 'closed' } }))).json()).toMatchObject({ filtered: true })
    expect(await (await deliver('not json')).json()).toMatchObject({ filtered: true })
    expect(await (await deliver(open)).json()).toMatchObject({ filtered: false, sessionId: 100 })
    expect(await (await deliver(new URLSearchParams({ payload: open }).toString(), { 'content-type': 'application/x-www-form-urlencoded' })).json())
      .toMatchObject({ filtered: false, sessionId: 101 })

    const { prepare } = agents.runtime
    agents.runtime.prepare = async () => { throw new Error('No agent.') }
    const failed = await deliver(open, { 'x-github-delivery': 'one' })
    expect([failed.status, failed.headers.get('retry-after')]).toEqual([503, '60'])
    expect(runner.listScheduledTasks(1).tasks[0]!.problem).toBe('Could not start: No agent.')
    agents.runtime.prepare = prepare
    expect(await (await deliver(open, { 'x-github-delivery': 'one' })).json()).toMatchObject({ replayed: false, sessionId: 102 })
    expect(await (await deliver(open, { 'x-github-delivery': 'one' })).json()).toMatchObject({ replayed: true, sessionId: 102 })
  })
})
