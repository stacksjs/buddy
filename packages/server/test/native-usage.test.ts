import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { NativeUsageHistory } from '../src/native-usage'

const at = Date.parse('2026-11-01T10:30:00Z')
function dump(root: string, name: string, rows: object[]): string {
  const file = join(root, name)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
  return file
}

function codexLine(type: string, payload: object, offset: number) {
  return { type, timestamp: new Date(at + offset).toISOString(), payload }
}

function snapshot(offset: number, input: number, output: number, totalInput = input, totalOutput = output) {
  return codexLine('event_msg', { type: 'token_count', info: {
    last_token_usage: { input_tokens: input, output_tokens: output },
    total_token_usage: { input_tokens: totalInput, output_tokens: totalOutput },
  } }, offset)
}

describe('native usage history', () => {
  it('counts Codex requests once across rollouts and archives, and skips inherited fork copies', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-usage-native-')))
    const history = new NativeUsageHistory()
    try {
      const parent = [
        codexLine('session_meta', { id: 'parent', cwd: '/fixture/project' }, 0),
        codexLine('turn_context', { model: 'fixture-model', turn_id: 'parent-turn' }, 0),
        snapshot(10, 80, 20),
        snapshot(11, 80, 20),
        codexLine('turn_context', { model: 'fixture-model', turn_id: 'request-ledger' }, 500),
        codexLine('token_usage_record', { response_id: 'request', usage: { input_tokens: 30, output_tokens: 10 } }, 501),
        snapshot(502, 30, 10, 110, 30),
      ]
      dump(root, 'sessions/2026/11/01/parent.jsonl', parent)
      dump(root, 'archived_sessions/parent.jsonl', parent)
      dump(root, 'sessions/2026/11/01/fork.jsonl', [
        codexLine('session_meta', { id: 'fork', forked_from_id: 'parent' }, 1000),
        codexLine('turn_context', { model: 'fixture-model', turn_id: 'parent-turn' }, 1010),
        snapshot(1020, 80, 20),
        codexLine('turn_context', { model: 'fixture-model', turn_id: 'fork-turn' }, 5000),
        snapshot(5200, 9, 1, 89, 21),
      ])
      const summed = await history.read('codex', root, at + 10_000)
      expect(summed.incomplete).toBe(false)
      expect(summed.records.map(({ session, turn, input, output }) => [session, turn, input, output]).sort()).toEqual([
        ['fork', 'fork-turn', 9, 1], ['parent', 'parent-turn', 80, 20], ['parent', 'request-ledger', 30, 10],
      ])

      dump(root, 'sessions/2026/11/01/new.jsonl', [
        codexLine('session_meta', { id: 'new' }, 7000),
        codexLine('turn_context', { model: 'fixture-model' }, 7000),
        snapshot(7100, 20, 5),
      ])
      expect((await history.read('codex', root, at + 11_000)).records).toHaveLength(3)
      expect((await history.read('codex', root, at + 11_000, true)).records).toHaveLength(4)
    }
    finally { rmSync(root, { recursive: true }) }
  })

  it('merges Claude content blocks, captures cache tokens and ignores symlinked foreign history', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-usage-claude-')))
    try {
      const message = (id: string, output: number) => ({
        type: 'assistant', sessionId: 'claude-session', uuid: id, timestamp: new Date(at).toISOString(),
        cwd: '/fixture/project', costUSD: 0.03125, message: {
          id, model: 'fixture-claude', text: 'private prompt and account token',
          usage: { input_tokens: 60, cache_read_input_tokens: 15, cache_creation_input_tokens: 15, output_tokens: output },
        },
      })
      dump(root, 'clinic/projects/project/visible.jsonl', [message('same', 2), message('same', 10)])
      const foreign = dump(root, 'private/foreign.jsonl', [message('foreign', 50)])
      if (process.platform !== 'win32') symlinkSync(foreign, join(root, 'clinic/projects/project/foreign.jsonl'))
      writeFileSync(join(root, 'clinic/projects/project/malformed.jsonl'), '{broken}\n')
      const report = await new NativeUsageHistory().read('claude', join(root, 'clinic'), at + 5000)
      expect(report.incomplete).toBe(true)
      expect(report.records).toEqual([expect.objectContaining({ session: 'claude-session', input: 90, output: 10, cost: 31_250 })])
      expect(JSON.stringify(report)).not.toContain('private prompt')
    }
    finally { rmSync(root, { recursive: true }) }
  })
})
