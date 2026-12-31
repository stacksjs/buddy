/**
 * Built-in Feedback & Sanitized Diagnostic Bundles (adapted conceptually from
 * T3 Code's agentFeedback.ts, FeedbackService.ts, and FeedbackTrace.ts).
 */

import type { Database } from 'bun:sqlite'
import type { HarnessState } from '@harness/engine'
import { evaluateHostWarnings, sampleHostTelemetry } from './host-telemetry'

export const FEEDBACK_CATEGORIES = ['bug', 'feature', 'performance', 'provider', 'other'] as const
export type FeedbackCategory = typeof FEEDBACK_CATEGORIES[number]

export interface DiagnosticTrace {
  capturedAt: number
  platform: string
  arch: string
  profilesCount: number
  workspacesCount: number
  sessionsCount: number
  activeDrivers: string[]
  hostWarnings: string[]
  notes: string
}

export interface FeedbackReport {
  id: string
  category: FeedbackCategory
  summary: string
  details: string
  sessionId: number | null
  diagnostics: DiagnosticTrace | null
  status: 'open' | 'resolved'
  createdAt: number
}

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gu, '[REDACTED_KEY]'],
  // Tokens whose own shape gives them away.
  [/\b(?:sk-[\w-]{12,}|(?:sk|rk|pk)_(?:live|test)_\w{12,}|gh[pousr]_\w{16,}|github_pat_\w{20,}|glpat-[\w-]{12,}|xox[abeprs]-[\w-]{12,}|xapp-[\w-]{12,}|npm_\w{20,}|hf_\w{20,}|AIza[\w-]{30,}|ya29\.[\w-]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}|ATATT[\w=-]{20,}|hgl_[\w-]{16,})/gu, '[REDACTED_TOKEN]'],
  [/\beyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]*)?/gu, '[REDACTED_TOKEN]'],
  [/\b(Bearer|Basic|token)(\s+)[\w.~+/=-]{12,}/giu, '$1$2[REDACTED]'],
  [/([a-z][a-z0-9+.-]*:\/\/[^:\s/@]*:)[^@\s/]+@/giu, '$1[REDACTED]@'],
  // Anything named like a secret, however it is written: env files, JSON, flags, headers, and query strings.
  [/((?:[\w-]*(?:api[_-]?key|secret|passwd|password|passphrase|credential|private[_-]?key|access[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|session[_-]?token|_token|cookie))["']?\s*[:=]\s*["']?)(?!\[REDACTED)[^\s"',;&]{4,}/giu, '$1[REDACTED]'],
  [/(--?[\w-]*(?:key|secret|password|token|credential)\s+["']?)(?!\[REDACTED)[^\s"'-][^\s"']{3,}/giu, '$1[REDACTED]'],
  [/\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/gu, '[EMAIL]'],
  [/\/(?:Users|home)\/[^/\s"']+/gu, '~'],
  [/\b[A-Z]:\\+Users\\+[^\\\s"']+/giu, '~'],
]

export function sanitizeDiagnosticText(input: string): string {
  let out = input
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement)
  }
  return out
}

export function buildSanitizedDiagnosticTrace(
  state: Pick<HarnessState, 'profiles' | 'workspaces' | 'sessions'>,
  notes = '',
): DiagnosticTrace {
  const sample = sampleHostTelemetry(process.cwd())
  const warnings = evaluateHostWarnings(sample)
  const activeDrivers = [...new Set([...state.sessions.values()].map(s => s.driverKind))].sort()

  return {
    capturedAt: Date.now(),
    platform: process.platform,
    arch: process.arch,
    profilesCount: state.profiles.size,
    workspacesCount: state.workspaces.size,
    sessionsCount: state.sessions.size,
    activeDrivers,
    hostWarnings: warnings.map(w => `${w.severity}:${w.kind}`),
    notes: sanitizeDiagnosticText(notes.trim().slice(0, 2000)),
  }
}

export class FeedbackStore {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS harness_feedback_reports (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        summary TEXT NOT NULL,
        details TEXT NOT NULL,
        session_id INTEGER,
        diagnostics_json TEXT,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `)
  }

  submit(input: {
    category?: FeedbackCategory
    summary: string
    details?: string
    sessionId?: number | null
    diagnostics?: DiagnosticTrace | null
  }): FeedbackReport {
    const summary = sanitizeDiagnosticText(input.summary.trim()).slice(0, 200)
    if (!summary) throw new Error('Feedback summary is required.')
    const details = sanitizeDiagnosticText((input.details ?? '').trim()).slice(0, 8000)
    const category: FeedbackCategory = input.category && (FEEDBACK_CATEGORIES as readonly string[]).includes(input.category)
      ? input.category
      : 'other'
    const sessionId = typeof input.sessionId === 'number' && Number.isSafeInteger(input.sessionId) && input.sessionId > 0
      ? input.sessionId
      : null
    const id = crypto.randomUUID()
    const createdAt = Date.now()

    this.db.query(`
      INSERT INTO harness_feedback_reports (id, category, summary, details, session_id, diagnostics_json, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'open', ?)
    `).run(id, category, summary, details, sessionId, input.diagnostics ? JSON.stringify(input.diagnostics) : null, createdAt)

    return {
      id,
      category,
      summary,
      details,
      sessionId,
      diagnostics: input.diagnostics ?? null,
      status: 'open',
      createdAt,
    }
  }

  list(limit = 50): FeedbackReport[] {
    const cap = Math.min(Math.max(Math.floor(limit), 1), 200)
    const rows = this.db.query<{
      id: string
      category: FeedbackCategory
      summary: string
      details: string
      session_id: number | null
      diagnostics_json: string | null
      status: 'open' | 'resolved'
      created_at: number
    }, [number]>(
      'SELECT * FROM harness_feedback_reports ORDER BY created_at DESC LIMIT ?',
    ).all(cap)

    return rows.map(row => ({
      id: row.id,
      category: row.category,
      summary: row.summary,
      details: row.details,
      sessionId: row.session_id,
      diagnostics: row.diagnostics_json ? JSON.parse(row.diagnostics_json) as DiagnosticTrace : null,
      status: row.status,
      createdAt: row.created_at,
    }))
  }

  resolve(id: string): boolean {
    return this.db.query("UPDATE harness_feedback_reports SET status = 'resolved' WHERE id = ? AND status != 'resolved'").run(id).changes === 1
  }
}
