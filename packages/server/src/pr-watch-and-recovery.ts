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

export interface UsageLimitRecoveryPlan {
  retryable: boolean
  resumeAt: number | null
  delayMs: number | null
  reason: string
}

const MIN_COOLDOWN_MS = 5_000
const MAX_COOLDOWN_MS = 6 * 60 * 60 * 1000
const RATE_LIMIT_HINT_RE = /(rate\s*limit|too\s*many\s*requests|429|quota\s*(exceeded|exhausted|reached)|usage\s*limit|try\s*again\s*(in|after|at)|overloaded)/iu

/**
 * Inspect an error message and optional Retry-After header to determine whether
 * a rate-limited turn can safely auto-resume and when.
 */
export function parseUsageLimitReset(
  errorText: string,
  retryAfterHeader?: string | null,
  now = Date.now(),
): UsageLimitRecoveryPlan {
  const message = errorText.trim()
  if (!RATE_LIMIT_HINT_RE.test(message) && !retryAfterHeader?.trim()) {
    return { retryable: false, resumeAt: null, delayMs: null, reason: 'not-a-usage-limit' }
  }

  const clampDelay = (ms: number): number => Math.min(Math.max(Math.round(ms), MIN_COOLDOWN_MS), MAX_COOLDOWN_MS)

  if (retryAfterHeader?.trim()) {
    const raw = retryAfterHeader.trim()
    if (/^\d+$/u.test(raw)) {
      const delayMs = clampDelay(Number(raw) * 1000)
      return { retryable: true, resumeAt: now + delayMs, delayMs, reason: 'retry-after-seconds' }
    }
    const parsedDate = Date.parse(raw)
    if (Number.isFinite(parsedDate) && parsedDate > now) {
      const delayMs = clampDelay(parsedDate - now)
      return { retryable: true, resumeAt: now + delayMs, delayMs, reason: 'retry-after-date' }
    }
  }

  const relativeMatch = /(?:in|after)\s+(\d+)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)\b/iu.exec(message)
  if (relativeMatch) {
    const qty = Number(relativeMatch[1])
    const unit = (relativeMatch[2] ?? 's').toLowerCase()
    const mult = unit.startsWith('h') ? 3_600_000 : unit.startsWith('m') ? 60_000 : 1_000
    const delayMs = clampDelay(qty * mult)
    return { retryable: true, resumeAt: now + delayMs, delayMs, reason: 'parsed-relative-window' }
  }

  const isoMatch = /\b(20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))\b/u.exec(message)
  if (isoMatch) {
    const parsed = Date.parse(isoMatch[1]!)
    if (Number.isFinite(parsed) && parsed > now) {
      const delayMs = clampDelay(parsed - now)
      return { retryable: true, resumeAt: now + delayMs, delayMs, reason: 'parsed-iso-reset' }
    }
  }

  // Default conservative 60s backoff when a rate limit occurred without an explicit reset timestamp.
  const delayMs = 60_000
  return { retryable: true, resumeAt: now + delayMs, delayMs, reason: 'default-rate-limit-backoff' }
}

export interface UsageRecoveryRecord {
  sessionId: number
  driver: string
  resumeAt: number
  reason: string
  attempts: number
  status: 'scheduled' | 'claimed' | 'canceled'
}

export class UsageLimitRecoveryStore {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS harness_usage_recovery (
        session_id INTEGER PRIMARY KEY,
        driver TEXT NOT NULL,
        resume_at INTEGER NOT NULL,
        reason TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL
      );
    `)
  }

  schedule(sessionId: number, driver: string, resumeAt: number, reason: string): UsageRecoveryRecord {
    const existing = this.db.query<{ attempts: number }, [number]>(
      'SELECT attempts FROM harness_usage_recovery WHERE session_id = ?',
    ).get(sessionId)
    const attempts = (existing?.attempts ?? 0) + 1
    if (attempts > 5) {
      throw new Error('Maximum automatic recovery attempts reached for this thread.')
    }
    this.db.query(`
      INSERT INTO harness_usage_recovery (session_id, driver, resume_at, reason, attempts, status)
      VALUES (?, ?, ?, ?, ?, 'scheduled')
      ON CONFLICT(session_id) DO UPDATE SET
        driver = excluded.driver,
        resume_at = excluded.resume_at,
        reason = excluded.reason,
        attempts = excluded.attempts,
        status = 'scheduled'
    `).run(sessionId, driver.trim().toLowerCase(), resumeAt, reason, attempts)
    return { sessionId, driver: driver.trim().toLowerCase(), resumeAt, reason, attempts, status: 'scheduled' }
  }

  due(now = Date.now()): UsageRecoveryRecord[] {
    return this.db.query<Record<string, unknown>, [number]>(
      "SELECT * FROM harness_usage_recovery WHERE status = 'scheduled' AND resume_at <= ? ORDER BY resume_at ASC",
    ).all(now).map(row => ({
      sessionId: Number(row.session_id),
      driver: String(row.driver),
      resumeAt: Number(row.resume_at),
      reason: String(row.reason),
      attempts: Number(row.attempts),
      status: String(row.status) as UsageRecoveryRecord['status'],
    }))
  }

  claim(sessionId: number): boolean {
    return this.db.query("UPDATE harness_usage_recovery SET status = 'claimed' WHERE session_id = ? AND status = 'scheduled'").run(sessionId).changes === 1
  }

  cancel(sessionId: number): boolean {
    return this.db.query("UPDATE harness_usage_recovery SET status = 'canceled' WHERE session_id = ? AND status = 'scheduled'").run(sessionId).changes === 1
  }
}
