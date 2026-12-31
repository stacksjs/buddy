import { describe, expect, it } from 'bun:test'
import { redact, redactDeep, REDACTED } from '../src/ai/redact'

describe('redact hardening', () => {
  it('handles circular object references without throwing', () => {
    const obj: Record<string, unknown> = { token: 'ghp_1234567890abcdef1234567890' }
    obj.self = obj
    const sanitized = redactDeep(obj) as Record<string, unknown>
    expect(sanitized.token).toBe(REDACTED)
    expect(sanitized.self).toBe('[circular]')
  })

  it('redacts Linear, PyPI, RubyGems, HuggingFace, and Telegram bot tokens', () => {
    const linear = `lin_api_${'a1B2c3D4e5'.repeat(3)}`
    const pypi = `pypi-${'AbCdEf012345'.repeat(3)}`
    const rubygems = `rubygems_${'deadbeef'.repeat(5)}`
    const hf = `hf_${'AbCdEf0123456789abcd'}`
    const telegram = 'https://api.telegram.org/bot123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11/sendMessage'

    expect(redact(linear)).toBe(REDACTED)
    expect(redact(pypi)).toBe(REDACTED)
    expect(redact(rubygems)).toBe(REDACTED)
    expect(redact(hf)).toBe(REDACTED)
    expect(redact(telegram)).toBe('https://api.telegram.org/bot[redacted]/sendMessage')
  })
})
