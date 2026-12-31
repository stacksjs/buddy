import type { AssistantCitation } from '@harness/contract'
import { assistantCitationTextHash, maxAssistantCitationText } from '@harness/contract'

const responseSelector = '[data-response]'
const nonQuote = '.transcript-code-bar, button, [aria-hidden="true"]'
const block = 'blockquote, div, h1, h2, h3, h4, h5, h6, li, p, pre, tr'

function readResponse(source: Element) {
  const chunks: Array<{ node: Text, start: number, end: number }> = []
  let text = ''
  let separator = false
  function visit(node: Node): void {
    if (node.nodeType === 3) {
      const part = node as Text
      if (!part.length || (separator && !part.data.trim())) return
      if (separator && text && !text.endsWith('\n')) text += '\n'
      separator = false
      const start = text.length
      text += part.data
      chunks.push({ node: part, start, end: text.length })
      return
    }
    if (node.nodeType !== 1) return
    const element = node as Element
    if (element.matches(nonQuote)) return
    const grouped = element.matches(block)
    if (grouped || element.tagName === 'BR') separator = true
    for (const child of element.childNodes) visit(child)
    if (grouped) separator = true
  }
  visit(source)
  return { text, chunks }
}

function elementFor(node: Node): Element | null {
  return node.nodeType === 1 ? node as Element : node.parentElement
}

function selectedCitation(transcript: HTMLElement, sessionId: number, selection: Selection | null) {
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null
  const range = selection.getRangeAt(0)
  const startElement = elementFor(range.startContainer)
  const endElement = elementFor(range.endContainer)
  const source = startElement?.closest(responseSelector)
  if (!source || !transcript.contains(source) || endElement?.closest(responseSelector) !== source
    || startElement?.closest(nonQuote) || endElement?.closest(nonQuote)) return null
  const turnId = Number(source.closest('[data-turn]')?.getAttribute('data-turn'))
  if (!Number.isSafeInteger(turnId) || turnId <= 0) return null

  const { text, chunks } = readResponse(source)
  let start: number | undefined
  let end: number | undefined
  for (const chunk of chunks) {
    if (!range.intersectsNode(chunk.node)) continue
    const from = range.startContainer === chunk.node ? range.startOffset : 0
    const to = range.endContainer === chunk.node ? range.endOffset : chunk.node.length
    if (to <= from) continue
    start ??= chunk.start + from
    end = chunk.start + to
  }
  if (start === undefined || end === undefined) return null
  const selected = text.slice(start, end)
  if (!selected.trim()) return null
  const citation: AssistantCitation = {
    sessionId, turnId, variant: source.getAttribute('data-response-variant') === 'answer' ? 'answer' : 'response',
    start: start + selected.length - selected.trimStart().length,
    text: selected.trim(),
  }
  const bounds = transcript.getBoundingClientRect()
  const rects = Array.from(range.getClientRects()).filter(rect => rect.width > 0 && rect.height > 0
    && rect.bottom > bounds.top && rect.top < bounds.bottom && rect.right > bounds.left && rect.left < bounds.right)
  const rect = rects.at(-1)
  return rect ? { citation, rect } : null
}

function positionAction(button: HTMLButtonElement, rect: DOMRect, view: Window): void {
  const viewport = view.visualViewport
  const left = viewport ? viewport.offsetLeft : 0
  const top = viewport ? viewport.offsetTop : 0
  const width = viewport?.width ?? view.innerWidth
  const height = viewport?.height ?? view.innerHeight
  const bounds = button.getBoundingClientRect()
  // The first selection arrives before STX makes the button visible.
  const buttonWidth = bounds.width || 134
  const buttonHeight = bounds.height || 44
  const above = rect.top - buttonHeight - 8
  const nextTop = above >= top + 8 ? above : rect.bottom + 8
  button.style.left = `${Math.max(left + 8, Math.min(rect.left, left + width - buttonWidth - 8))}px`
  button.style.top = `${Math.max(top + 8, Math.min(nextTop, top + height - buttonHeight - 8))}px`
}

export function watchAssistantSelection(
  transcript: HTMLElement,
  button: HTMLButtonElement,
  sessionId: number,
  available: () => boolean,
  update: (citation: AssistantCitation | null) => void,
) {
  const document = transcript.ownerDocument
  const view = document.defaultView
  if (!view) return () => {}
  const controller = new AbortController()
  const { signal } = controller
  let citation: AssistantCitation | null = null
  let dragging = false
  let frame = 0
  function refresh(): void {
    frame = 0
    const selected = !dragging && available() ? selectedCitation(transcript, sessionId, document.getSelection()) : null
    citation = selected?.citation ?? null
    if (selected) positionAction(button, selected.rect, view!)
    update(citation)
  }
  function schedule(): void {
    if (!frame) frame = view!.requestAnimationFrame(refresh)
  }
  function endDrag(): void {
    dragging = false
    schedule()
  }
  transcript.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'mouse' && event.button === 0) {
      dragging = true
      citation = null
      update(null)
    }
  }, { signal })
  document.addEventListener('pointerup', endDrag, { signal })
  document.addEventListener('pointercancel', endDrag, { signal })
  document.addEventListener('selectionchange', schedule, { signal })
  // Mouse activation keeps the native range intact. A touch can change the
  // selection before click, so preserve the selected snapshot until refresh.
  button.addEventListener('pointerdown', event => event.preventDefault(), { signal })
  transcript.addEventListener('scroll', schedule, { passive: true, signal })
  view.addEventListener('resize', schedule, { signal })
  view.visualViewport?.addEventListener('resize', schedule, { signal })
  document.addEventListener('keydown', (event) => {
    if (!citation || !available() || event.isComposing || event.defaultPrevented) return
    if (event.key === 'Escape') {
      document.getSelection()?.removeAllRanges()
      update(null)
      citation = null
      if (document.activeElement === button) transcript.focus({ preventScroll: true })
      return
    }
    const fromTranscript = transcript.contains(document.activeElement) || document.activeElement === document.body
    if (event.key !== 'Tab' || event.shiftKey || event.metaKey || event.altKey || event.ctrlKey || !fromTranscript
      || citation.text.length > maxAssistantCitationText) return
    event.preventDefault()
    button.focus({ preventScroll: true })
  }, { signal })
  return () => {
    controller.abort()
    view.cancelAnimationFrame(frame)
  }
}

export function clearAssistantSelection(element: Element): void {
  element.ownerDocument.getSelection()?.removeAllRanges()
}

export function revealAssistantCitation(transcript: HTMLElement): void {
  const view = transcript.ownerDocument.defaultView
  const highlights = view?.CSS?.highlights
  highlights?.delete('harness-assistant-quote')
  transcript.querySelector('[data-cited-response]')?.removeAttribute('data-cited-response')
  transcript.querySelector('[data-quote-source]')?.removeAttribute('data-quote-source')
  const link = /^#turn-([1-9]\d*)-quote-(answer|response)-(\d+)-([1-9]\d*)-([a-z\d]{1,7})$/u.exec(view?.location.hash ?? '')
  if (!link) return
  const [, turn, part, offset, size, fingerprint] = link
  const variant = part === 'answer' ? '[data-response-variant="answer"]' : ':not([data-response-variant="answer"])'
  const source = transcript.querySelector<HTMLElement>(`[data-turn="${turn}"] ${responseSelector}${variant}`)
  if (!source) return
  const { text, chunks } = readResponse(source)
  const start = Number(offset)
  const end = start + Number(size)
  if (!Number.isSafeInteger(end) || end > text.length || Number(size) > maxAssistantCitationText
    || assistantCitationTextHash(text.slice(start, end)) !== fingerprint) return
  const first = chunks.find(chunk => chunk.start <= start && start < chunk.end)
  const last = chunks.find(chunk => chunk.start < end && end <= chunk.end)
  if (!first || !last) return
  const range = transcript.ownerDocument.createRange()
  range.setStart(first.node, start - first.start)
  range.setEnd(last.node, end - last.start)
  source.dataset.quoteSource = ''
  const code = first.node.parentElement?.closest('pre')
  if (code && code.scrollWidth > code.clientWidth) {
    const firstLine = range.getClientRects()[0]
    const bounds = code.getBoundingClientRect()
    if (firstLine && (firstLine.left < bounds.left || firstLine.left > bounds.right - 16))
      code.scrollLeft += firstLine.left - bounds.left - 12
  }
  transcript.scrollTop += range.getBoundingClientRect().top - transcript.getBoundingClientRect().top - 24
  if (highlights && typeof Highlight === 'function') highlights.set('harness-assistant-quote', new Highlight(range))
  else source.dataset.citedResponse = ''
}
