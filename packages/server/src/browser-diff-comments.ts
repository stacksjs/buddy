import type { DiffHunk } from './diff-patch'
import type { DiffLineLocation } from './browser-diff'
import { fileLink } from './browser-file-mentions'
import { fenceFor, insertBlock } from './browser-workspace-files'

/** One changed line, or the range from `from` to it. */
export interface DiffLineSelection extends DiffLineLocation {
  from?: number
}

export function diffSelectionRange({ line, from = line }: DiffLineSelection): { start: number, end: number } {
  return { start: Math.min(line, from), end: Math.max(line, from) }
}

/** Extend the selection to `next` when it is on the same side of the same file. */
export function extendDiffSelection(current: DiffLineSelection | null, next: DiffLineLocation): DiffLineSelection {
  if (current?.path !== next.path || current.side !== next.side) return next
  const from = current.from ?? current.line
  return from === next.line ? next : { ...next, from }
}

export function diffSelectionLabel(selection: DiffLineSelection): string {
  const { start, end } = diffSelectionRange(selection)
  return `${selection.side === 'before' ? 'Before' : 'After'} ${start === end ? `line ${start}` : `lines ${start}-${end}`}`
}

/** The changed lines as a patch, with what was removed or added between them. */
export function selectedDiffPatch(hunks: readonly DiffHunk[] | undefined, selection: DiffLineSelection): string {
  const { start, end } = diffSelectionRange(selection)
  return (hunks ?? []).flatMap(({ lines }) => {
    const inside = (line: (typeof lines)[number]) => {
      const number = line[selection.side]
      return number !== null && number >= start && number <= end
    }
    const first = lines.findIndex(inside)
    return first < 0 ? [] : lines.slice(first, lines.findLastIndex(inside) + 1)
  }).map(line => (line.kind === 'addition' ? '+' : line.kind === 'deletion' ? '-' : ' ') + line.text).join('\n')
}

/** Put a comment on changed lines in the message at the caret, with the lines it is about. */
export function commentOnDiffLines(editor: HTMLTextAreaElement, selection: DiffLineSelection, hunks: readonly DiffHunk[] | undefined, comment: string): void {
  const patch = selectedDiffPatch(hunks, selection)
  const { start, end } = diffSelectionRange(selection)
  const lines = `${selection.side === 'before' ? 'old ' : ''}${start === end ? `line ${start}` : `lines ${start}-${end}`}`
  const fence = fenceFor(patch)
  insertBlock(editor, `${fileLink(selection.path)}, ${lines}:\n${patch ? `${fence}diff\n${patch}\n${fence}\n` : ''}${comment.trim()}\n`)
}
