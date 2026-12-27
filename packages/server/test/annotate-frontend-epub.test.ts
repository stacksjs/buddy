import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { emptyState } from '@harness/engine'
import { renderAnnotatedImageSvg, summarizeImageAnnotations, validateImageAnnotations } from '../src/composer-image-annotate'
import { loadCustomFrontend, resolveCustomFrontendAsset } from '../src/custom-frontend'
import { isEpubFilePath, normalizeArchiveEntryPath, parseEpubDocument, readZipEntries } from '../src/epub-reader'
import { OperationStores, respondOperations } from '../src/operations-http'

/** Build a valid uncompressed (STORE) ZIP buffer in pure TypeScript for deterministic testing. */
function makeStoredZip(files: Array<{ name: string, content: string }>): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, 'utf8')
    const dataBuf = Buffer.from(file.content, 'utf8')
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034B50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 8) // STORE
    local.writeUInt32LE(dataBuf.length, 18)
    local.writeUInt32LE(dataBuf.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    localParts.push(local, nameBuf, dataBuf)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014B50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 10)
    central.writeUInt32LE(dataBuf.length, 20)
    central.writeUInt32LE(dataBuf.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt32LE(offset, 42)
    centralParts.push(central, nameBuf)

    offset += local.length + nameBuf.length + dataBuf.length
  }

  const centralDir = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054B50, 0)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(centralDir.length, 12)
  eocd.writeUInt32LE(offset, 16)

  return Buffer.concat([...localParts, centralDir, eocd])
}

describe('Composer image annotation, custom frontend loader, and EPUB reader', () => {
  test('validates and renders annotated SVG composites safely (#44657)', () => {
    const annotations = validateImageAnnotations(800, 600, [
      { kind: 'freehand', points: [{ x: 10, y: 10 }, { x: 120, y: 80 }], color: '#2563eb', width: 4 },
      { kind: 'rect', x: 50, y: 50, width: 200, height: 100, label: 'Broken button <script>' },
      { kind: 'arrow', x1: 10, y1: 10, x2: 50, y2: 50 },
      { kind: 'text', x: 60, y: 200, text: 'Fix spacing' },
    ])
    expect(annotations.length).toBe(4)
    const svg = renderAnnotatedImageSvg({ width: 800, height: 600, annotations })
    expect(svg).toContain('<svg ')
    expect(svg).toContain('&lt;script&gt;')
    expect(svg).not.toContain('<script>')
    expect(summarizeImageAnnotations(annotations)).toContain('Broken button')
  })

  test('loads custom frontend bundles and blocks directory traversal (#51214)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-custom-fe-'))
    try {
      mkdirSync(join(dir, 'assets'))
      writeFileSync(join(dir, 'harness-frontend.json'), JSON.stringify({ name: 'Team UI', version: '1.2.0', entry: 'index.html' }))
      writeFileSync(join(dir, 'index.html'), '<!doctype html><h1>Custom</h1>')
      writeFileSync(join(dir, 'assets', 'app.js'), 'console.log(1)')

      const loaded = loadCustomFrontend(dir)
      expect(loaded.manifest.name).toBe('Team UI')
      expect(resolveCustomFrontendAsset(loaded, '/')?.contentType).toContain('text/html')
      expect(resolveCustomFrontendAsset(loaded, '/assets/app.js')?.contentType).toContain('javascript')
      expect(resolveCustomFrontendAsset(loaded, '/../etc/passwd')).toBeNull()
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('parses EPUB chapters, captions, narration segments, and Windows PowerShell ZIP paths (#44015, #66343)', async () => {
    expect(isEpubFilePath('book.epub')).toBe(true)
    expect(normalizeArchiveEntryPath('OEBPS\\Text\\chapter1.xhtml')).toBe('OEBPS/Text/chapter1.xhtml')
    expect(normalizeArchiveEntryPath('..\\escape.txt')).toBeNull()

    const epubBuf = makeStoredZip([
      {
        name: 'META-INF\\container.xml',
        content: '<?xml version="1.0"?><container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>',
      },
      {
        name: 'OEBPS\\content.opf',
        content: `<package><metadata><dc:title>Design Patterns</dc:title><dc:creator>Ada</dc:creator><dc:language>en</dc:language></metadata>
          <manifest><item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/></manifest>
          <spine><itemref idref="ch1"/></spine></package>`,
      },
      {
        name: 'OEBPS\\text\\ch1.xhtml',
        content: `<html><body><h1>Chapter One</h1><p>First sentence. Second sentence.</p><figure><img src="a.png" alt="Architecture diagram"/><figcaption>System overview</figcaption></figure></body></html>`,
      },
    ])

    const zipEntries = readZipEntries(epubBuf)
    expect(zipEntries.has('OEBPS/text/ch1.xhtml')).toBe(true)

    const doc = parseEpubDocument(epubBuf)
    expect(doc.title).toBe('Design Patterns')
    expect(doc.creator).toBe('Ada')
    expect(doc.chapters.length).toBe(1)
    expect(doc.chapters[0]?.title).toBe('Chapter One')
    expect(doc.chapters[0]?.captions).toEqual(['System overview', 'Architecture diagram'])
    expect(doc.chapters[0]?.narrationSegments.length).toBeGreaterThan(0)

    const dir = mkdtempSync(join(tmpdir(), 'harness-epub-http-'))
    const dbPath = join(dir, 'ops.db')
    const stores = new OperationStores(dbPath)
    try {
      const res = await respondOperations(
        stores,
        emptyState(),
        dbPath,
        new Request('http://127.0.0.1/api/files/epub-preview', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ base64: epubBuf.toString('base64') }),
        }),
        new URL('http://127.0.0.1/api/files/epub-preview'),
      )
      expect(res.status).toBe(200)
      expect(await res.json()).toMatchObject({ epub: { title: 'Design Patterns', chapterCount: 1 } })
    }
    finally {
      stores.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
