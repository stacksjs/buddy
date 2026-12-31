import type { ParsedWorkflow, WorkflowData } from './types'
import { escapeRegex } from '../ecosystems/shared'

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

/** Finds the line of a value, in one job when that is given. */
export type Locator = (needle: string, jobId?: string) => number | undefined

/**
 * Build a {@link findLine} that knows where it has been.
 *
 * Asked again for the same value, it returns the next occurrence, so that two
 * findings about one action are two places and not the first one twice.
 *
 * @param raw - The workflow file
 */
export function createLocator(raw: string): Locator {
  const lines = raw.split('\n').map(line => line.trimStart().startsWith('#') ? '' : line)
  const jobsLine = Math.max(lines.findIndex(line => /^jobs\s*:/.test(line)), 0)
  const seen = new Map<string, number>()

  return (needle, jobId) => {
    if (!needle || needle.includes('\n'))
      return findLine(raw, needle)

    const header = jobId === undefined
      ? -1
      : lines.findIndex((line, index) => index > jobsLine && new RegExp(`^\\s+["']?${escapeRegex(jobId)}["']?\\s*:`).test(line))
    const pattern = new RegExp(`${escapeRegex(needle)}${/[\w.-]$/.test(needle) ? '(?![\\w.-])' : ''}`)
    const matches = lines.flatMap((line, index) => index >= header && pattern.test(line) ? [index + 1] : [])
    const key = `${jobId ?? ''}\0${needle}`
    const turn = seen.get(key) ?? 0
    seen.set(key, turn + 1)
    return matches[Math.min(turn, matches.length - 1)] ?? findLine(raw, needle)
  }
}
