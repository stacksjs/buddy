import { describe, expect, it } from 'bun:test'

describe('Craft shortcut and gesture bridge', () => {
  it('registers the Cmd+Shift+H summon shortcut and swipe gesture bridge cleanly', () => {
    const registered: { id: string, accelerator: string }[] = []
    const swipeHandlers: Array<(ev: { phase: string, dx: number, dy: number }) => void> = []

    const bridge = {
      shortcuts: {
        register(input: { id: string, accelerator: string }) {
          registered.push(input)
        },
      },
      gestures: {
        onSwipe(handler: (ev: { phase: string, dx: number, dy: number }) => void) {
          swipeHandlers.push(handler)
          return () => {
            const idx = swipeHandlers.indexOf(handler)
            if (idx >= 0) swipeHandlers.splice(idx, 1)
          }
        },
      },
    }

    bridge.shortcuts.register({ id: 'harness.summon', accelerator: 'Cmd+Shift+H' })
    let committedDirection = 0
    const unsub = bridge.gestures.onSwipe((ev) => {
      if (ev.phase === 'ended' && Math.abs(ev.dx) > Math.abs(ev.dy) && Math.abs(ev.dx) >= 48) {
        committedDirection = ev.dx > 0 ? -1 : 1
      }
    })

    expect(registered).toEqual([{ id: 'harness.summon', accelerator: 'Cmd+Shift+H' }])
    swipeHandlers[0]?.({ phase: 'ended', dx: -80, dy: 8 })
    expect(committedDirection).toBe(1)
    unsub()
    expect(swipeHandlers).toHaveLength(0)
  })
})
