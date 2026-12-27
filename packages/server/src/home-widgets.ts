/**
 * Agent-authored declarative Home Widgets (adapted conceptually from T3 Code's
 * homeWidget.ts and homeWidgets.ts).
 *
 * Widgets use a strict, zero-code-execution element vocabulary so native mobile,
 * desktop, and web surfaces can render them safely without evaluating scripts.
 */

import type { Database } from 'bun:sqlite'

export const HOME_WIDGET_TONES = ['primary', 'secondary', 'accent', 'success', 'warning', 'danger'] as const
export type HomeWidgetTone = typeof HOME_WIDGET_TONES[number]

export type HomeWidgetElement =
  | { type: 'text', text: string, style?: 'title' | 'body' | 'caption' | 'metric', tone?: HomeWidgetTone }
  | { type: 'gauge', label: string, value: number, valueText?: string, tone?: HomeWidgetTone }
  | { type: 'badge', label: string, tone?: HomeWidgetTone }
  | { type: 'list', items: Array<{ label: string, detail?: string, tone?: HomeWidgetTone }> }

export interface HomeWidget {
  id: string
  profileId: number
  title: string
  sessionId?: number | null
  elements: HomeWidgetElement[]
  updatedAt: number
}

const VALID_TONES = new Set<string>(HOME_WIDGET_TONES)
const VALID_TEXT_STYLES = new Set(['title', 'body', 'caption', 'metric'])

function cleanText(value: unknown, max = 200): string {
  if (typeof value !== 'string') return ''
  return value.replace(/\p{Cc}/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, max)
}

function cleanTone(value: unknown): HomeWidgetTone | undefined {
  return typeof value === 'string' && VALID_TONES.has(value) ? value as HomeWidgetTone : undefined
}

export function validateHomeWidgetElements(raw: unknown): HomeWidgetElement[] {
  if (!Array.isArray(raw)) throw new Error('Widget elements must be an array.')
  const elements: HomeWidgetElement[] = []

  for (const item of raw.slice(0, 12)) {
    if (!item || typeof item !== 'object') continue
    const el = item as Record<string, unknown>
    const tone = cleanTone(el.tone)

    if (el.type === 'text') {
      const text = cleanText(el.text)
      if (!text) continue
      const style = typeof el.style === 'string' && VALID_TEXT_STYLES.has(el.style)
        ? el.style as 'title' | 'body' | 'caption' | 'metric'
        : 'body'
      elements.push({ type: 'text', text, style, ...(tone ? { tone } : {}) })
      continue
    }
    if (el.type === 'gauge') {
      const label = cleanText(el.label)
      const val = typeof el.value === 'number' && Number.isFinite(el.value) ? Math.min(Math.max(el.value, 0), 1) : null
      if (!label || val === null) continue
      const valueText = cleanText(el.valueText, 64)
      elements.push({
        type: 'gauge',
        label,
        value: Number(val.toFixed(4)),
        ...(valueText ? { valueText } : {}),
        ...(tone ? { tone } : {}),
      })
      continue
    }
    if (el.type === 'badge') {
      const label = cleanText(el.label, 64)
      if (!label) continue
      elements.push({ type: 'badge', label, ...(tone ? { tone } : {}) })
      continue
    }
    if (el.type === 'list' && Array.isArray(el.items)) {
      const items = el.items
        .slice(0, 8)
        .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === 'object'))
        .map((entry) => {
          const label = cleanText(entry.label, 120)
          const detail = cleanText(entry.detail, 120)
          const itemTone = cleanTone(entry.tone)
          return label ? { label, ...(detail ? { detail } : {}), ...(itemTone ? { tone: itemTone } : {}) } : null
        })
        .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
      if (items.length) elements.push({ type: 'list', items })
    }
  }

  if (elements.length === 0) {
    throw new Error('Widget must contain at least one valid declarative element.')
  }
  return elements
}

export class HomeWidgetStore {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS harness_home_widgets (
        id TEXT PRIMARY KEY,
        profile_id INTEGER NOT NULL,
        session_id INTEGER,
        title TEXT NOT NULL,
        elements_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS harness_home_widgets_profile ON harness_home_widgets (profile_id);
    `)
  }

  list(profileId: number): HomeWidget[] {
    const rows = this.db.query<{
      id: string
      profile_id: number
      session_id: number | null
      title: string
      elements_json: string
      updated_at: number
    }, [number]>(
      'SELECT * FROM harness_home_widgets WHERE profile_id = ? ORDER BY updated_at DESC',
    ).all(profileId)

    return rows.map(row => ({
      id: row.id,
      profileId: row.profile_id,
      sessionId: row.session_id,
      title: row.title,
      elements: JSON.parse(row.elements_json) as HomeWidgetElement[],
      updatedAt: row.updated_at,
    }))
  }

  upsert(profileId: number, input: {
    id?: string
    title: string
    sessionId?: number | null
    elements: unknown
  }): HomeWidget {
    const title = cleanText(input.title, 80)
    if (!title) throw new Error('Widget title is required.')
    const elements = validateHomeWidgetElements(input.elements)
    const id = input.id?.trim() || crypto.randomUUID()
    const sessionId = typeof input.sessionId === 'number' && Number.isSafeInteger(input.sessionId) && input.sessionId > 0
      ? input.sessionId
      : null
    const updatedAt = Date.now()

    // An id names a row in this profile only.
    const { changes } = this.db.query(`
      INSERT INTO harness_home_widgets (id, profile_id, session_id, title, elements_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        session_id = excluded.session_id,
        title = excluded.title,
        elements_json = excluded.elements_json,
        updated_at = excluded.updated_at
      WHERE profile_id = excluded.profile_id
    `).run(id, profileId, sessionId, title, JSON.stringify(elements), updatedAt)
    if (!changes) throw new Error('This widget belongs to another profile.')

    return { id, profileId, sessionId, title, elements, updatedAt }
  }

  remove(profileId: number, id: string): boolean {
    return this.db.query('DELETE FROM harness_home_widgets WHERE profile_id = ? AND id = ?').run(profileId, id).changes === 1
  }
}
