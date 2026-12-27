/**
 * Pull Request Watch Reactor and Usage-Limit Auto-Recovery (adapted
 * conceptually from T3 Code's pullRequestWatch.ts and usageLimitRecovery.ts).
 */

import type { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'

export const PR_WATCH_TRIGGERS = [
  'ci-failed',
  'ci-passed',
  'changes-requested',
  'approved',
  'new-comment',
  'merged',
] as const

export type PrWatchTrigger = typeof PR_WATCH_TRIGGERS[number]

export interface PrWatchRule {
  id: string
  sessionId: number
  repository: string
  prNumber: number
  triggers: PrWatchTrigger[]
  enabled: boolean
  lastDigest: string | null
  lastWakeAt: number | null
  createdAt: number
}

export interface PrWatchSnapshot {
  headSha: string
  ciStatus: 'pending' | 'passed' | 'failed'
  reviewDecision: 'none' | 'approved' | 'changes-requested'
  commentCount: number
  merged: boolean
}

export interface PrWatchDecision {
  shouldWake: boolean
  trigger: PrWatchTrigger | null
  digest: string
  wakePrompt: string | null
}

const VALID_TRIGGERS = new Set<string>(PR_WATCH_TRIGGERS)

export function evaluatePrWatchSnapshot(rule: PrWatchRule, snapshot: PrWatchSnapshot): PrWatchDecision {
  const matched: PrWatchTrigger[] = []
  if (snapshot.merged && rule.triggers.includes('merged')) matched.push('merged')
  if (snapshot.ciStatus === 'failed' && rule.triggers.includes('ci-failed')) matched.push('ci-failed')
  if (snapshot.ciStatus === 'passed' && rule.triggers.includes('ci-passed')) matched.push('ci-passed')
  if (snapshot.reviewDecision === 'changes-requested' && rule.triggers.includes('changes-requested')) matched.push('changes-requested')
  if (snapshot.reviewDecision === 'approved' && rule.triggers.includes('approved')) matched.push('approved')
  if (snapshot.commentCount > 0 && rule.triggers.includes('new-comment')) matched.push('new-comment')

  const trigger = matched[0] ?? null
  const digest = createHash('sha256')
    .update(JSON.stringify({
      repo: rule.repository,
      pr: rule.prNumber,
      sha: snapshot.headSha,
      ci: snapshot.ciStatus,
      review: snapshot.reviewDecision,
      comments: snapshot.commentCount,
      merged: snapshot.merged,
      trigger,
    }))
    .digest('hex')
    .slice(0, 24)

  if (!rule.enabled || !trigger || rule.lastDigest === digest) {
    return { shouldWake: false, trigger: null, digest, wakePrompt: null }
  }

  const label = `${rule.repository}#${rule.prNumber}`
  const prompts: Record<PrWatchTrigger, string> = {
    'ci-failed': `CI checks failed on ${label} (${snapshot.headSha.slice(0, 8)}). Inspect the failure and prepare a fix.`,
    'ci-passed': `All CI checks passed on ${label} (${snapshot.headSha.slice(0, 8)}). Review readiness to merge.`,
    'changes-requested': `Changes were requested on ${label}. Read the review feedback and address the requested updates.`,
    'approved': `${label} was approved by reviewers.`,
    'new-comment': `New review comments arrived on ${label} (${snapshot.commentCount} total).`,
    'merged': `${label} has been merged. Clean up or settle the thread if no follow-up remains.`,
  }

  return {
    shouldWake: true,
    trigger,
    digest,
    wakePrompt: prompts[trigger],
  }
}

export class PrWatchStore {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS harness_pr_watches (
        id TEXT PRIMARY KEY,
        session_id INTEGER NOT NULL,
        repository TEXT NOT NULL,
        pr_number INTEGER NOT NULL,
        triggers_json TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_digest TEXT,
        last_wake_at INTEGER,
        created_at INTEGER NOT NULL,
        UNIQUE(session_id, repository, pr_number)
      );
    `)
  }

  upsert(input: {
    sessionId: number
    repository: string
    prNumber: number
    triggers: PrWatchTrigger[]
    enabled?: boolean
  }): PrWatchRule {
    if (!Number.isSafeInteger(input.sessionId) || input.sessionId <= 0) throw new Error('Invalid sessionId.')
    const repository = input.repository.trim()
    if (!repository || repository.length > 200) throw new Error('Invalid repository.')
    if (!Number.isSafeInteger(input.prNumber) || input.prNumber <= 0) throw new Error('Invalid prNumber.')
    const triggers = [...new Set(input.triggers.filter(t => VALID_TRIGGERS.has(t)))]
    if (!triggers.length) throw new Error('At least one valid PR watch trigger is required.')

    const enabled = input.enabled !== false
    const now = Date.now()
    const id = crypto.randomUUID()

    this.db.query(`
      INSERT INTO harness_pr_watches (id, session_id, repository, pr_number, triggers_json, enabled, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id, repository, pr_number) DO UPDATE SET
        triggers_json = excluded.triggers_json,
        enabled = excluded.enabled
    `).run(id, input.sessionId, repository, input.prNumber, JSON.stringify(triggers), enabled ? 1 : 0, now)

    return this.list(input.sessionId).find(r => r.repository === repository && r.prNumber === input.prNumber)!
  }

  list(sessionId?: number): PrWatchRule[] {
    const rows = sessionId
      ? this.db.query<Record<string, unknown>, [number]>('SELECT * FROM harness_pr_watches WHERE session_id = ? ORDER BY created_at ASC').all(sessionId)
      : this.db.query<Record<string, unknown>, []>('SELECT * FROM harness_pr_watches ORDER BY created_at ASC').all()

    return rows.map(row => ({
      id: String(row.id),
      sessionId: Number(row.session_id),
      repository: String(row.repository),
      prNumber: Number(row.pr_number),
      triggers: JSON.parse(String(row.triggers_json)) as PrWatchTrigger[],
      enabled: Number(row.enabled) === 1,
      lastDigest: typeof row.last_digest === 'string' ? row.last_digest : null,
      lastWakeAt: typeof row.last_wake_at === 'number' ? row.last_wake_at : null,
      createdAt: Number(row.created_at),
    }))
  }

  recordWake(id: string, digest: string, at = Date.now()): boolean {
    return this.db.query('UPDATE harness_pr_watches SET last_digest = ?, last_wake_at = ? WHERE id = ?').run(digest, at, id).changes === 1
  }

  remove(id: string): boolean {
    return this.db.query('DELETE FROM harness_pr_watches WHERE id = ?').run(id).changes === 1
  }
}
