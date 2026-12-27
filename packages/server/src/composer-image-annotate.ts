/**
 * Draw-on-image composer annotation helpers (T3 Code v0.1.18 #44657).
 *
 * Produces a self-contained, XSS-safe SVG overlay or composite from validated
 * freehand strokes, rectangles, arrows, and callout labels before sending.
 */

export type ImageAnnotation =
  | { kind: 'freehand', points: Array<{ x: number, y: number }>, color?: string, width?: number }
  | { kind: 'rect', x: number, y: number, width: number, height: number, color?: string, label?: string }
  | { kind: 'arrow', x1: number, y1: number, x2: number, y2: number, color?: string }
  | { kind: 'text', x: number, y: number, text: string, color?: string }

const HEX_COLOR_RE = /^#[0-9a-f]{3}(?:[0-9a-f]{3})?$/iu
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|webp|gif);base64,[\w+/=\s]+$/u

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll('\'', '&#39;')
}

function clampCoord(val: unknown, max: number): number {
  const num = typeof val === 'number' && Number.isFinite(val) ? val : 0
  return Math.round(Math.min(Math.max(num, 0), max) * 10) / 10
}

function safeColor(color: unknown, fallback = '#ef4444'): string {
  return typeof color === 'string' && HEX_COLOR_RE.test(color.trim()) ? color.trim() : fallback
}

export function validateImageAnnotations(
  width: number,
  height: number,
  raw: unknown,
): ImageAnnotation[] {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1 || width > 8192 || height > 8192) {
    throw new Error('Image dimensions must be between 1 and 8192 pixels.')
  }
  if (!Array.isArray(raw)) throw new Error('Annotations must be an array.')
  const out: ImageAnnotation[] = []

  for (const item of raw.slice(0, 100)) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const color = safeColor(rec.color)

    if (rec.kind === 'freehand' && Array.isArray(rec.points)) {
      const points = rec.points
        .slice(0, 500)
        .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === 'object'))
        .map(p => ({ x: clampCoord(p.x, width), y: clampCoord(p.y, height) }))
      if (points.length < 2) continue
      const strokeWidth = typeof rec.width === 'number' && Number.isFinite(rec.width)
        ? Math.min(Math.max(rec.width, 1), 24)
        : 3
      out.push({ kind: 'freehand', points, color, width: strokeWidth })
      continue
    }

    if (rec.kind === 'rect') {
      const x = clampCoord(rec.x, width)
      const y = clampCoord(rec.y, height)
      const w = clampCoord(rec.width, width - x)
      const h = clampCoord(rec.height, height - y)
      if (w < 1 || h < 1) continue
      const label = typeof rec.label === 'string' ? rec.label.replace(/\p{Cc}/gu, ' ').trim().slice(0, 80) : undefined
      out.push({ kind: 'rect', x, y, width: w, height: h, color, ...(label ? { label } : {}) })
      continue
    }

    if (rec.kind === 'arrow') {
      out.push({
        kind: 'arrow',
        x1: clampCoord(rec.x1, width),
        y1: clampCoord(rec.y1, height),
        x2: clampCoord(rec.x2, width),
        y2: clampCoord(rec.y2, height),
        color,
      })
      continue
    }

    if (rec.kind === 'text' && typeof rec.text === 'string') {
      const text = rec.text.replace(/\p{Cc}/gu, ' ').trim().slice(0, 140)
      if (!text) continue
      out.push({
        kind: 'text',
        x: clampCoord(rec.x, width),
        y: clampCoord(rec.y, height),
        text,
        color,
      })
    }
  }

  return out
}

export function renderAnnotatedImageSvg(input: {
  width: number
  height: number
  baseImageDataUrl?: string
  annotations: ImageAnnotation[]
}): string {
  const { width, height, annotations } = input
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    '<defs><marker id="harness-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="context-stroke"/></marker></defs>',
  ]

  if (input.baseImageDataUrl) {
    const trimmed = input.baseImageDataUrl.trim()
    if (!SAFE_DATA_IMAGE_RE.test(trimmed)) {
      throw new Error('Base image must be a valid base64 PNG, JPEG, WebP, or GIF data URL.')
    }
    parts.push(`<image href="${escapeXml(trimmed)}" x="0" y="0" width="${width}" height="${height}" preserveAspectRatio="none"/>`)
  }

  for (const item of annotations) {
    const color = safeColor(item.color)
    if (item.kind === 'freehand') {
      const d = item.points.map((pt, i) => `${i === 0 ? 'M' : 'L'} ${pt.x} ${pt.y}`).join(' ')
      parts.push(`<path d="${d}" fill="none" stroke="${color}" stroke-width="${item.width ?? 3}" stroke-linecap="round" stroke-linejoin="round"/>`)
    }
    else if (item.kind === 'rect') {
      parts.push(`<rect x="${item.x}" y="${item.y}" width="${item.width}" height="${item.height}" fill="${color}" fill-opacity="0.12" stroke="${color}" stroke-width="2.5" rx="4"/>`)
      if (item.label) {
        const labelY = Math.max(16, item.y - 6)
        parts.push(`<text x="${item.x}" y="${labelY}" fill="${color}" font-family="system-ui,sans-serif" font-size="13" font-weight="600">${escapeXml(item.label)}</text>`)
      }
    }
    else if (item.kind === 'arrow') {
      parts.push(`<line x1="${item.x1}" y1="${item.y1}" x2="${item.x2}" y2="${item.y2}" stroke="${color}" stroke-width="3" stroke-linecap="round" marker-end="url(#harness-arrow)"/>`)
    }
    else if (item.kind === 'text') {
      parts.push(`<text x="${item.x}" y="${item.y}" fill="${color}" font-family="system-ui,sans-serif" font-size="14" font-weight="600">${escapeXml(item.text)}</text>`)
    }
  }

  parts.push('</svg>')
  return parts.join('')
}

export function summarizeImageAnnotations(annotations: ImageAnnotation[]): string {
  if (!annotations.length) return ''
  const labels = annotations
    .map((item) => {
      if (item.kind === 'rect' && item.label) return `Region "${item.label}" (${item.x},${item.y} ${item.width}x${item.height})`
      if (item.kind === 'text') return `Note "${item.text}"`
      return null
    })
    .filter((v): v is string => v !== null)

  if (labels.length) return `Image annotations (${annotations.length} marks): ${labels.join('; ')}`
  return `Image annotations: ${annotations.length} ${annotations.length === 1 ? 'mark' : 'marks'}`
}
