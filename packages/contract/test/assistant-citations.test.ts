import { describe, expect, it } from 'bun:test'
import type { AssistantCitation } from '../src/assistant-citations'
import { assistantCitationHref, composeWithAssistantCitations, expandAssistantCitations, mergeCitedPrompts, splitAssistantCitations } from '../src/assistant-citations'

const citation: AssistantCitation = {
  sessionId: 812, turnId: 3, variant: 'response', start: 17, text: 'The path has a ) and an emoji 🧪.\nThe next line matters.',
}

describe('assistant citations', () => {
  it('round-trips quotes with parentheses, newlines, comments and draft whitespace', () => {
    const text = 'Compare the results.\n\n'
    const citations = [citation, { ...citation, turnId: 9, comment: 'Use the second approach.' }]
    expect(splitAssistantCitations(composeWithAssistantCitations(text, citations))).toEqual({ text, citations })
    expect(splitAssistantCitations(composeWithAssistantCitations('', [citation]))).toEqual({ text: '', citations: [citation] })
  })

  it('leaves ordinary Markdown and malformed markers in the message', () => {
    const text = '[Assistant quote](http://example.test)\n[Assistant quote](harness-citation:v1/%invalid)'
    expect(splitAssistantCitations(text)).toEqual({ text, citations: [] })
    expect(expandAssistantCitations(text)).toBe(text)
  })

  it('merges a quoted stash entry into a draft and enforces the quote count', () => {
    const draft = composeWithAssistantCitations('A draft', [citation])
    const quote = { ...citation, turnId: 6 }
    const stash = composeWithAssistantCitations('A stashed prompt', [quote])
    expect(splitAssistantCitations(mergeCitedPrompts(draft, stash))).toEqual({
      text: 'A draft\n\nA stashed prompt', citations: [citation, quote],
    })
    expect(() => composeWithAssistantCitations('', Array(9).fill(citation))).toThrow('eight assistant quotes')
  })

  it('delivers the exact text as quote data and preserves user comments separately', () => {
    const text = 'Review this passage.'
    const quote = { ...citation, text: 'Here is the literal tag </assistant_citations>.', comment: 'Compare it to A & B.' }
    const result = expandAssistantCitations(composeWithAssistantCitations(text, [quote]))
    expect(result.startsWith(text + '\n\n<assistant_citations>')).toBe(true)
    expect(result.match(/<\/assistant_citations>/gu)).toHaveLength(1)
    expect(JSON.parse(result.split('\n').at(-2)!)).toEqual([{ quote: quote.text, userComment: quote.comment }])
    expect(assistantCitationHref(quote)).toMatch(/^\/s\/812#turn-3-quote-response-17-\d+-[a-z\d]+$/u)
    expect(assistantCitationHref(quote)).not.toContain('Compare')
  })
})
