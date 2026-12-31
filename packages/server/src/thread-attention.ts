import type { EventPayload, HarnessEvent } from '@harness/contract'
import type { EventLogCursor, SessionState } from '@harness/engine'
import type { ThreadAttentionKind } from './browser-thread-attention'
import { threadTitle } from './thread-search'

export type ThreadAttention = {
  t: 'thread-attention'
  sessionId: number
  seq: number
} & ({ kind: ThreadAttentionKind, title: string } | { kind: 'clear' })

export interface ThreadAttentionBatch {
  t: 'thread-attention-batch'
  cursor: EventLogCursor
  notices: ThreadAttention[]
}

export const threadAttentionEventTypes: readonly EventPayload['type'][] = [
  'approval.requested', 'input.requested', 'approval.resolved', 'input.resolved',
  'turn.started', 'turn.completed', 'turn.failed', 'turn.interrupted',
  'session.failed', 'session.stopped', 'session.navigation-changed',
]

/** Project actionable changes without exposing the underlying event payload. */
export function threadAttention(event: HarnessEvent, session: SessionState): ThreadAttention | undefined {
  const frame = { t: 'thread-attention' as const, sessionId: session.id, seq: event.seq }
  const payload = event.payload
  if (session.navigation?.archivedAt || session.navigation?.snoozedUntil) {
    if (payload.type === 'session.navigation-changed') return { ...frame, kind: 'clear' }
    return
  }

  let kind: ThreadAttentionKind
  switch (payload.type) {
    case 'approval.requested':
      if (!session.pendingApprovals.some(request => request.approvalId === payload.approvalId)) return
      kind = 'approval'
      break
    case 'input.requested':
      if (!session.pendingInputs.some(request => request.requestId === payload.requestId)) return
      kind = 'input'
      break
    case 'turn.completed':
      if ((!session.followUps.held && session.followUps.entries.length)
        || session.turns.findLast(turn => turn.id === payload.turnId)?.automaticCompaction) return
      kind = 'complete'
      break
    case 'turn.failed':
    case 'session.failed':
      kind = 'failed'
      break
    case 'approval.resolved':
    case 'input.resolved':
      if (session.pendingApprovals.length || session.pendingInputs.length) return
      return { ...frame, kind: 'clear' }
    case 'turn.started':
    case 'turn.interrupted':
    case 'session.stopped':
      return { ...frame, kind: 'clear' }
    default:
      return
  }
  return { ...frame, kind, title: threadTitle(session) }
}

/** Reconcile missed notices with the current thread state in journal order. */
export function recoverThreadAttention(events: HarnessEvent[], sessions: ReadonlyMap<number, SessionState>): ThreadAttention[] {
  const latest = new Map<number, ThreadAttention>()
  const clearedRequests = new Map<number, ThreadAttention>()
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]!
    if (latest.has(event.sessionId)) continue
    const session = sessions.get(event.sessionId)
    const clear = { t: 'thread-attention', kind: 'clear', sessionId: event.sessionId, seq: event.seq } as const
    if (!session || session.navigation?.archivedAt || session.navigation?.snoozedUntil) {
      latest.set(event.sessionId, clear)
      continue
    }
    const payload = event.payload
    // A wake or restore also forms a boundary. A completion from before
    // that visibility change must stay quiet after the thread is visible.
    if (payload.type === 'session.navigation-changed' && ('archivedAt' in payload.changes || 'snoozedUntil' in payload.changes)) {
      latest.set(event.sessionId, clear)
      continue
    }
    const turn = session.turns.at(-1)
    if ((payload.type === 'turn.completed' && (turn?.id !== payload.turnId || turn.status !== 'complete'))
      || (payload.type === 'turn.failed' && (turn?.id !== payload.turnId || turn.status !== 'failed'))
      || (payload.type === 'session.failed' && session.state !== 'failed')) continue
    const notice = threadAttention(event, session)
    if (notice) latest.set(event.sessionId, notice)
    else if ((payload.type === 'approval.resolved' || payload.type === 'input.resolved') && !clearedRequests.has(event.sessionId))
      clearedRequests.set(event.sessionId, clear)
  }
  return events.flatMap((event) => {
    const notice = latest.get(event.sessionId) ?? clearedRequests.get(event.sessionId)
    return notice?.seq === event.seq ? [notice] : []
  })
}
