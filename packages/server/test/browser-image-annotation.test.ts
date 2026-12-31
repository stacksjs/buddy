import type { ImageMark } from '../src/browser-image-annotation'
import { expect, test } from 'bun:test'
import { arrowHead, markAt } from '../src/browser-image-annotation'
import { layoutTable, wrapText } from '../src/browser-table-image'

test('an arrow points at its tip and needs some length', () => {
  const [left, right] = arrowHead({ x: 0, y: 0 }, { x: 100, y: 0 }, 4)!
  expect(left.x).toBeCloseTo(right.x)
  expect(left.y).toBeCloseTo(-right.y)
  expect(left.x).toBeLessThan(100)
  expect(arrowHead({ x: 0, y: 0 }, { x: 2, y: 0 }, 4)).toBeNull()
})

test('erasing picks the mark on top and misses the space around a stroke', () => {
  const marks: ImageMark[] = [
    { kind: 'draw', points: [{ x: 0, y: 0 }, { x: 100, y: 100 }], color: '#ef4444', width: 4 },
    { kind: 'arrow', points: [{ x: 0, y: 100 }, { x: 100, y: 0 }], color: '#ef4444', width: 4 },
    { kind: 'text', at: { x: 200, y: 200 }, text: 'Here', color: '#ef4444', size: 20 },
  ]
  const at = (x: number, y: number) => markAt(marks, { x, y }, 5, () => 40)
  expect(at(50, 50)).toBe(1)
  expect(at(20, 22)).toBe(0)
  expect(at(90, 50)).toBe(-1)
  expect(at(230, 210)).toBe(2)
})

test('a table image wraps long cells and keeps short ones on a line', () => {
  const measure = (text: string) => text.length * 10
  expect(wrapText('one two three', 70, measure)).toEqual(['one two', 'three'])
  expect(wrapText('abcdefghij', 40, measure)).toEqual(['abcd', 'efgh', 'ij'])
  const layout = layoutTable([['Name', 'Note'], ['a', 'word '.repeat(20)]], measure)
  expect(layout.rows[0]!.height).toBeLessThan(layout.rows[1]!.height)
  expect(layout.columns[1]).toBeLessThanOrEqual(360 + 24)
  expect(layout.width).toBe(layout.columns[0]! + layout.columns[1]! + 24)
})
