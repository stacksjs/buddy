/**
 * Zero-dependency EPUB reader with captions and synchronized narration cues
 * (T3 Code v0.1.18 #44015) plus Windows PowerShell backslash-safe ZIP entry
 * normalization (T3 Code v0.1.19 #66343).
 */

import { inflateRawSync } from 'node:zlib'
import { prepareReadAloudSegments, type SpeechSegment } from './transcript-read-aloud'

export interface ZipEntry {
  path: string
  compressionMethod: number
  compressedSize: number
  uncompressedSize: number
  data: Buffer
}

export interface EpubChapter {
  index: number
  id: string
  href: string
  title: string
  text: string
  captions: string[]
  narrationSegments: SpeechSegment[]
}

export interface EpubPreviewDocument {
  title: string
  creator: string
  language: string
  chapterCount: number
  chapters: EpubChapter[]
}

/**
 * Normalize a ZIP archive entry path, converting Windows PowerShell backslash
 * separators into POSIX slashes while rejecting path traversal (#66343).
 */
export function normalizeArchiveEntryPath(raw: string): string | null {
  const normalized = raw.replaceAll('\\', '/').replace(/^\/+/u, '').trim()
  if (!normalized || normalized.includes('\0') || /^[a-z]:\//iu.test(normalized)) return null
  const segments = normalized.split('/').filter(Boolean)
  if (segments.length === 0 || segments.some(seg => seg === '..' || seg === '.')) return null
  return segments.join('/')
}

/**
 * Parse a standard ZIP archive buffer (supporting STORE method 0 and DEFLATE
 * method 8) with bounded total extracted bytes to guard against zip bombs.
 */
export function readZipEntries(
  archive: Uint8Array,
  options: { maxEntries?: number, maxTotalBytes?: number } = {},
): Map<string, ZipEntry> {
  const buf = Buffer.from(archive)
  const maxEntries = options.maxEntries ?? 1000
  const maxTotalBytes = options.maxTotalBytes ?? 32 * 1024 * 1024

  // Find End of Central Directory signature 0x06054b50 from tail.
  let eocdOffset = -1
  const minOffset = Math.max(0, buf.length - 65_557)
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054B50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) throw new Error('Invalid ZIP/EPUB archive: missing end-of-central-directory record.')

  const totalEntries = buf.readUInt16LE(eocdOffset + 10)
  const centralDirOffset = buf.readUInt32LE(eocdOffset + 16)
  if (totalEntries > maxEntries) throw new Error('Archive exceeds maximum supported entry count.')

  const entries = new Map<string, ZipEntry>()
  let offset = centralDirOffset
  let extractedTotal = 0

  for (let i = 0; i < totalEntries; i++) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014B50) {
      throw new Error('Invalid ZIP/EPUB central directory header.')
    }
    const compressionMethod = buf.readUInt16LE(offset + 10)
    const compressedSize = buf.readUInt32LE(offset + 20)
    const uncompressedSize = buf.readUInt32LE(offset + 24)
    const nameLen = buf.readUInt16LE(offset + 28)
    const extraLen = buf.readUInt16LE(offset + 30)
    const commentLen = buf.readUInt16LE(offset + 32)
    const localHeaderOffset = buf.readUInt32LE(offset + 42)
    const rawName = buf.subarray(offset + 46, offset + 46 + nameLen).toString('utf8')
    offset += 46 + nameLen + extraLen + commentLen

    if (rawName.endsWith('/') || rawName.endsWith('\\')) continue
    const safePath = normalizeArchiveEntryPath(rawName)
    if (!safePath) continue

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034B50) {
      throw new Error('Invalid ZIP/EPUB local file header.')
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26)
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
    const compressedSlice = buf.subarray(dataStart, dataStart + compressedSize)

    let data: Buffer
    if (compressionMethod === 0) {
      data = Buffer.from(compressedSlice)
    }
    else if (compressionMethod === 8) {
      data = inflateRawSync(compressedSlice, { maxOutputLength: maxTotalBytes })
    }
    else {
      continue
    }

    extractedTotal += data.length
    if (extractedTotal > maxTotalBytes) {
      throw new Error('Archive exceeds maximum extracted size budget.')
    }

    entries.set(safePath, {
      path: safePath,
      compressionMethod,
      compressedSize,
      uncompressedSize: uncompressedSize || data.length,
      data,
    })
  }

  return entries
}

export function isEpubFilePath(path: string): boolean {
  return /\.epub$/iu.test(path.trim())
}

function decodeHtmlEntities(text: string): string {
  return text
    .replaceAll('&nbsp;', ' ')
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', '\'')
}

function extractXmlTagText(xml: string, tagName: string): string {
  const re = new RegExp(`<(?:[a-z0-9_-]+:)?${tagName}\\b[^>]*>([\\s\\S]*?)<\\/(?:[a-z0-9_-]+:)?${tagName}>`, 'iu')
  const match = re.exec(xml)
  return match ? decodeHtmlEntities(match[1]!.replace(/<[^>]+>/gu, ' ').replace(/\s+/gu, ' ').trim()) : ''
}

function parseXhtmlChapter(xhtml: string): { title: string, text: string, captions: string[] } {
  const title = extractXmlTagText(xhtml, 'h1') || extractXmlTagText(xhtml, 'title')
  const captions: string[] = []

  for (const match of xhtml.matchAll(/<figcaption\b[^>]*>([\s\S]*?)<\/figcaption>/giu)) {
    const caption = decodeHtmlEntities(match[1]!.replace(/<[^>]+>/gu, ' ').replace(/\s+/gu, ' ').trim())
    if (caption) captions.push(caption)
  }
  for (const match of xhtml.matchAll(/<img\b[^>]*\balt=(?:"([^"]+)"|'([^']+)')/giu)) {
    const alt = decodeHtmlEntities((match[1] ?? match[2] ?? '').replace(/\s+/gu, ' ').trim())
    if (alt && !captions.includes(alt)) captions.push(alt)
  }

  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/iu.exec(xhtml)
  const content = (bodyMatch ? bodyMatch[1]! : xhtml)
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/giu, ' ')
    .replace(/<\/(p|div|h[1-6]|li|blockquote|section|figcaption)>/giu, '\n\n')
    .replace(/<br\s*\/?>/giu, '\n')
    .replace(/<[^>]+>/gu, ' ')

  const text = decodeHtmlEntities(content)
    .replace(/[ \t]+/gu, ' ')
    .replace(/\n[ \t]+/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()

  return { title, text, captions }
}

function resolveRelativePath(baseDir: string, href: string): string | null {
  const cleanHref = href.split('#')[0]!.split('?')[0]!
  const combined = baseDir ? `${baseDir}/${cleanHref}` : cleanHref
  const stack: string[] = []
  for (const seg of combined.replaceAll('\\', '/').split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      if (stack.length === 0) return null
      stack.pop()
    }
    else {
      stack.push(seg)
    }
  }
  return stack.join('/')
}

export function parseEpubDocument(archive: Uint8Array, maxChapters = 60): EpubPreviewDocument {
  const entries = readZipEntries(archive)
  const container = entries.get('META-INF/container.xml')
  if (!container) throw new Error('Invalid EPUB: missing META-INF/container.xml.')

  const containerXml = container.data.toString('utf8')
  const opfMatch = /full-path=(?:"([^"]+)"|'([^']+)')/iu.exec(containerXml)
  const opfPath = normalizeArchiveEntryPath(opfMatch?.[1] ?? opfMatch?.[2] ?? '')
  if (!opfPath) throw new Error('Invalid EPUB: missing OPF rootfile path.')

  const opfEntry = entries.get(opfPath)
  if (!opfEntry) throw new Error(`Invalid EPUB: missing OPF file "${opfPath}".`)
  const opfXml = opfEntry.data.toString('utf8')
  const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/')) : ''

  const title = extractXmlTagText(opfXml, 'title') || 'Untitled EPUB'
  const creator = extractXmlTagText(opfXml, 'creator')
  const language = extractXmlTagText(opfXml, 'language') || 'en'

  const manifest = new Map<string, string>()
  for (const match of opfXml.matchAll(/<item\b([^>]+)\/?>/giu)) {
    const attrs = match[1] ?? ''
    const id = /\bid=(?:"([^"]+)"|'([^']+)')/iu.exec(attrs)
    const href = /\bhref=(?:"([^"]+)"|'([^']+)')/iu.exec(attrs)
    const itemId = id?.[1] ?? id?.[2]
    const itemHref = href?.[1] ?? href?.[2]
    if (itemId && itemHref) manifest.set(itemId, itemHref)
  }

  const spineIds: string[] = []
  for (const match of opfXml.matchAll(/<itemref\b([^>]+)\/?>/giu)) {
    const idref = /\bidref=(?:"([^"]+)"|'([^']+)')/iu.exec(match[1] ?? '')
    const val = idref?.[1] ?? idref?.[2]
    if (val) spineIds.push(val)
  }

  const chapters: EpubChapter[] = []
  for (const id of spineIds.slice(0, maxChapters)) {
    const href = manifest.get(id)
    if (!href) continue
    const chapterPath = resolveRelativePath(opfDir, href)
    if (!chapterPath) continue
    const chapterEntry = entries.get(chapterPath)
    if (!chapterEntry) continue
    const parsed = parseXhtmlChapter(chapterEntry.data.toString('utf8'))
    if (!parsed.text && parsed.captions.length === 0) continue

    chapters.push({
      index: chapters.length,
      id,
      href: chapterPath,
      title: parsed.title || `Chapter ${chapters.length + 1}`,
      text: parsed.text,
      captions: parsed.captions,
      narrationSegments: prepareReadAloudSegments(parsed.text),
    })
  }

  return {
    title,
    creator,
    language,
    chapterCount: chapters.length,
    chapters,
  }
}
