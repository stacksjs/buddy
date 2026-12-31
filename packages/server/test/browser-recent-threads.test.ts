import { describe, expect, it } from 'bun:test'
import { firstRecentThread, recentThreadLimit, recentThreadOrder } from '../src/browser-recent-threads'

describe('recent threads', () => {
  it('lists visits first, then the sidebar, without threads that are gone', () => {
    expect(recentThreadOrder([4, 9, 2], [1, 2, 3, 4])).toEqual({ order: [4, 2, 1, 3], visited: 2 })
  })

  it('fills to the limit but never cuts visits', () => {
    const ids = Array.from({ length: 14 }, (_, index) => index + 1)
    expect(recentThreadOrder([3], ids).order).toHaveLength(recentThreadLimit)
    expect(recentThreadOrder(ids, ids).order).toEqual(ids)
  })

  it('opens on the previous thread, or the oldest visit going backward', () => {
    expect(firstRecentThread(5, 3, false, false)).toBe(1)
    expect(firstRecentThread(5, 3, false, true)).toBe(2)
    expect(firstRecentThread(5, 1, false, true)).toBe(4)
  })

  it('offers the last thread from a draft, and nothing when there is nowhere to go', () => {
    expect(firstRecentThread(1, 1, true, false)).toBe(0)
    expect(firstRecentThread(1, 1, false, false)).toBe(-1)
    expect(firstRecentThread(0, 0, true, false)).toBe(-1)
  })
})
