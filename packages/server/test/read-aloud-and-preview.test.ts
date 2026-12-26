import { emptyState } from '@harness/engine'
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { duplicatePreviewTab } from '../src/browser-preview'
import { OperationStores, respondOperations } from '../src/operations-http'
import { isMarkdownFilePath, PreviewAuthVault, renderMarkdownFilePreview } from '../src/preview-auth'
import { prepareReadAloudSegments, renderTableAsSvgImage } from '../src/transcript-read-aloud'

describe('Read Aloud, table SVG image, duplicate preview tab, Markdown preview, and preview auth', () => {
  it('prepares spoken segments with natural file path reading and renders SVG tables', () => {
    const segments = prepareReadAloudSegments('Updated packages/server/src/server.ts to fix auth.\n```ts\nconst x = 1\n```\nAll tests pass.')
    expect(segments.map(s => s.text)).toEqual([
      'Updated file server.ts to fix auth.',
      'Code block in ts.',
      'All tests pass.',
    ])

    const svg = renderTableAsSvgImage([['Metric', 'Value'], ['Latency', '12ms']], { theme: 'dark', aligns: ['left', 'right'] })
    expect(svg).toContain('<svg')
    expect(svg).toContain('Latency')
    expect(svg).toContain('text-anchor="end"')
  })

  it('duplicates a browser preview tab beside the source tab with its history and viewport', () => {
    const preview = {
      tabs: [{ id: 1, history: ['http://127.0.0.1:3000/a', 'http://127.0.0.1:3000/b'], index: 1, viewport: { width: 390, height: 844 } }],
      active: 1,
    }
    const next = duplicatePreviewTab(preview, 1)
    expect(next.tabs).toHaveLength(2)
    expect(next.active).toBe(2)
    expect(next.tabs[1]).toEqual({
      id: 2,
      history: ['http://127.0.0.1:3000/a', 'http://127.0.0.1:3000/b'],
      index: 1,
      viewport: { width: 390, height: 844 },
    })
  })

  it('renders Markdown file previews and manages volatile preview unlock credentials', async () => {
    expect(isMarkdownFilePath('docs/README.md')).toBe(true)
    expect(isMarkdownFilePath('src/app.ts')).toBe(false)
    const preview = renderMarkdownFilePreview('README.md', '# Hello\n\nWorld')
    expect(preview.rendered).toBe(true)
    expect(preview.html).toContain('Hello')

    const vault = new PreviewAuthVault()
    const now = 1_700_000_000_000
    vault.unlockBasic('https://staging.example.com/app', 'admin', 's3cret', 60_000, now)
    expect(vault.isUnlocked('https://staging.example.com/other', now + 1000)).toBe(true)
    expect(vault.authorizationHeader('https://staging.example.com/other', now + 1000)).toStartWith('Basic ')
    expect(vault.isUnlocked('https://staging.example.com/other', now + 60_001)).toBe(false)

    const dir = mkdtempSync(join(tmpdir(), 'harness-readaloud-http-'))
    const dbPath = join(dir, 'state.sqlite')
    const stores = new OperationStores(dbPath)
    try {
      const unlockUrl = new URL('http://127.0.0.1/api/preview/unlock')
      const unlocked = await respondOperations(stores, emptyState(), dbPath, new Request(unlockUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://staging.example.com/app', token: 'tok-123' }),
      }), unlockUrl)
      expect(unlocked.status).toBe(200)
      expect(await unlocked.json()).toEqual({ unlocked: true, origin: 'https://staging.example.com' })

      const mdUrl = new URL('http://127.0.0.1/api/files/markdown-preview')
      const mdRes = await respondOperations(stores, emptyState(), dbPath, new Request(mdUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: 'NOTES.md', content: '**bold**' }),
      }), mdUrl)
      expect(await mdRes.json()).toMatchObject({ rendered: true })
    }
    finally {
      stores.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
