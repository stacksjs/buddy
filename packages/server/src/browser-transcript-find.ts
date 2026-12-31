interface Match {
  message: HTMLElement
  range: Range
}

const MESSAGE_BODY = '[data-user-prompt], [data-response], [data-steering-text]'
const NON_MESSAGE_TEXT = 'button, summary, [hidden], [aria-hidden="true"], .sr-only, [data-terminal-wrap]'

function transcriptMessages(transcript: HTMLElement): HTMLElement[] {
  const hidden = transcript.dataset.toolVisibility === 'zen' ? 'full' : 'answer'
  return [...transcript.querySelectorAll<HTMLElement>(MESSAGE_BODY)].filter(message => message.dataset.responseVariant !== hidden)
}

function collectMatches(bodies: Iterable<HTMLElement>, pattern: RegExp): Match[] {
  const matches: Match[] = []
  for (const message of bodies) {
    const document = message.ownerDocument
    const nodes: Array<{ node: Text, offset: number }> = []
    const walker = document.createTreeWalker(message, NodeFilter.SHOW_TEXT)
    let text = ''
    for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
      if (!node.length || node.parentElement?.closest(NON_MESSAGE_TEXT)) continue
      nodes.push({ node, offset: text.length })
      text += node.data
    }

    let nodeIndex = 0
    function position(offset: number): [Text, number] {
      while (nodes[nodeIndex + 1] && offset >= nodes[nodeIndex + 1]!.offset)
        nodeIndex++
      const part = nodes[nodeIndex]!
      return [part.node, offset - part.offset]
    }

    for (const match of text.matchAll(pattern)) {
      const range = document.createRange()
      range.setStart(...position(match.index))
      range.setEnd(...position(match.index + match[0].length))
      matches.push({ message, range })
    }
  }
  return matches
}

type PublishMatches = (index: number, count: number) => void

export function createTranscriptFinder(transcript: HTMLElement, publish: PublishMatches) {
  return createFinder(transcript, () => transcriptMessages(transcript), 'harness-find', publish)
}

/** Searches one terminal's screen and scrollback, starting from the newest line. */
export function createTerminalFinder(viewport: HTMLElement, publish: PublishMatches) {
  const screen = () => viewport.querySelectorAll<HTMLElement>('[data-terminal-screen]')
  return createFinder(viewport, screen, 'harness-terminal-find', publish, true)
}

function createFinder(transcript: HTMLElement, bodies: () => Iterable<HTMLElement>, highlight: string, publish: PublishMatches, newestFirst = false) {
  const highlights = typeof Highlight === 'undefined' ? undefined : CSS.highlights
  const marked = highlights ? new Highlight() : undefined
  const current = highlights ? new Highlight() : undefined
  if (current) current.priority = 2
  if (marked) marked.priority = 1

  let pattern: RegExp | undefined
  let matches: Match[] = []
  let index = -1
  let active: Match | undefined
  let refreshTimer: ReturnType<typeof setTimeout> | undefined

  function paint(scroll: boolean): void {
    active?.message.removeAttribute('data-find-current')
    active = matches[index]
    current?.clear()
    if (active) {
      if (current) current.add(active.range)
      else active.message.setAttribute('data-find-current', '')
      if (scroll) {
        const target = active.range.getBoundingClientRect()
        const viewport = transcript.getBoundingClientRect()
        const clearance = Number.parseFloat(getComputedStyle(transcript).paddingBlockStart) || 0
        if (target.top < viewport.top + clearance || target.bottom > viewport.bottom)
          transcript.scrollTop += target.top - viewport.top - viewport.height / 2
        const anchor = active.range.startContainer.parentElement
        const horizontal = anchor?.closest<HTMLElement>('pre, .transcript-table-scroll')
        if (horizontal) {
          const bounds = horizontal.getBoundingClientRect()
          if (target.left < bounds.left || target.right > bounds.right)
            horizontal.scrollLeft += target.left - bounds.left - bounds.width / 2
        }
      }
    }

    publish(index, matches.length)
  }

  function refresh(reset: boolean): void {
    matches = pattern ? collectMatches(bodies(), pattern) : []
    const first = newestFirst ? matches.length - 1 : 0
    index = matches.length ? Math.max(0, Math.min(reset || index < 0 ? first : index, matches.length - 1)) : -1
    marked?.clear()
    for (const match of matches) marked?.add(match.range)
    paint(reset)
  }

  const observer = new MutationObserver(() => {
    if (!pattern || refreshTimer !== undefined) return
    // Output replaces the whole screen, and its highlights, on every frame.
    // Searching again before the browser paints keeps them from flickering.
    if (newestFirst) {
      refresh(false)
      return
    }
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined
      refresh(false)
    }, 120)
  })
  observer.observe(transcript, { childList: true, characterData: true, subtree: true, attributeFilter: ['data-tool-visibility'] })

  return {
    search(query: string) {
      clearTimeout(refreshTimer)
      refreshTimer = undefined
      const text = query.trim()
      pattern = text ? new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu') : undefined
      if (marked && current) {
        highlights?.set(highlight + '-result', marked)
        highlights?.set(highlight + '-current', current)
      }
      refresh(true)
    },
    step(direction: number) {
      if (active && !transcript.contains(active.range.startContainer)) refresh(false)
      if (!matches.length) return
      index = (index + direction + matches.length) % matches.length
      paint(true)
    },
    close() {
      observer.disconnect()
      clearTimeout(refreshTimer)
      active?.message.removeAttribute('data-find-current')
      if (highlights?.get(highlight + '-result') === marked) highlights?.delete(highlight + '-result')
      if (highlights?.get(highlight + '-current') === current) highlights?.delete(highlight + '-current')
      matches = []
      active = undefined
    },
  }
}
