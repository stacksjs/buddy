/**
 * Rendered Markdown file preview (#30027) and volatile in-memory unlock vault
 * for password-protected dev/staging previews (#44008).
 */

import { renderTranscriptMarkdown } from './transcript-markdown'

const MARKDOWN_EXT = /\.(?:md|markdown|mdx)$/iu

export function isMarkdownFilePath(filePath: string): boolean {
  return MARKDOWN_EXT.test(filePath.trim())
}

export function renderMarkdownFilePreview(filePath: string, content: string): {
  rendered: boolean
  html: string
} {
  if (!isMarkdownFilePath(filePath)) return { rendered: false, html: '' }
  return { rendered: true, html: renderTranscriptMarkdown(content) }
}

interface PreviewCredential {
  header: string
  expiresAt: number
}

/**
 * Memory-only unlock credentials for password-protected preview origins.
 * Never written to SQLite, logs, or URLs.
 */
export class PreviewAuthVault {
  private readonly credentials = new Map<string, PreviewCredential>()

  private originOf(rawUrl: string): string {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      throw new Error('Preview unlock requires an HTTP or HTTPS origin.')
    return parsed.origin
  }

  unlockBasic(rawUrl: string, username: string, password: string, ttlMs = 4 * 3_600_000, now = Date.now()): string {
    const origin = this.originOf(rawUrl)
    const header = 'Basic ' + Buffer.from(`${username}:${password}`, 'utf8').toString('base64')
    this.credentials.set(origin, { header, expiresAt: now + ttlMs })
    return origin
  }

  unlockBearer(rawUrl: string, token: string, ttlMs = 4 * 3_600_000, now = Date.now()): string {
    const clean = token.trim()
    if (!clean) throw new Error('Token cannot be empty.')
    const origin = this.originOf(rawUrl)
    this.credentials.set(origin, { header: `Bearer ${clean}`, expiresAt: now + ttlMs })
    return origin
  }

  authorizationHeader(rawUrl: string, now = Date.now()): string | null {
    let origin: string
    try { origin = this.originOf(rawUrl) }
    catch { return null }
    const entry = this.credentials.get(origin)
    if (!entry) return null
    if (entry.expiresAt <= now) {
      this.credentials.delete(origin)
      return null
    }
    return entry.header
  }

  isUnlocked(rawUrl: string, now = Date.now()): boolean {
    return this.authorizationHeader(rawUrl, now) !== null
  }

  lock(rawUrl: string): boolean {
    try { return this.credentials.delete(this.originOf(rawUrl)) }
    catch { return false }
  }
}
