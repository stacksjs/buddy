import { describe, expect, it } from 'bun:test'
import { headAndTail } from '../src/utils/text'

describe('headAndTail', () => {
  it('success case - keeps whole lines from both ends', () => {
    const text = Array.from({ length: 100 }, (_, index) => `line ${index}`).join('\n')
    const short = headAndTail(text, 90)

    expect(short).toBe('line 0\nline 1\nline 2\nline 3\n\n[… 706 characters left out …]\n\nline 93\nline 94\nline 95\nline 96\nline 97\nline 98\nline 99')
  })

  it('edge case - leaves short text alone, and cuts a line that is too long', () => {
    expect(headAndTail('short', 5)).toBe('short')
    expect(headAndTail('a'.repeat(50), 30)).toBe(`${'a'.repeat(10)}\n\n[… 20 characters left out …]\n\n${'a'.repeat(20)}`)
  })
})
