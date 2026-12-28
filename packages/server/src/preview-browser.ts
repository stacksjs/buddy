import { randomUUID } from 'node:crypto'
import type { Browser, BrowserContext, CDPSession, Page, Route } from 'playwright-core'
import { isLoopbackHost } from './access'
import { normalizePreviewElement } from './browser-preview'
import type { PreviewBrowserInput, PreviewBrowserNavigation, PreviewBrowserSize } from './preview-browser-input'
import { previewElementAt } from './preview-browser-element'
import type { PreviewBrowserElement } from './preview-browser-element'
import type { PreviewBrowserProfiles, PreviewSiteState } from './preview-browser-profiles'
import { openPreviewBrowserProxy } from './preview-browser-proxy'
import { previewTunnelDestination } from './preview-tunnel'

const defaultViewport = { width: 1024, height: 720 }
const maxSessions = 4
const idleTimeout = 45_000
/** A host that dies loses at most this much of what a site saved. */
const saveInterval = 30_000
const saveTimeout = 5000
const minimumFrameInterval = 200
const maximumResourceBytes = 16 * 1024 * 1024

interface PreviewScope {
  sessionId: number
  workspaceId: number
  deviceId: string
  tokenHash?: string
}

/** The browser profile a preview runs in, and the Harness profile it belongs to. */
export interface PreviewProfileScope { owner: number, id: string }

interface Preview extends PreviewScope {
  abort: AbortController
  origin: string
  context?: BrowserContext
  history?: CDPSession
  navigation?: PreviewBrowserNavigation
  page?: Page
  expiresAt: number
  lastFrameAt?: number
  lastFrame?: Uint8Array<ArrayBuffer>
  pendingFrame?: Promise<Uint8Array<ArrayBuffer>>
  inputPending?: boolean
  pageChangePending?: Promise<void | PreviewElementCapture>
  profile?: PreviewProfileScope
  /** The profile's data is in the page, so what the page holds now can be saved. */
  restored?: boolean
  /** What the profile held for this site when it was last read or saved. */
  saved?: PreviewSiteState
  savedAt: number
  saving?: Promise<void>
  /** The profile was cleared, so this preview must not write to it again. */
  discard?: boolean
}

interface PreviewElementCapture {
  element: PreviewBrowserElement
  image: Uint8Array<ArrayBuffer>
}

export class PreviewBrowserError extends Error {
  constructor(readonly status: number, message: string, cause?: unknown) { super(message, { cause }) }
}

export function previewBrowserDestination(address: unknown, inventory: readonly { url: string }[]): URL | undefined {
  if (typeof address !== 'string' || address.length > 4096) return
  const requested = URL.parse(address)
  if (!requested || requested.protocol !== 'http:' || !isLoopbackHost(requested.hostname) || requested.username || requested.password) return
  const port = Number(requested.port || '80')
  const local = inventory.find(({ url }) => {
    const target = previewTunnelDestination(url)
    return target?.port === port && (requested.hostname === 'localhost' || URL.parse(url)?.hostname === requested.hostname)
  })
  if (!local) return
  const destination = new URL(local.url)
  destination.pathname = requested.pathname
  destination.search = requested.search
  destination.hash = requested.hash
  return destination
}

function scopedPageUrl(value: string | undefined, origin: string, base = origin): URL | undefined {
  if (!value) return
  const url = URL.parse(value, base)
  if (url?.protocol === 'http:' && url.origin === origin && !url.username && !url.password && url.href.length <= 4096) return url
}

async function servePreviewResource(route: Route, origin: string, signal: AbortSignal): Promise<void> {
  const request = route.request()
  const destination = URL.parse(request.url())
  if (!destination || destination.origin !== origin || destination.username || destination.password) {
    await route.abort('blockedbyclient')
    return
  }
  try {
    const headers = new Headers(await request.allHeaders())
    for (const name of ['host', 'content-length', 'connection', 'accept-encoding', 'proxy-authorization']) headers.delete(name)
    const payload = request.postDataBuffer()
    if (payload && payload.byteLength > maximumResourceBytes) {
      await route.abort('blockedbyclient')
      return
    }
    const response = await fetch(destination, {
      method: request.method(), headers, ...(payload ? { body: new Uint8Array(payload) } : {}),
      redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]), proxy: '',
    })
    const location = response.headers.get('location')
    if (location && response.status >= 300 && response.status < 400 && URL.parse(location, destination)?.origin !== origin) {
      await response.body?.cancel()
      await route.abort('blockedbyclient')
      return
    }
    const responseHeaders = Object.fromEntries(response.headers)
    // Fetch delivers the decoded bytes to Playwright.
    delete responseHeaders['content-encoding']
    delete responseHeaders['content-length']
    delete responseHeaders['transfer-encoding']
    const chunks: Uint8Array[] = []
    if (response.body) {
      let length = 0
      for await (const chunk of response.body) {
        length += chunk.byteLength
        if (length > maximumResourceBytes) throw new Error('Preview resource exceeds the browser limit.')
        chunks.push(chunk)
      }
    }
    await route.fulfill({ status: response.status, headers: responseHeaders, body: Buffer.concat(chunks) })
  }
  catch { await route.abort('failed').catch(() => {}) }
}

export class PreviewBrowser {
  private readonly previews = new Map<string, Preview>()
  /** Previews still saving after they closed. A new one waits for them. */
  private readonly closing = new Set<Promise<void>>()
  private browser?: Promise<Browser>
  private timer?: ReturnType<typeof setInterval>
  private stopped = false

  constructor(private readonly executablePath: string, private readonly profiles?: PreviewBrowserProfiles) {}

  private browserInstance(): Promise<Browser> {
    return this.browser ??= import('playwright-core').then(({ chromium }) => chromium.launch({
      executablePath: this.executablePath,
      headless: true,
      chromiumSandbox: true,
      timeout: 25_000,
      // Deny direct traffic, including Chromium's implicit loopback bypass.
      // Each preview context gets a proxy limited to its verified listener.
      args: ['--proxy-server=http://127.0.0.1:1', '--proxy-bypass-list=<-loopback>', '--disable-quic',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
    })).then((browser) => {
      browser.on('disconnected', () => {
        this.browser = undefined
        this.endMatching(() => true)
      })
      return browser
    }).catch((error) => {
      this.browser = undefined
      throw new PreviewBrowserError(503, 'The host could not start its preview browser.', error)
    })
  }

  async open(scope: PreviewScope, destination: URL, viewport: PreviewBrowserSize = defaultViewport, profile?: PreviewProfileScope): Promise<string> {
    if (this.stopped || this.previews.size >= maxSessions) throw new PreviewBrowserError(409, 'The host preview browser is busy.')
    const id = randomUUID()
    const preview: Preview = { ...scope, origin: destination.origin, abort: new AbortController(), expiresAt: Date.now() + idleTimeout, savedAt: Date.now(), profile }
    this.previews.set(id, preview)
    this.timer ??= setInterval(() => {
      this.endMatching(entry => entry.expiresAt <= Date.now())
      for (const entry of this.previews.values()) if (Date.now() - entry.savedAt >= saveInterval) void this.save(entry)
    }, 5000)
    this.timer.unref()
    try {
      const browser = await this.browserInstance()
      if (this.previews.get(id) !== preview) throw new PreviewBrowserError(404, 'The preview session closed.')
      const proxy = await openPreviewBrowserProxy(destination, preview.abort.signal)
      // Reopening a preview right after closing it must find what it just saved.
      await Promise.all(this.closing)
      const storageState = profile && await this.profiles?.read(profile.owner, profile.id, destination)
      const context = await browser.newContext({
        acceptDownloads: false, serviceWorkers: 'block', viewport, ...(storageState ? { storageState } : {}),
        proxy: { server: proxy, bypass: '<-loopback>' },
      })
      preview.context = context
      if (this.previews.get(id) !== preview) throw new PreviewBrowserError(404, 'The preview session closed.')
      await context.route('**/*', route => servePreviewResource(route, destination.origin, preview.abort.signal))
      const socketOrigin = new URL(destination.origin)
      socketOrigin.protocol = 'ws:'
      await context.routeWebSocket('**/*', (socket) => {
        const requested = URL.parse(socket.url())
        if (!preview.abort.signal.aborted && requested?.origin === socketOrigin.origin && !requested.username && !requested.password)
          socket.connectToServer()
        else return socket.close({ code: 1008, reason: 'Use the preview’s development listener.' })
      })
      const page = await context.newPage()
      preview.page = page
      preview.history = await context.newCDPSession(page)
      page.on('popup', popup => void popup.close().catch(() => {}))
      // From here the site can change its data, and before here there is nothing to save.
      preview.saved = storageState
      preview.restored = true
      await page.goto(destination.href, { waitUntil: 'domcontentloaded', timeout: 10_000 })
      if (this.previews.get(id) !== preview) throw new PreviewBrowserError(404, 'The preview session closed.')
      preview.expiresAt = Date.now() + idleTimeout
      return id
    }
    catch (error) {
      await this.close(id, scope)
      await preview.context?.close().catch(() => {})
      if (error instanceof PreviewBrowserError) throw error
      throw new PreviewBrowserError(502, 'The preview page could not be opened.', error)
    }
  }

  navigation(id: string, scope: PreviewScope): PreviewBrowserNavigation | undefined {
    return this.scoped(id, scope)?.navigation
  }

  async frame(id: string, scope: PreviewScope): Promise<Uint8Array<ArrayBuffer>> {
    const entry = this.scoped(id, scope)
    if (!entry?.page) throw new PreviewBrowserError(404, 'The preview session closed.')
    entry.expiresAt = Date.now() + idleTimeout
    // Let navigation and viewport updates finish before starting a capture.
    if (entry.pageChangePending) {
      await entry.pageChangePending.catch(() => {})
      if (this.scoped(id, scope) !== entry) throw new PreviewBrowserError(404, 'The preview session closed.')
    }
    if (entry.lastFrame && Date.now() - (entry.lastFrameAt ?? 0) < minimumFrameInterval) return entry.lastFrame
    const page = entry.page
    entry.pendingFrame ??= page.screenshot({ type: 'jpeg', quality: 72, timeout: 8000 })
      .then(async (frame) => {
        const history = await entry.history?.send('Page.getNavigationHistory')
        if (this.scoped(id, scope) !== entry) throw new PreviewBrowserError(404, 'The preview session closed.')
        const url = scopedPageUrl(page.url(), entry.origin)
        entry.navigation = url && history && {
          url: url.href,
          back: Boolean(scopedPageUrl(history.entries[history.currentIndex - 1]?.url, entry.origin)),
          forward: Boolean(scopedPageUrl(history.entries[history.currentIndex + 1]?.url, entry.origin)),
        }
        entry.lastFrame = new Uint8Array(frame)
        entry.lastFrameAt = Date.now()
        return entry.lastFrame
      })
      .catch((error) => {
        if (error instanceof PreviewBrowserError) throw error
        throw new PreviewBrowserError(502, 'Could not read a preview frame.', error)
      })
      .finally(() => { entry.pendingFrame = undefined })
    return entry.pendingFrame
  }

  async interact(id: string, scope: PreviewScope, input: PreviewBrowserInput): Promise<PreviewElementCapture | undefined> {
    const entry = this.scoped(id, scope)
    if (!entry?.page) throw new PreviewBrowserError(404, 'The preview session closed.')
    const changesPage = input.type === 'viewport' || input.type === 'navigate' || input.type === 'history' || input.type === 'reload'
    if (!changesPage && !entry.lastFrame) throw new PreviewBrowserError(409, 'Wait for the first preview frame before sending input.')
    if (entry.inputPending) throw new PreviewBrowserError(409, 'The preview is still handling input.')
    entry.expiresAt = Date.now() + idleTimeout
    entry.inputPending = true
    const page = entry.page
    const assertActive = () => {
      if (this.scoped(id, scope) !== entry) throw new PreviewBrowserError(404, 'The preview session closed.')
    }
    const deliver = async () => {
      if (changesPage) {
        await entry.pendingFrame?.catch(() => {})
        assertActive()
        if (input.type === 'viewport') await page.setViewportSize(input.size ?? defaultViewport)
        else if (input.type === 'navigate') {
          const destination = scopedPageUrl(input.url, entry.origin, page.url())
          if (!destination) throw new PreviewBrowserError(400, 'Enter a page on this development server.')
          await page.goto(destination.href, { waitUntil: 'domcontentloaded', timeout: 5000 })
        }
        else if (input.type === 'reload') {
          if (!scopedPageUrl(page.url(), entry.origin)) throw new PreviewBrowserError(400, 'Open a page on this development server.')
          await page.reload({ waitUntil: 'domcontentloaded', timeout: 5000 })
        }
        else {
          const history = await entry.history?.send('Page.getNavigationHistory')
          const next = history?.entries[history.currentIndex + (input.direction === 'back' ? -1 : 1)]
          if (!next || !scopedPageUrl(next.url, entry.origin)) throw new PreviewBrowserError(409, 'That preview history entry is unavailable.')
          assertActive()
          await entry.history?.send('Page.navigateToHistoryEntry', { entryId: next.id })
        }
        entry.lastFrame = undefined
      }
      else if (input.type === 'key') await page.keyboard.press(input.key)
      else if (input.type === 'text') await page.keyboard.insertText(input.text)
      else {
        const viewport = page.viewportSize()
        if (!viewport) throw new PreviewBrowserError(409, 'The host preview has no viewport.')
        if (input.frame && (input.frame.width !== viewport.width || input.frame.height !== viewport.height))
          throw new PreviewBrowserError(409, 'The preview changed size. Wait for the updated frame.')
        if (input.type === 'element') {
          if (page.url() !== input.url || !scopedPageUrl(input.url, entry.origin))
            throw new PreviewBrowserError(409, 'The preview navigated. Choose an element on the current page.')
          await entry.pendingFrame?.catch(() => {})
          assertActive()
          const selection = normalizePreviewElement(await page.evaluate(previewElementAt, { x: input.x, y: input.y }))
          if (!selection) throw new PreviewBrowserError(404, 'No visible preview element was selected.')
          const { label, ...bounds } = selection
          const [tag, elementId] = label.split('#')
          const image = new Uint8Array(await page.screenshot({ type: 'jpeg', quality: 85, timeout: 5000 }))
          assertActive()
          if (page.url() !== input.url) throw new PreviewBrowserError(409, 'The preview navigated. Choose an element on the current page.')
          return { element: { ...bounds, tag: tag!, id: elementId }, image }
        }
        const x = viewport.width * input.x
        const y = viewport.height * input.y
        if (input.type === 'click') await page.mouse.click(x, y)
        else {
          await page.mouse.move(x, y)
          assertActive()
          await page.mouse.wheel(input.dx, input.dy)
        }
      }
      assertActive()
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        void this.close(id, scope)
        reject(new PreviewBrowserError(504, 'The host preview stopped responding to input. Reopen it to continue.'))
      }, 7000)
    })
    try {
      const pending = Promise.race([deliver(), timeout])
      if (changesPage || input.type === 'element') entry.pageChangePending = pending
      const result = await pending
      entry.lastFrameAt = undefined
      return result
    }
    catch (error) {
      if (error instanceof PreviewBrowserError) throw error
      assertActive()
      throw new PreviewBrowserError(502, 'Could not deliver the preview input.', error)
    }
    finally {
      clearTimeout(timer)
      entry.pageChangePending = undefined
      entry.inputPending = false
    }
  }

  async close(id: string, scope: PreviewScope): Promise<void> {
    const preview = this.scoped(id, scope)
    if (!preview) return
    this.previews.delete(id)
    preview.abort.abort()
    if (!this.previews.size) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    const finished = this.save(preview).then(() => preview.context?.close()).catch(() => {})
    this.closing.add(finished)
    await finished
    this.closing.delete(finished)
  }

  /** Keep what the site saved. A page that no longer answers keeps its last save. */
  private save(preview: Preview): Promise<void> {
    const { context, profile } = preview
    if (!context || !profile || !this.profiles || !preview.restored || preview.discard) return Promise.resolve()
    const work = async () => {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const state = await Promise.race([
          // Some sites keep values in IndexedDB that cannot be copied. Their cookies still can.
          context.storageState({ indexedDB: true }).catch(() => context.storageState()),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('The page stopped answering.')), saveTimeout) }),
        ])
        if (preview.discard) return
        await this.profiles!.save(profile.owner, profile.id, new URL(preview.origin), preview.saved, state)
        preview.saved = state
      }
      catch { console.warn('Could not save the browser profile of a host preview.') }
      finally {
        clearTimeout(timer)
        preview.savedAt = Date.now()
      }
    }
    return preview.saving = (preview.saving ?? Promise.resolve()).then(work)
  }

  /** Close every preview of a browser profile without saving it, before its data goes. */
  async discardProfile(owner: number, id?: string): Promise<void> {
    const closing = [...this.previews].filter(([, { profile }]) => profile?.owner === owner && (id === undefined || profile.id === id))
    for (const [, preview] of closing) preview.discard = true
    await Promise.all(closing.map(([previewId, preview]) => this.close(previewId, preview)))
    await Promise.all(this.closing)
  }

  endMatching(matches: (preview: Preview) => boolean): void {
    for (const [id, preview] of this.previews)
      if (matches(preview)) void this.close(id, preview)
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.endMatching(() => true)
    await Promise.all(this.closing)
    await this.browser?.then(browser => browser.close()).catch(() => {})
  }

  private scoped(id: string, scope: PreviewScope): Preview | undefined {
    const entry = this.previews.get(id)
    return entry?.sessionId === scope.sessionId && entry.workspaceId === scope.workspaceId
      && entry.deviceId === scope.deviceId && entry.tokenHash === scope.tokenHash ? entry : undefined
  }
}
