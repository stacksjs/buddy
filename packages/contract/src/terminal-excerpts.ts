/** A copy of the visible terminal selection at the time the user shares it. */
export interface TerminalExcerpt {
  id: string
  terminal: string
  lineStart: number
  lineEnd: number
  text: string
}

export const MAX_TERMINAL_EXCERPT_CHARS = 32_000
const maxTotalChars = 64_000
const maxExcerpts = 8

export function validTerminalExcerpts(value: unknown): value is TerminalExcerpt[] {
  if (!Array.isArray(value) || value.length > maxExcerpts) return false
  let chars = 0
  const ids = new Set<string>()
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Object.keys(entry).length !== 5 || typeof entry.id !== 'string' || !/^[a-z0-9_-]{1,80}$/iu.test(entry.id) || ids.has(entry.id)
      || typeof entry.terminal !== 'string' || !/^Terminal [1-9]\d{0,4}$/u.test(entry.terminal)
      || !Number.isSafeInteger(entry.lineStart) || entry.lineStart < 1 || !Number.isSafeInteger(entry.lineEnd)
      || entry.lineEnd < entry.lineStart || entry.lineEnd > 10_000
      || typeof entry.text !== 'string' || !entry.text.trim() || entry.text.length > MAX_TERMINAL_EXCERPT_CHARS) return false
    chars += entry.text.length
    ids.add(entry.id)
  }
  return chars <= maxTotalChars
}

export function terminalExcerptLabel(excerpt: TerminalExcerpt): string {
  const { terminal, lineStart, lineEnd } = excerpt
  return terminal + (lineStart === lineEnd ? `, line ${lineStart}` : `, lines ${lineStart} to ${lineEnd}`)
}

/** Render the captured output as data when building a provider prompt. */
export function textWithTerminalExcerpts(text: string, excerpts?: readonly TerminalExcerpt[]): string {
  if (!excerpts?.length) return text
  const blocks = excerpts.map((excerpt) => {
    let fence = 3
    for (const match of excerpt.text.matchAll(/~+/gu)) fence = Math.max(fence, match[0].length + 1)
    const delimiter = '~'.repeat(fence)
    return terminalExcerptLabel(excerpt) + '\n' + delimiter + '\n' + excerpt.text + '\n' + delimiter
  })
  return [text, ...blocks].filter(Boolean).join('\n\n')
}
