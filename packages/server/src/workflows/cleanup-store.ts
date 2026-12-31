import type { Database } from 'bun:sqlite'
import type { WorkflowOutcome } from './definitions'
import { cleanupStep } from './definitions'

type CleanupRow = {
  outcome: WorkflowOutcome | null
  reason: string | null
  value: string | null
  status: 'waiting' | 'running' | 'failed' | 'completed'
  detail: string | null
  attempts: number
  failures: number
  started_at: number | null
  ended_at: number | null
  next_at: number | null
}

const bodyRetry = [2000, 4000, 8000]
const cancelRetry = [5, 20, 80, 300].map(minutes => minutes * 60_000)

export class WorkflowCleanupStore {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS harness_workflow_cleanup (
        run_id TEXT PRIMARY KEY, outcome TEXT, reason TEXT, value TEXT,
        status TEXT NOT NULL DEFAULT 'waiting', detail TEXT, attempts INTEGER NOT NULL DEFAULT 0,
        failures INTEGER NOT NULL DEFAULT 0, started_at INTEGER, ended_at INTEGER, next_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS harness_workflow_cleanup_due ON harness_workflow_cleanup (next_at) WHERE next_at IS NOT NULL;
    `)
  }

  arm(id: string) {
    this.db.query('INSERT INTO harness_workflow_cleanup (run_id) VALUES (?)').run(id)
  }

  queue(id: string, outcome: Exclude<WorkflowOutcome, 'cancelled'>, reason: string | null, value: string | null, now: number) {
    return this.db.query(`UPDATE harness_workflow_cleanup SET outcome = ?, reason = ?, value = ?, started_at = ?, next_at = ?
      WHERE run_id = ? AND outcome IS NULL`).run(outcome, reason, value, now, now, id).changes === 1
  }

  cancel(ids: string, reason: string, now: number) {
    this.db.query(`UPDATE harness_workflow_cleanup SET outcome = 'cancelled', reason = ?, value = NULL,
      status = 'waiting', detail = NULL, failures = 0, started_at = coalesce(started_at, ?), ended_at = NULL, next_at = ?
      WHERE run_id IN (SELECT value FROM json_each(?)) AND status != 'completed'`).run(reason, now, now, ids)
  }

  read(id: string) {
    return this.db.query<CleanupRow, [string]>('SELECT * FROM harness_workflow_cleanup WHERE run_id = ?').get(id)
  }

  begin(id: string) {
    this.db.query(`UPDATE harness_workflow_cleanup SET status = 'running', attempts = attempts + 1, detail = NULL, ended_at = NULL
      WHERE run_id = ?`).run(id)
  }

  succeed(id: string, now: number) {
    this.db.query(`UPDATE harness_workflow_cleanup SET status = 'completed', detail = NULL, ended_at = ?, next_at = NULL
      WHERE run_id = ?`).run(now, id)
  }

  fail(id: string, outcome: WorkflowOutcome, failures: number, detail: string, now: number, retryable: boolean) {
    const delay = (outcome === 'cancelled' ? cancelRetry : bodyRetry)[failures]
    const next = retryable && delay !== undefined ? now + delay : null
    this.db.query(`UPDATE harness_workflow_cleanup SET status = 'failed', failures = failures + 1, detail = ?, ended_at = ?, next_at = ?
      WHERE run_id = ?`).run(detail, now, next, id)
    return next
  }

  resume(id: string, now: number) {
    return this.db.query(`UPDATE harness_workflow_cleanup SET status = 'waiting', failures = 0, detail = NULL, ended_at = NULL, next_at = ?
      WHERE run_id = ? AND status = 'failed' AND next_at IS NULL`).run(now, id).changes === 1
  }

  history(id: string) {
    const row = this.read(id)
    if (!row?.outcome || row.started_at === null) return []
    const iso = (timestamp: number | null) => timestamp === null ? null : new Date(timestamp).toISOString()
    return [{
      name: cleanupStep, kind: 'cleanup' as const, status: row.status, attempts: row.attempts, detail: row.detail,
      result: null, startedAt: new Date(row.started_at).toISOString(), endedAt: iso(row.ended_at),
      retryAt: row.status === 'failed' ? iso(row.next_at) : null,
    }]
  }
}
