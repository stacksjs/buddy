import { describe, expect, it } from 'bun:test'
import { alignedTable, fenced } from '../src/aligned-table'

describe('aligned tables', () => {
  it('lines columns up and follows their alignment', () => {
    expect(alignedTable([['Name', 'Count', 'State'], ['parser', '12', 'ok'], ['a', '3', 'broken']], ['', 'right', 'center'])).toBe([
      'Name    Count  State',
      '------  -----  ------',
      'parser     12    ok',
      'a           3  broken',
    ].join('\n'))
  })

  it('counts wide characters as two columns', () => {
    expect(alignedTable([['城市', 'x'], ['ab', '👍🏽'], ['abcde', '™']])).toBe('城市   x\n-----  --\nab     👍🏽\nabcde  ™')
  })

  it('folds line breaks and fills short rows', () => {
    expect(alignedTable([['a', 'b'], ['one\ntwo']])).toBe('a        b\n-------  -\none two')
    expect(alignedTable([])).toBe('')
  })

  it('outgrows fences in the text', () => {
    expect(fenced('plain')).toBe('```\nplain\n```')
    expect(fenced('has ```` inside')).toBe('`````\nhas ```` inside\n`````')
  })
})
