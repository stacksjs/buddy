import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isGeneratedChangedFile, isTestChangedFile } from '../src/browser-diff'
import { isPrivateLanHost, validatePeerEnvironmentUrl } from '../src/hosted-relay'
import { isNotebookFilePath, renderNotebookPreview } from '../src/notebook-preview'
import { runStorageMaintenance } from '../src/storage-maintenance'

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
