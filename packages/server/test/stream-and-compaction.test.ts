import { describe, expect, test } from 'bun:test'
import { evaluateIdleCompaction, LiveEventCoalescer, type StreamFrame } from '../src/stream-and-compaction'

describe('Live event stream coalescer and idle context compaction planner', () => {
  test('merges adjacent streaming deltas, preserves order around control frames, and respects byte budget', () => {
    const flushed: StreamFrame[][] = []
    const coalescer = new LiveEventCoalescer({
      maxBufferedBytes: 1024,
      onFlush: batch => flushed.push(batch),
    })

    coalescer.pushDelta({ sessionId: 1, turnId: 2, channel: 'assistant', text: 'Hel', seq: 1 })
    coalescer.pushDelta({ sessionId: 1, turnId: 2, channel: 'assistant', text: 'lo ', seq: 2 })
    coalescer.pushDelta({ sessionId: 1, turnId: 2, channel: 'assistant', text: 'world', seq: 3 })
    coalescer.pushControl({ sessionId: 1, type: 'turn.completed', seq: 4 })

    expect(flushed.length).toBe(1)
    expect(flushed[0]).toEqual([
      {
        kind: 'delta',
        sessionId: 1,
        turnId: 2,
        channel: 'assistant',
        key: '',
        text: 'Hello world',
        firstSeq: 1,
        lastSeq: 3,
        mergedCount: 3,
      },
      {
        kind: 'control',
        sessionId: 1,
        type: 'turn.completed',
        seq: 4,
      },
    ])

    // Exceeding byte budget auto-flushes immediately
    coalescer.pushDelta({ sessionId: 1, turnId: 3, channel: 'tool-output', key: 'call-1', text: 'x'.repeat(1100), seq: 5 })
    expect(flushed.length).toBe(2)
    expect(coalescer.pendingCount()).toBe(0)
  })

  test('triggers idle compaction only when above min context tokens and safe to run', () => {
    const idleSession = {
      state: 'idle' as const,
      driverKind: 'claude' as const,
      model: 'claude-sonnet-4',
      turns: [],
      pendingApprovals: [],
      pendingInputs: [],
    }
    const now = 1_000_000

    // Below 100K threshold
    expect(evaluateIdleCompaction(idleSession, { contextTokens: 50_000, now }).shouldCompact).toBe(false)

    // Above 100K and prompt cache expires within 2 minutes -> compact
    const expiring = evaluateIdleCompaction(idleSession, {
      contextTokens: 120_000,
      cacheExpiresAt: now + 90_000,
      now,
    })
    expect(expiring.shouldCompact).toBe(true)
    expect(expiring.reason).toBe('prompt-cache-expiring-soon')

    // Blocked when background tasks are active
    const blocked = evaluateIdleCompaction(idleSession, {
      contextTokens: 180_000,
      hasPendingBackgroundTasks: true,
      now,
    })
    expect(blocked.shouldCompact).toBe(false)
    expect(blocked.reason).toBe('background-tasks-active')

    // High utilization >= 85% triggers compaction even without expiring cache
    const full = evaluateIdleCompaction(idleSession, {
      contextTokens: 180_000,
      now,
    })
    expect(full.shouldCompact).toBe(true)
    expect(full.reason).toBe('high-context-utilization')
  })
})
