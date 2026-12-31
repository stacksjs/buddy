import type { Database } from 'bun:sqlite'
import type { WorkflowAgentAttempt } from './agent'
import type { WorkflowJson } from './signals'
import type { WorkflowWaitStore } from './wait-store'

type AgentRow = {
  run_id: string
  name: string
  cycle: number
  attempts: number
  started_at: number
  deadline: number | null
  result: string | null
  detail: string | null
  ended_at: number | null
  status: 'running' | 'completed' | 'failed'
}

export type AgentTurn = {
  run_id: string
  name: string
  cycle: number
  position: number
  session_id: number | null
  turn_id: number | null
  settled: number
}

export function agentWait(turn: AgentTurn) {
  return '\nagent:' + turn.cycle + ':' + turn.position + ':' + turn.name
}

export class WorkflowAgentStore {
  constructor(private readonly db: Database, private readonly waits: WorkflowWaitStore,
    private readonly owns: (id: string, owner: string, now: number) => boolean) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS harness_workflow_agents (
        run_id TEXT NOT NULL, name TEXT NOT NULL, cycle INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0, started_at INTEGER NOT NULL, deadline INTEGER,
        result TEXT, detail TEXT, ended_at INTEGER, status TEXT NOT NULL DEFAULT 'running',
        PRIMARY KEY (run_id, name)
      );
      CREATE TABLE IF NOT EXISTS harness_workflow_agent_turns (
        run_id TEXT NOT NULL, name TEXT NOT NULL, cycle INTEGER NOT NULL, position INTEGER NOT NULL,
        session_id INTEGER, turn_id INTEGER, created INTEGER NOT NULL DEFAULT 0, settled INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (run_id, name, cycle, position)
      );
      CREATE INDEX IF NOT EXISTS harness_workflow_agent_active ON harness_workflow_agent_turns (run_id)
        WHERE settled = 0 AND turn_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS harness_workflow_agent_origin ON harness_workflow_agent_turns (session_id)
        WHERE created = 1;
    `)
  }

  open(id: string, owner: string, name: string, now: number, timeout: number | null) {
    return this.db.transaction(() => {
      if (!this.owns(id, owner, now)) return null
      this.db.query(`INSERT INTO harness_workflow_agents (run_id, name, started_at, deadline) VALUES (?, ?, ?, ?)
        ON CONFLICT (run_id, name) DO UPDATE SET deadline = excluded.deadline, status = 'running'
        WHERE status = 'running' AND attempts = 0`)
        .run(id, name, now, timeout === null ? null : now + timeout)
      return this.db.query<AgentRow, [string, string]>(
        'SELECT * FROM harness_workflow_agents WHERE run_id = ? AND name = ?',
      ).get(id, name)!
    }).immediate()
  }

  reserve(agent: AgentRow, owner: string, position: number, now: number) {
    const { run_id, name, cycle } = agent
    return this.db.transaction(() => {
      if (!this.owns(run_id, owner, now)) return null
      const added = this.db.query(`INSERT INTO harness_workflow_agent_turns (run_id, name, cycle, position) VALUES (?, ?, ?, ?)
        ON CONFLICT DO NOTHING`).run(run_id, name, cycle, position).changes
      if (added) this.db.query('UPDATE harness_workflow_agents SET attempts = attempts + 1 WHERE run_id = ? AND name = ?').run(run_id, name)
      return this.db.query<AgentTurn, [string, string, number, number]>(
        'SELECT * FROM harness_workflow_agent_turns WHERE run_id = ? AND name = ? AND cycle = ? AND position = ?',
      ).get(run_id, name, cycle, position)!
    }).immediate()
  }

  watch(agent: AgentTurn, owner: string, session: number, turn: number, created: boolean, now: number) {
    return this.db.transaction(() => {
      if (!this.owns(agent.run_id, owner, now)) return false
      const changed = this.db.query(`UPDATE harness_workflow_agent_turns SET session_id = ?, turn_id = ?, created = ?
        WHERE run_id = ? AND name = ? AND cycle = ? AND position = ? AND turn_id IS NULL`)
        .run(session, turn, Number(created), agent.run_id, agent.name, agent.cycle, agent.position).changes
      if (changed) this.waits.openProtected(agent.run_id, agentWait(agent), now)
      return changed === 1
    }).immediate()
  }

  origin(profile: number, sessionId: number) {
    const row = this.db.query<{ runId: string, title: string, step: string }, [number, number]>(`
      SELECT r.id AS runId, r.title, t.name AS step FROM harness_workflow_agent_turns t
      JOIN harness_workflow_runs r ON r.id = t.run_id
      WHERE t.created = 1 AND t.session_id = ? AND r.profile = ? ORDER BY t.rowid LIMIT 1`).get(sessionId, profile)
    return row ? { title: row.title, step: row.step, href: '/workflows?' + new URLSearchParams({
      view: 'workspace', profile: String(profile), run: row.runId,
    }) } : null
  }

  thread(profile: number, runId: string, sessionId: number) {
    return this.db.query<{ step: string, turnId: number }, [string, number, number]>(`
      SELECT t.name AS step, t.turn_id AS turnId FROM harness_workflow_agent_turns t
      JOIN harness_workflow_runs r ON r.id = t.run_id
      WHERE t.run_id = ? AND t.session_id = ? AND r.profile = ? AND t.turn_id IS NOT NULL
      ORDER BY t.rowid DESC LIMIT 1`).get(runId, sessionId, profile)
  }

  pending() {
    return this.db.query<AgentTurn & { deadline: number | null, ended: number | null, profile: number }, []>(`
      SELECT t.*, a.deadline, r.ended_at AS ended, r.profile FROM harness_workflow_agent_turns t
      JOIN harness_workflow_agents a USING (run_id, name)
      JOIN harness_workflow_runs r ON r.id = t.run_id
      WHERE t.settled = 0 AND t.turn_id IS NOT NULL ORDER BY t.rowid`).all()
  }

  resolve(agent: AgentTurn, result: WorkflowJson, now: number) {
    return this.db.transaction(() => {
      const changed = this.db.query(`UPDATE harness_workflow_agent_turns SET settled = 1
        WHERE run_id = ? AND name = ? AND cycle = ? AND position = ? AND settled = 0`)
        .run(agent.run_id, agent.name, agent.cycle, agent.position).changes
      if (changed) this.waits.settleProtected(agent.run_id, agentWait(agent), result, now)
      return changed === 1
    }).immediate()
  }

  finish(id: string, owner: string, name: string, result: string, status: 'completed' | 'failed', detail: string | null, now: number) {
    return this.db.transaction(() => {
      if (!this.owns(id, owner, now)) return false
      const changed = this.db.query(`UPDATE harness_workflow_agents SET result = ?, status = ?, detail = ?, ended_at = ?
        WHERE run_id = ? AND name = ? AND status = 'running'`).run(result, status, detail, now, id, name).changes
      if (changed && status === 'completed') this.db.query('UPDATE harness_workflow_runs SET pauses = 0 WHERE id = ? AND pauses > 0').run(id)
      return changed === 1
    }).immediate()
  }

  resume(id: string) {
    this.db.query(`UPDATE harness_workflow_agents SET cycle = cycle + 1, attempts = 0, deadline = NULL,
      status = 'running', detail = NULL, ended_at = NULL, result = NULL WHERE run_id = ? AND status = 'failed'`).run(id)
  }

  history(id: string) {
    return this.db.query<AgentRow & { session_id: number | null, turn_id: number | null, run_ended: number | null }, [string]>(`
      SELECT a.*, t.session_id, t.turn_id, r.ended_at AS run_ended
      FROM harness_workflow_agents a JOIN harness_workflow_runs r ON r.id = a.run_id
      LEFT JOIN harness_workflow_agent_turns t ON t.rowid = (
        SELECT t.rowid FROM harness_workflow_agent_turns t WHERE t.run_id = a.run_id AND t.name = a.name
          AND t.cycle = a.cycle AND t.turn_id IS NOT NULL ORDER BY t.position DESC LIMIT 1
      ) WHERE a.run_id = ? ORDER BY a.started_at, a.rowid`).all(id).map(row => {
      const unfinished = row.status === 'running' && row.run_ended !== null
      const ended = row.ended_at ?? (unfinished ? row.run_ended : null)
      const outcome = row.result === null ? null : JSON.parse(row.result) as WorkflowAgentAttempt
      return {
        kind: 'agent' as const, name: row.name, status: unfinished ? 'failed' as const : row.status, attempts: row.attempts,
        detail: unfinished ? 'Run ended.' : row.detail, result: outcome?.outcome === 'done' ? outcome.value : null,
        sessionId: row.session_id, turnId: row.turn_id, startedAt: new Date(row.started_at).toISOString(),
        endedAt: ended === null ? null : new Date(ended).toISOString(),
      }
    })
  }
}
