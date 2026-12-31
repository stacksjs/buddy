import type { Database } from 'bun:sqlite'
import type { ScheduledTask, ScheduledTaskSchedule, ScheduledTaskWorktree } from './scheduled-tasks'
import { randomBytes } from 'node:crypto'
import { hashToken } from '../access'
import { nextScheduledTaskAt } from './scheduled-tasks'

type TaskRow = {
  id: string
  profile: number
  title: string
  prompt: string
  project: number | null
  enabled: number
  schedule: string
  driver: string | null
  model: string | null
  worktree: string | null
  thread_id: number | null
  webhook_secret: string | null
  delivery_filter: string | null
  coalesce_key: string | null
  created_at: number
  updated_at: number
  next_at: number | null
  last_fired_at: number | null
  last_session_id: number | null
  problem: string | null
  problem_at: number | null
}

type TaskHookRow = {
  task_id: string
  hook_id: string
  token: string
}

export type ScheduledTaskSave = {
  id: string | null
  title: string
  prompt: string
  project: number | null
  enabled: boolean
  schedule: ScheduledTaskSchedule
  driver?: string | null
  model?: string | null
  worktree?: ScheduledTaskWorktree
  threadId?: number | null
  webhookSecret?: string | null
  deliveryFilter?: string | null
  coalesceKey?: string | null
}

function present(row: TaskRow): ScheduledTask {
  const worktree = row.worktree === 'new' || row.worktree === 'none' ? row.worktree : 'default'
  return {
    id: row.id,
    profile: row.profile,
    title: row.title,
    prompt: row.prompt,
    project: row.project,
    enabled: row.enabled === 1,
    schedule: JSON.parse(row.schedule) as ScheduledTaskSchedule,
    driver: row.driver ?? null,
    model: row.model ?? null,
    worktree,
    threadId: row.thread_id ?? null,
    webhookSecret: row.webhook_secret ?? null,
    deliveryFilter: row.delivery_filter ?? null,
    coalesceKey: row.coalesce_key ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    nextAt: row.next_at,
    lastFiredAt: row.last_fired_at,
    lastSessionId: row.last_session_id,
    problem: row.problem ?? null,
    problemAt: row.problem_at ?? null,
  }
}

/**
 * Where saved prompts live between firings.
 *
 * The next firing time is stored rather than worked out on every scan, because
 * it is also how a firing is claimed: a host advances the row from the time it
 * read to the next one, and only the host whose update changes a row runs the
 * prompt. Two hosts on one database therefore cannot both fire a task, and
 * neither can one host scanning twice over a slow thread start.
 */
export class ScheduledTaskStore {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS harness_scheduled_tasks (
        id TEXT PRIMARY KEY, profile INTEGER NOT NULL, title TEXT NOT NULL, prompt TEXT NOT NULL,
        project INTEGER, enabled INTEGER NOT NULL DEFAULT 1, schedule TEXT NOT NULL,
        driver TEXT, model TEXT, worktree TEXT NOT NULL DEFAULT 'default',
        thread_id INTEGER, webhook_secret TEXT, delivery_filter TEXT, coalesce_key TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        next_at INTEGER, last_fired_at INTEGER, last_session_id INTEGER,
        problem TEXT, problem_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS harness_scheduled_task_due
        ON harness_scheduled_tasks (next_at) WHERE next_at IS NOT NULL;
      CREATE INDEX IF NOT EXISTS harness_scheduled_task_profile ON harness_scheduled_tasks (profile);
      CREATE TABLE IF NOT EXISTS harness_scheduled_task_hooks (
        task_id TEXT PRIMARY KEY,
        hook_id TEXT NOT NULL UNIQUE,
        token TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS harness_scheduled_task_deliveries (
        task_id TEXT NOT NULL,
        delivery_key TEXT NOT NULL,
        delivered_at INTEGER NOT NULL,
        session_id INTEGER,
        PRIMARY KEY (task_id, delivery_key)
      );
    `)
    this.ensureColumns()
  }

  private ensureColumns() {
    const existing = new Set(
      this.db.query<{ name: string }, []>('PRAGMA table_info(harness_scheduled_tasks)').all().map(col => col.name),
    )
    const additions: [string, string][] = [
      ['driver', 'TEXT'],
      ['model', 'TEXT'],
      ['worktree', "TEXT NOT NULL DEFAULT 'default'"],
      ['thread_id', 'INTEGER'],
      ['webhook_secret', 'TEXT'],
      ['delivery_filter', 'TEXT'],
      ['coalesce_key', 'TEXT'],
      ['problem', 'TEXT'],
      ['problem_at', 'INTEGER'],
    ]
    for (const [name, ddl] of additions) {
      if (!existing.has(name))
        this.db.exec(`ALTER TABLE harness_scheduled_tasks ADD COLUMN ${name} ${ddl}`)
    }
  }

  list(profile: number): ScheduledTask[] {
    return this.db.query<TaskRow, [number]>(
      'SELECT * FROM harness_scheduled_tasks WHERE profile = ? ORDER BY created_at, id',
    ).all(profile).map(present)
  }

  read(profile: number, id: string) {
    const row = this.db.query<TaskRow, [number, string]>(
      'SELECT * FROM harness_scheduled_tasks WHERE profile = ? AND id = ?',
    ).get(profile, id)
    return row ? present(row) : null
  }

  readById(id: string) {
    const row = this.db.query<TaskRow, [string]>(
      'SELECT * FROM harness_scheduled_tasks WHERE id = ?',
    ).get(id)
    return row ? present(row) : null
  }

  /**
   * Ensure a webhook task has a stable hook id and secret path token.
   */
  ensureWebhook(taskId: string): { hookId: string, token: string } {
    const existing = this.db.query<TaskHookRow, [string]>(
      'SELECT task_id, hook_id, token FROM harness_scheduled_task_hooks WHERE task_id = ?',
    ).get(taskId)
    if (existing) return { hookId: existing.hook_id, token: existing.token }
    const hookId = 'st-' + hashToken(taskId)
    const token = randomBytes(32).toString('base64url')
    this.db.query('INSERT OR IGNORE INTO harness_scheduled_task_hooks (task_id, hook_id, token) VALUES (?, ?, ?)')
      .run(taskId, hookId, token)
    const row = this.db.query<TaskHookRow, [string]>(
      'SELECT task_id, hook_id, token FROM harness_scheduled_task_hooks WHERE task_id = ?',
    ).get(taskId)!
    return { hookId: row.hook_id, token: row.token }
  }

  webhookFor(taskId: string): { hookId: string, token: string } | null {
    const row = this.db.query<TaskHookRow, [string]>(
      'SELECT task_id, hook_id, token FROM harness_scheduled_task_hooks WHERE task_id = ?',
    ).get(taskId)
    return row ? { hookId: row.hook_id, token: row.token } : null
  }

  findWebhook(hookId: string): { task: ScheduledTask, token: string } | null {
    const hook = this.db.query<TaskHookRow, [string]>(
      'SELECT task_id, hook_id, token FROM harness_scheduled_task_hooks WHERE hook_id = ?',
    ).get(hookId)
    if (!hook) return null
    const task = this.readById(hook.task_id)
    return task ? { task, token: hook.token } : null
  }

  /**
   * Atomically claim a webhook delivery key so replays and coalesced bursts only start one turn.
   */
  claimWebhookDelivery(taskId: string, deliveryKey: string, now: number): { accepted: boolean, sessionId: number | null } {
    const inserted = this.db.query(
      'INSERT OR IGNORE INTO harness_scheduled_task_deliveries (task_id, delivery_key, delivered_at) VALUES (?, ?, ?)',
    ).run(taskId, deliveryKey, now).changes === 1
    if (inserted) {
      this.db.query('UPDATE harness_scheduled_tasks SET last_fired_at = ?, last_session_id = NULL WHERE id = ?')
        .run(now, taskId)
      return { accepted: true, sessionId: null }
    }
    const existing = this.db.query<{ session_id: number | null }, [string, string]>(
      'SELECT session_id FROM harness_scheduled_task_deliveries WHERE task_id = ? AND delivery_key = ?',
    ).get(taskId, deliveryKey)
    return { accepted: false, sessionId: existing?.session_id ?? null }
  }

  /** Give back a delivery that started nothing, so the sender's retry is not taken for a duplicate. */
  releaseWebhookDelivery(taskId: string, deliveryKey: string) {
    this.db.query('DELETE FROM harness_scheduled_task_deliveries WHERE task_id = ? AND delivery_key = ? AND session_id IS NULL')
      .run(taskId, deliveryKey)
  }

  recordWebhookSession(taskId: string, deliveryKey: string, sessionId: number) {
    this.db.query('UPDATE harness_scheduled_task_deliveries SET session_id = ? WHERE task_id = ? AND delivery_key = ?')
      .run(sessionId, taskId, deliveryKey)
    this.recordThread(taskId, sessionId)
  }

  /**
   * Write a task, new or edited. A disabled task keeps no next time: it is not
   * owed a firing, and storing one would fire it the moment it was enabled
   * again for every interval that had passed meanwhile.
   */
  save(profile: number, input: ScheduledTaskSave, now: number): ScheduledTask | null {
    const next = input.enabled ? nextScheduledTaskAt(input.schedule, now) : null
    const schedule = JSON.stringify(input.schedule)
    const driver = input.driver ?? null
    const model = input.model ?? null
    const worktree = input.worktree ?? 'default'
    const threadId = input.threadId ?? null
    const deliveryFilter = input.deliveryFilter ?? null
    const coalesceKey = input.coalesceKey ?? null
    if (input.id === null) {
      const id = crypto.randomUUID()
      const webhookSecret = input.webhookSecret ?? null
      this.db.query(`INSERT INTO harness_scheduled_tasks
        (id, profile, title, prompt, project, enabled, schedule, driver, model, worktree, thread_id, webhook_secret, delivery_filter, coalesce_key, created_at, updated_at, next_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, profile, input.title, input.prompt, input.project, input.enabled ? 1 : 0, schedule,
          driver, model, worktree, threadId, webhookSecret, deliveryFilter, coalesceKey, now, now, next)
      if (input.schedule.mode === 'webhook') this.ensureWebhook(id)
      return this.read(profile, id)
    }
    const existing = this.read(profile, input.id)
    if (!existing) return null
    // Preserve an existing secret when an edit form leaves the secret input blank.
    const webhookSecret = input.webhookSecret === undefined ? existing.webhookSecret : (input.webhookSecret ?? existing.webhookSecret)
    const changed = this.db.query(`UPDATE harness_scheduled_tasks
      SET title = ?, prompt = ?, project = ?, enabled = ?, schedule = ?, driver = ?, model = ?, worktree = ?,
          thread_id = ?, webhook_secret = ?, delivery_filter = ?, coalesce_key = ?, updated_at = ?, next_at = ?
      WHERE profile = ? AND id = ?`)
      .run(input.title, input.prompt, input.project, input.enabled ? 1 : 0, schedule,
        driver, model, worktree, threadId, webhookSecret, deliveryFilter, coalesceKey, now, next, profile, input.id).changes
    if (changed !== 1) return null
    if (input.schedule.mode === 'webhook') this.ensureWebhook(input.id)
    else this.db.query('DELETE FROM harness_scheduled_task_hooks WHERE task_id = ?').run(input.id)
    return this.read(profile, input.id)
  }

  remove(profile: number, id: string) {
    const removed = this.db.query('DELETE FROM harness_scheduled_tasks WHERE profile = ? AND id = ?').run(profile, id).changes === 1
    if (removed) {
      this.db.query('DELETE FROM harness_scheduled_task_hooks WHERE task_id = ?').run(id)
      this.db.query('DELETE FROM harness_scheduled_task_deliveries WHERE task_id = ?').run(id)
    }
    return removed
  }

  /**
   * Pause or resume a task. Resuming measures the next firing from now, for the
   * same reason a save does: the firings a pause covered are not owed.
   */
  setEnabled(profile: number, id: string, enabled: boolean, now: number) {
    const task = this.read(profile, id)
    if (!task) return null
    const next = enabled ? nextScheduledTaskAt(task.schedule, now) : null
    this.db.query('UPDATE harness_scheduled_tasks SET enabled = ?, updated_at = ?, next_at = ? WHERE profile = ? AND id = ?')
      .run(enabled ? 1 : 0, now, next, profile, id)
    return this.read(profile, id)
  }

  /** Every task whose time has come, across profiles: the scan filters by what is live. */
  due(now: number): ScheduledTask[] {
    return this.db.query<TaskRow, [number]>(
      'SELECT * FROM harness_scheduled_tasks WHERE enabled = 1 AND next_at IS NOT NULL AND next_at <= ? ORDER BY next_at',
    ).all(now).map(present)
  }

  /**
   * Take a due firing. The row only moves on for the host that reads the time it
   * was due at still in place, so a firing is claimed once however many hosts or
   * scans are looking at it.
   *
   * A claim records the firing before the thread exists, so a thread that fails
   * to start costs one missed firing rather than a scan that keeps retrying it.
   */
  claim(task: ScheduledTask, now: number) {
    if (task.nextAt === null) return false
    const next = nextScheduledTaskAt(task.schedule, now)
    return this.db.query(`UPDATE harness_scheduled_tasks SET next_at = ?, last_fired_at = ?, last_session_id = NULL
      WHERE id = ? AND enabled = 1 AND next_at = ?`).run(next, now, task.id, task.nextAt).changes === 1
  }

  /**
   * Move a task past a firing it is not going to get: a fixed time the host was
   * off for. The firing fields are left alone, so a task that was never run does
   * not read as having run.
   */
  skip(task: ScheduledTask, now: number) {
    if (task.nextAt === null) return false
    return this.db.query('UPDATE harness_scheduled_tasks SET next_at = ? WHERE id = ? AND next_at = ?')
      .run(nextScheduledTaskAt(task.schedule, now), task.id, task.nextAt).changes === 1
  }

  /** Record the thread a firing started, so the run can be traced back to the task. */
  recordThread(id: string, sessionId: number) {
    this.db.query('UPDATE harness_scheduled_tasks SET last_session_id = ?, problem = NULL, problem_at = NULL WHERE id = ?').run(sessionId, id)
  }

  /** Record why a firing started nothing, so the Tasks page can say so. */
  recordProblem(id: string, problem: string, now: number) {
    this.db.query('UPDATE harness_scheduled_tasks SET problem = ?, problem_at = ? WHERE id = ?').run(problem, now, id)
  }
}
