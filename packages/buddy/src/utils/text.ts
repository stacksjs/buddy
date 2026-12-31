/**
 * Shorten text from the middle, because a command says what it is doing first
 * and how it went last.
 *
 * @param text - Text to shorten
 * @param limit - Characters to keep
 * @returns The text, or its start and end around a note about what is missing
 */
export function headAndTail(text: string, limit: number): string {
  if (text.length <= limit)
    return text
  const head = text.slice(0, Math.floor(limit / 3))
  const tail = text.slice(text.length - (limit - head.length))
  // Whole lines, unless one line is most of it.
  const start = head.slice(0, head.lastIndexOf('\n') + 1) || head
  const end = tail.includes('\n') ? tail.slice(tail.indexOf('\n') + 1) : tail
  return `${start.trimEnd()}\n\n[… ${text.length - start.length - end.length} characters left out …]\n\n${end}`
}
