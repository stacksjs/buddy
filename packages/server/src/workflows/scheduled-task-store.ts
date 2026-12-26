import type { Database } from 'bun:sqlite'
import type { ScheduledTask, ScheduledTaskSchedule } from './scheduled-tasks'
import { nextScheduledTaskAt } from './scheduled-tasks'

type TaskRow = {
  id: string
  profile: number
  title: string
  prompt: string
  project: number | null
  enabled: number
  schedule: string
  created_at: number
  updated_at: number
  next_at: number | null
  last_fired_at: number | null
  last_session_id: number | null
}

export type ScheduledTaskSave = {
  id: string | null
  title: string
  prompt: string
  project: number | null
  enabled: boolean
  schedule: ScheduledTaskSchedule
}

function present(row: TaskRow): ScheduledTask {
  return {
    id: row.id,
    profile: row.profile,
    title: row.title,
    prompt: row.prompt,
    project: row.project,
    enabled: row.enabled === 1,
    schedule: JSON.parse(row.schedule) as ScheduledTaskSchedule,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    nextAt: row.next_at,
    lastFiredAt: row.last_fired_at,
    lastSessionId: row.last_session_id,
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
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        next_at INTEGER, last_fired_at INTEGER, last_session_id INTEGER
      );
      CREATE INDEX IF NOT EXISTS harness_scheduled_task_due
        ON harness_scheduled_tasks (next_at) WHERE next_at IS NOT NULL;
      CREATE INDEX IF NOT EXISTS harness_scheduled_task_profile ON harness_scheduled_tasks (profile);
    `)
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

  /**
   * Write a task, new or edited. A disabled task keeps no next time: it is not
   * owed a firing, and storing one would fire it the moment it was enabled
   * again for every interval that had passed meanwhile.
   */
  save(profile: number, input: ScheduledTaskSave, now: number): ScheduledTask | null {
    const next = input.enabled ? nextScheduledTaskAt(input.schedule, now) : null
    const schedule = JSON.stringify(input.schedule)
    if (input.id === null) {
      const id = crypto.randomUUID()
      this.db.query(`INSERT INTO harness_scheduled_tasks
        (id, profile, title, prompt, project, enabled, schedule, created_at, updated_at, next_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, profile, input.title, input.prompt, input.project, input.enabled ? 1 : 0, schedule, now, now, next)
      return this.read(profile, id)
    }
    const changed = this.db.query(`UPDATE harness_scheduled_tasks
      SET title = ?, prompt = ?, project = ?, enabled = ?, schedule = ?, updated_at = ?, next_at = ?
      WHERE profile = ? AND id = ?`)
      .run(input.title, input.prompt, input.project, input.enabled ? 1 : 0, schedule, now, next, profile, input.id).changes
    return changed === 1 ? this.read(profile, input.id) : null
  }

  remove(profile: number, id: string) {
    return this.db.query('DELETE FROM harness_scheduled_tasks WHERE profile = ? AND id = ?').run(profile, id).changes === 1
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
    this.db.query('UPDATE harness_scheduled_tasks SET last_session_id = ? WHERE id = ?').run(sessionId, id)
  }
}
