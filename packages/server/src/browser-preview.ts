export interface PreviewViewport {
  width: number
  height: number
  preset?: string
  aspectRatio?: number
}

// CSS viewport dimensions from the pinned T3 Code device catalog.
export const PREVIEW_DEVICE_PRESETS = [
  { id: 'iphone-se', name: 'iPhone SE', width: 375, height: 667 },
  { id: 'iphone-xr', name: 'iPhone XR', width: 414, height: 896 },
  { id: 'iphone-12-pro', name: 'iPhone 12 Pro', width: 390, height: 844 },
  { id: 'iphone-14-pro-max', name: 'iPhone 14 Pro Max', width: 430, height: 932 },
  { id: 'pixel-7', name: 'Pixel 7', width: 412, height: 915 },
  { id: 'samsung-galaxy-s8-plus', name: 'Samsung Galaxy S8+', width: 360, height: 740 },
  { id: 'samsung-galaxy-s20-ultra', name: 'Samsung Galaxy S20 Ultra', width: 412, height: 915 },
  { id: 'ipad-mini', name: 'iPad Mini', width: 768, height: 1024 },
  { id: 'ipad-air', name: 'iPad Air', width: 820, height: 1180 },
  { id: 'ipad-pro', name: 'iPad Pro', width: 1024, height: 1366 },
  { id: 'surface-pro-7', name: 'Surface Pro 7', width: 912, height: 1368 },
  { id: 'surface-duo', name: 'Surface Duo', width: 540, height: 720 },
  { id: 'galaxy-z-fold-5', name: 'Galaxy Z Fold 5', width: 344, height: 882 },
  { id: 'asus-zenbook-fold', name: 'Asus Zenbook Fold', width: 853, height: 1280 },
  { id: 'samsung-galaxy-a51-71', name: 'Samsung Galaxy A51/71', width: 412, height: 914 },
  { id: 'nest-hub', name: 'Nest Hub', width: 1024, height: 600 },
  { id: 'nest-hub-max', name: 'Nest Hub Max', width: 1280, height: 800 },
]

const MIN_VIEWPORT_DIMENSION = 240
const MAX_VIEWPORT_DIMENSION = 3840
const MAX_VIEWPORT_AREA = 3840 * 2160

export function normalizePreviewViewport(value: unknown): PreviewViewport | undefined {
  if (!value || typeof value !== 'object') return
  const { width, height, preset, aspectRatio } = value as Partial<PreviewViewport>
  if (typeof width !== 'number' || typeof height !== 'number' || !Number.isInteger(width) || !Number.isInteger(height)
    || Math.min(width, height) < MIN_VIEWPORT_DIMENSION || Math.max(width, height) > MAX_VIEWPORT_DIMENSION
    || width * height > MAX_VIEWPORT_AREA) return

  const device = PREVIEW_DEVICE_PRESETS.find(device => device.id === preset)
  const matchesDevice = device && ((device.width === width && device.height === height)
    || (device.height === width && device.width === height))
  const validAspectRatio = typeof aspectRatio === 'number' && aspectRatio >= 1 / 16 && aspectRatio <= 16
  return { width, height, ...(matchesDevice && { preset }), ...(validAspectRatio && { aspectRatio }) }
}

export function resizePreviewViewport(viewport: PreviewViewport, axis: 'width' | 'height', value: number): PreviewViewport | undefined {
  const ratio = viewport.aspectRatio
  const width = axis === 'width' ? value : ratio ? Math.round(value * ratio) : viewport.width
  const height = axis === 'height' ? value : ratio ? Math.round(value / ratio) : viewport.height
  return normalizePreviewViewport({ width, height, aspectRatio: ratio })
}

// Keep a 24 px hit area outside the rendered page on each resize edge.
const PREVIEW_RESIZE_RAIL = 24

export function previewViewportScale(viewport: PreviewViewport, area: Pick<PreviewViewport, 'width' | 'height'>): number {
  return Math.max(0, Math.min(1, (area.width - 2 * PREVIEW_RESIZE_RAIL) / viewport.width, (area.height - 2 * PREVIEW_RESIZE_RAIL) / viewport.height))
}

export function previewViewportStyle(viewport: PreviewViewport | undefined, area: Pick<PreviewViewport, 'width' | 'height'>, handles = false): string | null {
  if (!viewport) return null
  const scale = previewViewportScale(viewport, area)
  if (!scale) return null
  return handles
    ? `width:${viewport.width * scale}px;height:${viewport.height * scale}px;--preview-resize-rail:${PREVIEW_RESIZE_RAIL}px`
    : `width:${viewport.width}px;height:${viewport.height}px;transform:translate(-50%,-50%) scale(${scale})`
}

export type PreviewResizeDirection = 'west' | 'east' | 'south' | 'southwest' | 'southeast'

export function resizePreviewFromHandle(viewport: PreviewViewport, direction: PreviewResizeDirection, deltaX: number, deltaY: number): PreviewViewport {
  const dx = direction.includes('west') ? -deltaX : direction.includes('east') ? deltaX : 0
  const dy = direction.includes('south') ? deltaY : 0
  if ((!dx && !dy) || !Number.isFinite(dx) || !Number.isFinite(dy)) return viewport

  const widthFirst = Math.abs(dx) / viewport.width >= Math.abs(dy) / viewport.height
  const ratio = viewport.aspectRatio
  const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, Math.round(value)))
  if (ratio) {
    const axis = widthFirst ? 'width' : 'height'
    const relative = widthFirst ? ratio : 1 / ratio
    const min = Math.max(MIN_VIEWPORT_DIMENSION, Math.ceil(MIN_VIEWPORT_DIMENSION * relative))
    const max = Math.min(MAX_VIEWPORT_DIMENSION, Math.floor(MAX_VIEWPORT_DIMENSION * relative), Math.floor(Math.sqrt(MAX_VIEWPORT_AREA * relative)))
    const value = clamp(viewport[axis] + (widthFirst ? dx : dy), min, max)
    // The other axis rounds to a whole pixel. At the area cap, one pixel can put it over budget.
    return resizePreviewViewport(viewport, axis, value) || resizePreviewViewport(viewport, axis, value - 1) || viewport
  }

  let width = clamp(viewport.width + dx, MIN_VIEWPORT_DIMENSION, MAX_VIEWPORT_DIMENSION)
  let height = clamp(viewport.height + dy, MIN_VIEWPORT_DIMENSION, MAX_VIEWPORT_DIMENSION)
  if (width * height > MAX_VIEWPORT_AREA) {
    if (widthFirst) width = Math.floor(MAX_VIEWPORT_AREA / height)
    else height = Math.floor(MAX_VIEWPORT_AREA / width)
  }
  return width === viewport.width && height === viewport.height ? viewport : { width, height }
}

export function watchPreviewArea(element: HTMLElement, update: (area: Pick<PreviewViewport, 'width' | 'height'>) => void): () => void {
  const measure = () => update({ width: element.clientWidth, height: element.clientHeight })
  const observer = new ResizeObserver(measure)
  observer.observe(element)
  measure()
  return () => observer.disconnect()
}

export interface PreviewTab {
  id: number
  history: string[]
  index: number
  viewport?: PreviewViewport
}

export interface BrowserPreview {
  tabs: PreviewTab[]
  active: number
}

export interface PreviewServer {
  url: string
  label: string
}

export interface PreviewServerSnapshot {
  status: 'ready' | 'unavailable'
  servers: PreviewServer[]
}

export interface DesktopPreviewForwards {
  status: 'ready' | 'unavailable'
  ports: { port: number, label: string, url: string | null }[]
}

function nativeDesktopPreviewRelay() {
  const host = globalThis as typeof globalThis & {
    webkit?: { messageHandlers?: { craftExternalCookieRelay?: {
      postMessage: (request: { method: string, sessionId: number, port?: number }) => Promise<{ status: number, body: string }>
    } } }
  }
  return host.webkit?.messageHandlers?.craftExternalCookieRelay
}

export function desktopPreviewAvailable(origin: string): boolean {
  return origin.startsWith('http://127.0.0.1:') || (origin.startsWith('https://') && Boolean(nativeDesktopPreviewRelay()))
}

export async function desktopPreviewRequest(
  sessionId: number,
  method: 'GET' | 'POST' | 'DELETE',
  port?: number,
  signal?: AbortSignal,
): Promise<Response> {
  const relay = nativeDesktopPreviewRelay()
  if (relay && globalThis.location?.protocol === 'https:') {
    signal?.throwIfAborted()
    const result = await relay.postMessage({ method, sessionId, ...(port === undefined ? {} : { port }) })
    signal?.throwIfAborted()
    return new Response(result.status === 204 ? null : result.body, { status: result.status })
  }
  const query = new URLSearchParams({ session: String(sessionId) })
  if (port !== undefined) query.set('port', String(port))
  return await fetch('/__harness/preview-forwards?' + query, {
    method,
    cache: 'no-store',
    headers: { 'x-harness-desktop-preview': '1' },
    signal,
  })
}

export function watchDesktopPreviewForwards(sessionId: number, changed: (snapshot: DesktopPreviewForwards) => void): () => void {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let available = false
  async function refresh() {
    let snapshot: DesktopPreviewForwards = { status: 'unavailable', ports: [] }
    try {
      const result = await desktopPreviewRequest(sessionId, 'GET', undefined, controller.signal)
      if (result.ok) snapshot = await result.json() as DesktopPreviewForwards
      else if (!available) return
    }
    catch { if (!available) return }
    if (controller.signal.aborted) return
    available = true
    changed(snapshot)
    timer = setTimeout(() => void refresh(), 3000)
  }
  void refresh()
  return () => {
    controller.abort()
    clearTimeout(timer)
  }
}

export const MAX_PREVIEW_TABS = 12
const MAX_HISTORY = 30

export function canEmbedBrowserPreview(host: object | null): boolean {
  // Older Craft Android hosts expose their native interface to every frame.
  return host !== null && !('CraftAndroid' in host)
}

function loopback(host: string): boolean {
  return host === 'localhost' || host.endsWith('.localhost') || /^127(?:\.\d+){3}$/u.test(host) || host === '[::1]'
}

export function previewAddress(input: string, owner: string): { url: string } | { error: string } {
  const address = input.trim()
  if (!address || address.length > 4096 || /[\u0000-\u0020\u007F\\]/u.test(address)) return { error: 'Enter a website address.' }
  const local = /^(?:(?:[a-z\d-]+\.)*localhost|127(?:\.\d+){3}|\[::1\])(?=[:/#?]|$)/iu.test(address)
  const hasPort = /^(?:[a-z\d.-]+|\[[\da-f:]+\]):\d+(?=[/#?]|$)/iu.test(address)
  const hasScheme = /^[a-z][a-z\d+.-]*:/iu.test(address) && !local && !hasPort
  try {
    const url = new URL(hasScheme ? address : `${local ? 'http' : 'https'}://${address}`)
    const harness = new URL(owner)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || address.startsWith('/'))
      return { error: 'Use an HTTP or HTTPS address without credentials.' }
    if (url.origin === harness.origin || (loopback(harness.hostname) && loopback(url.hostname)
      && (url.port || (url.protocol === 'https:' ? '443' : '80')) === (harness.port || (harness.protocol === 'https:' ? '443' : '80'))))
      return { error: 'Open Harness in its main window.' }
    if (loopback(url.hostname) && !loopback(harness.hostname))
      return { error: 'This address points to the current device. Use a server address this device can reach.' }
    if (harness.protocol === 'https:' && url.protocol === 'http:' && !loopback(url.hostname))
      return { error: 'Use HTTPS to open this site inside Harness.' }
    return { url: url.href }
  }
  catch { return { error: 'Enter a valid website address.' } }
}

export function recentPreviewAddresses(value: unknown, owner: string): string[] {
  if (!Array.isArray(value)) return []
  const addresses = new Set<string>()
  for (const input of value) {
    if (typeof input !== 'string' || input.length > 2048) continue
    const address = previewAddress(input, owner)
    if ('url' in address && address.url.length <= 2048) addresses.add(address.url)
    if (addresses.size === 50) break
  }
  return [...addresses]
}

export function terminalPreviewAddress(address: string, owner: string): string | null {
  const result = previewAddress(address, owner)
  return 'url' in result && loopback(new URL(result.url).hostname) ? result.url : null
}

export function restoreBrowserPreview(value: unknown, owner: string): BrowserPreview {
  if (typeof value === 'object' && value !== null && 'tabs' in value && Array.isArray(value.tabs)) {
    const tabs: PreviewTab[] = []
    for (const tab of value.tabs.slice(0, MAX_PREVIEW_TABS)) {
      if (!tab || !Number.isSafeInteger(tab.id) || tab.id < 1 || tabs.some(entry => entry.id === tab.id) || !Array.isArray(tab.history)) continue
      const history = tab.history.slice(-MAX_HISTORY).flatMap((address: unknown) => {
        if (typeof address !== 'string') return []
        const result = previewAddress(address, owner)
        return 'url' in result ? [result.url] : []
      })
      const index = Number.isInteger(tab.index) ? Math.max(0, Math.min(tab.index, history.length - 1)) : 0
      const viewport = normalizePreviewViewport(tab.viewport)
      tabs.push({ id: tab.id, history, index, ...(viewport && { viewport }) })
    }
    if (tabs.length) return { tabs, active: 'active' in value && tabs.some(tab => tab.id === value.active) ? Number(value.active) : tabs[0]!.id }
  }
  return { tabs: [{ id: 1, history: [], index: 0 }], active: 1 }
}

export function navigatePreviewTab(tab: PreviewTab, url: string): PreviewTab {
  if (tab.history[tab.index] === url) return tab
  const history = [...tab.history.slice(0, tab.index + 1), url].slice(-MAX_HISTORY)
  return { ...tab, history, index: history.length - 1 }
}

/** Duplicate an existing preview tab beside the source tab (T3 Code v0.1.18 #29681). */
export function duplicatePreviewTab(preview: BrowserPreview, tabId: number): BrowserPreview {
  if (preview.tabs.length >= MAX_PREVIEW_TABS) return preview
  const sourceIndex = preview.tabs.findIndex(tab => tab.id === tabId)
  if (sourceIndex < 0) return preview
  const source = preview.tabs[sourceIndex]!
  const nextId = preview.tabs.reduce((max, tab) => Math.max(max, tab.id), 0) + 1
  const copy: PreviewTab = {
    id: nextId,
    history: [...source.history],
    index: source.index,
    ...(source.viewport ? { viewport: { ...source.viewport } } : {}),
  }
  const tabs = [...preview.tabs]
  tabs.splice(sourceIndex + 1, 0, copy)
  return { tabs, active: nextId }
}

export interface PreviewCaptureRectangle {
  x: number
  y: number
  width: number
  height: number
}

export function previewCaptureRectangle(rect: Pick<DOMRectReadOnly, 'left' | 'right' | 'top' | 'bottom'>, width: number, height: number): PreviewCaptureRectangle | null {
  if (width <= 0 || height <= 0) return null
  const left = Math.max(0, rect.left)
  const top = Math.max(0, rect.top)
  const right = Math.min(width, rect.right)
  const bottom = Math.min(height, rect.bottom)
  if (right <= left || bottom <= top) return null
  return { x: left / width, y: top / height, width: (right - left) / width, height: (bottom - top) / height }
}

export function previewEmbeddedPoint(element: HTMLElement, x: number, y: number): PreviewPoint | null {
  const viewport = element.ownerDocument.defaultView
  if (!viewport || !viewport.innerWidth || !viewport.innerHeight) return null
  const box = element.getBoundingClientRect()
  return { x: (box.left + x * box.width) / viewport.innerWidth, y: (box.top + y * box.height) / viewport.innerHeight }
}

export function normalizePreviewElement(value: unknown): (PreviewCaptureRectangle & { label: string }) | null {
  if (!value || typeof value !== 'object') return null
  const entry = value as Record<string, unknown>
  const { x, y, width, height, tag, id } = entry
  if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number'
    || ![x, y, width, height].every(Number.isFinite) || x < 0 || y < 0 || x >= 1 || y >= 1 || width <= 0 || height <= 0
    || typeof tag !== 'string' || !/^[a-z][a-z0-9-]{0,39}$/iu.test(tag)) return null

  const selector = typeof id === 'string' && /^[a-z_][a-z0-9_-]{0,79}$/iu.test(id) ? `#${id}` : ''
  return { x, y, width: Math.min(width, 1 - x), height: Math.min(height, 1 - y), label: tag + selector }
}

export async function captureBrowserPreviewImage(
  pane: HTMLElement,
  tabId: number,
  capture: (rect: PreviewCaptureRectangle) => Promise<string>,
  requireUnobstructed = false,
): Promise<string> {
  const frame = pane.querySelector<HTMLIFrameElement>(`iframe[data-preview-frame="${tabId}"]`)
  const viewport = pane.ownerDocument.defaultView
  const region = frame && !frame.hidden && viewport
    ? previewCaptureRectangle(frame.getBoundingClientRect(), viewport.innerWidth, viewport.innerHeight)
    : null
  if (!region || !frame || !viewport) throw new Error('Open a visible preview before taking a capture.')
  const assertVisible = () => {
    const current = previewCaptureRectangle(frame.getBoundingClientRect(), viewport.innerWidth, viewport.innerHeight)
    const moved = !current || current.x !== region.x || current.y !== region.y
      || current.width !== region.width || current.height !== region.height
    const points = [[0.02, 0.02], [0.98, 0.02], [0.5, 0.5], [0.02, 0.98], [0.98, 0.98]] as const
    const covered = moved || frame.hidden || pane.ownerDocument.querySelector('dialog[open]') || points.some(([x, y]) => pane.ownerDocument.elementFromPoint(
      (region.x + region.width * x) * viewport.innerWidth,
      (region.y + region.height * y) * viewport.innerHeight,
    ) !== frame)
    if (covered) throw new Error('Recording stopped because the preview was covered.')
  }
  if (requireUnobstructed) assertVisible()
  const png = await capture(region)
  if (requireUnobstructed) assertVisible()
  if (typeof png !== 'string' || !/^data:image\/png;base64,[\da-z+/]+={0,2}$/iu.test(png))
    throw new Error('Craft did not return a preview image.')
  return png
}

export async function captureBrowserPreview(
  pane: HTMLElement,
  tabId: number,
  capture: (rect: PreviewCaptureRectangle) => Promise<string>,
  requireUnobstructed = false,
): Promise<File> {
  const png = await captureBrowserPreviewImage(pane, tabId, capture, requireUnobstructed)
  const blob = await (await fetch(png)).blob()
  return new File([blob], 'browser-preview.png', { type: 'image/png' })
}

type PreviewPoint = Pick<PreviewCaptureRectangle, 'x' | 'y'>

export function previewCropPoint(rect: Pick<DOMRectReadOnly, 'left' | 'top' | 'width' | 'height'>, clientX: number, clientY: number, width: number, height: number): PreviewPoint | null {
  if (rect.width <= 0 || rect.height <= 0) return null
  return {
    x: Math.round(Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)) * width),
    y: Math.round(Math.max(0, Math.min(1, (clientY - rect.top) / rect.height)) * height),
  }
}

export function previewCropFromPoints(start: PreviewPoint, end: PreviewPoint): PreviewCaptureRectangle {
  return {
    x: Math.min(start.x, end.x), y: Math.min(start.y, end.y),
    width: Math.abs(start.x - end.x), height: Math.abs(start.y - end.y),
  }
}

export function clipPreviewCrop(rect: PreviewCaptureRectangle, width: number, height: number): PreviewCaptureRectangle | null {
  if (!Object.values(rect).every(Number.isFinite)) return null
  const left = Math.max(0, Math.round(rect.x))
  const top = Math.max(0, Math.round(rect.y))
  const right = Math.min(width, Math.round(rect.x + rect.width))
  const bottom = Math.min(height, Math.round(rect.y + rect.height))
  if (right <= left || bottom <= top) return null
  return { x: left, y: top, width: right - left, height: bottom - top }
}

export const PREVIEW_INK_COLOR = '#ffca57'
export const PREVIEW_INK_OUTLINE = '#242028'

export function previewInkPath(points: PreviewPoint[], width: number, height: number): string {
  if (!points.length || !width || !height) return ''
  const path = points.map(({ x, y }, i) => `${i ? 'L' : 'M'}${x * 1000 / width},${y * 1000 / height}`).join(' ')
  return points.length === 1 ? path + ' l0.01,0' : path
}

export async function annotateBrowserPreview(
  image: HTMLImageElement,
  strokes: PreviewPoint[][],
  region?: PreviewCaptureRectangle,
): Promise<File> {
  const { naturalWidth: width, naturalHeight: height } = image
  const canvas = image.ownerDocument.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Image annotation is unavailable.')
  context.drawImage(image, 0, 0)
  context.lineCap = 'round'
  context.lineJoin = 'round'
  const lineWidth = Math.max(3, Math.round(Math.max(width, height) / 200))
  const selection = region && clipPreviewCrop(region, width, height)

  for (const color of [PREVIEW_INK_OUTLINE, PREVIEW_INK_COLOR]) {
    context.strokeStyle = color
    context.fillStyle = color
    context.lineWidth = color === PREVIEW_INK_OUTLINE ? lineWidth + 3 : lineWidth
    if (selection) context.strokeRect(selection.x, selection.y, selection.width, selection.height)
    for (const points of strokes) {
      const first = points[0]
      if (!first) continue
      context.beginPath()
      if (points.length === 1) {
        context.arc(first.x, first.y, context.lineWidth / 2, 0, 2 * Math.PI)
        context.fill()
        continue
      }
      context.moveTo(first.x, first.y)
      for (const point of points.slice(1)) context.lineTo(point.x, point.y)
      context.stroke()
    }
  }
  return previewPngFile(canvas, 'preview-annotation.png')
}

export async function captureHostPreview(canvas: HTMLCanvasElement): Promise<File> {
  if (canvas.hidden || !canvas.width || !canvas.height) throw new Error('Open a visible host preview before taking a capture.')
  return previewPngFile(canvas, 'browser-preview.png')
}

async function previewPngFile(canvas: HTMLCanvasElement, name: string): Promise<File> {
  const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'))
  if (!blob) throw new Error('The preview image could not be encoded.')
  return new File([blob], name, { type: 'image/png' })
}

export async function cropBrowserPreview(image: HTMLImageElement, selection: PreviewCaptureRectangle): Promise<File> {
  const rect = clipPreviewCrop(selection, image.naturalWidth, image.naturalHeight)
  if (!rect) throw new Error('Select an area of the preview first.')
  const canvas = image.ownerDocument.createElement('canvas')
  canvas.width = rect.width
  canvas.height = rect.height
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Image cropping is unavailable.')
  context.drawImage(image, rect.x, rect.y, rect.width, rect.height, 0, 0, rect.width, rect.height)
  return previewPngFile(canvas, 'browser-preview.png')
}

export function reloadPreviewFrame(pane: HTMLElement | null, id: number): void {
  const frame = pane?.querySelector<HTMLIFrameElement>(`iframe[data-preview-frame="${id}"]`)
  if (frame) frame.src = frame.src
}

export function watchPreviewServers(sessionId: number, changed: (snapshot: PreviewServerSnapshot) => void, onHost = false): () => void {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let previous = ''
  const endpoint = `/s/${sessionId}/${onHost ? 'preview-browser?servers=1' : 'preview-servers'}`
  async function refresh() {
    let snapshot: PreviewServerSnapshot = { status: 'unavailable', servers: [] }
    try {
      const response = await fetch(endpoint, { cache: 'no-store', signal: controller.signal })
      if (response.ok) snapshot = await response.json() as PreviewServerSnapshot
    }
    catch { /* A closed pane aborts its request. Network failures can recover on the next refresh. */ }
    if (controller.signal.aborted) return
    const key = JSON.stringify(snapshot)
    if (previous !== key) { previous = key; changed(snapshot) }
    timer = setTimeout(() => void refresh(), 3000)
  }
  void refresh()
  return () => {
    controller.abort()
    clearTimeout(timer)
  }
}

/** Wait for a just-started local script to bind its port using host socket metadata. */
export async function waitForProjectPreview(sessionId: number, address: string): Promise<void> {
  const url = new URL(address)
  if (!loopback(url.hostname)) return
  const port = url.port || (url.protocol === 'https:' ? '443' : '80')
  const deadline = performance.now() + 6000
  while (performance.now() < deadline) {
    try {
      const response = await fetch(`/s/${sessionId}/preview-servers`, {
        cache: 'no-store', signal: AbortSignal.timeout(Math.max(1, Math.ceil(deadline - performance.now()))),
      })
      if (!response.ok) return
      const result = await response.json() as PreviewServerSnapshot
      if (result.status === 'unavailable' || result.servers.some(server => (new URL(server.url).port || '80') === port)) return
    }
    catch { return }
    await new Promise(resolve => setTimeout(resolve, 250))
  }
}
