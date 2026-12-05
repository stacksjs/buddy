import type { ParsedWorkflow, WorkflowData } from './types'

/**
 * Parse a workflow file. Returns `null` if the YAML is unparseable so the
 * caller can carry on with the rest of the suite — broken YAML is the
 * checker's user's problem to fix, not buddy's to crash on.
 */
export function parseWorkflow(file: string, raw: string): ParsedWorkflow | null {
  try {
    const data = Bun.YAML.parse(raw) as WorkflowData
    if (!data || typeof data !== 'object' || Array.isArray(data))
      return null
    return { file, raw, data }
  }
  catch {
    return null
  }
}

/**
 * Best-effort 1-based line lookup for a literal substring. Used by rules
 * to attach line numbers to findings — `Bun.YAML.parse` strips position
 * info, so we scan the raw text instead. Skips YAML comment-only lines so
 * needles don't falsely land on comments. Returns `undefined` when the
 * needle isn't found verbatim (rules then fall back to a file-level
 * finding).
 */
export function findLine(raw: string, needle: string): number | undefined {
  if (!needle)
    return undefined

  // Multi-line needles match against the raw string directly.
  if (needle.includes('\n')) {
    const idx = raw.indexOf(needle)
    if (idx < 0)
      return undefined
    let line = 1
    for (let i = 0; i < idx; i++) {
      if (raw.charCodeAt(i) === 10)
        line++
    }
    return line
  }

  const lines = raw.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i]
    if (text.trimStart().startsWith('#'))
      continue
    if (text.includes(needle))
      return i + 1
  }
  return undefined
}
