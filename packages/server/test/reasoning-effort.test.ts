import { expect, it } from 'bun:test'
import { nextReasoningEffort } from '../src/reasoning-effort'

it('steps through a model\'s efforts and stops at either end', () => {
  const efforts = ['low', 'medium', 'high']
  expect(nextReasoningEffort(efforts, 'medium', 1)).toBe('high')
  expect(nextReasoningEffort(efforts, 'high', 1)).toBe('high')
  expect(nextReasoningEffort(efforts, 'low', -1)).toBe('low')
  expect(nextReasoningEffort(efforts, '', 1)).toBe('medium')
  expect(nextReasoningEffort(efforts, 'retired', -1)).toBe('medium')
  expect(nextReasoningEffort([], 'medium', 1)).toBeUndefined()
})
