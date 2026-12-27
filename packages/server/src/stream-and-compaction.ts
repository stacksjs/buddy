/**
 * Live event stream delta coalescing and idle background context compaction
 * planning (adapted conceptually from T3 Code's ThreadLiveEventCoalescer.ts,
 * LiveStreamBudget.ts, and IdleCompaction.ts).
 */

import type { SessionState } from '@harness/engine'
import { contextWindowTokensFor } from './workspace-parity'

export type StreamDeltaChannel = 'assistant' | 'reasoning' | 'tool-output'

export interface StreamDeltaFrame {
  kind: 'delta'
  sessionId: number
  turnId: number
  channel: StreamDeltaChannel
  key: string
  text: string
  firstSeq: number
  lastSeq: number
  mergedCount: number
}

export interface StreamControlFrame {
  kind: 'control'
  sessionId: number
  type: string
  seq: number
  payload?: unknown
}

export type StreamFrame = StreamDeltaFrame | StreamControlFrame

export interface LiveEventCoalescerOptions {
  maxBufferedBytes?: number
  onFlush: (frames: StreamFrame[]) => void
}

/**
 * Coalesces rapid streaming deltas for the same `(sessionId, turnId, channel, key)`
 * while preserving exact ordering around control events and bounding buffered bytes.
 */
export class LiveEventCoalescer {
  private readonly queue: StreamFrame[] = []
  private readonly maxBufferedBytes: number
  private bufferedBytes = 0

  constructor(private readonly options: LiveEventCoalescerOptions) {
    this.maxBufferedBytes = Math.max(1024, options.maxBufferedBytes ?? 64 * 1024)
  }

  pushDelta(input: {
    sessionId: number
    turnId: number
    channel: StreamDeltaChannel
    key?: string
    text: string
    seq: number
  }): void {
    if (!input.text) return
    const key = input.key ?? ''
    const bytes = Buffer.byteLength(input.text, 'utf8')
    const tail = this.queue.at(-1)

    if (
      tail
      && tail.kind === 'delta'
      && tail.sessionId === input.sessionId
      && tail.turnId === input.turnId
      && tail.channel === input.channel
      && tail.key === key
    ) {
      tail.text += input.text
      tail.lastSeq = input.seq
      tail.mergedCount += 1
    }
    else {
      this.queue.push({
        kind: 'delta',
        sessionId: input.sessionId,
        turnId: input.turnId,
        channel: input.channel,
        key,
        text: input.text,
        firstSeq: input.seq,
        lastSeq: input.seq,
        mergedCount: 1,
      })
    }

    this.bufferedBytes += bytes
    if (this.bufferedBytes >= this.maxBufferedBytes) {
      this.flush()
    }
  }

  pushControl(frame: Omit<StreamControlFrame, 'kind'>): void {
    this.queue.push({ kind: 'control', ...frame })
    this.flush()
  }

  pendingCount(): number {
    return this.queue.length
  }

  flush(): StreamFrame[] {
    if (this.queue.length === 0) return []
    const batch = this.queue.splice(0, this.queue.length)
    this.bufferedBytes = 0
    this.options.onFlush(batch)
    return batch
  }
}

export const IDLE_COMPACTION_MIN_TOKENS = 100_000
export const IDLE_COMPACTION_CACHE_LEAD_MS = 2 * 60_000

export interface IdleCompactionDecision {
  shouldCompact: boolean
  reason: string
  contextTokens: number
  contextWindowTokens: number
  utilizationPercent: number
}

/**
 * Decide whether an idle session should run proactive background compaction
 * before its prompt cache expires or before hitting context overflow.
 */
export function evaluateIdleCompaction(
  session: Pick<SessionState, 'state' | 'driverKind' | 'model' | 'turns' | 'pendingApprovals' | 'pendingInputs'>,
  options: {
    contextTokens?: number
    hasPendingBackgroundTasks?: boolean
    cacheExpiresAt?: number | null
    minContextTokens?: number
    cacheLeadMs?: number
    forceRatio?: number
    now?: number
  } = {},
): IdleCompactionDecision {
  const contextWindowTokens = contextWindowTokensFor(session.driverKind, session.model)
  const measuredTokens = options.contextTokens ?? session.turns.reduce(
    (sum, turn) => sum + (turn.tokensIn ?? 0) + (turn.tokensOut ?? 0),
    0,
  )
  const utilizationPercent = contextWindowTokens > 0
    ? Math.min(100, Math.round((measuredTokens / contextWindowTokens) * 100))
    : 0

  const base = {
    contextTokens: measuredTokens,
    contextWindowTokens,
    utilizationPercent,
  }

  if (session.state !== 'idle') {
    return { ...base, shouldCompact: false, reason: 'session-not-idle' }
  }
  if ((session.pendingApprovals?.length ?? 0) > 0 || (session.pendingInputs?.length ?? 0) > 0) {
    return { ...base, shouldCompact: false, reason: 'awaiting-human-response' }
  }
  if (options.hasPendingBackgroundTasks) {
    return { ...base, shouldCompact: false, reason: 'background-tasks-active' }
  }

  const minTokens = options.minContextTokens ?? IDLE_COMPACTION_MIN_TOKENS
  if (measuredTokens < minTokens) {
    return { ...base, shouldCompact: false, reason: 'below-min-context-threshold' }
  }

  const forceRatio = options.forceRatio ?? 0.85
  if (measuredTokens / contextWindowTokens >= forceRatio) {
    return { ...base, shouldCompact: true, reason: 'high-context-utilization' }
  }

  const now = options.now ?? Date.now()
  const leadMs = options.cacheLeadMs ?? IDLE_COMPACTION_CACHE_LEAD_MS
  if (typeof options.cacheExpiresAt === 'number' && options.cacheExpiresAt > now && (options.cacheExpiresAt - now) <= leadMs) {
    return { ...base, shouldCompact: true, reason: 'prompt-cache-expiring-soon' }
  }

  return { ...base, shouldCompact: false, reason: 'cache-still-warm' }
}
