import type { HarnessEvent } from '@harness/contract'
import { createSessionSocket } from './browser-session-socket'
import { updateTranscriptMarkup } from './transcript-markdown'

interface LiveSubagentTranscript {
  socketUrl: string
  sessionId: number
  originTurnId: number
  taskId: string
  sinceSeq: number
  address: string
}

const relevantEvents = new Set<HarnessEvent['payload']['type']>([
  'subagent.delta', 'tool.call.began', 'tool.call.ended', 'turn.started',
  'turn.completed', 'turn.interrupted', 'session.stopped', 'session.failed',
  'session.provider-switched', 'workspace.trust-changed', 'profile.deleted',
])

function reconcileRows(current: Element, next: Element, key: string, update: (old: Element, incoming: Element) => void): void {
  const wanted = new Set(Array.from(next.children, node => node.getAttribute(key)))
  for (const old of Array.from(current.children)) {
    if (!wanted.has(old.getAttribute(key))) old.remove()
  }
  const existing = new Map(Array.from(current.children, node => [node.getAttribute(key), node]))
  let cursor = current.firstElementChild
  for (const incoming of Array.from(next.children)) {
    const old = existing.get(incoming.getAttribute(key))
    if (!old) {
      current.insertBefore(incoming, cursor)
      continue
    }
    if (old !== cursor) current.insertBefore(old, cursor)
    cursor = old.nextElementSibling
    if (!old.isEqualNode(incoming)) update(old, incoming)
  }
}

function applySnapshot(root: HTMLElement, html: string): string | undefined {
  const template = root.ownerDocument.createElement('template')
  template.innerHTML = html
  const heading = root.querySelector('[data-subagent-heading]')
  const activity = root.querySelector('[data-subagent-activity]')
  const nextHeading = template.content.querySelector('[data-subagent-heading]')
  const nextActivity = template.content.querySelector('[data-subagent-activity]')
  if (!heading || !activity || !nextHeading || !nextActivity) throw new Error('Missing subagent activity.')
  const previousStatus = heading.querySelector('[data-subagent-status]')?.textContent
  reconcileRows(heading, nextHeading, 'data-subagent-part', (old, incoming) => old.replaceWith(incoming))
  reconcileRows(activity, nextActivity, 'data-subagent-entry', (old, incoming) => {
    reconcileRows(old, incoming, 'data-subagent-item', (before, after) => {
      if (before.hasAttribute('data-subagent-answer')) updateTranscriptMarkup(before, after.innerHTML)
      else before.replaceWith(after)
    })
  })
  const status = heading.querySelector('[data-subagent-status]')?.textContent ?? undefined
  return status === previousStatus ? undefined : status
}

/** Subscribe from the SSR cursor and let the host scope the transcript projection. */
export function watchSubagentTranscript(root: HTMLElement, options: LiveSubagentTranscript, feedback: {
  announce: (message: string) => void
  connection: (message: string) => void
}) {
  let cursor = options.sinceSeq
  let timer: ReturnType<typeof setTimeout> | undefined
  let loading = false
  let pending = false
  let online = false
  const lifetime = new AbortController()

  function schedule(delay = 80): void {
    if (lifetime.signal.aborted) return
    pending = true
    if (loading || timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      void read()
    }, delay)
  }

  async function read(): Promise<void> {
    if (lifetime.signal.aborted || loading) return
    pending = false
    loading = true
    let retry = false
    try {
      const response = await fetch(options.address, {
        mode: 'same-origin', cache: 'no-store',
        signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(15_000)]),
      })
      if ([401, 403, 404].includes(response.status)) {
        feedback.connection('Live transcript unavailable. Refresh to reopen it.')
        dispose()
        return
      }
      if (!response.ok) throw new Error('Could not load subagent activity.')
      const html = await response.text()
      if (lifetime.signal.aborted) return
      const status = applySnapshot(root, html)
      if (status) feedback.announce(status)
      feedback.connection(online ? '' : 'Live updates disconnected. Reconnecting…')
    }
    catch {
      if (lifetime.signal.aborted) return
      retry = true
      feedback.connection('Could not refresh subagent activity. Retrying…')
    }
    finally {
      loading = false
      if (pending || retry) schedule(retry ? 2000 : 80)
    }
  }

  const socket = createSessionSocket({
    url: options.socketUrl, sessionId: options.sessionId, cursor: () => cursor,
    onSocket: () => {},
    onOnline(connected) {
      online = connected
      root.setAttribute('data-subagent-online', String(connected))
      if (connected) schedule()
      else feedback.connection('Live updates disconnected. Reconnecting…')
    },
    onFrame(value) {
      const frame = value as { t?: string, event?: HarnessEvent } | null
      if (frame?.t !== 'event' || !frame.event) return
      const { sessionId, seq, payload } = frame.event
      if (sessionId === options.sessionId) {
        if (seq <= cursor) return
        cursor = seq
      }
      else if (sessionId !== 0) return
      if (payload.type === 'subagent.updated') {
        if (payload.turnId === options.originTurnId && payload.subagent.taskId === options.taskId) schedule()
      }
      else if (relevantEvents.has(payload.type)) schedule()
    },
  })
  socket.open()

  function dispose(): void {
    lifetime.abort()
    clearTimeout(timer)
    socket.dispose()
    root.removeAttribute('data-subagent-online')
  }

  return {
    refresh() {
      if (lifetime.signal.aborted) return false
      clearTimeout(timer)
      timer = undefined
      schedule(0)
      return true
    },
    dispose,
  }
}
