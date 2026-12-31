import type { CodexTurnSelection, ModelTurnSelection } from './commands'
import type { ComposerAttachment } from './composer-attachments'
import type { TerminalExcerpt } from './terminal-excerpts'
import type { EventPayload, WorktreeSelection } from './events'

export type SteeringOutcome = 'delivered' | 'rejected' | 'uncertain'

export interface QueuedFollowUp {
  id: string
  text: string
  attachments?: ComposerAttachment[]
  terminalExcerpts?: TerminalExcerpt[]
  codexSelection?: CodexTurnSelection
  modelSelection?: ModelTurnSelection
  modelName?: string
  freshContext?: true
  /** The thread moves to a worktree of its own before this message is sent. */
  worktree?: WorktreeSelection
  steering?: { requestId: string, turnId: number }
  steeringIssue?: Exclude<SteeringOutcome, 'delivered'>
}

export interface FollowUpQueue {
  entries: QueuedFollowUp[]
  held: boolean
}

/** The host and subscribed clients fold the same committed queue events. */
export function applyFollowUpEvent(queue: FollowUpQueue, event: EventPayload): FollowUpQueue {
  switch (event.type) {
    case 'queue.added':
      return { ...queue, entries: [...queue.entries, event.entry] }
    case 'queue.edited':
      return { ...queue, entries: queue.entries.map(entry => entry.id === event.id ? { ...entry, text: event.text, ...(event.terminalExcerpts !== undefined ? { terminalExcerpts: event.terminalExcerpts } : {}) } : entry) }
    case 'queue.removed':
      return { ...queue, entries: queue.entries.filter(entry => entry.id !== event.id) }
    case 'queue.moved': {
      const index = queue.entries.findIndex(entry => entry.id === event.id)
      if (index === -1) return queue
      const entries = queue.entries.slice()
      const [entry] = entries.splice(index, 1)
      entries.splice(event.toIndex, 0, entry!)
      return { ...queue, entries }
    }
    case 'turn.steer.requested':
      return {
        ...queue,
        entries: queue.entries.map(entry => entry.id === event.id
          ? { id: entry.id, text: entry.text, ...(entry.codexSelection ? { codexSelection: entry.codexSelection } : {}),
              ...(entry.modelSelection ? { modelSelection: entry.modelSelection } : {}),
              ...(entry.terminalExcerpts?.length ? { terminalExcerpts: entry.terminalExcerpts } : {}),
              steering: { requestId: event.requestId, turnId: event.turnId } }
          : entry),
      }
    case 'turn.steer.resolved': {
      const { id, outcome } = event
      if (outcome === 'delivered') return { ...queue, entries: queue.entries.filter(entry => entry.id !== id) }
      return {
        held: true,
        entries: queue.entries.map(entry => entry.id === id
          ? { id, text: entry.text, ...(entry.codexSelection ? { codexSelection: entry.codexSelection } : {}),
              ...(entry.modelSelection ? { modelSelection: entry.modelSelection } : {}),
              ...(entry.terminalExcerpts?.length ? { terminalExcerpts: entry.terminalExcerpts } : {}), steeringIssue: outcome }
          : entry),
      }
    }
    case 'turn.interrupted':
    case 'turn.failed':
    case 'session.failed':
    case 'session.stopped':
    case 'queue.held':
      return queue.held ? queue : { ...queue, held: true }
    case 'turn.started':
      if (event.queuedId) return { held: false, entries: queue.entries.filter(entry => entry.id !== event.queuedId) }
      return queue.held ? { ...queue, held: false } : queue
    default:
      return queue
  }
}
