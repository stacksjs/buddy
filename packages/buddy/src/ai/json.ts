/**
 * Read the JSON in a model's answer.
 *
 * Not every endpoint enforces a schema: a gateway or a smaller model may wrap
 * the JSON in a code fence, or write a sentence around it.
 *
 * @param text - The answer
 * @returns The parsed value, or undefined when there is none
 */
export function parseJsonAnswer(text: string): unknown {
  const trimmed = text.trim()
  if (!trimmed)
    return undefined

  // 1. Direct JSON (covers objects, arrays, and primitive JSON schemas like `true` or `42`).
  try {
    return JSON.parse(trimmed)
  }
  catch {
    // Fall through to fenced and embedded extraction.
  }

  // 2. Markdown code fence (```json ... ``` or ``` ... ```), closing on its own line.
  const fenced = trimmed.match(/```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```(?:[ \t]*$|\r?\n)/i)
    ?? trimmed.match(/```(?:json)?\s*\n?([\s\S]*?)```/i)
  if (fenced) {
    try {
      return JSON.parse(fenced[1].trim())
    }
    catch {
      // Fall through to balanced scan.
    }
  }

  // 3. Scan for the first balanced JSON object or array, ignoring trailing prose.
  for (let start = 0; start < trimmed.length; start++) {
    const ch = trimmed[start]
    if (ch !== '{' && ch !== '[')
      continue
    const close = ch === '{' ? '}' : ']'
    let depth = 0
    let inString = false
    let escaped = false
    for (let i = start; i < trimmed.length; i++) {
      const c = trimmed[i]
      if (inString) {
        if (escaped) {
          escaped = false
        }
        else if (c === '\\') {
          escaped = true
        }
        else if (c === '"') {
          inString = false
        }
        continue
      }
      if (c === '"') {
        inString = true
      }
      else if (c === ch) {
        depth++
      }
      else if (c === close) {
        depth--
        if (depth === 0) {
          try {
            return JSON.parse(trimmed.slice(start, i + 1))
          }
          catch {
            break
          }
        }
      }
    }
  }

  return undefined
}
