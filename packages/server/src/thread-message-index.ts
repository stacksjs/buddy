import type { HarnessEvent } from '@harness/contract'
import type { HarnessState, SessionState } from '@harness/engine'
import { Database } from 'bun:sqlite'
import { foldThreadMessage, threadSearchMessages } from './thread-search'

const DOCUMENT_LIMIT = 256_000
const BATCH_SIZE = 8

// A matching message must contain every trigram of each literal search term.
// Only shortlist candidates. Separate messages can contribute different grams.
function candidateExpression(terms: readonly string[]): string {
  const grams = new Set<string>()
  for (const term of terms) {
    const folded = foldThreadMessage(term)
    if (folded.includes('\0')) continue
    const chars = Array.from(folded)
    for (let index = 0; index + 2 < chars.length && grams.size < 24; index++)
      grams.add(chars.slice(index, index + 3).join(''))
  }
  return [...grams].map(gram => '"' + gram.replaceAll('"', '""') + '"').join(' AND ')
}

function documentText(session: SessionState): string | undefined {
  const messages: string[] = []
  let size = 0
  for (const { text } of threadSearchMessages(session)) {
    size += text.length + 1
    // Keep very large transcripts on the direct path.
    if (size > DOCUMENT_LIMIT || text.includes('\0')) return undefined
    messages.push(foldThreadMessage(text))
  }
  return messages.join('\n')
}

/** A disposable postings index over the committed read model. */
export class ThreadMessageIndex {
  private database?: Database
  private state?: HarnessState
  private timer?: ReturnType<typeof setTimeout>
  private unavailable = false
  private readonly dirty = new Set<number>()
  private readonly unindexed = new Set<number>()

  observe(events: readonly HarnessEvent[]): void {
    if (!this.database) return
    for (const event of events) {
      const payload = event.payload
      if (payload.type === 'session.created' || payload.type === 'turn.started'
        || payload.type === 'assistant.delta' || payload.type === 'turn.completed'
        || payload.type === 'turn.rewind-settled'
        || (payload.type === 'session.navigation-changed' && 'archivedAt' in payload.changes))
        this.dirty.add(event.sessionId)
      if (payload.type === 'profile.deleted') {
        for (const sessionId of payload.sessionIds) this.dirty.add(sessionId)
      }
    }
    this.schedule()
  }

  candidates(state: HarnessState, terms: readonly string[]): ReadonlySet<number> | undefined {
    const expression = candidateExpression(terms)
    if (!expression || this.unavailable || (this.state && this.state !== state)) return
    try {
      if (!this.database) {
        // SQLite's empty filename creates a private temporary database.
        this.database = new Database('')
        this.database.exec(`PRAGMA cache_size = -2048;
          CREATE VIRTUAL TABLE search_threads USING fts5(
            tokens, tokenize='trigram case_sensitive 1', content='', contentless_delete=1, detail=none
          )`)
        this.state = state
        for (const session of state.sessions.values()) {
          if (!session.navigation?.archivedAt) this.dirty.add(session.id)
        }
        this.schedule()
      }
      const matches = new Set(this.dirty)
      for (const id of this.unindexed) matches.add(id)
      const rows = this.database.query<{ rowid: number }, [string]>('SELECT rowid FROM search_threads WHERE search_threads MATCH ?').all(expression)
      for (const { rowid } of rows) matches.add(rowid)
      return matches
    }
    catch {
      // SQLite builds without the tokenizer still support the same search.
      this.close()
    }
  }

  private schedule(): void {
    if (this.timer || !this.dirty.size) return
    this.timer = setTimeout(() => this.flush(), 20)
    this.timer.unref()
  }

  private flush(): void {
    this.timer = undefined
    const db = this.database
    const state = this.state
    if (!db || !state) return
    try {
      const remove = db.query('DELETE FROM search_threads WHERE rowid = ?')
      const insert = db.query('INSERT INTO search_threads (rowid, tokens) VALUES (?, ?)')
      const deadline = performance.now() + 8
      db.transaction(() => {
        let count = 0
        for (const id of this.dirty) {
          remove.run(id)
          this.unindexed.delete(id)
          const session = state.sessions.get(id)
          if (session && !session.navigation?.archivedAt) {
            const document = documentText(session)
            if (document === undefined) this.unindexed.add(id)
            else if (document) insert.run(id, document)
          }
          this.dirty.delete(id)
          if (++count >= BATCH_SIZE || performance.now() >= deadline) break
        }
      })()
      this.schedule()
    }
    catch { this.close() }
  }

  close(): void {
    clearTimeout(this.timer)
    this.timer = undefined
    this.database?.close()
    this.database = undefined
    this.state = undefined
    this.dirty.clear()
    this.unindexed.clear()
    this.unavailable = true
  }
}
