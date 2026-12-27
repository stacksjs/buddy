/**
 * Read replies aloud (#35910, #61559, #66197) and copy Markdown tables as
 * rendered SVG images (#43435), synced with T3 Code v0.1.18/v0.1.19.
 */

export interface SpeechSegment {
  index: number
  text: string
  start: number
  end: number
}

/**
 * Convert an assistant Markdown reply into clean spoken segments.
 * Code blocks become concise announcements and bare file paths are spoken
 * naturally as filenames (#61559).
 */
export function prepareReadAloudSegments(markdown: string): SpeechSegment[] {
  const text = markdown
    // Replace fenced code blocks with a brief spoken summary.
    .replace(/```([a-z0-9_-]*)\n[\s\S]*?```/gi, (_, lang: string) =>
      lang ? ` Code block in ${lang}. ` : ' Code block. ')
    // Unwrap Markdown links to their visible label.
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    // Speak bare workspace file paths by basename so long paths are readable aloud (#61559).
    .replace(/(^|\s)(?:\.?\/)?(?:[a-z0-9_.-]+\/)+([a-z0-9_.-]+\.[a-z0-9]{1,8})\b/gi, (_, lead: string, file: string) =>
      `${lead}file ${file}`)
    // Strip inline code ticks, emphasis markers, and heading hashes.
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*~]+/g, '')
    // An underscore inside a name is part of the name.
    .replace(/(^|[^\p{L}\p{N}_])_+|_+(?![\p{L}\p{N}_])/gu, '$1')
    .replace(/\s+/g, ' ')
    .trim()

  if (!text) return []

  const segments: SpeechSegment[] = []
  let cursor = 0
  const parts = text.split(/(?<=[.!?])\s+/)
  for (const part of parts) {
    const clean = part.trim()
    if (!clean) continue
    const start = text.indexOf(clean, cursor)
    const end = start + clean.length
    segments.push({ index: segments.length, text: clean, start, end })
    cursor = end
  }
  return segments
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * Render a Markdown table as a crisp standalone SVG image for clipboard copy
 * or sharing (T3 Code v0.1.18 #43435).
 */
export function renderTableAsSvgImage(
  rows: readonly (readonly string[])[],
  options: { theme?: 'light' | 'dark', aligns?: readonly string[] } = {},
): string {
  if (!rows.length) return ''
  const dark = options.theme === 'dark'
  const bg = dark ? '#181a1e' : '#ffffff'
  const headerBg = dark ? '#24272e' : '#f4f5f7'
  const border = dark ? '#343942' : '#d8dde6'
  const fg = dark ? '#f3f4f6' : '#111827'
  const cols = Math.max(1, ...rows.map(r => r.length))
  const colWidths = Array.from({ length: cols }, (_, c) => {
    const longest = Math.max(4, ...rows.map(r => (r[c] ?? '').trim().length))
    return Math.min(320, Math.max(84, longest * 8 + 28))
  })
  const rowHeight = 34
  const pad = 12
  const width = pad * 2 + colWidths.reduce((sum, w) => sum + w, 0)
  const height = pad * 2 + rows.length * rowHeight

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect width="${width}" height="${height}" rx="8" fill="${bg}" stroke="${border}" stroke-width="1"/>`,
  ]

  rows.forEach((row, rIdx) => {
    const y = pad + rIdx * rowHeight
    if (rIdx === 0) {
      parts.push(`<rect x="${pad}" y="${y}" width="${width - pad * 2}" height="${rowHeight}" fill="${headerBg}"/>`)
    }
    if (rIdx > 0) {
      parts.push(`<line x1="${pad}" y1="${y}" x2="${width - pad}" y2="${y}" stroke="${border}" stroke-width="1"/>`)
    }
    let x = pad
    for (let c = 0; c < cols; c++) {
      const colW = colWidths[c]!
      const cell = (row[c] ?? '').replace(/\s+/g, ' ').trim()
      const align = options.aligns?.[c] ?? 'left'
      const textX = align === 'right' ? x + colW - 12 : align === 'center' ? x + colW / 2 : x + 12
      const anchor = align === 'right' ? 'end' : align === 'center' ? 'middle' : 'start'
      const weight = rIdx === 0 ? '600' : '400'
      parts.push(
        `<text x="${textX}" y="${y + 22}" fill="${fg}" font-family="ui-sans-serif, system-ui, sans-serif" font-size="13" font-weight="${weight}" text-anchor="${anchor}">${escapeXml(cell)}</text>`,
      )
      x += colW
    }
  })

  parts.push('</svg>')
  return parts.join('')
}
