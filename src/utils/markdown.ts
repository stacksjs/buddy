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
 * Keep text from leaving a cross-reference in issues it only names.
 *
 * `#123`, `GH-123` and `org/repo#123` become code, and so does a bare link to
 * an issue. A link with a label of its own goes through redirect.github.com,
 * which GitHub does not count as a reference.
 *
 * @param text - Markdown
 */
export function isolateReferences(text: string): string {
  const isolated = mapOutsideCode(text, prose => prose
    .replace(/\]\(https?:\/\/(?:www\.)?github\.com\/(?=[^\s/)]+\/[^\s/)]+\/(?:pull|issues|discussions)\/\d)/g, '](https://redirect.github.com/')
    .replace(
      /https?:\/\/(?:www\.)?github\.com\/([^\s/)]+)\/([^\s/)]+)\/(?:pull|issues|discussions)\/(\d+)(?:[/#?][^\s)\]>]*)?/g,
      (_match, owner: string, repo: string, number: string) => `\`${owner}/${repo}#${number}\``,
    ))
  // A second pass, because the first one made code of its own.
  return mapOutsideCode(isolated, prose => prose.replace(
    /(?<![\w`/.&-])(?:[\w.-]+\/[\w.-]+#|GH-|#)\d+(?![\w-]|\]\()/gi,
    reference => `\`${reference}\``,
  ))
}

/**
 * Let text say anything without doing anything.
 *
 * For what a model or a contributor wrote, before Buddy posts it under its own
 * name: it notifies nobody, refers to no issue, closes none, and cannot pass
 * for a marker Buddy keeps in its comments. Names and numbers stay readable.
 *
 * @param text - Markdown
 */
export function inertText(text: string): string {
  const quoted = mapOutsideCode(text.replaceAll('<!--', '&lt;!--'), prose => prose.replace(
    // Neither an address nor a link's label, and with the package of `@scope/package`.
    /(?<![\w./[`])@[a-z\d](?:[\w./-]*[\w-])?/gi,
    mention => `\`${mention}\``,
  ))
  return isolateReferences(quoted)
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
