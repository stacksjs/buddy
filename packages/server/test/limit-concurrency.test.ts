import { describe, expect, it } from 'bun:test'
import { limitConcurrency } from '../src/limit-concurrency'

describe('limitConcurrency', () => {
  it('keeps to the limit, in order, and carries on after a failure', async () => {
    const limit = limitConcurrency(2)
    const started: number[] = []
    let active = 0
    let most = 0
    const work = (id: number) => limit(async () => {
      started.push(id)
      most = Math.max(most, ++active)
      await Bun.sleep(5)
      active--
      if (id === 1) throw new Error('one failed')
      return id
    })
    const results = await Promise.allSettled([0, 1, 2, 3, 4].map(work))
    expect(most).toBe(2)
    expect(started).toEqual([0, 1, 2, 3, 4])
    expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected', 'fulfilled', 'fulfilled', 'fulfilled'])
    expect(await work(5)).toBe(5)
  })
})
