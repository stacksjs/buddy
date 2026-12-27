import type { SessionState } from '@harness/engine'
import { expect, it } from 'bun:test'
import { exportThread, renderThreadMarkdown, validateImportedThreadBundle } from '../src/thread-export'

const session = {
  id: 7, driverKind: 'claude', model: 'claude-opus-5', modelName: 'Opus 5', navigation: { title: 'Fix the parser' },
  turns: [{
    id: 1, role: 'user', status: 'complete', prompt: 'Why does it fail?', response: 'The token is never closed.',
    tokensIn: 1200, tokensOut: 80, cost: 4500,
    toolCalls: [
      { callId: 'a', name: 'Bash', detail: 'bun test', ok: false },
      { callId: 'b', name: 'Read', ok: null },
    ],
  }],
} as unknown as SessionState

it('exports what the thread holds, with its replies, tools, and totals', () => {
  const bundle = exportThread(session, '/srv/app', new Date(0))
  expect(bundle.thread).toMatchObject({ title: 'Fix the parser', provider: 'claude', model: 'Opus 5', workspacePath: '/srv/app' })
  expect(bundle.totals).toEqual({ turns: 1, inputTokens: 1200, outputTokens: 80, costMicros: 4500 })
  expect(bundle.turns[0]).toMatchObject({
    response: 'The token is never closed.',
    toolCalls: [{ name: 'Bash', status: 'failed', summary: 'bun test' }, { name: 'Read', status: 'running' }],
  })
  // Harness does not keep the time of a turn with the thread, and says so by omission.
  expect(bundle.turns[0]).not.toHaveProperty('createdAt')

  const markdown = renderThreadMarkdown(bundle)
  expect(markdown).toContain('# Fix the parser')
  expect(markdown).toContain('Why does it fail?')
  expect(markdown).toContain('- `Bash` (failed): bun test')
  expect(markdown).toContain('The token is never closed.')
  expect(validateImportedThreadBundle(JSON.stringify(bundle))).toMatchObject({ ok: true, bundle: { turns: [{ response: 'The token is never closed.' }] } })
})
