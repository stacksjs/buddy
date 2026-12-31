import type { ReviewFinding } from '../../review/findings'
import type { Analyzer } from '../types'
import { join } from 'node:path'
import { commandExists, mapSeverity, readToolReport, relativize, runTool, safeToolFiles } from './external'

/** One ShellCheck replacement span (1-based line and column offsets). */
interface ShellCheckReplacement {
  line?: number
  endLine?: number
  column?: number
  endColumn?: number
  replacement: string
}

/** One ShellCheck diagnostic, as `--format=json` emits it. */
interface ShellCheckComment {
  file: string
  line: number
  level: string
  code: number
  message: string
  fix?: { replacements?: ShellCheckReplacement[] }
}

/**
 * ShellCheck, for shell scripts.
 *
 * Shell is where a subtly wrong quote becomes a command injection, and it is
 * the one language in most repositories with no compiler and usually no tests.
 */
export const shellcheckAnalyzer: Analyzer = {
  name: 'shellcheck',
  filePatterns: ['**/*.sh', '**/*.bash', '**/*.ksh'],

  async available(): Promise<boolean> {
    return commandExists('shellcheck')
  },

  async run(files: string[], root: string): Promise<ReviewFinding[]> {
    const run = await runTool('shellcheck', ['--format=json', '--severity=warning', '--', ...safeToolFiles(files)], root)
    const comments = readToolReport<ShellCheckComment[]>('shellcheck', run)
    if (!Array.isArray(comments))
      return []

    const fileLines = new Map<string, string[] | null>()
    const findings: ReviewFinding[] = []

    for (const comment of comments) {
      const relPath = relativize(comment.file, root)
      if (!fileLines.has(relPath)) {
        try {
          const file = Bun.file(join(root, relPath))
          fileLines.set(relPath, await file.exists() ? (await file.text()).split(/\r?\n/) : null)
        }
        catch {
          fileLines.set(relPath, null)
        }
      }
      const lines = fileLines.get(relPath)
      const originalLine = lines && comment.line >= 1 && comment.line <= lines.length
        ? lines[comment.line - 1]
        : undefined

      findings.push({
        path: relPath,
        line: Math.max(1, comment.line),
        severity: mapSeverity(comment.level),
        category: 'shell',
        // The code is what a reader searches for; the wiki page is the real
        // explanation and shellcheck's own message is only a summary of it.
        message: `${comment.message} (SC${comment.code}: https://www.shellcheck.net/wiki/SC${comment.code})`,
        tool: 'shellcheck',
        ...reconstructLineSuggestion(comment, originalLine),
      })
    }

    return findings
  },
}

/**
 * Reconstruct a whole-line suggestion from ShellCheck's column-span replacements.
 *
 * ShellCheck replacements describe character slices (`column..endColumn`) on a
 * line rather than the full line. Emitting a raw slice as `suggestion` would
 * overwrite the entire line with a single token (like `"`), corrupting the script.
 */
export function reconstructLineSuggestion(
  comment: ShellCheckComment,
  originalLine: string | undefined,
): { suggestion?: string } {
  const replacements = comment.fix?.replacements
  if (!replacements?.length)
    return {}

  // If the replacement carries column spans (standard ShellCheck JSON),
  // reconstruct the exact whole line so partial-line tokens never overwrite it.
  const hasSpans = replacements.some(r => typeof r.column === 'number' || typeof r.endColumn === 'number')
  if (!hasSpans)
    return replacements.length === 1 ? { suggestion: replacements[0].replacement } : {}

  if (!originalLine)
    return {}

  // Only reconstruct when every replacement targets the exact flagged line with valid column bounds.
  const valid = replacements.every(r =>
    (r.line ?? comment.line) === comment.line
    && (r.endLine ?? comment.line) === comment.line
    && typeof r.column === 'number' && r.column >= 1
    && typeof r.endColumn === 'number' && r.endColumn >= r.column
    && r.endColumn - 1 <= originalLine.length,
  )
  if (!valid)
    return {}

  // Apply from right to left so earlier column offsets remain intact;
  // reject overlapping spans so we never corrupt the line.
  const sorted = [...replacements].sort((a, b) => (b.column ?? 0) - (a.column ?? 0))
  for (let i = 1; i < sorted.length; i++) {
    if ((sorted[i].endColumn ?? 0) > (sorted[i - 1].column ?? 0))
      return {}
  }
  let updated = originalLine
  for (const rep of sorted) {
    const start = (rep.column ?? 1) - 1
    const end = (rep.endColumn ?? 1) - 1
    updated = `${updated.slice(0, start)}${rep.replacement}${updated.slice(end)}`
  }

  return updated !== originalLine ? { suggestion: updated } : {}
}
