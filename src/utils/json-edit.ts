/** Where a JSON string value sits in its document, quotes included. */
interface StringSpan {
  start: number
  end: number
}

const WHITESPACE = /[\s\uFEFF]/

function skipWhitespace(content: string, index: number): number {
  while (index < content.length && WHITESPACE.test(content[index]!))
    index++
  return index
}

/** Index just past the string that opens at `index`. */
function endOfString(content: string, index: number): number {
  for (let cursor = index + 1; cursor < content.length; cursor++) {
    if (content[cursor] === '\\')
      cursor++
    else if (content[cursor] === '"')
      return cursor + 1
  }
  return content.length
}

/** Index just past the value that opens at `index`. */
function endOfValue(content: string, index: number): number {
  if (content[index] === '"')
    return endOfString(content, index)

  if (content[index] !== '{' && content[index] !== '[') {
    while (index < content.length && !/[,}\]\s]/.test(content[index]!))
      index++
    return index
  }

  let depth = 0
  for (let cursor = index; cursor < content.length; cursor++) {
    const character = content[cursor]
    if (character === '"')
      cursor = endOfString(content, cursor) - 1
    else if (character === '{' || character === '[')
      depth++
    else if ((character === '}' || character === ']') && --depth === 0)
      return cursor + 1
  }
  return content.length
}

function findString(content: string, path: string[]): StringSpan | null {
  let index = skipWhitespace(content, 0)

  for (const key of path) {
    if (content[index] !== '{')
      return null
    index = skipWhitespace(content, index + 1)

    let isFound = false
    while (content[index] === '"') {
      const keyEnd = endOfString(content, index)
      const name = JSON.parse(content.slice(index, keyEnd)) as string
      index = skipWhitespace(content, skipWhitespace(content, keyEnd) + 1)

      if (name === key) {
        isFound = true
        break
      }

      index = skipWhitespace(content, endOfValue(content, index))
      if (content[index] === ',')
        index = skipWhitespace(content, index + 1)
    }

    if (!isFound)
      return null
  }

  return content[index] === '"' ? { start: index, end: endOfString(content, index) } : null
}

/**
 * Replace one string value in a JSON document, leaving every other byte alone.
 *
 * Parsing and re-serializing would lose the indentation and line endings a
 * maintainer chose, and matching by regular expression finds the wrong key as
 * soon as two sections name the same package.
 *
 * @param content - JSON document, which must be valid
 * @param path - Object keys leading to the value
 * @param value - Replacement string
 * @returns The edited document, unchanged when the path names no string
 * @example
 * ```ts
 * setJsonString(packageJson, ['dependencies', 'react'], '^19.0.0')
 * ```
 */
export function setJsonString(content: string, path: string[], value: string): string {
  const span = findString(content, path)
  return span
    ? `${content.slice(0, span.start)}${JSON.stringify(value)}${content.slice(span.end)}`
    : content
}
