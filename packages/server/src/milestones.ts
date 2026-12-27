/**
 * Coarse Milestone Event Hub (adapted conceptually from T3 Code's milestones.ts
 * and MilestoneHub.ts).
 *
 * Captures high-signal state transitions (turn completed/failed, approval or
 * input requested, guest message, watched PR wake, worktree settled, usage
 * limit reached) in a bounded ring buffer with cursor reads and deduplication.
 */

export const MILESTONE_KINDS = [
  'turn.completed',
  'turn.failed',
  'approval.requested',
  'input.requested',
  'guest.messaged',
  'pr.woke_thread',
  'worktree.settled',
  'usage.limit_reached',
] as const

export type MilestoneKind = typeof MILESTONE_KINDS[number]

export interface MilestoneActor {
  type: 'user' | 'agent' | 'system' | 'guest'
  id?: string
  label?: string
}

export interface MilestoneEvent {
  id: string
  seq: number
  kind: MilestoneKind
  profileId: number
  sessionId?: number
  summary: string
  actor: MilestoneActor
  at: number
  dedupeKey?: string
}

export interface PublishMilestoneInput {
  kind: MilestoneKind
  profileId: number
  sessionId?: number
  summary: string
  actor: MilestoneActor
  at?: number
  dedupeKey?: string
}

export class MilestoneHub {
  private seq = 0
  private readonly events: MilestoneEvent[] = []
  private readonly dedupeKeys = new Set<string>()
  private readonly listeners = new Set<(event: MilestoneEvent) => void>()

  constructor(private readonly maxEvents = 500) {}

  publish(input: PublishMilestoneInput): MilestoneEvent | null {
    const summary = input.summary.trim().slice(0, 280)
    if (!summary) throw new Error('Milestone summary is required.')
    if (input.dedupeKey) {
      if (this.dedupeKeys.has(input.dedupeKey)) return null
      this.dedupeKeys.add(input.dedupeKey)
    }

    const event: MilestoneEvent = {
      id: crypto.randomUUID(),
      seq: ++this.seq,
      kind: input.kind,
      profileId: input.profileId,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      summary,
      actor: input.actor,
      at: input.at ?? Date.now(),
      ...(input.dedupeKey ? { dedupeKey: input.dedupeKey } : {}),
    }

    this.events.push(event)
    if (this.events.length > this.maxEvents) {
      const removed = this.events.shift()
      if (removed?.dedupeKey) this.dedupeKeys.delete(removed.dedupeKey)
    }

    for (const listener of this.listeners) {
      try {
        listener(event)
      }
      catch {}
    }
    return event
  }

  since(cursorSeq = 0, options: { profileId?: number, limit?: number } = {}): {
    events: MilestoneEvent[]
    nextCursor: number
  } {
    const cap = Math.min(Math.max(Math.floor(options.limit ?? 50), 1), 200)
    const filtered = this.events.filter(
      event => event.seq > cursorSeq && (!options.profileId || event.profileId === options.profileId),
    )
    const slice = filtered.slice(-cap)
    return {
      events: slice,
      nextCursor: slice.at(-1)?.seq ?? Math.max(cursorSeq, this.seq),
    }
  }

  subscribe(listener: (event: MilestoneEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
}
