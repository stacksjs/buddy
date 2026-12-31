import type { TurnState } from '@harness/engine'
import { expect, it } from 'bun:test'
import { historicalContext } from '../src/handoff'

it('keeps intact original and recent history under the UTF-8 budget', () => {
  const turn = (id: number, prompt: string, response: string, status: TurnState['status'] = 'complete'): TurnState => ({
    id, prompt, response, status, role: 'user', toolCalls: [], tokensIn: 0, tokensOut: 0, cost: 0,
  })
  const freshRequest = 'Keep the new request exactly as supplied.\n"Next step"'
  const context = historicalContext([
    turn(1, 'Preserve the first requirement.', 'Understood.'),
    turn(2, 'Do not clip this response.', '🧪'.repeat(5_000)),
    turn(3, 'Follow up on the latest task.', 'Partial work from the interrupted turn.', 'interrupted'),
    turn(4, 'New request outside the saved boundary.', ''),
  ], 3, { text: freshRequest })

  expect(context).toBeDefined()
  expect(Buffer.byteLength(JSON.stringify(context!.items))).toBeLessThan(16_000)
  expect(context!.items.map(item => item.role)).toEqual(['user', 'user', 'assistant', 'user', 'user', 'assistant'])
  const [history, request] = context!.inlinePrompt.split('\n\nNew user request:\n')
  expect(Buffer.byteLength(history)).toBeLessThan(16_000)
  expect(history).toContain('1 historical items omitted.')
  expect(history).toContain('Preserve the first requirement.')
  expect(history).toContain('Partial work from the interrupted turn.')
  expect(history).toContain('"status":"interrupted"')
  expect(history).not.toContain('🧪')
  expect(history).not.toContain('New request outside the saved boundary.')
  expect(request).toBe(freshRequest)
})

it('keeps the latest exchange intact when the operator sets a smaller history allowance', () => {
  const previous = process.env.HARNESS_CONTEXT_HANDOFF_TOKEN_CAP
  process.env.HARNESS_CONTEXT_HANDOFF_TOKEN_CAP = '1'
  const turn = (id: number, prompt: string, response: string): TurnState => ({
    id, prompt, response, status: 'complete', role: 'user', toolCalls: [], tokensIn: 0, tokensOut: 0, cost: 0,
  })
  try {
    const earliest = 'An original requirement: ' + 'a'.repeat(500)
    const recent = 'The latest requirement: ' + 'b'.repeat(500)
    const context = historicalContext([
      turn(1, earliest, 'Original answer.'),
      turn(2, recent, 'Recent answer.'),
    ], 2, { text: 'Continue.' })
    const serialized = JSON.stringify(context?.items)
    expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(1_024)
    expect(serialized).toContain(recent)
    expect(serialized).toContain('Recent answer.')
    expect(serialized).not.toContain(earliest)
    expect(context?.inlinePrompt).toEndWith('\n\nNew user request:\nContinue.')
  }
  finally {
    if (previous === undefined) delete process.env.HARNESS_CONTEXT_HANDOFF_TOKEN_CAP
    else process.env.HARNESS_CONTEXT_HANDOFF_TOKEN_CAP = previous
  }
})
