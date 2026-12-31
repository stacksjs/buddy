/**
 * Links that show one thread to someone who has no access to this host.
 *
 * A link opens a page of its own with the messages in that thread and nothing
 * else. No other route takes its token, so it cannot send a message, answer a
 * request, open a file, or reach another thread. Only a hash of the token is
 * kept, and every link ends by itself.
 */

import type { SessionState } from '@harness/engine'
import type { Database } from 'bun:sqlite'
import { randomBytes } from 'node:crypto'
import { providerNames, threadDisplayTitle } from '@harness/contract'
import { hashToken } from './access'
import { renderTranscriptMarkdown } from './transcript-markdown'

export const SHARED_THREAD_PATH = /^\/shared\/([\w-]{43})$/u
/** How long a link can be made to last, in hours. */
export const SHARED_THREAD_HOURS = [1, 24, 168]

export interface SharedThreadLink {
  id: number
  createdAt: number
  expiresAt: number
  lastOpenedAt: number | null
}

export class SharedThreadStore {
  constructor(private readonly db: Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS harness_shared_threads (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER NOT NULL, token_hash TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, last_opened_at INTEGER)`)
  }

  create(sessionId: number, hours: number, now = Date.now()): { link: SharedThreadLink, token: string } {
    if (!SHARED_THREAD_HOURS.includes(hours)) throw new Error('Choose how long the link should work.')
    const token = randomBytes(32).toString('base64url')
    const { id } = this.db.query<{ id: number }, [number, string, number, number]>(
      'INSERT INTO harness_shared_threads (session_id, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?) RETURNING id',
    ).get(sessionId, hashToken(token), now, now + hours * 3_600_000)!
    return { link: this.list(sessionId, now).find(link => link.id === id)!, token }
  }

  /** Links that still open. Ended ones are cleared here, since nothing can use them again. */
  list(sessionId: number, now = Date.now()): SharedThreadLink[] {
    this.db.query('DELETE FROM harness_shared_threads WHERE expires_at <= ?').run(now)
    return this.db.query<SharedThreadLink, [number]>(`SELECT id, created_at AS createdAt, expires_at AS expiresAt, last_opened_at AS lastOpenedAt
      FROM harness_shared_threads WHERE session_id = ? ORDER BY id DESC`).all(sessionId)
  }

  end(sessionId: number, id: number): boolean {
    return this.db.query('DELETE FROM harness_shared_threads WHERE session_id = ? AND id = ?').run(sessionId, id).changes === 1
  }

  /** The thread this token shows, or null for one that is wrong, ended, or expired. */
  open(token: string, now = Date.now()): number | null {
    return this.db.query<{ session_id: number }, [number, string, number]>(
      'UPDATE harness_shared_threads SET last_opened_at = ? WHERE token_hash = ? AND expires_at > ? RETURNING session_id',
    ).get(now, hashToken(token), now)?.session_id ?? null
  }
}

/** What a guest sees: the messages and which agent wrote them, without paths, tools, or cost. */
export function sharedThreadView(session: SessionState) {
  const agent = providerNames[session.driverKind]
  return {
    title: threadDisplayTitle(session.navigation?.title, session.turns[0]?.prompt),
    agent: session.modelName ? `${agent}, ${session.modelName}` : agent,
    working: session.turns.some(turn => turn.status === 'running' || turn.status === 'pending'),
    turns: session.turns.map(({ id, prompt, response }) => ({ id, prompt: Boolean(prompt), response: Boolean(response) })),
  }
}

/** Puts the messages in after the template has run, so nothing in them is read as template code. */
export function renderSharedMessages(html: string, session: SessionState): string {
  const turns = new Map(session.turns.map(turn => [String(turn.id), turn]))
  return new HTMLRewriter()
    .on('[data-shared-title]', { element(element) { element.setInnerContent(sharedThreadView(session).title) } })
    .on('title', { element(element) { element.setInnerContent(sharedThreadView(session).title) } })
    .on('[data-shared-prompt]', { element(element) { element.setInnerContent(turns.get(element.getAttribute('data-shared-prompt')!)?.prompt ?? '') } })
    .on('[data-shared-response]', { element(element) {
      const reply = renderTranscriptMarkdown(turns.get(element.getAttribute('data-shared-response')!)?.response ?? '')
      // The page runs no scripts, so its copy and wrap buttons would do nothing.
      element.setInnerContent(new HTMLRewriter()
        .on('.transcript-code-actions, .transcript-table-actions', { element(actions) { actions.remove() } })
        .transform(reply), { html: true })
    } })
    .transform(html)
}
