/**
 * RFC 9110 conditional HTTP caching (ETag, If-None-Match, If-Modified-Since)
 * and adaptive gzip/deflate response compression for remote and mobile clients.
 *
 * Conditional header semantics adapted from T3 Code's MIT-licensed
 * apps/server/src/httpConditional.ts.
 */

import { createHash } from 'node:crypto'
import { deflateSync, gzipSync } from 'node:zlib'

export function matchesIfNoneMatch(
  ifNoneMatch: string | null | undefined,
  etag: string | null | undefined,
): boolean {
  if (!ifNoneMatch || !etag) return false
  const target = etag.trim().replace(/^W\//iu, '')
  if (!target) return false
  if (ifNoneMatch.trim() === '*') return true
  for (const match of ifNoneMatch.matchAll(/(?:^|,)[ \t]*(?:W\/)?("[^"]*")[ \t]*(?=,|$)/giu)) {
    if (match[1] === target) return true
  }
  return false
}

export function matchesConditionalHeaders(input: {
  ifNoneMatch?: string | null
  ifModifiedSince?: string | null
  etag?: string | null
  lastModified?: string | null
}): boolean {
  // RFC 9110 section 13.1.3: If-None-Match takes precedence over If-Modified-Since.
  if (input.ifNoneMatch) {
    return matchesIfNoneMatch(input.ifNoneMatch, input.etag)
  }
  if (!input.ifModifiedSince || !input.lastModified) return false
  const modifiedAt = Date.parse(input.lastModified)
  const since = Date.parse(input.ifModifiedSince)
  return Number.isFinite(modifiedAt) && Number.isFinite(since) && modifiedAt <= since
}

export function weakFileEtag(size: bigint | number, mtimeMs: bigint | number, prefix = ''): string {
  const sizeHex = (typeof size === 'bigint' ? size : Math.trunc(size)).toString(16)
  const mtimeHex = (typeof mtimeMs === 'bigint' ? mtimeMs : Math.trunc(mtimeMs)).toString(16)
  return `W/"${prefix}${sizeHex}-${mtimeHex}"`
}

export function contentEtag(bytes: Uint8Array | string): string {
  const digest = createHash('sha256').update(bytes).digest('base64url').slice(0, 22)
  return `W/"${digest}"`
}

export type SupportedEncoding = 'gzip' | 'deflate' | 'identity'

export function negotiateEncoding(acceptEncoding: string | null | undefined): SupportedEncoding {
  if (!acceptEncoding) return 'identity'
  const lower = acceptEncoding.toLowerCase()
  if (/\bgzip\b/u.test(lower) && !/\bgzip\s*;\s*q=0(?:\.0+)?\b/u.test(lower)) return 'gzip'
  if (/\bdeflate\b/u.test(lower) && !/\bdeflate\s*;\s*q=0(?:\.0+)?\b/u.test(lower)) return 'deflate'
  return 'identity'
}

/**
 * Serialize JSON with weak ETag conditional 304 support and automatic gzip/deflate
 * compression when the payload exceeds `minCompressBytes` (default 1024 bytes).
 */
export function conditionalCompressedJson(
  request: Request,
  value: unknown,
  options: {
    status?: number
    headers?: Record<string, string>
    minCompressBytes?: number
  } = {},
): Response {
  const status = options.status ?? 200
  const minCompressBytes = options.minCompressBytes ?? 1024
  const jsonText = JSON.stringify(value)
  const rawBytes = Buffer.from(jsonText, 'utf8')
  const etag = contentEtag(rawBytes)

  const baseHeaders: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    'etag': etag,
    'vary': 'Accept-Encoding',
    ...(options.headers ?? {}),
  }

  if (status === 200 && request.method === 'GET' && matchesIfNoneMatch(request.headers.get('if-none-match'), etag)) {
    return new Response(null, { status: 304, headers: baseHeaders })
  }

  const encoding = rawBytes.length >= minCompressBytes
    ? negotiateEncoding(request.headers.get('accept-encoding'))
    : 'identity'

  if (encoding === 'gzip') {
    const body = gzipSync(rawBytes)
    return new Response(body, {
      status,
      headers: { ...baseHeaders, 'content-encoding': 'gzip' },
    })
  }
  if (encoding === 'deflate') {
    const body = deflateSync(rawBytes)
    return new Response(body, {
      status,
      headers: { ...baseHeaders, 'content-encoding': 'deflate' },
    })
  }

  return new Response(rawBytes, { status, headers: baseHeaders })
}
