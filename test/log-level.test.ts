import { afterEach, describe, expect, it } from 'bun:test'
import process from 'node:process'
import { Logger } from '../src/utils/logger'

describe('BUDDY_LOG_LEVEL', () => {
  const saved = process.env.BUDDY_LOG_LEVEL
  afterEach(() => {
    if (saved === undefined)
      delete process.env.BUDDY_LOG_LEVEL
    else
      process.env.BUDDY_LOG_LEVEL = saved
  })

  it('success case - sets the level commands log at', () => {
    process.env.BUDDY_LOG_LEVEL = 'error'
    expect(Logger.quiet().logLevel).toBe('error')
  })

  it('edge case - --verbose and an embedding tool still win', () => {
    process.env.BUDDY_LOG_LEVEL = 'warn'
    expect([Logger.verbose().logLevel, Logger.silent().logLevel]).toEqual(['debug', 'silent'])
  })

  it('failure case - an unknown level leaves the default', () => {
    process.env.BUDDY_LOG_LEVEL = 'loud'
    expect(Logger.quiet().logLevel).toBe('info')
  })
})
