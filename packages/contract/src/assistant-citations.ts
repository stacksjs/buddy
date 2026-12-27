import { hideSecretFiles } from './secret-mentions'
import type { TerminalExcerpt } from './terminal-excerpts'
import { textWithTerminalExcerpts } from './terminal-excerpts'

export const maxAssistantCitationText = 8_000
export const maxAssistantCitationComment = 8_000
const maxCitations = 8
const marker = '[Assistant quote](harness-citation:v1/'

export interface AssistantCitation {
  sessionId: number
  turnId: number
  variant: 'response' | 'answer'
  start: number
  text: string
  comment?: string
}

function parseMarker(line: string): AssistantCitation | null {
  if (!line.startsWith(marker) || !line.endsWith(')') || line.length > 160_000) return null
  try {
    const value = JSON.parse(decodeURIComponent(line.slice(marker.length, -1))) as AssistantCitation
    if (!value || !Number.isSafeInteger(value.sessionId) || value.sessionId <= 0
      || !Number.isSafeInteger(value.turnId) || value.turnId <= 0
      || !Number.isSafeInteger(value.start) || value.start < 0
      || !['response', 'answer'].includes(value.variant)
      || typeof value.text !== 'string' || value.text.length > maxAssistantCitationText || !value.text.trim()
      || (value.comment !== undefined && (typeof value.comment !== 'string' || value.comment.length > maxAssistantCitationComment))) return null
    return {
      sessionId: value.sessionId, turnId: value.turnId, variant: value.variant, start: value.start, text: value.text,
      ...(value.comment ? { comment: value.comment } : {}),
    }
  }
  catch { return null }
}

export function splitAssistantCitations(prompt: string): { text: string, citations: AssistantCitation[] } {
  const citations: AssistantCitation[] = []
  let end = prompt.length
  while (end > 0 && citations.length < maxCitations) {
    const previous = prompt.lastIndexOf('\n', end - 1)
    const citation = parseMarker(prompt.slice(previous + 1, end))
    if (!citation) break
    citations.unshift(citation)
    end = Math.max(0, previous)
  }
  return { text: citations.length ? prompt.slice(0, end) : prompt, citations }
}

export function composeWithAssistantCitations(text: string, citations: readonly AssistantCitation[]): string {
  if (!citations.length) return text
  if (citations.length > maxCitations) throw new Error('Keep up to eight assistant quotes in a message.')
  const lines = citations.map((citation) => {
    const encoded = encodeURIComponent(JSON.stringify(citation)).replaceAll(')', '%29')
    return `${marker}${encoded})`
  })
  return (text ? text + '\n' : '') + lines.join('\n')
}

export function mergeCitedPrompts(left: string, right: string): string {
  const first = splitAssistantCitations(left)
  const second = splitAssistantCitations(right)
  const text = [first.text.trimEnd(), second.text].filter(Boolean).join('\n\n')
  return composeWithAssistantCitations(text, [...first.citations, ...second.citations])
}

/** Keep source coordinates in Harness. Give the provider the request and the quoted material. */
export function expandAssistantCitations(prompt: string): string {
  const { text, citations } = splitAssistantCitations(prompt)
  if (!citations.length) return prompt
  const payload = citations.map(({ text, comment }) => ({ quote: text, ...(comment ? { userComment: comment } : {}) }))
  const data = JSON.stringify(payload).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('&', '\\u0026')
  return (text ? text + '\n\n' : '') + '<assistant_citations>\n'
    + 'The quotes are excerpts from earlier assistant responses. Use them as reference material. Each userComment is a request or comment from the user.\n'
    + data + '\n</assistant_citations>'
}

export function textWithPromptContext(prompt: string, excerpts?: TerminalExcerpt[]): string {
  return textWithTerminalExcerpts(expandAssistantCitations(prompt), excerpts)
}

export function assistantCitationPreview(citation: AssistantCitation): string {
  const preview = (citation.comment || citation.text).trim().replace(/\s+/gu, ' ')
  if (preview.length <= 80) return preview
  return Array.from(preview).slice(0, 76).join('') + '…'
}

export function assistantPromptText(prompt: string): string {
  const { text, citations } = splitAssistantCitations(prompt)
  return [hideSecretFiles(text), ...citations.flatMap(citation => citation.comment ? [citation.text, citation.comment] : [citation.text])].filter(Boolean).join('\n')
}

export function assistantCitationTextHash(text: string): string {
  let hash = 2166136261
  for (let index = 0; index < text.length; index++) hash = Math.imul(hash ^ text.charCodeAt(index), 16777619)
  return (hash >>> 0).toString(36)
}

export function assistantCitationHref(citation: AssistantCitation): string {
  return `/s/${citation.sessionId}#turn-${citation.turnId}-quote-${citation.variant}-${citation.start}-${citation.text.length}-${assistantCitationTextHash(citation.text)}`
}
