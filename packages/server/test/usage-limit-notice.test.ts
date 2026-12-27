import { describe, expect, it } from 'bun:test'
import { usageLimitNotice, watchUsageLimit } from '../src/browser-usage-limit'

const now = new Date(2026, 11, 26, 12, 0).getTime()
const limit = { turnId: 3, resetsAt: new Date(2026, 11, 26, 15, 30).getTime(), resume: false }

describe('usage limit notice', () => {
  it('names the reset and offers the one useful choice', () => {
    expect(usageLimitNotice(undefined, now)).toBeUndefined()
    expect(usageLimitNotice(limit, now)).toMatchObject({ text: expect.stringMatching(/resets at .*3:30/u), action: { label: 'Continue at reset', resume: true } })
    expect(usageLimitNotice({ ...limit, resume: true }, now)).toMatchObject({ text: expect.stringContaining('continues at'), action: { resume: false } })
    expect(usageLimitNotice(limit, limit.resetsAt)?.action?.label).toBe('Continue now')
    expect(usageLimitNotice({ ...limit, resetsAt: new Date(2026, 11, 28, 9).getTime() }, now)?.text).toMatch(/resets Monday at/u)
  })

  it('offers nothing to wait for when the agent gave no reset time', () => {
    expect(usageLimitNotice({ turnId: 3, resume: false }, now)?.action).toBeUndefined()
  })

  it('updates when the limit resets', async () => {
    const shown: Array<string | undefined> = []
    const stop = watchUsageLimit({ turnId: 3, resetsAt: Date.now() + 40, resume: false }, notice => shown.push(notice?.action?.label))
    await Bun.sleep(120)
    stop()
    expect(shown).toEqual(['Continue at reset', 'Continue now'])
  })
})
