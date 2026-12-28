/**
 * Shows MCP apps in a thread and answers what they ask.
 *
 * Adapted from T3 Code (MIT, T3 Tools Inc.):
 * packages/client-runtime/src/mcpApps/host.ts and
 * apps/web/src/components/chat/{McpAppFrame,mcpAppDocumentLink}.
 */

import type { ThreadMcpApp } from '@harness/contract'

const protocolVersion = '2026-01-26'
const messageLimit = 256 * 1024
const height = { least: 80, usual: 320, most: 2000 }

export interface McpAppPage {
  scheme: () => 'light' | 'dark'
  /** Resolves to true only when the user agrees. */
  confirm: (message: string, action: string) => Promise<boolean>
  /** Puts text in the message box. False when this thread cannot take one now. */
  compose: (text: string) => boolean
}

type Message = Record<string, unknown>
const isObject = (value: unknown): value is Message => typeof value === 'object' && value !== null && !Array.isArray(value)

class Refusal extends Error {}

/** The colours a page can borrow, under the names the standard gives them. */
const colors = {
  light: { 'background-primary': '#ffffff', 'background-secondary': '#fafafa', 'background-tertiary': '#f5f5f5', 'background-inverse': '#171717', 'text-primary': '#171717', 'text-secondary': '#525252', 'text-tertiary': '#525252', 'text-inverse': '#ffffff', 'text-danger': '#b91c1c', 'border-primary': '#d4d4d4', 'border-secondary': '#e5e5e5', 'ring-primary': '#2563eb' },
  dark: { 'background-primary': '#171717', 'background-secondary': '#262626', 'background-tertiary': '#404040', 'background-inverse': '#f5f5f5', 'text-primary': '#f5f5f5', 'text-secondary': '#d4d4d4', 'text-tertiary': '#d4d4d4', 'text-inverse': '#171717', 'text-danger': '#fca5a5', 'border-primary': '#525252', 'border-secondary': '#404040', 'ring-primary': '#60a5fa' },
}

const mounted = new WeakMap<Element, () => void>()

/** Opens the apps under `root` that are not open yet. */
export function openMcpApps(root: Element, app: (id: string) => ThreadMcpApp | undefined, page: McpAppPage): void {
  for (const box of root.querySelectorAll<HTMLElement>('[data-mcp-app]')) {
    const found = !mounted.has(box) && app(box.dataset.mcpApp ?? '')
    if (found) mounted.set(box, openApp(box, found, page))
  }
}

/** Tells open apps that the colours changed. */
export function refreshMcpApps(root: Element): void {
  for (const box of root.querySelectorAll('[data-mcp-app]')) mounted.get(box)?.()
}

function openApp(box: HTMLElement, app: ThreadMcpApp, page: McpAppPage): () => void {
  const address = '/threads/apps/' + app.id
  const proof = crypto.randomUUID()
  const frame = document.createElement('iframe')
  let port: MessagePort | undefined
  let ended = false
  let ready = false
  let loaded = false
  let pending = 0
  let asking = false
  let declines = 0
  let probe = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const waiting = new Map<number, unknown>()

  const context = () => ({
    theme: page.scheme(), styles: { variables: Object.fromEntries(Object.entries(colors[page.scheme()]).map(([name, value]) => ['--color-' + name, value])) },
    displayMode: 'inline', availableDisplayModes: ['inline'], containerDimensions: { width: frame.clientWidth, maxHeight: height.most },
    platform: 'web', locale: navigator.language, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    deviceCapabilities: { touch: matchMedia('(pointer: coarse)').matches, hover: matchMedia('(hover: hover)').matches },
  })
  let sentContext = ''
  const post = (message: Message, scheme?: string) => port?.postMessage({ message: { jsonrpc: '2.0', ...message }, origin: location.origin, ...(scheme ? { scheme } : {}) })

  const end = (message: string) => {
    if (ended) return
    ended = true
    clearTimeout(timer)
    window.removeEventListener('message', receive)
    resize.disconnect()
    port?.close()
    port = undefined
    if (!frame.isConnected) return
    const line = document.createElement('p')
    line.className = 'text-neutral-600 text-xs dark:text-neutral-300'
    line.textContent = message + ' '
    const again = document.createElement('button')
    again.type = 'button'
    again.className = 'underline underline-offset-2'
    again.textContent = 'Open it again'
    again.addEventListener('click', () => {
      box.replaceChildren()
      mounted.set(box, openApp(box, app, page))
    })
    line.append(again)
    box.replaceChildren(line)
  }
  const gone = () => {
    if (frame.isConnected) return false
    end('')
    return true
  }

  const send = async (body: Message) => {
    const response = await fetch(address, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const answer = response.status === 204 ? {} : await response.json().catch(() => ({})) as Message
    if (ended) throw new Refusal('The app was closed.')
    return { response, answer }
  }
  const request = async (body: Message) => {
    const { response, answer } = await send(body)
    if (!response.ok) throw new Refusal(typeof answer.error === 'string' ? answer.error : 'The request failed.')
    return answer
  }

  const callTool = async (name: string, args: Message) => {
    const call = { action: 'call', name, arguments: args }
    const { response, answer } = await send(call)
    if (response.ok) return answer
    if (response.status !== 409 || typeof answer.confirm !== 'string') throw new Refusal(typeof answer.error === 'string' ? answer.error : 'The request failed.')
    if (asking) throw new Refusal('The user is still answering another question.')
    const details = JSON.stringify(args)
    asking = true
    const agreed = await page.confirm(`The ${app.server} app wants to run "${answer.confirm}".${details === '{}' ? '' : ' With: ' + (details.length > 600 ? details.slice(0, 600) + '…' : details)}`, 'Run it')
      .finally(() => { asking = false })
    declines = agreed ? 0 : declines + 1
    // An app that keeps asking would otherwise cover the whole thread.
    if (declines >= 3) end(`The ${app.server} app kept asking after you declined and was stopped.`)
    if (!agreed) throw new Refusal('The user declined.')
    if (ended) throw new Refusal('The app was closed.')
    return await request({ ...call, confirmed: true })
  }

  const openLink = (address: string) => {
    // Only a click inside the app may open a page.
    if (document.activeElement !== frame || navigator.userActivation?.isActive === false) throw new Refusal('Links open only from a click in the app.')
    const link = document.createElement('a')
    link.href = address
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
    link.click()
  }

  const texts = (content: unknown) => (Array.isArray(content) ? content : [content]).map(block => isObject(block) && block.type === 'text' && typeof block.text === 'string' ? block.text : null)

  const answers: Record<string, (params: Message) => unknown> = {
    'ui/initialize': () => {
      sentContext = JSON.stringify(context())
      return {
        protocolVersion, hostInfo: { name: 'harness', version: '1' }, hostContext: JSON.parse(sentContext),
        hostCapabilities: { openLinks: {}, serverTools: {}, serverResources: {}, logging: {}, message: { text: {} }, updateModelContext: { text: {}, structuredContent: {} } },
      }
    },
    'ping': () => ({}),
    'tools/call': ({ name, arguments: args = {} }) => {
      if (typeof name !== 'string' || !name || !isObject(args)) throw new Refusal('tools/call needs a tool name and arguments.')
      return callTool(name, args)
    },
    'resources/read': ({ uri }) => {
      if (typeof uri !== 'string' || !uri) throw new Refusal('resources/read needs a uri.')
      return request({ action: 'read', uri })
    },
    'ui/open-link': ({ url }) => {
      if (typeof url !== 'string' || !/^https?:\/\//iu.test(url)) throw new Refusal('Only web links can be opened.')
      openLink(url)
      return {}
    },
    'ui/message': ({ role, content }) => {
      const parts = texts(content)
      const text = parts.join('\n').trim()
      if (role !== 'user' || parts.includes(null) || !text) throw new Refusal('Only text messages from the user are supported.')
      if (!page.compose(text)) throw new Refusal('Messages are not available here.')
      return {}
    },
    'ui/request-display-mode': () => ({ mode: 'inline' }),
    'ui/update-model-context': async ({ content, structuredContent }) => {
      const parts = content === undefined ? [] : texts(content)
      if (parts.includes(null) || (structuredContent !== undefined && !isObject(structuredContent))) throw new Refusal('Only text and structured content are supported.')
      const text = [...parts, ...(structuredContent ? [JSON.stringify(structuredContent)] : [])].join('\n')
      await request({ action: 'note', text })
      showNote(text)
      return {}
    },
  }

  /** The agent will read this, so the user can too. */
  const showNote = (text: string) => {
    box.querySelector('[data-mcp-app-note]')?.remove()
    if (!text.trim()) return
    const note = document.createElement('details')
    note.dataset.mcpAppNote = ''
    note.className = 'mt-1 text-neutral-600 text-xs dark:text-neutral-300'
    const summary = document.createElement('summary')
    summary.textContent = 'The agent gets a note from this app with your next message'
    const body = document.createElement('p')
    body.className = 'overflow-auto mt-1 max-h-40 break-words whitespace-pre-wrap'
    body.textContent = text
    note.append(summary, body)
    box.append(note)
  }

  const showCall = async () => {
    const response = await fetch(address)
    const call = response.ok ? await response.json() as { arguments: Message, result: Message } : null
    if (!call || ended) return
    post({ method: 'ui/notifications/tool-input', params: { arguments: call.arguments } })
    post({ method: 'ui/notifications/tool-result', params: call.result })
  }

  const deliver = (data: unknown) => {
    if (gone() || !isObject(data) || data.jsonrpc !== '2.0' || typeof data.method !== 'string') return
    const id = typeof data.id === 'string' || typeof data.id === 'number' ? data.id : undefined
    const fail = (message: string, code = -32000) => { if (id !== undefined) post({ id, error: { code, message } }) }
    let text: string
    try { text = JSON.stringify(data) }
    catch { return fail('The message must be JSON.', -32602) }
    if (text.length > messageLimit) return fail('The message is too large.', -32600)
    const { params: given } = JSON.parse(text) as { params?: unknown }
    const params = isObject(given) ? given : {}
    if (id === undefined) {
      if (data.method === 'ui/notifications/initialized' && !ready) {
        ready = true
        void showCall().catch(() => {})
      }
      else if (data.method === 'ui/notifications/size-changed' && typeof params.height === 'number' && Number.isFinite(params.height))
        frame.style.height = Math.round(Math.min(height.most, Math.max(height.least, params.height))) + 'px'
      else if (data.method === 'ui/notifications/request-teardown') end(`The ${app.server} app closed itself.`)
      return
    }
    const answer = Object.hasOwn(answers, data.method) ? answers[data.method] : undefined
    if (!answer) return fail('Method not found: ' + data.method, -32601)
    if (pending >= 16) return fail('Too many requests at once.')
    pending++
    void Promise.resolve().then(() => answer(params)).then(result => post({ id, result }), error => fail(error instanceof Refusal ? error.message : 'The request failed.'))
      .finally(() => { pending-- })
  }

  const receive = (event: MessageEvent) => {
    if (gone() || event.source === null || event.source !== frame.contentWindow) return
    if (!port) {
      const [candidate] = event.ports
      if (!candidate || event.ports.length !== 1 || !isObject(event.data) || event.data.harnessApp !== proof) return end(`The ${app.server} app could not start.`)
      clearTimeout(timer)
      port = candidate
      port.onmessage = ({ data }: MessageEvent) => {
        if (data?.closed === true) return end(`The ${app.server} app left its page and was stopped.`)
        if (!waiting.has(data?.alive)) return
        const message = waiting.get(data.alive)
        waiting.delete(data.alive)
        deliver(message)
      }
      return
    }
    // Act on a message only once the document that was checked says it is still there.
    if (waiting.size >= 256) return
    waiting.set(probe, event.data)
    port.postMessage({ alive: probe++ })
  }

  const refresh = () => {
    if (ended || !ready || gone()) return
    const next = JSON.stringify(context())
    if (next === sentContext) return
    const before = JSON.parse(sentContext) as Message
    const params = Object.fromEntries(Object.entries(JSON.parse(next) as Message).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(before[key])))
    sentContext = next
    frame.style.colorScheme = page.scheme()
    post({ method: 'ui/notifications/host-context-changed', params }, page.scheme())
  }
  const resize = new ResizeObserver(refresh)

  frame.title = app.server + ' app'
  // No allow-same-origin: the page stays apart from Harness and this session.
  frame.setAttribute('sandbox', 'allow-scripts allow-forms')
  frame.setAttribute('loading', 'lazy')
  frame.referrerPolicy = 'no-referrer'
  frame.className = 'block w-full rounded-lg' + (app.border ? ' border border-black/15 dark:border-white/20' : '')
  frame.style.height = height.usual + 'px'
  frame.style.colorScheme = page.scheme()
  frame.addEventListener('load', () => {
    if (loaded) return end(`The ${app.server} app left its page and was stopped.`)
    loaded = true
    if (!port) timer = setTimeout(() => end(`The ${app.server} app could not start.`), 5000)
  })
  window.addEventListener('message', receive)
  frame.src = `${address}/page?proof=${proof}&scheme=${page.scheme()}`
  box.append(frame)
  resize.observe(frame)
  return refresh
}
