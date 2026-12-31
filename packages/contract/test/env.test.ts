import { describe, expect, test } from 'bun:test'
import { buddyEnv } from '../src/env'

describe('buddyEnv', () => {
  test('prefers BUDDY_* over HARNESS_*', () => {
    expect(buddyEnv('PORT', { BUDDY_PORT: '4000', HARNESS_PORT: '3789' })).toBe('4000')
  })

  test('falls back to HARNESS_* when BUDDY_* is unset or empty', () => {
    expect(buddyEnv('PORT', { HARNESS_PORT: '3789' })).toBe('3789')
    expect(buddyEnv('PORT', { BUDDY_PORT: '', HARNESS_PORT: '3789' })).toBe('3789')
  })

  test('accepts already-prefixed suffixes and returns undefined when missing', () => {
    expect(buddyEnv('BUDDY_DATA_DIR', { BUDDY_DATA_DIR: '/tmp/buddy' })).toBe('/tmp/buddy')
    expect(buddyEnv('HARNESS_DATA_DIR', { HARNESS_DATA_DIR: '/tmp/legacy' })).toBe('/tmp/legacy')
    expect(buddyEnv('MISSING_VAR', {})).toBeUndefined()
  })
})
