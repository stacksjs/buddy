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
  [/\b(sk-[a-zA-Z0-9_-]{12,}|gh[pousr]_[a-zA-Z0-9]{16,}|glpat-[a-zA-Z0-9_-]{12,}|xox[baprs]-[a-zA-Z0-9-]{12,}|hgl_[a-zA-Z0-9_-]{16,})\b/gu, '[REDACTED_TOKEN]'],
  [/(Bearer\s+)[A-Za-z0-9._~+/-]{12,}/giu, '$1[REDACTED]'],
  [/([a-z][a-z0-9+.-]*:\/\/[^:\s/]+:)[^@\s/]+@/giu, '$1[REDACTED]@'],
  [/\/Users\/[^/\s]+/gu, '~'],
  [/\/home\/[^/\s]+/gu, '~'],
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
