import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { emptyState } from '@harness/engine'
import { sanitizeDiagnosticText } from '../src/feedback'
import { OperationStores, respondOperations } from '../src/operations-http'

describe('milestones, declarative home widgets, and sanitized feedback reports', () => {
  test('publishes deduplicated milestones, persists widgets, and scrubs secrets in feedback diagnostics', async () => {
    expect(sanitizeDiagnosticText('Failed with Bearer abcdef1234567890 at /Users/chris/Code/app using sk-liveSecretKey12345'))
      .toBe('Failed with Bearer [REDACTED] at ~/Code/app using [REDACTED_TOKEN]')

    const dir = mkdtempSync(join(tmpdir(), 'harness-mwf-'))
    const dbPath = join(dir, 'ops.db')
    const stores = new OperationStores(dbPath)
    const state = emptyState()
    state.profiles.set(1, { id: 1, name: 'Work', icon: '', tint: '', position: 1, workspaceIds: [], mcpServers: [] })

    try {
      // 1. Milestones publish + dedupe + cursor read
      const m1 = await respondOperations(
        stores,
        state,
        dbPath,
        new Request('http://127.0.0.1/api/milestones', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            kind: 'pr.woke_thread',
            profileId: 1,
            sessionId: 9,
            summary: 'CI failed on PR #42',
            actorType: 'system',
            dedupeKey: 'pr-42-run-1',
          }),
        }),
        new URL('http://127.0.0.1/api/milestones'),
      )
      expect(m1.status).toBe(201)

      const mDup = await respondOperations(
        stores,
        state,
        dbPath,
        new Request('http://127.0.0.1/api/milestones', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            kind: 'pr.woke_thread',
            profileId: 1,
            summary: 'CI failed on PR #42',
            dedupeKey: 'pr-42-run-1',
          }),
        }),
        new URL('http://127.0.0.1/api/milestones'),
      )
      expect(await mDup.json()).toMatchObject({ deduplicated: true })

      const mList = await respondOperations(
        stores,
        state,
        dbPath,
        new Request('http://127.0.0.1/api/milestones?profile=1&since=0'),
        new URL('http://127.0.0.1/api/milestones?profile=1&since=0'),
      )
      const feed = await mList.json() as { events: Array<{ kind: string }>, nextCursor: number }
      expect(feed.events.length).toBe(1)
      expect(feed.nextCursor).toBe(1)

      // 2. Home Widgets upsert + list + remove
      const wCreate = await respondOperations(
        stores,
        state,
        dbPath,
        new Request('http://127.0.0.1/api/widgets?profile=1', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: 'Deploy Health',
            elements: [
              { type: 'text', text: '99.9%', style: 'metric', tone: 'success' },
              { type: 'gauge', label: 'Daily budget', value: 0.42, valueText: '42%' },
              { type: 'badge', label: 'Green', tone: 'success' },
            ],
          }),
        }),
        new URL('http://127.0.0.1/api/widgets?profile=1'),
      )
      expect(wCreate.status).toBe(201)
      const wList = await respondOperations(
        stores,
        state,
        dbPath,
        new Request('http://127.0.0.1/api/widgets?profile=1'),
        new URL('http://127.0.0.1/api/widgets?profile=1'),
      )
      const widgets = await wList.json() as { widgets: Array<{ id: string, title: string, elements: unknown[] }> }
      expect(widgets.widgets[0]?.title).toBe('Deploy Health')
      expect(widgets.widgets[0]?.elements.length).toBe(3)

      // 3. Feedback report with secret redaction
      const fCreate = await respondOperations(
        stores,
        state,
        dbPath,
        new Request('http://127.0.0.1/api/feedback', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            category: 'provider',
            summary: 'Token leaked in log ghp_1234567890abcdef123456',
            details: 'Happened in /Users/alice/work/repo',
            includeDiagnostics: true,
          }),
        }),
        new URL('http://127.0.0.1/api/feedback'),
      )
      expect(fCreate.status).toBe(201)
      const { report } = await fCreate.json() as { report: { id: string, summary: string, details: string, diagnostics: { platform: string } } }
      expect(report.summary).toContain('[REDACTED_TOKEN]')
      expect(report.summary).not.toContain('ghp_')
      expect(report.details).toContain('~/work/repo')
      expect(report.diagnostics.platform).toBe(process.platform)
    }
    finally {
      stores.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
