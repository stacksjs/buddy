import { describe, expect, it } from 'bun:test'
import { inertText } from '../src/utils/markdown'

describe('inertText', () => {
  it.each([
    ['a mention', 'ask @alice, or @acme/core.', 'ask `@alice`, or `@acme/core`.'],
    ['a package', 'bump @types/node to 24', 'bump `@types/node` to 24'],
    ['a closing keyword', 'Fixes #12 and closes acme/app#3, GH-4', 'Fixes `#12` and closes `acme/app#3`, `GH-4`'],
    ['a link to an issue', 'see https://github.com/acme/app/issues/9#top', 'see `acme/app#9`'],
    ['a labelled link', '[why](https://github.com/acme/app/pull/9)', '[why](https://redirect.github.com/acme/app/pull/9)'],
    ['a marker', 'done <!-- buddy:review v1 -->', 'done &lt;!-- buddy:review v1 -->'],
  ])('success case - %s does nothing', (_, text, expected) => {
    expect(inertText(text)).toBe(expected)
  })

  it('edge case - leaves code, addresses and ordinary text alone', () => {
    const text = 'mail a@b.co, `@alice` and `#1`\n\n```ts\n@Injectable() // #2\n```\nhttps://medium.com/@bob C# 5'
    expect(inertText(text)).toBe(text)
  })
})
