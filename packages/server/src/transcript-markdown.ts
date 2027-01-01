import MarkdownIt from 'markdown-it'

const markdown = new MarkdownIt({ html: false, breaks: true, linkify: true })
const responsesWithWrapOverrides = new WeakSet<Element>()

/** An address has a scheme, two slashes, or a dot inside it. Looking for that first spares most text the search for links, the slowest step of a response. */
const mayHoldLink = /[.:][^\s]|\/\//u
const findLinks = markdown.linkify.test.bind(markdown.linkify)
markdown.linkify.test = text => mayHoldLink.test(text) && findLinks(text)

export function escapeTranscriptText(value: string): string {
  // The stx hydration fallback scans individual text nodes for template
  // expressions. Split adjacent opening braces without changing copied text.
  return markdown.utils.escapeHtml(value).replace(/\{{2,}/gu, run => [...run].join('<!---->'))
}

markdown.renderer.rules.text = (tokens, index) => escapeTranscriptText(tokens[index]!.content)
markdown.renderer.rules.code_inline = (tokens, index) => `<code>${escapeTranscriptText(tokens[index]!.content)}</code>`

function externalLink(href: string): boolean {
  if (!/^https?:\/\//iu.test(href)) return false
  try {
    const url = new URL(href)
    return !url.username && !url.password
  }
  catch {
    return false
  }
}

markdown.validateLink = href => externalLink(href)
  || /^\/s\/[1-9]\d*(?:#turn-[1-9]\d*)?$/u.test(href)
  || /^#turn-[1-9]\d*$/u.test(href)

markdown.renderer.rules.link_open = (tokens, index, options, _env, renderer) => {
  const link = tokens[index]!
  const href = link.attrGet('href')
  if (typeof href === 'string' && externalLink(href)) {
    link.attrSet('target', '_blank')
    link.attrSet('rel', 'noopener noreferrer')
  }
  return renderer.renderToken(tokens, index, options)
}

// Agent text alone cannot load a remote resource. Media delivered by the
// workspace can use its own scoped attachment renderer.
markdown.renderer.rules.image = (tokens, index) => escapeTranscriptText(tokens[index]!.content)

function codeBlock(code: string, language = ''): string {
  const label = language ? escapeTranscriptText(language) : 'Code'
  const languageValue = /^[\w#+.-]+$/u.test(language) ? ` data-code-language="${language.toLowerCase()}"` : ''
  return `<div class="transcript-code" data-wrap="true"><div class="transcript-code-bar"><span>${label}</span><div class="transcript-code-actions"><button type="button" data-wrap-code aria-pressed="true">Wrap lines</button><button type="button" data-copy-code>Copy code</button></div></div><pre tabindex="0"><code${languageValue}>${escapeTranscriptText(code)}</code></pre></div>\n`
}

markdown.renderer.rules.fence = (tokens, index) => {
  const { content, info } = tokens[index]!
  return codeBlock(content, info.trim().split(/\s+/u, 1)[0]?.slice(0, 40))
}
markdown.renderer.rules.code_block = (tokens, index) => codeBlock(tokens[index]!.content)

markdown.renderer.rules.table_open = () => '<div class="transcript-table"><div class="transcript-table-scroll" tabindex="0" role="region" aria-label="Table"><table>\n'
markdown.renderer.rules.table_close = () => `</table></div><details class="transcript-table-actions">
  <summary>Copy table</summary><div class="transcript-table-menu">
  <button type="button" data-copy-table="markdown">Copy as Markdown</button>
  <button type="button" data-copy-table="csv">Copy as CSV</button>
  <button type="button" data-copy-table="html">Copy as HTML</button>
  <button type="button" data-copy-table="chat">Copy for chat apps</button>
  <button type="button" data-copy-table="image">Copy as image</button>
  </div></details></div>\n`

export function renderTranscriptMarkdown(source: string): string {
  return markdown.render(source)
}

export function referencedThreadIds(source: string): number[] {
  if (!source.includes('](/s/') && !source.includes('](</s/')) return []
  const ids = new Set<number>()
  for (const token of markdown.parse(source, {})) {
    for (const child of token.children ?? []) {
      if (child.type !== 'link_open') continue
      const match = /^\/s\/([1-9]\d*)(?:#turn-[1-9]\d*)?$/u.exec(String(child.attrGet('href') ?? ''))
      const id = Number(match?.[1])
      if (Number.isSafeInteger(id)) ids.add(id)
    }
  }
  return [...ids]
}

/** Render linked prompts with the same safe Markdown rules as the transcript. */
export function renderLinkedUserPrompt(source: string): string {
  return referencedThreadIds(source).length ? renderTranscriptMarkdown(source) : ''
}

let pullRequestMarkdown: typeof markdown | undefined

export function renderPullRequestCommentMarkdown(source: string): string {
  if (!pullRequestMarkdown) {
    // Recognize forge markup and hidden comments while leaving code fences literal.
    pullRequestMarkdown = new MarkdownIt({ ...markdown.options, html: true })
    pullRequestMarkdown.validateLink = markdown.validateLink
    Object.assign(pullRequestMarkdown.renderer.rules, markdown.renderer.rules, {
      html_block: () => '',
      html_inline: () => '',
    })
  }
  return pullRequestMarkdown.render(source)
}

export function setTranscriptCodeWrap(button: Element, wrapped: boolean): void {
  const response = button.closest('[data-response], [data-subagent-answer]')
  if (response && !wrapped) responsesWithWrapOverrides.add(response)
  button.setAttribute('aria-pressed', String(wrapped))
  button.closest('.transcript-code')?.setAttribute('data-wrap', String(wrapped))
}

function retainCodeWrapOverrides(response: Element, nextContent: DocumentFragment): void {
  const oldCode = response.querySelectorAll('.transcript-code')
  const newCode = nextContent.querySelectorAll('.transcript-code')
  oldCode.forEach((block, index) => {
    const next = newCode[index]
    const button = next?.querySelector('[data-wrap-code]')
    const previousText = block.querySelector('code')?.textContent ?? ''
    if (button && block.getAttribute('data-wrap') === 'false'
      && next?.querySelector('code')?.textContent?.startsWith(previousText)) {
      setTranscriptCodeWrap(button, false)
    }
  })
}

// Leave existing code text nodes connected as the same fence grows. Replacing
// those nodes would collapse an in-progress selection and clear CSS highlights.
function appendCodeGrowth(previous: ChildNode, next: ChildNode): boolean {
  if (!(previous instanceof Element) || !(next instanceof Element)
    || !previous.matches('.transcript-code') || !next.matches('.transcript-code')
    || previous.getAttribute('data-wrap') !== next.getAttribute('data-wrap')
    || !previous.firstChild?.isEqualNode(next.firstChild)) return false
  const oldCode = previous.querySelector('pre > code')
  const newCode = next.querySelector('pre > code')
  const oldText = oldCode?.textContent ?? ''
  if (!oldCode || !newCode?.textContent?.startsWith(oldText)) return false
  if (oldText.length === newCode.textContent.length) return true

  let consumed = oldText.length
  for (const child of newCode.childNodes) {
    if (child instanceof Text && consumed) {
      if (child.length > consumed) oldCode.append(child.data.slice(consumed))
      consumed = Math.max(0, consumed - child.length)
    }
    else if (!consumed) {
      oldCode.append(child.cloneNode(true))
    }
  }
  return true
}

/** Add the final answer beside the full reply so switching modes preserves the full DOM. */
export function addTranscriptFinalResponse(fullResponse: Element, source: string): Element {
  const sibling = fullResponse.nextElementSibling
  if (sibling?.matches('[data-response-variant="answer"]')) {
    updateTranscriptMarkdown(sibling, source)
    return sibling
  }
  const answer = fullResponse.ownerDocument.createElement('div')
  answer.className = 'transcript-markdown'
  answer.setAttribute('data-response', '')
  answer.setAttribute('data-response-variant', 'answer')
  updateTranscriptMarkdown(answer, source)
  fullResponse.setAttribute('data-response-variant', 'full')
  fullResponse.after(answer)
  return answer
}

/** Keep the unchanged leading blocks and replace only the changed tail. */
export function updateTranscriptMarkdown(response: Element, source: string): void {
  updateTranscriptMarkup(response, renderTranscriptMarkdown(source))
}

export function updateTranscriptMarkup(response: Element, html: string): void {
  const template = response.ownerDocument.createElement('template')
  template.innerHTML = html
  if (responsesWithWrapOverrides.has(response)) retainCodeWrapOverrides(response, template.content)
  let previous = response.firstChild
  let next = template.content.firstChild
  while (previous && next && (next.isEqualNode(previous) || appendCodeGrowth(previous, next))) {
    next.remove()
    previous = previous.nextSibling
    next = template.content.firstChild
  }
  while (previous) {
    const next = previous.nextSibling
    previous.remove()
    previous = next
  }
  response.append(template.content)
}
