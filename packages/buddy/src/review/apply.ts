import type { Logger } from '../utils/logger'
import type { DiffFile } from './diff'
import type { ReviewFinding } from './findings'
import { join } from 'node:path'
import { headText } from './diff'
import { lineRange, replacementLines } from './findings'

/** What a replacement takes out of a file and puts in, each line with its line break. */
export interface LineEdit {
  removed: string[]
  added: string[]
}

/** Split text into lines that keep the line break they end with. */
function linesOf(content: string): string[] {
  return content.match(/[^\n]*\n|[^\n]+$/g) ?? []
}

/**
 * Work out how a replacement changes a file, in the file's own line endings.
 *
 * @param content - The file's content
 * @param line - First line to replace, counted from 1
 * @param replacement - What goes there instead, empty to delete the lines
 * @param endLine - Last line to replace
 * @returns The lines taken out and put in, or null when the file has no such lines
 */
export function replaceLines(content: string, line: number, replacement: string, endLine: number = line): LineEdit | null {
  const lines = linesOf(content)
  // Lines out of range would corrupt an unrelated one.
  if (!Number.isInteger(line) || !Number.isInteger(endLine) || line < 1 || endLine < line || endLine > lines.length)
    return null

  const removed = lines.slice(line - 1, endLine)
  // The last line of a file may have no line break to go by.
  const lineBreak = [removed[0]!, lines[0]!].map(text => /\r?\n$/.exec(text)?.[0]).find(Boolean) ?? '\n'
  const added = replacementLines(replacement).map(text => text + lineBreak)
  if (added.length > 0 && !removed.at(-1)!.endsWith('\n'))
    added[added.length - 1] = added.at(-1)!.slice(0, -lineBreak.length)
  return { removed, added }
}

/** The text of lines, joined the way a diff shows them. */
export function plainText(lines: readonly string[]): string {
  return lines.map(text => text.replace(/\r?\n$/, '')).join('\n')
}

/**
 * Replace lines of a file, and nothing else in it.
 *
 * @param content - The file's content
 * @param line - First line to replace, counted from 1
 * @param replacement - What goes there instead, empty to delete the lines
 * @param endLine - Last line to replace
 * @returns The new content, or null when the file has no such lines
 */
export function applySuggestion(content: string, line: number, replacement: string, endLine: number = line): string | null {
  const edit = replaceLines(content, line, replacement, endLine)
  if (!edit)
    return null
  const lines = linesOf(content)
  lines.splice(line - 1, edit.removed.length, ...edit.added)
  return lines.join('')
}

export interface ApplyFixesOptions {
  /** Directory the findings' paths are relative to */
  root: string
  /** Asked before each suggestion */
  approve: (finding: ReviewFinding) => Promise<boolean>
  logger: Logger
}

/**
 * Apply committable suggestions to the working tree.
 *
 * Within a file they are applied bottom-up, so that replacing lines cannot
 * shift the ones still to be replaced. Each line is replaced at most once: the
 * second of two suggestions was written for code the first has changed.
 *
 * @param findings - Findings of the review
 * @param reviewed - The diff they are about
 * @param options - Where to apply them, and who decides
 * @returns How many suggestions were applied
 */
export async function applyFixes(findings: readonly ReviewFinding[], reviewed: readonly DiffFile[], options: ApplyFixesOptions): Promise<number> {
  const { root, approve, logger } = options
  const fixable = findings.filter(finding => finding.suggestion !== undefined)
  if (fixable.length === 0) {
    logger.info('No committable suggestions in this review')
    return 0
  }

  let applied = 0
  for (const [path, fileFindings] of Map.groupBy(fixable, finding => finding.path)) {
    const file = Bun.file(join(root, path))
    if (!(await file.exists())) {
      logger.warn(`⚠️ Skipping ${path}: not in the working tree`)
      continue
    }

    const original = await file.text()
    const diffFile = reviewed.find(candidate => candidate.path === path)
    const lastLine = (finding: ReviewFinding): number => finding.endLine ?? finding.line
    let content = original
    let replacedFrom = Number.POSITIVE_INFINITY

    for (const finding of fileFindings.toSorted((a, b) => lastLine(b) - lastLine(a))) {
      const place = `${path}:${lineRange(finding)}`
      if (lastLine(finding) >= replacedFrom) {
        logger.warn(`⚠️ Skipping ${place}: another suggestion already changed that code`)
        continue
      }

      // The review may have been of what is staged or committed.
      const edit = replaceLines(original, finding.line, finding.suggestion!, finding.endLine)
      const expected = diffFile && headText(diffFile, finding.line, finding.endLine)
      if (!edit || (expected !== undefined && plainText(edit.removed) !== expected)) {
        logger.warn(`⚠️ Skipping ${place}: that code is different in the working tree`)
        continue
      }

      if (!(await approve(finding)))
        continue

      content = applySuggestion(content, finding.line, finding.suggestion!, finding.endLine) ?? content
      replacedFrom = finding.line
      applied++
    }

    if (content !== original)
      await Bun.write(file, content)
  }
  return applied
}
