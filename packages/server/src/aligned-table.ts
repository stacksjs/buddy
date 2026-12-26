/**
 * Space-aligned tables for chat apps that do not render Markdown tables.
 *
 * Adapted from T3 Code v0.1.18, packages/shared/src/markdownClipboard.ts at
 * 54edf6af83e72fefa86c2977afdd762b9075101c (MIT). See T3CODE-LICENSE.md.
 */

// CJK, emoji, flags and keycaps take two columns, close to what chat fonts draw.
// Symbols such as ™ and ↔ take one unless a variation selector makes them emoji.
const WIDE_GRAPHEME = /\p{Emoji_Presentation}|\uFE0F|\p{Regional_Indicator}|\u20E3|[\u1100-\u115F\u2E80-\u3029\u302E-\u3098\u309B-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6\u{16FE0}-\u{16FE3}\u{16FF0}-\u{191D2}\u{1AFF0}-\u{1B2FB}\u{20000}-\u{2FFFD}\u{30000}-\u{3FFFD}]/u
let graphemes: Intl.Segmenter | undefined

function monospaceWidth(text: string): number {
  if (/^[ -~]*$/u.test(text)) return text.length
  graphemes ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  let width = 0
  for (const { segment } of graphemes.segment(text)) width += WIDE_GRAPHEME.test(segment) ? 2 : 1
  return width
}

function pad(text: string, width: number, align: string): string {
  const gap = width - monospaceWidth(text)
  const left = align === 'right' ? gap : align === 'center' ? Math.floor(gap / 2) : 0
  return ' '.repeat(left) + text + ' '.repeat(gap - left)
}

/** Lines the first row up as a heading over the rest. */
export function alignedTable(rows: readonly (readonly string[])[], aligns: readonly string[] = []): string {
  if (!rows.length) return ''
  const cells = rows.map(row => row.map(cell => cell.replace(/\s+/gu, ' ').trim()))
  const widths = Array.from({ length: Math.max(...cells.map(row => row.length)) }, (_, column) =>
    Math.max(1, ...cells.map(row => monospaceWidth(row[column] ?? ''))))
  const lines = cells.map(row => widths.map((width, column) => pad(row[column] ?? '', width, aligns[column] ?? '')).join('  ').trimEnd())
  lines.splice(1, 0, widths.map(width => '-'.repeat(width)).join('  '))
  return lines.join('\n')
}

/** A code fence longer than any run of backticks inside it. */
export function fenced(text: string): string {
  const fence = '`'.repeat(Math.max(2, ...Array.from(text.matchAll(/`{3,}/gu), match => match[0].length)) + 1)
  return `${fence}\n${text}\n${fence}`
}
