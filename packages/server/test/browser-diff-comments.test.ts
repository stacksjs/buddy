import type { DiffHunk } from '../src/diff-patch'
import { describe, expect, it } from 'bun:test'
import { commentOnDiffLines, diffSelectionLabel, extendDiffSelection, selectedDiffPatch } from '../src/browser-diff-comments'

const hunks = [{ header: '@@ -1,3 +1,3 @@', lines: [
  { kind: 'context', text: 'const a = 1', before: 1, after: 1 },
  { kind: 'deletion', text: 'const b = 2', before: 2, after: null },
  { kind: 'addition', text: 'const b = 3', before: null, after: 2 },
  { kind: 'context', text: 'export { a, b }', before: 3, after: 3 },
] }] as unknown as DiffHunk[]
const at = (line: number, side: 'before' | 'after' = 'after') => ({ path: 'src/a.ts', side, line })

function write(value: string, ...args: [Parameters<typeof commentOnDiffLines>[1], string]): string {
  const box = { value, selectionStart: value.length, selectionEnd: value.length, setRangeText(text: string, start: number, end: number) {
    this.value = this.value.slice(0, start) + text + this.value.slice(end)
  } }
  commentOnDiffLines(box as unknown as HTMLTextAreaElement, args[0], hunks, args[1])
  return box.value
}

describe('comments on local changes', () => {
  it('selects a range on one side of one file, in either direction', () => {
    const range = extendDiffSelection(at(3), at(1))
    expect(range).toEqual({ ...at(1), from: 3 })
    expect(diffSelectionLabel(range)).toBe('After lines 1-3')
    expect(extendDiffSelection(range, at(3))).toEqual(at(3))
    expect(extendDiffSelection(range, at(2, 'before'))).toEqual(at(2, 'before'))
    expect(extendDiffSelection(null, at(2))).toEqual(at(2))
  })

  it('includes what a range replaced, and only that side for one line', () => {
    expect(selectedDiffPatch(hunks, extendDiffSelection(at(1), at(3)))).toBe(' const a = 1\n-const b = 2\n+const b = 3\n export { a, b }')
    expect(selectedDiffPatch(hunks, at(2, 'before'))).toBe('-const b = 2')
    expect(selectedDiffPatch(hunks, at(90))).toBe('')
  })

  it('adds the comment below its lines, apart from the message so far', () => {
    expect(write('Two things.', at(2), ' Use a constant. ')).toBe('Two things.\n\n[a.ts](src/a.ts), line 2:\n```diff\n+const b = 3\n```\nUse a constant.\n')
    expect(write('', at(40), 'Why keep this?')).toBe('[a.ts](src/a.ts), line 40:\nWhy keep this?\n')
    expect(write('', at(2, 'before'), 'Restore it.')).toContain('old line 2:')
  })
})
