import { expect, it } from 'bun:test'
import { claudeExecutable } from '../src/claude-executable'

const onPath = () => '/usr/local/bin/claude'

it('runs the installed Claude Code only when the SDK came without one', () => {
  expect(claudeExecutable('/opt/claude', () => false, onPath)).toBe('/opt/claude')
  expect(claudeExecutable(undefined, () => true, onPath)).toBeUndefined()
  expect(claudeExecutable(undefined, () => false, onPath)).toBe('/usr/local/bin/claude')
  expect(claudeExecutable(undefined, () => false, () => null)).toBeUndefined()
})
