import type { SessionState, WorkspaceState } from '@harness/engine'
import { expect, test } from 'bun:test'
import { threadSidebarLayout } from '../src/thread-sidebar'

function thread(id: number, state: SessionState['state'], lastTurn?: string): SessionState {
  return { id, workspaceId: 1, state, lastSeq: id, followUps: { entries: [] }, turns: lastTurn ? [{ id, status: lastTurn, prompt: `Thread ${id}` }] : [] } as unknown as SessionState
}

test('a row says what its thread needs, in an icon and in words', () => {
  const layout = threadSidebarLayout(1, [{ id: 1, path: '/work/app' } as unknown as WorkspaceState], [
    thread(1, 'awaiting-approval', 'running'), thread(2, 'awaiting-input', 'running'), thread(3, 'running', 'running'),
    thread(4, 'idle', 'failed'), thread(5, 'failed'), thread(6, 'idle', 'complete'),
  ])
  const rows = new Map(layout.flatMap(section => section.rows).map(row => [row.id, row]))
  expect([1, 2, 3, 4, 5, 6].map(id => rows.get(id)?.status)).toEqual([
    'Waiting for your approval', 'Waiting for your answer', 'Working', 'Last turn failed', 'Last turn failed', '',
  ])
  expect(rows.get(4)?.icon).not.toBe(rows.get(6)?.icon)
})
