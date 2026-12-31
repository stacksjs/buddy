import { normalizePreviewElement } from './browser-preview'
import { isPreviewBrowserKey } from './preview-browser-input'
import type { PreviewBrowserInput, PreviewBrowserNavigation, PreviewBrowserSize } from './preview-browser-input'
import type { PreviewBrowserProfileList } from './preview-browser-profiles'

export type HostPreviewStatus = 'live' | 'reconnecting'
type HostPreviewElement = { element: NonNullable<ReturnType<typeof normalizePreviewElement>>, image: Blob }
export type SendPreviewInput = (input: PreviewBrowserInput, signal: AbortSignal) => Promise<HostPreviewElement | undefined>

class HostPreviewRequestError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

const hostPreviewPath = (thread: number) => `/s/${thread}/preview-browser`

function hostPreviewBox(canvas: HTMLCanvasElement) {
  const box = canvas.getBoundingClientRect()
  const scale = Math.min(box.width / canvas.width, box.height / canvas.height)
  if (!Number.isFinite(scale) || scale <= 0) return
  const width = canvas.width * scale
  const height = canvas.height * scale
  return { left: box.left + (box.width - width) / 2, top: box.top + (box.height - height) / 2, width, height }
}

export function hostPreviewElementStyle(canvas: HTMLCanvasElement, area: HTMLElement): string | undefined {
  const box = hostPreviewBox(canvas)
  if (!box) return
  const parent = area.getBoundingClientRect()
  return `left:${box.left - parent.left}px;top:${box.top - parent.top}px;width:${box.width}px;height:${box.height}px`
}

export function hostPreviewPoint(canvas: HTMLCanvasElement, clientX: number, clientY: number): { x: number, y: number, frame: PreviewBrowserSize } | undefined {
  const box = hostPreviewBox(canvas)
  if (!box) return
  const x = (clientX - box.left) / box.width
  const y = (clientY - box.top) / box.height
  if (x >= 0 && x < 1 && y >= 0 && y < 1) return { x, y, frame: { width: canvas.width, height: canvas.height } }
}

export function hostPreviewKeyInput(event: KeyboardEvent): PreviewBrowserInput | undefined {
  if (event.isComposing || event.altKey) return
  if ([...event.key].length === 1 && !event.ctrlKey && !event.metaKey) return { type: 'text', text: event.key }
  const keyName = event.key.length === 1 ? event.key.toLowerCase() : event.key
  const key = [event.ctrlKey && 'Control', event.metaKey && 'Meta', event.shiftKey && 'Shift', keyName].filter(Boolean).join('+')
  if (isPreviewBrowserKey(key)) return { type: 'key', key }
}

/** The browser profiles a host preview can open in, or null when the host has no preview browser. */
export async function hostPreviewProfiles(thread: number, signal: AbortSignal): Promise<PreviewBrowserProfileList | null> {
  try {
    const response = await fetch(hostPreviewPath(thread), { cache: 'no-store', signal })
    const answer = response.ok ? await response.json() : null
    return answer?.status === 'ready' && Array.isArray(answer.browserProfiles?.profiles) ? answer.browserProfiles : null
  }
  catch { return null }
}

async function requireResponse(response: Response, fallback: string): Promise<Response> {
  if (response.ok) return response
  const message = await response.json().then(body => body?.error, () => null)
  throw new HostPreviewRequestError(response.status, typeof message === 'string' ? message : fallback)
}

export async function followHostPreview(
  canvas: HTMLCanvasElement,
  thread: number,
  url: string,
  signal: AbortSignal,
  onStatus: (status: HostPreviewStatus) => void,
  onInput?: (send: SendPreviewInput) => void,
  viewport?: PreviewBrowserSize,
  onNavigation?: (navigation: PreviewBrowserNavigation) => void,
  browserProfile?: string,
): Promise<void> {
  signal.throwIfAborted()
  const context = canvas.getContext('2d')
  if (!context) throw new Error('The preview surface is unavailable.')
  context.clearRect(0, 0, canvas.width, canvas.height)
  const base = hostPreviewPath(thread)
  const shutdown = new AbortController()
  const stopSignal = AbortSignal.any([signal, shutdown.signal])
  const stop = () => shutdown.abort()
  let endpoint: string | undefined
  let closeRequest: Promise<unknown> | undefined
  const release = () => {
    if (!endpoint) return
    closeRequest ??= fetch(endpoint, { method: 'DELETE', keepalive: true, signal: AbortSignal.timeout(5000) }).catch(() => {})
  }
  canvas.ownerDocument.defaultView?.addEventListener('pagehide', stop, { once: true })
  stopSignal.addEventListener('abort', release, { once: true })
  let errors = 0
  let receivedFrame = false
  try {
    // A late creation receipt identifies the session to close if the pane
    // was dismissed while the host was launching the browser.
    const response = await requireResponse(await fetch(base, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url, viewport, browserProfile }), signal: AbortSignal.timeout(50_000),
    }), 'Could not create a host preview.')
    const receipt: unknown = await response.json()
    const id = receipt && typeof receipt === 'object' && 'id' in receipt ? receipt.id : null
    if (typeof id !== 'string' || !/^[a-f\d-]{36}$/u.test(id)) throw new Error('The host returned an invalid preview session.')
    endpoint = base + '/' + id
    if (!stopSignal.aborted && onInput) {
      const target = endpoint
      let queued = 0
      let chain = Promise.resolve()
      onInput((input, controlSignal) => {
        const requestSignal = AbortSignal.any([stopSignal, controlSignal])
        if (requestSignal.aborted) return Promise.reject(requestSignal.reason)
        if (queued >= 8) return Promise.reject(new Error('The preview is still processing earlier input.'))
        queued++
        const send = chain.then(async () => {
          requestSignal.throwIfAborted()
          const response = await requireResponse(await fetch(target, {
            method: 'PATCH', headers: { 'content-type': 'application/json' },
            body: JSON.stringify(input), signal: AbortSignal.any([requestSignal, AbortSignal.timeout(9000)]),
          }), 'Could not send preview input.')
          if (input.type === 'element') {
            const bounds = response.headers.get('x-harness-preview-element')
            const element = bounds && normalizePreviewElement(JSON.parse(bounds))
            if (!element || response.headers.get('content-type') !== 'image/jpeg')
              throw new Error('Could not read the selected preview element.')
            return { element, image: await response.blob() }
          }
        }).finally(() => { queued-- })
        chain = send.then(() => {}, () => {})
        return send
      })
    }
    while (!stopSignal.aborted) {
      try {
        const response = await requireResponse(await fetch(endpoint, {
          cache: 'no-store', signal: AbortSignal.any([stopSignal, AbortSignal.timeout(10_000)]),
        }), 'Could not read a host preview frame.')
        const frame = await createImageBitmap(await response.blob())
        try {
          if (stopSignal.aborted) return
          if (canvas.width !== frame.width || canvas.height !== frame.height) {
            canvas.width = frame.width
            canvas.height = frame.height
          }
          context.drawImage(frame, 0, 0)
        }
        finally { frame.close() }
        const navigation = response.headers.get('x-harness-preview-navigation')
        if (navigation && onNavigation) onNavigation(JSON.parse(navigation))
        if (errors || !receivedFrame) {
          onStatus('live')
          receivedFrame = true
        }
        errors = 0
      }
      catch (error) {
        if (stopSignal.aborted) return
        if (error instanceof HostPreviewRequestError && error.status >= 400 && error.status < 500) {
          context.clearRect(0, 0, canvas.width, canvas.height)
          throw error
        }
        if (++errors >= 3) throw error
        if (errors === 1) onStatus('reconnecting')
      }
      await new Promise<void>(resolve => {
        const resume = () => {
          clearTimeout(timer)
          stopSignal.removeEventListener('abort', resume)
          resolve()
        }
        const timer = setTimeout(resume, errors ? errors * 500 : 200)
        stopSignal.addEventListener('abort', resume, { once: true })
        if (stopSignal.aborted) resume()
      })
    }
  }
  finally {
    canvas.ownerDocument.defaultView?.removeEventListener('pagehide', stop)
    stopSignal.removeEventListener('abort', release)
    release()
    await closeRequest
  }
}
