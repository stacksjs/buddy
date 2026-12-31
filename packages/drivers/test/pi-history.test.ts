import { expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { activePiBranch, lastPiEntryId, piForkBoundary } from '../src/pi-history'

it('uses the next prompt on the active branch for a historical fork', () => {
  const entries = [
    { id: 'prompt', parentId: null, type: 'message', message: { role: 'user' } },
    { id: 'answer', parentId: 'prompt', type: 'message' },
    { id: 'abandoned', parentId: 'answer', type: 'message', message: { role: 'user' } },
    { id: 'thinking', parentId: 'answer', type: 'thinking_level_change' },
    { id: 'next', parentId: 'thinking', type: 'message', message: { role: 'user' } },
    { id: 'latest', parentId: 'next', type: 'message' },
  ]
  const branch = activePiBranch({ entries, leafId: 'latest' })!
  expect(piForkBoundary(branch, 'answer')).toEqual({ before: 'next', retained: ['prompt', 'answer'] })
  expect(piForkBoundary(branch, 'latest')).toEqual({ retained: ['prompt', 'answer', 'next', 'latest'] })
  expect(piForkBoundary(branch, 'abandoned')).toBeNull()
})

it('refuses broken branches and cuts that would retain later compaction', () => {
  const entries = [
    { id: 'answer', parentId: null, type: 'message' },
    { id: 'later', parentId: 'answer', type: 'compaction' },
    { id: 'next', parentId: 'later', type: 'message', message: { role: 'user' } },
  ]
  expect(piForkBoundary(activePiBranch({ entries, leafId: 'next' })!, 'answer')).toBeNull()
  expect(activePiBranch({ entries: [{ ...entries[2], parentId: 'next' }], leafId: 'next' })).toBeNull()
  expect(activePiBranch({ entries: [entries[2]], leafId: 'next' })).toBeNull()
})

it('reads a complete native cursor from the end of a large session', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'pi-history-tail-'))
  try {
    const session = join(folder, 'session.jsonl')
    const header = JSON.stringify({ type: 'session', id: 'header' }) + '\n'
    const largerEntry = JSON.stringify({ type: 'message', text: 'に'.repeat(262144), id: 'older' }) + '\n'
    await Bun.write(session, header)
    expect(await lastPiEntryId(session)).toBeUndefined()
    await Bun.write(session, header + largerEntry)
    expect(await lastPiEntryId(session)).toBeUndefined()
    await Bun.write(session, header + largerEntry + '{"type":"message","id":"latest"}\n')
    expect(await lastPiEntryId(session)).toBe('latest')
    await Bun.write(session, header + largerEntry + '{"type":"message","id":"partial"')
    expect(await lastPiEntryId(session)).toBeUndefined()
  }
  finally { rmSync(folder, { recursive: true, force: true }) }
})
