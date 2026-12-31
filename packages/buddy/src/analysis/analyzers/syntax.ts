import type { ReviewFinding } from '../../review/findings'
import type { Analyzer } from '../types'
import { join } from 'node:path'

/** Extract a 1-based line number from a parser's error message. */
function lineFromError(message: string): number | null {
  // Bun's JSON and YAML parsers both report positions, in several shapes.
  const patterns = [
    /line (\d+)/i,
    /at line (\d+)/i,
    /\((\d+):\d+\)/,
    /:(\d+):\d+/,
  ]

  for (const pattern of patterns) {
    const match = pattern.exec(message)
    if (match) {
      const line = Number(match[1])
      if (Number.isInteger(line) && line > 0)
        return line
    }
  }

  return null
}

/** Strip a parser's position prefix so the message reads as prose. */
function cleanMessage(message: string): string {
  return message.replace(/^\s*(?:JSONC?|YAML)\s*(?:Parse\s*)?(?:error|Error)?:?\s*/i, '').trim()
}

/** Files with `.json` extension that officially allow comments and trailing commas. */
function isJsoncFile(path: string): boolean {
  const normalized = path.replaceAll('\\', '/')
  if (normalized.endsWith('.jsonc'))
    return true
  const base = normalized.split('/').pop() ?? ''
  if (/^(?:ts|js)config(?:\.[^/]+)?\.json$/i.test(base) || base === 'devcontainer.json')
    return true
  return /(?:^|\/)\.vscode\/[^/]+\.json$/i.test(normalized)
}

/**
 * YAML and JSON syntax validation.
 *
 * Native, so it needs no tool on the runner and always runs. It is also the
 * cheapest finding buddy can produce that a human would certainly have
 * caught eventually: a malformed workflow or lockfile does not fail at review
 * time, it fails on the next run in a job whose logs nobody is watching.
 *
 * Only genuine parse failures are reported. Schema opinions belong to the
 * tools that own each format.
 */
export const syntaxAnalyzer: Analyzer = {
  name: 'syntax',
  filePatterns: ['**/*.json', '**/*.jsonc', '**/*.yml', '**/*.yaml'],

  async available(): Promise<boolean> {
    return true
  },

  async run(files: string[], root: string): Promise<ReviewFinding[]> {
    const findings: ReviewFinding[] = []

    for (const path of files) {
      const file = Bun.file(join(root, path))
      // A deleted file is still in the diff's file list; nothing to parse.
      if (!(await file.exists()))
        continue

      const content = await file.text()
      // An empty YAML document is valid and an empty JSON file is a common
      // placeholder; neither is worth a comment.
      if (!content.trim())
        continue

      const error = isJsoncFile(path)
        ? parseError(() => Bun.JSONC.parse(content))
        : path.endsWith('.json')
          ? parseError(() => JSON.parse(content))
          : parseError(() => Bun.YAML.parse(content))

      if (!error)
        continue

      findings.push({
        path,
        // Falls back to the first line when the parser gave no position: the
        // file is broken as a whole, and line 1 is where a reader starts.
        line: lineFromError(error) ?? 1,
        severity: 'major',
        category: 'syntax',
        message: `This file does not parse: ${cleanMessage(error)}`,
        tool: 'syntax',
      })
    }

    return findings
  },
}

/** Run a parser, returning its error message or null on success. */
function parseError(parse: () => unknown): string | null {
  try {
    parse()
    return null
  }
  catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}
