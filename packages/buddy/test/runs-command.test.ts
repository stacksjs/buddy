import { describe, expect, it } from 'bun:test'
import { delimiter } from 'node:path'
import { command, commandEnvironment } from '../src/runs/command'

describe('runs command helper', () => {
  it('deduplicates PATH segments while preserving order', () => {
    const prev = process.env.PATH
    try {
      process.env.PATH = ['/usr/bin', '/opt/homebrew/bin', '/usr/bin', '/usr/local/bin', '/opt/homebrew/bin'].join(delimiter)
      const env = commandEnvironment()
      const segments = (env.PATH ?? '').split(delimiter)
      expect(segments.length).toBe(new Set(segments).size)
      expect(segments.indexOf('/usr/bin')).toBeLessThan(segments.indexOf('/opt/homebrew/bin'))
      expect(env.GH_PROMPT_DISABLED).toBe('1')
      expect(env.GIT_TERMINAL_PROMPT).toBe('0')
    }
    finally {
      process.env.PATH = prev
    }
  })

  it('short-circuits immediately when signal is already aborted without spawning', async () => {
    const controller = new AbortController()
    controller.abort()
    // Non-existent binary proves Bun.spawn was never invoked.
    const result = await command(['/nonexistent/binary/that/would/throw'], { signal: controller.signal })
    expect(result).toEqual({
      code: 124,
      output: '',
      error: 'Stopped before it finished.',
    })
  })
})
