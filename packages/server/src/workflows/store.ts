import type { LoadedWorkflow, WorkflowInvocationOutcome, WorkflowIssue, WorkflowOutcome } from './definitions'
import type { WorkflowJson } from './signals'
import type { WorkflowSchedule } from './schedules'
import type { WorkflowTrackerItem, WorkflowTrackerTrigger } from './tracker-triggers'
import { Database } from 'bun:sqlite'
import { hashToken, mintToken } from '../access'
import { WorkflowAgentStore } from './agent-store'
import { WorkflowCleanupStore } from './cleanup-store'
import { nextScheduleAt, shouldFireSchedule } from './schedules'
import { ScheduledTaskStore } from './scheduled-task-store'
import { sleepName, WorkflowWaitStore } from './wait-store'

export type WorkflowStatus = 'running' | 'waiting' | 'paused' | 'completed' | 'cancelled' | 'stopped' | 'skipped'

type RunRow = {
  id: string
  profile: number
  name: string
  version: number
  revision: string
  title: string
  start_key: string
  payload: string
  status: WorkflowStatus
  detail: string | null
  result: string | null
  started_at: number
  updated_at: number
  ended_at: number | null
  pauses: number
  resumes_at: number | null
  parent_run_id?: string | null
  cleanup_status?: 'waiting' | 'running' | 'failed' | 'completed' | null
  cleanup_next_at?: number | null
}

type StepRow = {
  name: string
  status: 'running' | 'failed' | 'completed'
  attempts: number
  retries: number
  retry_at: number | null
  retry_state: string | null
  result: string | null
  detail: string | null
  started_at: number
  ended_at: number | null
}

type RunDefinition = Pick<LoadedWorkflow, 'name' | 'version' | 'revision' | 'onEnd'>
type BodyOutcome = Exclude<WorkflowOutcome, 'cancelled'>
type TrackerCursor = { scope: string, since: number, activated_at: number }

// Tracker indexes can expose a newer item before an older one. IDs still deduplicate overlapping scans.
function trackerFloor(cursor: TrackerCursor) {
  return Math.max(cursor.activated_at, cursor.since - 5 * 60_000)
}

type IssueIntent = { target: string, scope: string, intent: string }
export function presentRun(row: RunRow) {
  const schedule = /^\nscheduled:([^:]+):/u.exec(row.start_key)
  const webhook = /^\nwebhook:([^:]+):/u.exec(row.start_key)
  const sleepingOn = row.status === 'waiting' ? sleepName(row.detail) : null
  const tracker = /^\ntracker:([^:]+):/u.exec(row.start_key)
  return {
    ...(tracker && { tracker: { id: tracker[1]!, ...trackerReference(JSON.parse(row.payload)) } }),
    ...(schedule && { schedule: { id: schedule[1]!, ...(JSON.parse(row.payload) as { scheduledAt: string }) } }),
    ...(webhook && { webhook: { name: webhook[1]! } }),
    ...(row.parent_run_id && { parentRunId: row.parent_run_id }),
    ...(row.cleanup_status && { cleanup: { status: row.cleanup_status,
      retryAt: row.cleanup_status === 'failed' && row.cleanup_next_at != null ? new Date(row.cleanup_next_at).toISOString() : null,
    } }),
    ...(sleepingOn && { sleepingOn }),
    runId: row.id, workflow: row.name, version: row.version, title: row.title, status: row.status,
    detail: sleepingOn ? null : row.detail,
    pauses: row.pauses, resumesAt: row.resumes_at === null ? null : new Date(row.resumes_at).toISOString(),
    result: row.result === null ? null : JSON.parse(row.result) as unknown,
    startedAt: new Date(row.started_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString(),
    endedAt: row.ended_at === null ? null : new Date(row.ended_at).toISOString(),
  }
}

function trackerReference(item: WorkflowTrackerItem) {
  const { kind, tracker, url, displayKey, title } = item
  return { kind, tracker, url, displayKey, title }
}

export class WorkflowStore {
  private readonly db: Database
  readonly waits: WorkflowWaitStore
  readonly agents: WorkflowAgentStore
  readonly tasks: ScheduledTaskStore
  private readonly cleanup: WorkflowCleanupStore

  constructor(databasePath: string) {
    this.db = new Database(databasePath)
    this.db.exec('PRAGMA busy_timeout = 1000')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS harness_workflow_runs (
        id TEXT PRIMARY KEY, profile INTEGER NOT NULL, name TEXT NOT NULL, version INTEGER NOT NULL, revision TEXT NOT NULL,
        start_key TEXT NOT NULL, payload TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL,
        detail TEXT, result TEXT, started_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        ended_at INTEGER, owner TEXT, lease_until INTEGER, pauses INTEGER NOT NULL DEFAULT 0, resumes_at INTEGER,
        UNIQUE (profile, name, start_key)
      );
      CREATE INDEX IF NOT EXISTS harness_workflow_run_status ON harness_workflow_runs (status, lease_until);
      CREATE TABLE IF NOT EXISTS harness_workflow_children (
        parent_run_id TEXT NOT NULL, wait_name TEXT NOT NULL, child_run_id TEXT NOT NULL UNIQUE, project_id INTEGER,
        PRIMARY KEY (parent_run_id, wait_name)
      );
      CREATE TABLE IF NOT EXISTS harness_workflow_schedule_cursors (
        key TEXT PRIMARY KEY, name TEXT NOT NULL, due_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS harness_workflow_schedule_pauses (
        key TEXT PRIMARY KEY, name TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS harness_workflow_tracker_cursors (
        key TEXT PRIMARY KEY, name TEXT NOT NULL, activated_at INTEGER NOT NULL, since INTEGER NOT NULL, scope TEXT
      );
      CREATE TABLE IF NOT EXISTS harness_workflow_webhook_tokens (
        hook_id TEXT PRIMARY KEY, token TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS harness_workflow_webhook_starts (
        hook_id TEXT NOT NULL, started_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS harness_workflow_webhook_start_time
        ON harness_workflow_webhook_starts (hook_id, started_at);
      CREATE TABLE IF NOT EXISTS harness_workflow_steps (
        run_id TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL,
        result TEXT, detail TEXT, started_at INTEGER NOT NULL, ended_at INTEGER,
        retries INTEGER NOT NULL DEFAULT 0, retry_at INTEGER, retry_state TEXT,
        PRIMARY KEY (run_id, name)
      );
      CREATE TABLE IF NOT EXISTS harness_workflow_issue_intents (
        run_id TEXT NOT NULL, step TEXT NOT NULL, position INTEGER NOT NULL,
        target TEXT NOT NULL, scope TEXT NOT NULL, intent TEXT NOT NULL, result TEXT,
        PRIMARY KEY (run_id, step, position)
      );
    `)
    this.db.transaction(() => {
      const columns = new Set(this.db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('harness_workflow_runs')").all().map(row => row.name))
      if (!columns.has('pauses')) this.db.exec('ALTER TABLE harness_workflow_runs ADD COLUMN pauses INTEGER NOT NULL DEFAULT 0')
      if (!columns.has('resumes_at')) this.db.exec('ALTER TABLE harness_workflow_runs ADD COLUMN resumes_at INTEGER')
      const stepColumns = new Set(this.db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('harness_workflow_steps')").all().map(row => row.name))
      if (!stepColumns.has('retries')) this.db.exec('ALTER TABLE harness_workflow_steps ADD COLUMN retries INTEGER NOT NULL DEFAULT 0')
      if (!stepColumns.has('retry_at')) this.db.exec('ALTER TABLE harness_workflow_steps ADD COLUMN retry_at INTEGER')
      if (!stepColumns.has('retry_state')) this.db.exec('ALTER TABLE harness_workflow_steps ADD COLUMN retry_state TEXT')
      this.db.exec(`CREATE INDEX IF NOT EXISTS harness_workflow_resume_due ON harness_workflow_runs (resumes_at)
        WHERE status = 'paused' AND resumes_at IS NOT NULL`)
    }).immediate()
    this.waits = new WorkflowWaitStore(this.db, (id, owner, now) => this.owns(id, owner, now))
    this.agents = new WorkflowAgentStore(this.db, this.waits, (id, owner, now) => this.owns(id, owner, now))
    this.cleanup = new WorkflowCleanupStore(this.db)
    this.tasks = new ScheduledTaskStore(this.db)
  }

  findStart(profile: number, name: string, key: string) {
    return this.db.query<RunRow, [number, string, string]>(
      'SELECT * FROM harness_workflow_runs WHERE profile = ? AND name = ? AND start_key = ?',
    ).get(profile, name, key)
  }

  private insertRun(profile: number, definition: RunDefinition, key: string, payload: string, now: number) {
    const id = crypto.randomUUID()
    const { name, version, revision } = definition
    this.db.query(`INSERT INTO harness_workflow_runs
      (id, profile, name, version, revision, start_key, payload, title, status, started_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?)`).run(id, profile, name, version, revision, key, payload, name, now, now)
    if (definition.onEnd) this.cleanup.arm(id)
    return id
  }

  start(profile: number, definition: RunDefinition, key: string, payload: string, now: number) {
    return this.db.transaction(() => {
      const existing = this.findStart(profile, definition.name, key)
      if (existing) return { row: existing, replayed: true }
      const id = this.insertRun(profile, definition, key, payload, now)
      return { row: this.run(profile, id)!, replayed: false }
    }).immediate()
  }

  startChild(parent: { id: string, profile: number, owner: string, projectId?: number },
    name: string, definition: RunDefinition | undefined, key: string, payload: string, now: number,
  ) {
    return this.db.transaction(() => {
      if (!this.owns(parent.id, parent.owner, now)) return 'lost'
      const prior = this.db.query(`SELECT 1 FROM harness_workflow_children
        WHERE parent_run_id = ? AND wait_name = ?`).get(parent.id, name)
      if (prior) return 'started'
      if (!definition) return 'unavailable'
      const startKey = '\nchild:' + parent.id + ':' + key
      if (this.findStart(parent.profile, definition.name, startKey)) return 'conflict'
      const childId = this.insertRun(parent.profile, definition, startKey, payload, now)
      this.db.query(`INSERT INTO harness_workflow_children (parent_run_id, wait_name, child_run_id, project_id)
        VALUES (?, ?, ?, ?)`).run(parent.id, name, childId, parent.projectId ?? null)
      this.waits.openChild(parent.id, name, parent.profile, now)
      return 'started'
    }).immediate()
  }

  webhookToken(hookId: string) {
    const read = this.db.query<{ token: string }, [string]>('SELECT token FROM harness_workflow_webhook_tokens WHERE hook_id = ?')
    return this.db.transaction(() => {
      const existing = read.get(hookId)
      if (existing) return existing.token
      const token = mintToken()
      this.db.query('INSERT INTO harness_workflow_webhook_tokens (hook_id, token) VALUES (?, ?)').run(hookId, token)
      return token
    }).immediate()
  }

  startWebhook(profile: number, definition: RunDefinition, hook: { id: string, name: string }, key: string, payload: string, now: number) {
    const startKey = '\nwebhook:' + hook.name + ':' + key
    return this.db.transaction(() => {
      const existing = this.findStart(profile, definition.name, startKey)
      if (existing) return { runId: existing.id }
      this.db.query('DELETE FROM harness_workflow_webhook_starts WHERE hook_id = ? AND started_at <= ?')
        .run(hook.id, now - 60_000)
      const usage = this.db.query<{ count: number }, [string]>('SELECT COUNT(*) AS count FROM harness_workflow_webhook_starts WHERE hook_id = ?')
        .get(hook.id)!
      if (usage.count >= 60) return { error: 'rate_limited' as const }
      const runId = this.insertRun(profile, definition, startKey, payload, now)
      this.db.query('INSERT INTO harness_workflow_webhook_starts (hook_id, started_at) VALUES (?, ?)').run(hook.id, now)
      return { runId }
    }).immediate()
  }

  keepSchedules(keys: string[], loadedNames?: string[]) {
    const scope = loadedNames ? JSON.stringify(loadedNames) : null
    this.db.query(`DELETE FROM harness_workflow_schedule_cursors
      WHERE key NOT IN (SELECT value FROM json_each(?))
        AND (? IS NULL OR name IN (SELECT value FROM json_each(?)))`).run(JSON.stringify(keys), scope, scope)
  }

  /**
   * Only pauses are stored. A schedule with no row follows what its definition
   * says, so a workflow file written before this existed, and one whose author
   * disabled a schedule in code, both still mean what they meant.
   */
  pausedSchedules() {
    return new Set(this.db.query<{ key: string }, []>('SELECT key FROM harness_workflow_schedule_pauses').all().map(row => row.key))
  }

  /**
   * Pausing drops the pending due time with it. Resuming then starts the clock
   * again from the moment it is resumed, rather than firing everything the
   * schedule would have run while nobody wanted it to.
   */
  setSchedulePaused(pauseKey: string, firingKey: string, name: string, paused: boolean) {
    this.db.transaction(() => {
      if (!paused) {
        this.db.query('DELETE FROM harness_workflow_schedule_pauses WHERE key = ?').run(pauseKey)
        return
      }
      this.db.query('INSERT INTO harness_workflow_schedule_pauses (key, name) VALUES (?, ?) ON CONFLICT (key) DO NOTHING')
        .run(pauseKey, name)
      this.db.query('DELETE FROM harness_workflow_schedule_cursors WHERE key = ?').run(firingKey)
    }).immediate()
  }

  keepSchedulePauses(keys: string[], loadedNames?: string[]) {
    const scope = loadedNames ? JSON.stringify(loadedNames) : null
    this.db.query(`DELETE FROM harness_workflow_schedule_pauses
      WHERE key NOT IN (SELECT value FROM json_each(?))
        AND (? IS NULL OR name IN (SELECT value FROM json_each(?)))`).run(JSON.stringify(keys), scope, scope)
  }

  scheduleDue(key: string) {
    return this.db.query<{ due_at: number }, [string]>('SELECT due_at FROM harness_workflow_schedule_cursors WHERE key = ?')
      .get(key)?.due_at
  }

  scanSchedule(key: string, definition: RunDefinition, schedule: WorkflowSchedule, now: number) {
    const due = this.scheduleDue(key)
    if (due !== undefined && due > now) return
    this.db.transaction(() => {
      const next = nextScheduleAt(schedule, now)
      if (due === undefined) {
        this.db.query(`INSERT INTO harness_workflow_schedule_cursors (key, name, due_at)
          VALUES (?, ?, ?) ON CONFLICT (key) DO NOTHING`)
          .run(key, definition.name, next)
        return
      }
      const advanced = this.db.query('UPDATE harness_workflow_schedule_cursors SET due_at = ? WHERE key = ? AND due_at = ?')
        .run(next, key, due).changes
      if (!advanced || !shouldFireSchedule(schedule, due, now)) return
      // Manual requests reject control characters, so their keys cannot collide.
      const startKey = '\nscheduled:' + schedule.id + ':' + crypto.randomUUID()
      this.insertRun(schedule.profile, definition, startKey, JSON.stringify({ scheduledAt: new Date(due).toISOString() }), now)
    }).immediate()
  }

  registerTrackers(entries: { key: string, name: string }[], loadedNames: string[] | undefined, now: number) {
    const scope = loadedNames ? JSON.stringify(loadedNames) : null
    this.db.transaction(() => {
      this.db.query(`DELETE FROM harness_workflow_tracker_cursors
        WHERE key NOT IN (SELECT value FROM json_each(?))
          AND (? IS NULL OR name IN (SELECT value FROM json_each(?)))`).run(JSON.stringify(entries.map(entry => entry.key)), scope, scope)
      const insert = this.db.query(`INSERT INTO harness_workflow_tracker_cursors (key, name, activated_at, since)
        VALUES (?, ?, ?, ?) ON CONFLICT (key) DO NOTHING`)
      for (const { key, name } of entries) insert.run(key, name, now, now)
    }).immediate()
  }

  bindTracker(key: string, scope: string) {
    return this.db.transaction(() => {
      this.db.query('UPDATE harness_workflow_tracker_cursors SET scope = ? WHERE key = ? AND scope IS NULL').run(scope, key)
      const cursor = this.db.query<TrackerCursor, [string]>('SELECT scope, since, activated_at FROM harness_workflow_tracker_cursors WHERE key = ?').get(key)
      return cursor && { scope: cursor.scope, floor: trackerFloor(cursor) }
    }).immediate()
  }

  acceptTrackerBatch(key: string, scope: string, definition: RunDefinition, trigger: WorkflowTrackerTrigger,
    batch: { rows: WorkflowTrackerItem[], complete: boolean }, now: number) {
    return this.db.transaction(() => {
      const cursor = this.db.query<TrackerCursor, [string, string]>(`SELECT scope, since, activated_at FROM harness_workflow_tracker_cursors
        WHERE key = ? AND scope = ?`).get(key, scope)
      if (!cursor) return
      const floor = trackerFloor(cursor)
      let latest = cursor.since
      const ordered = batch.rows.map(row => ({ row, created: Date.parse(row.createdAt) }))
        .sort((left, right) => left.created - right.created || left.row.number - right.row.number)
      for (const { row, created } of ordered) {
        if (created < floor) continue
        const startKey = '\ntracker:' + trigger.id + ':' + hashToken(key + '\n' + row.url.toLowerCase())
        if (!this.findStart(trigger.profile, definition.name, startKey))
          this.insertRun(trigger.profile, definition, startKey, JSON.stringify(row), now)
        latest = Math.max(latest, created)
      }
      if (batch.complete && latest > cursor.since)
        this.db.query('UPDATE harness_workflow_tracker_cursors SET since = ? WHERE key = ?').run(latest, key)
    }).immediate()
  }

  run(profile: number, id: string) {
    return this.db.query<RunRow, [number, string]>(`SELECT r.*, c.parent_run_id, e.status AS cleanup_status, e.next_at AS cleanup_next_at
      FROM harness_workflow_runs r LEFT JOIN harness_workflow_children c ON c.child_run_id = r.id
      LEFT JOIN harness_workflow_cleanup e ON e.run_id = r.id AND e.outcome IS NOT NULL
      WHERE r.profile = ? AND r.id = ?`).get(profile, id)
  }

  list(profile: number, includeSkipped: boolean) {
    return this.db.query<RunRow, [number, number]>(`SELECT r.*, c.parent_run_id, e.status AS cleanup_status, e.next_at AS cleanup_next_at
      FROM harness_workflow_runs r LEFT JOIN harness_workflow_children c ON c.child_run_id = r.id
      LEFT JOIN harness_workflow_cleanup e ON e.run_id = r.id AND e.outcome IS NOT NULL
      WHERE r.profile = ? AND (? OR r.status != 'skipped')
      ORDER BY r.started_at DESC, r.rowid DESC LIMIT 100`).all(profile, Number(includeSkipped))
  }

  steps(id: string) {
    const steps = this.db.query<StepRow, [string]>(`SELECT name, status, attempts, result, detail, started_at, ended_at, retry_at
      FROM harness_workflow_steps WHERE run_id = ? ORDER BY started_at, rowid`).all(id).map(row => ({
      name: row.name, kind: 'step' as const, status: row.status, attempts: row.attempts, detail: row.detail,
      retryAt: row.retry_at === null ? null : new Date(row.retry_at).toISOString(),
      result: row.result === null ? null : JSON.parse(row.result) as unknown,
      startedAt: new Date(row.started_at).toISOString(), endedAt: row.ended_at === null ? null : new Date(row.ended_at).toISOString(),
    }))
    return [...steps, ...this.waits.history(id), ...this.agents.history(id), ...this.cleanup.history(id)].sort((a, b) => a.startedAt.localeCompare(b.startedAt))
  }

  eligible(now: number, limit: number) {
    return this.db.query<RunRow & { project_id: number | null, cleanup_outcome: WorkflowOutcome | null }, [number, number, number]>(`
      SELECT r.*, c.project_id, e.outcome AS cleanup_outcome
      FROM harness_workflow_runs r LEFT JOIN harness_workflow_children c ON c.child_run_id = r.id
      LEFT JOIN harness_workflow_cleanup e ON e.run_id = r.id
      WHERE (r.lease_until IS NULL OR r.lease_until <= ?)
        AND ((r.status = 'running' AND e.outcome IS NULL) OR (r.status IN ('running', 'cancelled') AND e.next_at <= ?))
      ORDER BY r.started_at, r.rowid LIMIT ?`).all(now, now, limit)
  }

  claim(id: string, owner: string, now: number, leaseUntil: number, cleanup: WorkflowOutcome | null) {
    return this.db.query(`UPDATE harness_workflow_runs SET owner = ?, lease_until = ?
      WHERE id = ? AND (lease_until IS NULL OR lease_until <= ?) AND (
        (? IS NULL AND status = 'running' AND NOT EXISTS (
          SELECT 1 FROM harness_workflow_cleanup WHERE run_id = ? AND outcome IS NOT NULL
        )) OR (status IN ('running', 'cancelled') AND EXISTS (
          SELECT 1 FROM harness_workflow_cleanup WHERE run_id = ? AND outcome = ? AND next_at <= ?
        ))
      )`).run(owner, leaseUntil, id, now, cleanup, id, id, cleanup, now).changes === 1
  }

  renew(id: string, owner: string, now: number, leaseUntil: number) {
    return this.db.query<{ status: WorkflowStatus }, [number, string, string, number]>(`UPDATE harness_workflow_runs SET lease_until = ?
      WHERE id = ? AND owner = ? AND status IN ('running', 'paused', 'cancelled') AND lease_until > ? RETURNING status`)
      .get(leaseUntil, id, owner, now)?.status
  }

  owns(id: string, owner: string, now: number) {
    return this.db.query(`SELECT 1 FROM harness_workflow_runs
      WHERE id = ? AND owner = ? AND status = 'running' AND lease_until > ?`).get(id, owner, now) !== null
  }

  ownsCleanup(id: string, owner: string, outcome: WorkflowOutcome, now: number) {
    return this.db.query(`SELECT 1 FROM harness_workflow_runs r JOIN harness_workflow_cleanup e ON e.run_id = r.id
      WHERE r.id = ? AND r.owner = ? AND r.lease_until > ? AND r.status IN ('running', 'cancelled') AND e.outcome = ?`)
      .get(id, owner, now, outcome) !== null
  }

  releaseRun(id: string, owner: string) {
    this.db.query('UPDATE harness_workflow_runs SET owner = NULL, lease_until = NULL WHERE id = ? AND owner = ?').run(id, owner)
  }

  cancel(profile: number, id: string, now: number, reason: string) {
    return this.db.transaction(() => {
      const cancelled = this.db.query<{ id: string }, [number, string, string, number, number, number]>(`
        WITH RECURSIVE descendants(id) AS (
          SELECT id FROM harness_workflow_runs WHERE profile = ? AND id = ? AND ended_at IS NULL
          UNION ALL
          SELECT c.child_run_id FROM harness_workflow_children c JOIN descendants d ON d.id = c.parent_run_id
        )
        UPDATE harness_workflow_runs SET status = 'cancelled', detail = ?, updated_at = ?, ended_at = ?, pauses = 0, resumes_at = NULL
        WHERE profile = ? AND ended_at IS NULL AND id IN (SELECT id FROM descendants) RETURNING id
      `).all(profile, id, reason, now, now, profile).map(row => row.id)
      if (cancelled.length) {
        const ids = JSON.stringify(cancelled)
        this.db.query(`UPDATE harness_workflow_steps SET status = 'failed', detail = 'Run cancelled.', ended_at = ?, retry_at = NULL, retry_state = NULL
          WHERE status = 'running' AND run_id IN (SELECT value FROM json_each(?))`).run(now, ids)
        this.db.query(`UPDATE harness_workflow_steps SET retry_state = NULL
          WHERE retry_state IS NOT NULL AND run_id IN (SELECT value FROM json_each(?))`).run(ids)
        this.waits.clearRunStepRetries(cancelled)
        this.cleanup.cancel(ids, reason, now)
        this.settleParent(id, { outcome: 'cancelled', reason }, now)
      }
      return { row: this.run(profile, id), cancelled }
    }).immediate()
  }

  resume(profile: number, id: string, now: number) {
    return this.db.transaction(() => {
      const row = this.run(profile, id)
      if (row?.status === 'cancelled') return this.cleanup.resume(id, now) ? this.run(profile, id) : null
      if (row?.status !== 'paused') return null
      this.unpause(id, now)
      return this.run(profile, id)
    }).immediate()
  }

  private unpause(id: string, now: number) {
    this.cleanup.resume(id, now)
    this.agents.resume(id)
    this.db.query(`UPDATE harness_workflow_runs SET status = 'running', detail = NULL, resumes_at = NULL, updated_at = ?
      WHERE id = ?`).run(now, id)
  }

  resumeDue(now: number, registered: string, limit: number) {
    if (registered === '[]' || !this.db.query(`SELECT 1 FROM harness_workflow_runs
      WHERE status = 'paused' AND resumes_at <= ? LIMIT 1`).get(now)) return
    this.db.transaction(() => {
      const due = this.db.query<{ id: string }, [number, number, string, number]>(`
        SELECT r.id FROM harness_workflow_runs r
        WHERE r.status = 'paused' AND r.resumes_at <= ? AND (r.lease_until IS NULL OR r.lease_until <= ?)
          AND EXISTS (SELECT 1 FROM json_each(?) definition
            WHERE json_extract(definition.value, '$[0]') = r.name AND json_extract(definition.value, '$[1]') = r.version
              AND json_extract(definition.value, '$[2]') = r.revision)
        ORDER BY r.resumes_at, r.rowid LIMIT ?`).all(now, now, registered, limit)
      for (const { id } of due) this.unpause(id, now)
    }).immediate()
  }

  private settleParent(id: string, value: WorkflowInvocationOutcome, now: number) {
    const parent = this.db.query<{ parent_run_id: string, wait_name: string }, [string]>(`
      SELECT c.parent_run_id, c.wait_name FROM harness_workflow_children c
      JOIN harness_workflow_runs r ON r.id = c.parent_run_id
      WHERE c.child_run_id = ? AND r.ended_at IS NULL`).get(id)
    if (parent) this.waits.settleChild(parent.parent_run_id, parent.wait_name, value, now)
  }

  private pause(id: string, now: number, detail: string | null, resumeAfterMs: readonly number[] = []) {
    // Hold the lease until the old execution has drained, even when the new deadline is immediate.
    this.db.query(`UPDATE harness_workflow_runs SET status = 'paused', detail = ?, updated_at = ?,
      pauses = pauses + 1, resumes_at = ? + json_extract(?, '$[' || pauses || ']') WHERE id = ?`)
      .run(detail, now, now, JSON.stringify(resumeAfterMs), id)
  }

  private settle(id: string, status: BodyOutcome, now: number, detail: string | null, result: string | null) {
    this.db.query(`UPDATE harness_workflow_runs SET status = ?, detail = ?, result = ?, updated_at = ?,
      ended_at = ?, owner = NULL, lease_until = NULL, pauses = 0, resumes_at = NULL WHERE id = ?`)
      .run(status, detail, result, now, now, id)
    this.settleParent(id, status === 'completed'
      ? { outcome: status, value: JSON.parse(result!) as WorkflowJson }
      : { outcome: status, reason: detail! }, now)
  }

  finish(id: string, owner: string, status: 'paused' | BodyOutcome, now: number, detail: string | null, result: string | null,
    resumeAfterMs?: readonly number[],
  ) {
    this.db.transaction(() => {
      if (!this.owns(id, owner, now)) return
      if (status !== 'completed') this.db.query(`UPDATE harness_workflow_steps
        SET status = 'failed', detail = ?, ended_at = ? WHERE run_id = ? AND status = 'running' AND (? != 'paused' OR retry_at IS NULL)`).run(detail, now, id, status)
      if (status === 'paused') {
        // A resume gets a new retry budget only for steps that exhausted the previous one.
        this.db.query('UPDATE harness_workflow_steps SET retries = 0, retry_state = NULL WHERE run_id = ? AND retries = -1').run(id)
        this.pause(id, now, detail, resumeAfterMs)
        return
      }
      this.db.query('UPDATE harness_workflow_steps SET retry_at = NULL, retry_state = NULL WHERE run_id = ? AND (retry_at IS NOT NULL OR retry_state IS NOT NULL)').run(id)
      this.waits.clearRunStepRetries([id])
      if (this.cleanup.queue(id, status, detail, result, now)) {
        this.db.query(`UPDATE harness_workflow_runs SET detail = 'Finishing cleanup.', updated_at = ? WHERE id = ?`).run(now, id)
        return
      }
      this.settle(id, status, now, detail, result)
    }).immediate()
  }

  beginCleanup(id: string, owner: string, outcome: WorkflowOutcome, now: number) {
    return this.db.transaction(() => {
      if (!this.ownsCleanup(id, owner, outcome, now)) return null
      const row = this.cleanup.read(id)!
      this.cleanup.begin(id)
      return { id, outcome, ...(row.reason !== null && { reason: row.reason }) }
    }).immediate()
  }

  finishCleanup(id: string, owner: string, outcome: WorkflowOutcome, now: number,
    failure?: { detail: string, retryable: boolean, resumeAfterMs?: readonly number[] },
  ) {
    this.db.transaction(() => {
      if (!this.ownsCleanup(id, owner, outcome, now)) return
      const row = this.cleanup.read(id)!
      if (failure) {
        const next = this.cleanup.fail(id, outcome, row.failures, failure.detail, now, failure.retryable)
        if (outcome !== 'cancelled' && next === null) this.pause(id, now, failure.detail, failure.resumeAfterMs)
      }
      else {
        this.cleanup.succeed(id, now)
        if (outcome !== 'cancelled') this.settle(id, outcome, now, row.reason, row.value)
      }
    }).immediate()
  }

  title(id: string, owner: string, now: number, value: string) {
    this.db.query(`UPDATE harness_workflow_runs SET title = ?, updated_at = ?
      WHERE id = ? AND owner = ? AND status = 'running' AND lease_until > ?`).run(value, now, id, owner, now)
  }

  beginStep(id: string, owner: string, name: string, now: number) {
    return this.db.transaction(() => {
      if (!this.owns(id, owner, now)) return null
      const previous = this.db.query<Pick<StepRow, 'status' | 'result' | 'detail' | 'retries' | 'retry_at' | 'retry_state'>, [string, string]>(
        'SELECT status, result, detail, retries, retry_at, retry_state FROM harness_workflow_steps WHERE run_id = ? AND name = ?',
      ).get(id, name)
      if (previous?.status === 'completed') return { kind: 'saved', result: previous.result! } as const
      if (previous?.retries === -1) return { kind: 'exhausted', reason: previous.detail! } as const
      if (previous?.retry_at != null) {
        if (previous.retry_at > now) return { kind: 'wait' } as const
        this.waits.clearStepRetry(id, name)
      }
      this.db.query(`INSERT INTO harness_workflow_steps (run_id, name, status, attempts, started_at)
        VALUES (?, ?, 'running', 1, ?) ON CONFLICT (run_id, name) DO UPDATE SET
        status = 'running', attempts = attempts + 1, detail = NULL, ended_at = NULL, retry_at = NULL`).run(id, name, now)
      return { kind: 'execute', retries: previous?.retries ?? 0, retryState: previous?.retry_state ?? null } as const
    }).immediate()
  }

  failStepAttempt(id: string, owner: string, name: string, now: number, reason: string, retry: { at: number, state: string | null } | null) {
    return this.db.transaction(() => {
      if (!this.owns(id, owner, now)) return false
      const changed = retry === null
        ? this.db.query(`UPDATE harness_workflow_steps SET status = 'failed', detail = ?, ended_at = ?, retries = -1, retry_state = NULL
          WHERE run_id = ? AND name = ? AND status = 'running'`).run(reason, now, id, name).changes
        : this.db.query(`UPDATE harness_workflow_steps SET detail = ?, retries = retries + 1, retry_at = ?, retry_state = ?
          WHERE run_id = ? AND name = ? AND status = 'running'`).run(reason, retry.at, retry.state, id, name).changes
      if (changed && retry) this.waits.scheduleStepRetry(id, name, now, retry.at)
      return changed === 1
    }).immediate()
  }

  completeStep(id: string, owner: string, name: string, now: number, result: string, handledFailure: string | null) {
    return this.db.transaction(() => {
      if (!this.owns(id, owner, now)) return false
      const changed = this.db.query(`UPDATE harness_workflow_steps SET status = 'completed', result = ?, detail = ?, ended_at = ?, retry_state = NULL
        WHERE run_id = ? AND name = ? AND status = 'running'`).run(result, handledFailure, now, id, name).changes
      if (changed) this.db.query('UPDATE harness_workflow_runs SET pauses = 0 WHERE id = ? AND pauses > 0').run(id)
      return changed === 1
    }).immediate()
  }

  issueIntent(id: string, step: string, position: number) {
    return this.db.query<IssueIntent, [string, string, number]>(
      'SELECT target, scope, intent FROM harness_workflow_issue_intents WHERE run_id = ? AND step = ? AND position = ?',
    ).get(id, step, position)
  }

  saveIssueIntent(id: string, owner: string, step: string, position: number, now: number, target: string, scope: string, cleanup?: WorkflowOutcome) {
    return this.db.transaction(() => {
      if (!(cleanup ? this.ownsCleanup(id, owner, cleanup, now) : this.owns(id, owner, now))) return null
      const existing = this.issueIntent(id, step, position)
      if (existing) return existing
      const intent = crypto.randomUUID()
      this.db.query(`INSERT INTO harness_workflow_issue_intents (run_id, step, position, target, scope, intent)
        VALUES (?, ?, ?, ?, ?, ?)`).run(id, step, position, target, scope, intent)
      return { target, scope, intent }
    }).immediate()
  }

  recordIssue(id: string, owner: string, step: string, position: number, now: number, result: WorkflowIssue, cleanup?: WorkflowOutcome) {
    return this.db.transaction(() => {
      if (!(cleanup ? this.ownsCleanup(id, owner, cleanup, now) : this.owns(id, owner, now))) return false
      return this.db.query(`UPDATE harness_workflow_issue_intents SET result = ?
        WHERE run_id = ? AND step = ? AND position = ?`).run(JSON.stringify(result), id, step, position).changes === 1
    }).immediate()
  }

  references(id: string) {
    return this.db.query<{ step: string, result: string }, [string]>(`SELECT step, result FROM harness_workflow_issue_intents
      WHERE run_id = ? AND result IS NOT NULL ORDER BY rowid`).all(id)
      .map(row => ({ step: row.step.split('\n', 1)[0]!, ...JSON.parse(row.result) as WorkflowIssue }))
  }

  close() { this.db.close() }
}
