/** Fenced blocks and inline code, which Markdown does not look inside. */
const CODE = /(```[\s\S]*?(?:```|$)|`[^`\n]+`)/

/** Room {@link truncateMarkdown} keeps for closing what the cut left open. */
const CLOSING_RESERVE = 200

/**
 * Change text while leaving the code in it alone.
 *
 * @param text - Markdown
 * @param change - Applied to each stretch between code
 */
export function mapOutsideCode(text: string, change: (prose: string) => string): string {
  return text.split(CODE).map((part, index) => index % 2 === 1 ? part : change(part)).join('')
}

/**
 * Make the `<details>` blocks of third-party text open and close within it.
 *
 * A closer without an opener would end the block around the text, and an
 * opener without a closer would swallow everything after it.
 *
 * @param text - Markdown to put inside other Markdown
 */
export function balanceDetails(text: string): string {
  let open = 0
  // A closer inside code is escaped too: whether it counts depends on the renderer.
  const balanced = text.split(CODE).map((part, index) => {
    if (index % 2 === 1)
      return part.replace(/<\/details\s*>/gi, '&lt;/details&gt;')
    return part.replace(/<(\/?)details\b[^>]*>/gi, (tag, slash: string) => {
      if (!slash)
        open++
      else if (open > 0)
        open--
      else
        return '&lt;/details&gt;'
      return tag
    })
  }).join('')
  return open > 0 ? `${balanced}\n${'\n</details>'.repeat(open)}` : balanced
}

/**
 * Shorten Markdown at the end of a line, closing the blocks the cut leaves open.
 *
 * @param text - Markdown
 * @param limit - Most characters to return, `note` included
 * @param note - Says that something is missing, and is put after the cut
 * @returns `text` itself when it fits
 */
export function truncateMarkdown(text: string, limit: number, note = '…'): string {
  if (text.length <= limit)
    return text

  // Short limits have no room for the reserve; there, a block or two may be open at most.
  const room = Math.max(0, limit - note.length - Math.min(CLOSING_RESERVE, Math.floor(limit / 5)))
  const cut = text.slice(0, room)
  const lineEnd = cut.lastIndexOf('\n')
  // A line longer than half of what fits is cut inside, short of any half-written tag.
  let kept = lineEnd > room / 2 ? cut.slice(0, lineEnd) : cut.replace(/<[^>]{0,200}$/, '').replace(/[\uD800-\uDBFF]$/, '')
  if ((kept.match(/```/g) ?? []).length % 2 === 1)
    kept += '\n```'
  return `${balanceDetails(kept)}\n\n${note}`
}
