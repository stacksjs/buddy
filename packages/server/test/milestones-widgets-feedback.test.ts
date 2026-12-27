import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { emptyState } from '@harness/engine'
import { sanitizeDiagnosticText } from '../src/feedback'
import { HomeWidgetStore } from '../src/home-widgets'
import { MilestoneHub } from '../src/milestones'
import { OperationStores, respondOperations } from '../src/operations-http'

describe('milestones, declarative home widgets, and sanitized feedback reports', () => {
  test('publishes a milestone once and reads from a cursor', () => {
    const hub = new MilestoneHub()
    const milestone = { kind: 'pr.woke_thread' as const, profileId: 1, sessionId: 9, summary: 'CI failed on PR #42', actor: { type: 'system' as const }, dedupeKey: 'pr-42-run-1' }
    expect(hub.publish(milestone)).not.toBeNull()
    expect(hub.publish(milestone)).toBeNull()
    const feed = hub.since(0, { profileId: 1 })
    expect(feed.events).toHaveLength(1)
    expect(feed.nextCursor).toBe(1)
  })

  test('keeps widgets inside their profile', () => {
    using db = new Database(':memory:')
    const widgets = new HomeWidgetStore(db)
    const elements = [
      { type: 'text', text: '99.9%', style: 'metric', tone: 'success' },
      { type: 'gauge', label: 'Daily budget', value: 0.42, valueText: '42%' },
      { type: 'badge', label: 'Green', tone: 'success' },
    ]
    const widget = widgets.upsert(1, { title: 'Deploy Health', elements })
    expect(widgets.list(1)[0]?.elements).toHaveLength(3)
    expect(() => widgets.upsert(2, { id: widget.id, title: 'Taken', elements })).toThrow('belongs to another profile')
    expect(widgets.upsert(1, { id: widget.id, title: 'Renamed', elements }).title).toBe('Renamed')
  })

  test('scrubs secrets in feedback diagnostics', async () => {
    expect(sanitizeDiagnosticText('Failed with Bearer abcdef1234567890 at /Users/chris/Code/app using sk-liveSecretKey12345'))
      .toBe('Failed with Bearer [REDACTED] at ~/Code/app using [REDACTED_TOKEN]')

    const dir = mkdtempSync(join(tmpdir(), 'harness-mwf-'))
    const dbPath = join(dir, 'ops.db')
    const stores = new OperationStores(dbPath)
    const state = emptyState()
    state.profiles.set(1, { id: 1, name: 'Work', icon: '', tint: '', position: 1, workspaceIds: [], mcpServers: [] })

    try {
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
