import type { Database } from 'bun:sqlite'
import type { WorkflowInvocationOutcome } from './definitions'
import type { QuestionRequest, SignalAddress, WaitOutcome, WorkflowJson } from './signals'
import type { WorkflowStatus } from './store'
import { signalValidator } from './signal-schema'
import { validAnswer, workflowSignalTtl } from './signals'

type WaitRow = {
  run_id: string
  name: string
  channel: string | null
  request: string | null
  returns_schema: string | null
  outcome: string | null
  opened_at: number
  deadline: number | null
  resolved_at: number | null
}

type SignalRow = {
  id: string
  target: string
  name: string
  run: number
  value: string
  state: 'buffered' | 'delivered' | 'discarded'
}

type SignalResult = { status: 'buffered' | 'delivered', replayed: boolean }
  | { error: 'missing' | 'conflict' | 'invalid', detail?: string }

// Public names reject control characters, so these addresses cannot receive signals.
const stepRetryPrefix = '\nretry:'
const sleepPrefix = '\nsleep:'

export function sleepWait(name: string) {
  return sleepPrefix + name
}

export function sleepName(key: string | null) {
  return key?.startsWith(sleepPrefix) ? key.slice(sleepPrefix.length) : null
}

export function stepRetryWait(name: string) {
  return stepRetryPrefix + name
}

const expired: WaitOutcome = { expired: true }

export class WorkflowWaitStore {
  constructor(private readonly db: Database, private readonly owns: (id: string, owner: string, now: number) => boolean) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS harness_workflow_waits (
        run_id TEXT NOT NULL, name TEXT NOT NULL, channel TEXT, request TEXT, outcome TEXT, returns_schema TEXT,
        opened_at INTEGER NOT NULL, deadline INTEGER, resolved_at INTEGER,
        PRIMARY KEY (run_id, name)
      );
      CREATE INDEX IF NOT EXISTS harness_workflow_wait_due ON harness_workflow_waits (deadline) WHERE outcome IS NULL;
      CREATE INDEX IF NOT EXISTS harness_workflow_wait_channel ON harness_workflow_waits (channel) WHERE outcome IS NULL;
      CREATE TABLE IF NOT EXISTS harness_workflow_signals (
        profile INTEGER NOT NULL, id TEXT NOT NULL, target TEXT NOT NULL, name TEXT NOT NULL, run INTEGER NOT NULL,
        value TEXT NOT NULL, state TEXT NOT NULL, expires_at INTEGER NOT NULL,
        PRIMARY KEY (profile, id)
      );
      CREATE INDEX IF NOT EXISTS harness_workflow_signal_address
        ON harness_workflow_signals (profile, target, name, run) WHERE state = 'buffered';
      CREATE INDEX IF NOT EXISTS harness_workflow_signal_expiry ON harness_workflow_signals (expires_at);
    `)
    this.db.transaction(() => {
      const existing = this.db.query("SELECT name FROM pragma_table_info('harness_workflow_waits') WHERE name = 'returns_schema'").get()
      if (!existing) this.db.exec('ALTER TABLE harness_workflow_waits ADD COLUMN returns_schema TEXT')
    }).immediate()
  }

  private lookup(id: string, name: string) {
    return this.db.query<WaitRow, [string, string]>('SELECT * FROM harness_workflow_waits WHERE run_id = ? AND name = ?').get(id, name)
  }

  outcome(runId: string, name: string) {
    const row = this.lookup(runId, name)
    return row?.outcome ? JSON.parse(row.outcome) as WaitOutcome : null
  }

  private wake(row: Pick<WaitRow, 'run_id' | 'name'>, outcome: WaitOutcome, now: number) {
    const resolved = this.db.query('UPDATE harness_workflow_waits SET outcome = ?, resolved_at = ? WHERE run_id = ? AND name = ? AND outcome IS NULL')
      .run(JSON.stringify(outcome), now, row.run_id, row.name).changes
    if (!resolved) return
    this.db.query(`UPDATE harness_workflow_runs SET status = 'running', detail = CASE WHEN status = 'waiting' THEN NULL ELSE detail END,
      updated_at = ?, pauses = CASE WHEN ? THEN pauses ELSE 0 END WHERE id = ? AND status IN ('waiting', 'running')`)
      .run(now, row.name.startsWith(stepRetryPrefix) || row.name.startsWith('\nagent:'), row.run_id)
  }

  scheduleStepRetry(id: string, step: string, now: number, deadline: number) {
    this.db.query(`INSERT INTO harness_workflow_waits (run_id, name, opened_at, deadline) VALUES (?, ?, ?, ?)
      ON CONFLICT (run_id, name) DO UPDATE SET deadline = excluded.deadline, outcome = NULL, resolved_at = NULL`)
      .run(id, stepRetryWait(step), now, deadline)
  }

  clearStepRetry(id: string, step: string) {
    this.db.query('DELETE FROM harness_workflow_waits WHERE run_id = ? AND name = ?').run(id, stepRetryWait(step))
  }

  clearRunStepRetries(ids: string[]) {
    this.db.query(`DELETE FROM harness_workflow_waits WHERE run_id IN (SELECT value FROM json_each(?))
      AND substr(name, 1, ?) = ?`).run(JSON.stringify(ids), stepRetryPrefix.length, stepRetryPrefix)
  }

  openSleep(id: string, owner: string, name: string, now: number, delay: number) {
    return this.db.transaction(() => {
      if (!this.owns(id, owner, now)) return null
      this.db.query(`INSERT INTO harness_workflow_waits (run_id, name, opened_at, deadline)
        VALUES (?, ?, ?, ?) ON CONFLICT (run_id, name) DO NOTHING`).run(id, name, now, now + delay)
      const timer = this.lookup(id, name)!
      if (timer.outcome) return { outcome: expired }
      if (timer.deadline! > now) return { outcome: null }
      this.wake(timer, expired, now)
      return { outcome: expired }
    }).immediate()
  }

  openProtected(id: string, name: string, now: number) {
    this.db.query('INSERT INTO harness_workflow_waits (run_id, name, opened_at) VALUES (?, ?, ?)').run(id, name, now)
  }

  settleProtected(id: string, name: string, value: WorkflowJson, now: number) {
    this.wake({ run_id: id, name }, { expired: false, value }, now)
  }

  openChild(id: string, name: string, profile: number, now: number) {
    this.openProtected(id, name, now)
    this.db.query(`UPDATE harness_workflow_signals SET state = 'discarded'
      WHERE profile = ? AND target = ? AND name = ? AND run = 1 AND state = 'buffered'`).run(profile, id, name)
  }

  settleChild(id: string, name: string, value: WorkflowInvocationOutcome, now: number) {
    this.settleProtected(id, name, value, now)
  }

  open(profile: number, workflow: string, id: string, owner: string, name: string,
    options: { channel?: string, request?: string, timeoutMs?: number, schema?: string }, now: number,
  ) {
    return this.db.transaction(() => {
      if (!this.owns(id, owner, now)) return null
      const prior = this.lookup(id, name)
      if (prior) {
        if (!prior.outcome && prior.deadline !== null && prior.deadline <= now) {
          this.wake(prior, expired, now)
          return { outcome: expired }
        }
        return { outcome: prior.outcome === null ? null : JSON.parse(prior.outcome) as WaitOutcome }
      }
      const { channel, request, timeoutMs, schema } = options
      let validate
      try { validate = schema === undefined ? undefined : signalValidator(schema) }
      catch { return { error: 'schema' } as const }
      this.db.query(`INSERT INTO harness_workflow_waits (run_id, name, channel, request, returns_schema, opened_at, deadline)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, name, channel ?? null, request ?? null, schema ?? null, now, timeoutMs === undefined ? null : now + timeoutMs)
      const signals = this.db.query<SignalRow, [number, number, string, string, string, string | null]>(
        `SELECT * FROM harness_workflow_signals WHERE profile = ? AND state = 'buffered' AND expires_at > ?
          AND ((run = 1 AND target = ? AND name = ?) OR (run = 0 AND target = ? AND name = ?)) ORDER BY rowid`,
      ).all(profile, now, id, name, workflow, channel ?? null)
      const question = request === undefined ? null : JSON.parse(request) as QuestionRequest
      for (const signal of signals) {
        const value = JSON.parse(signal.value)
        if ((question && !validAnswer(question, value)) || (validate && !validate(value))) {
          // Incompatible channel mail can still fit another run. Direct mail has only this recipient.
          if (signal.run)
            this.db.query(`UPDATE harness_workflow_signals SET state = 'discarded' WHERE profile = ? AND id = ?`).run(profile, signal.id)
          continue
        }
        this.db.query(`UPDATE harness_workflow_signals SET state = 'delivered' WHERE profile = ? AND id = ?`).run(profile, signal.id)
        const outcome = { expired: false, value } as const
        this.wake({ run_id: id, name }, outcome, now)
        return { outcome }
      }
      return { outcome: null }
    }).immediate()
  }

  park(id: string, owner: string, names: string[], now: number) {
    return this.db.transaction(() => {
      if (!this.owns(id, owner, now)) return 'lost'
      const unresolved = this.db.query<{ total: number }, [string, string]>(`
        SELECT count(*) AS total FROM harness_workflow_waits
        WHERE run_id = ? AND name IN (SELECT value FROM json_each(?)) AND outcome IS NULL`).get(id, JSON.stringify(names))
      if (unresolved?.total !== names.length) return 'ready'
      const invocation = names.length === 1 && this.db.query<{ wait_name: string }, [string, string]>(
        'SELECT wait_name FROM harness_workflow_children WHERE parent_run_id = ? AND wait_name = ?',
      ).get(id, names[0]!)
      const sleeping = names.every(name => name.startsWith(sleepPrefix))
      const detail = sleeping ? names[0]! : invocation ? invocation.wait_name : null
      this.db.query(`UPDATE harness_workflow_runs SET status = 'waiting', updated_at = ?, detail = ?, owner = NULL, lease_until = NULL
        WHERE id = ?`).run(now, detail, id)
      return 'parked'
    }).immediate()
  }

  signal(profile: number, address: SignalAddress, key: string, serialized: string, now: number, openQuestionOnly: boolean): SignalResult {
    const direct = 'runId' in address
    const target = direct ? address.runId : address.workflow
    const name = direct ? address.wait : address.channel
    return this.db.transaction((): SignalResult => {
      this.db.query('DELETE FROM harness_workflow_signals WHERE profile = ? AND id = ? AND expires_at <= ?').run(profile, key, now)
      const prior = this.db.query<SignalRow, [number, string]>('SELECT * FROM harness_workflow_signals WHERE profile = ? AND id = ?').get(profile, key)
      if (prior) return prior.run === Number(direct) && prior.target === target && prior.name === name && prior.value === serialized
        && prior.state !== 'discarded' ? { status: prior.state, replayed: true } : { error: 'conflict' }

      let wait: WaitRow | null
      if (direct) {
        const run = this.db.query<{ status: string }, [string, number]>('SELECT status FROM harness_workflow_runs WHERE id = ? AND profile = ?').get(target, profile)
        if (!run) return { error: 'missing' }
        if (this.lookup(target, sleepWait(name))
          || this.db.query('SELECT 1 FROM harness_workflow_agents WHERE run_id = ? AND name = ?').get(target, name)
          || this.db.query('SELECT 1 FROM harness_workflow_children WHERE parent_run_id = ? AND wait_name = ?').get(target, name))
          return { error: 'conflict' }
        const candidate = this.lookup(target, name)
        wait = ['running', 'waiting', 'paused'].includes(run.status) && candidate && !candidate.outcome
          && (candidate.deadline === null || candidate.deadline > now) ? candidate : null
        if (openQuestionOnly && !wait?.request) return { error: 'conflict' }
      }
      else {
        wait = this.db.query<WaitRow, [number, string, string, number]>(`SELECT w.* FROM harness_workflow_waits w
          JOIN harness_workflow_runs r ON r.id = w.run_id
          WHERE r.profile = ? AND r.name = ? AND w.channel = ? AND w.outcome IS NULL
            AND r.status IN ('running', 'waiting', 'paused') AND (w.deadline IS NULL OR w.deadline > ?)
          ORDER BY w.opened_at, w.rowid LIMIT 1`).get(profile, target, name, now)
      }

      const value = JSON.parse(serialized)
      if (wait?.request && !validAnswer(JSON.parse(wait.request), value)) return { error: 'invalid' }
      if (wait?.returns_schema && !signalValidator(wait.returns_schema)(value))
        return { error: 'invalid', detail: 'The value does not match the JSON Schema for ' + wait.name + '.' }
      const status = wait ? 'delivered' : 'buffered'
      this.db.query(`INSERT INTO harness_workflow_signals (profile, id, target, name, run, value, state, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(profile, key, target, name, Number(direct), serialized, status, now + workflowSignalTtl)
      if (wait) this.wake(wait, { expired: false, value }, now)
      return { status, replayed: false }
    }).immediate()
  }

  sweep(now: number) {
    const due = this.db.query<WaitRow, [number]>(`SELECT w.* FROM harness_workflow_waits w
      JOIN harness_workflow_runs r ON r.id = w.run_id
      WHERE w.outcome IS NULL AND w.deadline <= ? AND r.status IN ('running', 'waiting', 'paused')
      ORDER BY w.deadline LIMIT 100`)
    if (due.get(now)) this.db.transaction(() => {
      for (const row of due.all(now)) this.wake(row, expired, now)
    }).immediate()
    this.db.query(`DELETE FROM harness_workflow_signals WHERE rowid IN
      (SELECT rowid FROM harness_workflow_signals WHERE expires_at <= ? LIMIT 100)`).run(now)
  }

  nextDeadline() {
    return this.db.query<{ deadline: number }, []>(`SELECT w.deadline FROM harness_workflow_waits w
      JOIN harness_workflow_runs r ON r.id = w.run_id
      WHERE w.outcome IS NULL AND w.deadline IS NOT NULL AND r.status IN ('running', 'waiting', 'paused')
      ORDER BY w.deadline LIMIT 1`).get()?.deadline
  }

  questions(profile: number, now: number, run?: string) {
    return this.db.query<WaitRow & { title: string }, [number, number, string | null, string | null]>(`
      SELECT w.*, r.title FROM harness_workflow_waits w JOIN harness_workflow_runs r ON r.id = w.run_id
      WHERE r.profile = ? AND r.status IN ('running', 'waiting', 'paused') AND w.request IS NOT NULL
        AND w.outcome IS NULL AND (w.deadline IS NULL OR w.deadline > ?) AND (? IS NULL OR r.id = ?)
      ORDER BY w.opened_at, w.rowid LIMIT 100`).all(profile, now, run ?? null, run ?? null)
      .map(row => ({ runId: row.run_id, title: row.title, name: row.name, request: JSON.parse(row.request!) as QuestionRequest,
        askedAt: new Date(row.opened_at).toISOString(), deadline: row.deadline === null ? null : new Date(row.deadline).toISOString(),
      }))
  }

  history(run: string) {
    return this.db.query<WaitRow & {
      run_status: string
      run_ended_at: number | null
      child_run_id: string | null
      child_title: string
      child_workflow: string
      child_status: WorkflowStatus
    }, [string, number, string]>(`
      SELECT w.*, r.status AS run_status, r.ended_at AS run_ended_at, c.child_run_id,
        child.title AS child_title, child.name AS child_workflow, child.status AS child_status FROM harness_workflow_waits w
      JOIN harness_workflow_runs r ON r.id = w.run_id
      LEFT JOIN harness_workflow_children c ON c.parent_run_id = w.run_id AND c.wait_name = w.name
      LEFT JOIN harness_workflow_runs child ON child.id = c.child_run_id
      WHERE w.run_id = ? AND substr(w.name, 1, ?) != ? AND instr(w.name, char(10) || 'agent:') = 0 ORDER BY w.opened_at, w.rowid`).all(run, stepRetryPrefix.length, stepRetryPrefix)
      .map(row => {
        const sleep = row.name.startsWith(sleepPrefix)
        const outcome = row.outcome ? JSON.parse(row.outcome) as WaitOutcome : null
        const unfinished = !outcome && row.run_ended_at !== null
        const ended = row.resolved_at ?? (unfinished ? row.run_ended_at : null)
        return {
          name: sleep ? row.name.slice(sleepPrefix.length) : row.name,
          kind: sleep ? 'sleep' as const : row.child_run_id ? 'invoke' as const : row.request ? 'ask' as const : 'wait' as const,
          ...(row.child_run_id && {
            childRunId: row.child_run_id,
            childRun: { title: row.child_title, workflow: row.child_workflow, status: row.child_status },
          }),
          status: outcome ? 'completed' as const : unfinished ? 'failed' as const : 'running' as const, attempts: 1,
          ...(sleep && { wakesAt: new Date(row.deadline!).toISOString() }),
          detail: unfinished ? 'Run ' + row.run_status + '.' : sleep ? null : outcome?.expired ? 'Timed out.' : row.request ? null : row.channel ? 'Channel ' + row.channel : null,
          result: outcome && !outcome.expired ? outcome.value : null,
          startedAt: new Date(row.opened_at).toISOString(),
          endedAt: ended === null ? null : new Date(ended).toISOString(),
        }
      })
  }
}
