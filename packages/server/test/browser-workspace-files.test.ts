import { expect, it } from 'bun:test'
import { linesBetween, quoteWorkspaceLines, workspaceFilePath } from '../src/browser-workspace-files'

function editor(value: string, start = value.length, end = start) {
  return {
    value, selectionStart: start, selectionEnd: end,
    setRangeText(text: string, from: number, to: number) { this.value = this.value.slice(0, from) + text + this.value.slice(to) },
  }
}

function quoted(value: string, path: string, source: string, lines: { start: number, end: number }, at?: number) {
  const box = editor(value, at)
  quoteWorkspaceLines(box as unknown as HTMLTextAreaElement, path, source, lines)
  return box.value
}

it('joins the project folder and a workspace path the way the host writes them', () => {
  expect(workspaceFilePath('/Users/me/app', 'src/a b.ts')).toBe('/Users/me/app/src/a b.ts')
  expect(workspaceFilePath('/', 'etc/hosts')).toBe('/etc/hosts')
  expect(workspaceFilePath('C:\\work\\app', 'src/a.ts')).toBe('C:\\work\\app\\src\\a.ts')
  // A backslash is an ordinary character in a POSIX file name.
  expect(workspaceFilePath('/tmp/app', 'odd\\name')).toBe('/tmp/app/odd\\name')
})

it('selects whole lines, without the line a drag only reached the start of', () => {
  const text = 'one\ntwo\nthree\n'
  expect(linesBetween(text, 1, 2)).toEqual({ start: 1, end: 1 })
  expect(linesBetween(text, 0, 4)).toEqual({ start: 1, end: 1 })
  expect(linesBetween(text, 2, 5)).toEqual({ start: 1, end: 2 })
  expect(linesBetween(text, 4, 8)).toEqual({ start: 2, end: 2 })
  expect(linesBetween(text, 3, 3)).toBeNull()
})

it('quotes lines as a file link and a code block of their own', () => {
  expect(quoted('', 'src/app.ts', 'a\nb\nc', { start: 2, end: 3 }))
    .toBe('[app.ts](src/app.ts), lines 2-3:\n```ts\nb\nc\n```\n')
  expect(quoted('Why?', 'src/app.ts', 'a\nb', { start: 1, end: 1 }))
    .toBe('Why?\n\n[app.ts](src/app.ts), line 1:\n```ts\na\n```\n')
  expect(quoted('Before\nAfter', 'Makefile', 'all:', { start: 1, end: 1 }, 7))
    .toBe('Before\n\n[Makefile](Makefile), line 1:\n```\nall:\n```\nAfter')
})

it('uses a fence longer than any in the quoted text', () => {
  expect(quoted('', 'README.md', '````md\n```\n````', { start: 1, end: 3 })).toContain('\n`````md\n````md\n```\n````\n`````\n')
})
