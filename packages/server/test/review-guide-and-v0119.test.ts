import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { emptyState } from '@harness/engine'
import { isGeneratedChangedFile, isTestChangedFile } from '../src/browser-diff'
import { isPrivateLanHost, validatePeerEnvironmentUrl } from '../src/hosted-relay'
import { isNotebookFilePath, renderNotebookPreview } from '../src/notebook-preview'
import { OperationStores, respondOperations } from '../src/operations-http'
import { buildReviewGuideFromPatch, ReviewGuideStore } from '../src/pr-review-guide'
import { runStorageMaintenance } from '../src/storage-maintenance'

const SAMPLE_PATCH = [
  'diff --git a/packages/server/src/auth/policy.ts b/packages/server/src/auth/policy.ts',
  '--- a/packages/server/src/auth/policy.ts',
  '+++ b/packages/server/src/auth/policy.ts',
  '@@ -1,2 +1,4 @@',
  ' export function allow() {',
  '+  // enforce strict token checks',
  '   return true',
  ' }',
  'diff --git a/resources/views/harness.stx b/resources/views/harness.stx',
  '--- a/resources/views/harness.stx',
  '+++ b/resources/views/harness.stx',
  '@@ -10,1 +10,2 @@',
  ' <header>',
  '+  <button aria-label="Health">OK</button>',
  'diff --git a/packages/server/test/policy.test.ts b/packages/server/test/policy.test.ts',
  '--- a/packages/server/test/policy.test.ts',
  '+++ b/packages/server/test/policy.test.ts',
  '@@ -1,1 +1,2 @@',
  '+expect(allow()).toBe(true)',
].join('\n')

describe('Pull Request Review Guides', () => {
  test('groups changed files into prioritized stops with attention callouts and persists in SQLite', async () => {
    const guide = buildReviewGuideFromPatch({
      key: 'pr:42',
      title: 'Auth and header update',
      patch: SAMPLE_PATCH,
    })

    expect(guide.stops.length).toBe(3)
    expect(guide.stops[0]?.attention?.kind).toBe('risk')
    expect(guide.stops[0]?.files[0]?.path).toBe('packages/server/src/auth/policy.ts')
    expect(guide.stops[1]?.attention?.kind).toBe('accessibility')
    expect(guide.stops[2]?.title).toContain('test')

    const db = new Database(':memory:')
    const store = new ReviewGuideStore(db)
    store.save(guide)
    expect(store.get('pr:42')?.stops.length).toBe(3)
    expect(store.remove('pr:42')).toBe(true)
    expect(store.get('pr:42')).toBeNull()
    db.close()

    const dir = mkdtempSync(join(tmpdir(), 'harness-review-guide-'))
    const dbPath = join(dir, 'ops.db')
    const stores = new OperationStores(dbPath)
    try {
      const post = await respondOperations(
        stores,
        emptyState(),
        dbPath,
        new Request('http://127.0.0.1/api/reviews/guide', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ key: 'pr:99', title: 'Review', patch: SAMPLE_PATCH }),
        }),
        new URL('http://127.0.0.1/api/reviews/guide'),
      )
      expect(post.status).toBe(201)

      const get = await respondOperations(
        stores,
        emptyState(),
        dbPath,
        new Request('http://127.0.0.1/api/reviews/guide?key=pr:99'),
        new URL('http://127.0.0.1/api/reviews/guide?key=pr:99'),
      )
      const data = await get.json() as { guide: { key: string, stops: unknown[] } }
      expect(data.guide.key).toBe('pr:99')
      expect(data.guide.stops.length).toBe(3)
    }
    finally {
      stores.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('Notebook preview with damaged chart fallback (#66241)', () => {
  test('falls back to saved plain text when chart PNG bytes are corrupted', () => {
    expect(isNotebookFilePath('analysis/report.ipynb')).toBe(true)
    const nb = JSON.stringify({
      metadata: { kernelspec: { display_name: 'Python 3' } },
      cells: [
        { cell_type: 'markdown', source: ['# Summary\n', 'Quarterly metrics'] },
        {
          cell_type: 'code',
          execution_count: 1,
          source: 'plot(df)',
          outputs: [
            {
              output_type: 'display_data',
              data: {
                'image/png': 'not-a-valid-png-header!!!',
                'text/plain': '<Figure size 640x480 with 1 Axes>',
              },
            },
          ],
        },
      ],
    })
    const preview = renderNotebookPreview(nb)
    expect(preview.valid).toBe(true)
    expect(preview.kernelName).toBe('Python 3')
    expect(preview.damagedImagesFallbackCount).toBe(1)
    expect(preview.cells[1]?.outputs[0]).toEqual({
      kind: 'text',
      text: '<Figure size 640x480 with 1 Axes>',
    })
  })
})

describe('Upstream v0.1.19 generated diffs, private LAN links, and batched SQLite vacuum', () => {
  test('classifies Next.js, Wrangler, Room schemas, Unity .meta, and Gradle/Maven wrappers as generated', () => {
    expect(isGeneratedChangedFile('next-env.d.ts')).toBe(true)
    expect(isGeneratedChangedFile('worker-configuration.d.ts')).toBe(true)
    expect(isGeneratedChangedFile('app/schemas/com.acme.AppDatabase/4.json')).toBe(true)
    expect(isGeneratedChangedFile('Assets/Scripts/Player.cs.meta')).toBe(true)
    expect(isGeneratedChangedFile('gradlew')).toBe(true)
    expect(isGeneratedChangedFile('gradle/wrapper/gradle-wrapper.properties')).toBe(true)
    expect(isGeneratedChangedFile('mvnw.cmd')).toBe(true)
    expect(isTestChangedFile('Assets/Scripts/PlayerTests.cs.meta')).toBe(false)
    expect(isGeneratedChangedFile('src/app.ts')).toBe(false)
  })

  test('allows plain HTTP peer linking on private LAN and Tailscale hosts while requiring HTTPS publicly', () => {
    expect(isPrivateLanHost('192.168.1.42')).toBe(true)
    expect(isPrivateLanHost('10.0.0.8')).toBe(true)
    expect(isPrivateLanHost('100.88.12.5')).toBe(true)
    expect(isPrivateLanHost('studio.local')).toBe(true)
    expect(isPrivateLanHost('macbook.tail123.ts.net')).toBe(true)
    expect(isPrivateLanHost('example.com')).toBe(false)

    expect(validatePeerEnvironmentUrl('http://192.168.1.42:3973/')).toEqual({
      ok: true,
      url: 'http://192.168.1.42:3973',
      privateLan: true,
    })
    expect(validatePeerEnvironmentUrl('http://example.com:3973').ok).toBe(false)
    expect(validatePeerEnvironmentUrl('https://harness.example.com/').ok).toBe(true)
  })

  test('performs batched incremental vacuum when SQLite auto_vacuum is INCREMENTAL', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-inc-vac-'))
    const dbPath = join(dir, 'inc.db')
    const db = new Database(dbPath)
    db.exec('PRAGMA auto_vacuum = INCREMENTAL; CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT);')
    const insert = db.query('INSERT INTO items (body) VALUES (?)')
    for (let i = 0; i < 200; i++) insert.run('x'.repeat(2048))
    db.exec('DELETE FROM items;')
    db.close()

    try {
      const result = runStorageMaintenance(dbPath, { vacuum: true, incrementalVacuumPages: 512 })
      expect(result.vacuumed).toBe(true)
      expect(result.afterBytes).toBeLessThanOrEqual(result.beforeBytes)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
