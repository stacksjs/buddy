import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { emptyState, type SessionState } from '@harness/engine'
import { translateUi, uiCatalogFor } from '../src/i18n-catalog'
import { OperationStores, respondOperations } from '../src/operations-http'
import { aggregateProjectRepositories, summarizeSessionSubagents } from '../src/subagents-and-multirepo'
import { buildTranscriptionPostProcessingPrompt, cleanDictationTranscript, synthesizeThreadTitle } from '../src/text-helpers'

describe('8-locale UI catalog, smart titles, dictation cleanup, subagents, and multi-repo summary', () => {
  test('resolves UI strings across locales with parameter interpolation (#41463)', () => {
    expect(translateUi('ja', 'nav.newThread')).toBe('新規スレッド')
    expect(translateUi('es-MX', 'usage.estimatedValue', { value: '$4.20' })).toBe('Valor API est.: $4.20')
    expect(uiCatalogFor('fr').strings['nav.triage']).toBe('Triage')
    expect(uiCatalogFor('unknown').locale).toBe('en')
  })

  test('synthesizes clean thread titles and cleans dictation self-corrections', () => {
    expect(synthesizeThreadTitle('Hey please can you fix the OAuth token refresh bug? ```ts\nfoo()\n```')).toBe('Fix the OAuth token refresh bug')
    expect(cleanDictationTranscript('deploy to staging scratch that deploy to production , please')).toBe('Deploy to production, please')

    const prompt = buildTranscriptionPostProcessingPrompt('Clean speech.', 'add tests', {
      text: 'Please fix auth',
      selection: { start: 11, end: 15 },
    }, 'scratch that')
    expect(prompt).toContain('<composer_selection>\nauth\n</composer_selection>')
    expect(prompt).toContain('Correction cue: "scratch that"')
  })

  test('summarizes session subagents (#49751) and aggregates multi-repo projects (#35925)', async () => {
    const session: SessionState = {
      id: 14,
      workspaceId: 1,
      driverKind: 'claude',
      model: 'claude-sonnet-4',
      providerSessionId: '',
      state: 'running',
      lastSeq: 5,
      checkpoints: [],
      pendingApprovals: [],
      pendingInputs: [],
      followUps: { items: [] },
      isolate: false,
      worktreePath: '',
      turns: [
        {
          id: 1,
          role: 'user',
          status: 'running',
          prompt: 'audit repo',
          response: '',
          tokensIn: 0,
          tokensOut: 0,
          cost: 0,
          toolCalls: [],
          subagents: [
            { taskId: 'task-1', providerSessionId: 'ps-1', status: 'completed', parentCallId: 'c1', title: 'Security Reviewer' },
            { taskId: 'task-2', providerSessionId: 'ps-1', status: 'running', parentCallId: 'c2', title: 'Run perf benchmark' },
          ],
          subagentReplies: [
            { parentCallId: 'c1', text: 'No leaks found' },
          ],
        },
      ],
    } as unknown as SessionState

    const sub = summarizeSessionSubagents(session)
    expect(sub.total).toBe(2)
    expect(sub.activeCount).toBe(1)
    expect(sub.counts.completed).toBe(1)
    expect(sub.counts.running).toBe(1)
    expect(sub.items[0]?.label).toBe('Security Reviewer')
    expect(sub.items[0]?.replyPreview).toBe('No leaks found')

    const multi = aggregateProjectRepositories([
      { name: 'api', path: '/repo/api', branch: 'feat/v2', dirtyFiles: 2, ahead: 1, behind: 0 },
      { name: 'web', path: '/repo/web', branch: 'feat/v2', dirtyFiles: 0, ahead: 0, behind: 0 },
    ])
    expect(multi.overallStatus).toBe('dirty')
    expect(multi.branchesAligned).toBe(true)
    expect(multi.totalDirtyFiles).toBe(2)

    const dir = mkdtempSync(join(tmpdir(), 'harness-i18n-sub-'))
    const dbPath = join(dir, 'ops.db')
    const stores = new OperationStores(dbPath)
    const state = emptyState()
    state.sessions.set(14, session)
    try {
      const locRes = await respondOperations(stores, state, dbPath, new Request('http://127.0.0.1/api/locale/strings?locale=de'), new URL('http://127.0.0.1/api/locale/strings?locale=de'))
      expect(await locRes.json()).toMatchObject({ locale: 'de', strings: { 'nav.settings': 'Einstellungen' } })

      const subRes = await respondOperations(stores, state, dbPath, new Request('http://127.0.0.1/api/threads/subagents?session=14'), new URL('http://127.0.0.1/api/threads/subagents?session=14'))
      expect(await subRes.json()).toMatchObject({ subagents: { total: 2, activeCount: 1 } })
    }
    finally {
      stores.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
