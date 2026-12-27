/**
 * Threads in windows of their own, beside the main window.
 *
 * After T3 Code pull requests #49694 and #51939 (MIT). See T3CODE-LICENSE.md.
 * T3 draws its second window from the first one's page. A Harness page is
 * already a client of its own, so here the second window is an ordinary thread
 * page without the sidebar, and it works in a browser as well as in the app.
 *
 * The windows only tell each other where they are: which threads are out, who
 * has the focus, and where a link should open. Nothing about a thread travels
 * this way; that still comes from the host.
 */
const channelName = 'harness.thread-windows'
const answerWait = 250
/** How long to wait for a main window that is there but slow, as a covered one is. */
const sleepingWait = 3000
const mainLock = 'harness.main-window'
const presenceInterval = 4000
const lockName = (thread: number) => `harness.thread-window:${thread}`

type Message =
  | { t: 'hello' }
  | { t: 'window', thread: number, focused: boolean }
  | { t: 'gone', thread: number }
  | { t: 'show' | 'return', thread: number }
  | { t: 'menu', thread: number, action: string }
  | { t: 'find', nonce: string }
  | { t: 'main', nonce: string, page: string, focusedAt: number }
  | { t: 'go', page: string, href: string }

const pause = (milliseconds: number): Promise<void> => new Promise(resolve => setTimeout(resolve, milliseconds))

async function heldLocks(): Promise<Set<string> | undefined> {
  try { return navigator.locks && new Set((await navigator.locks.query()).held?.map(lock => lock.name ?? '')) }
  catch { return undefined }
}

/** Holds a lock for as long as this page exists, even while the system has it asleep. */
function holdLock(name: string, mode: LockMode): () => void {
  const { promise, resolve } = Promise.withResolvers<void>()
  void navigator.locks?.request(name, { mode }, () => promise).catch(() => {})
  return resolve
}

/** The address that shows one thread without the sidebar. */
export function threadWindowAddress(thread: number): string {
  return `/s/${thread}?window=thread`
}

/** Whether a link inside a thread window still shows the same thread. */
export function staysInThreadWindow(href: string, thread: number, origin: string): boolean {
  const address = new URL(href, origin)
  return address.origin === origin && address.pathname === `/s/${thread}`
}

/** Whether someone is looking at this window. */
export function windowFocused(): boolean {
  return document.visibilityState === 'visible' && document.hasFocus()
}

export interface ThreadWindowOptions {
  thread: number
  focused: () => boolean
  focus: () => void
  close: () => void
  /** The desktop menu belongs to the main window, which passes on what was chosen while this one had the focus. */
  menu: (action: string) => void
}

/** The side that shows one thread. */
export function createThreadWindow({ thread, focused, focus, close, menu }: ThreadWindowOptions) {
  const channel = new BroadcastChannel(channelName)
  const post = (message: Message): void => channel.postMessage(message)
  const waiting = new Map<string, (answer: { page: string, focusedAt: number }) => void>()
  let gone = false
  let release: (() => void) | undefined

  function announce(): void {
    gone = false
    release ??= holdLock(lockName(thread), 'exclusive')
    post({ t: 'window', thread, focused: focused() })
  }
  function leave(): void {
    if (gone) return
    gone = true
    release?.()
    release = undefined
    post({ t: 'gone', thread })
  }
  channel.onmessage = ({ data }: MessageEvent<Message>) => {
    if (data.t === 'hello') { if (!gone) announce() }
    else if (data.t === 'main') waiting.get(data.nonce)?.(data)
    else if (!('thread' in data) || data.thread !== thread || gone) return
    else if (data.t === 'show') focus()
    else if (data.t === 'menu') menu(data.action)
    else if (data.t === 'return') {
      leave()
      close()
    }
  }
  announce()

  return {
    announce,
    leave,
    /** Opens an address in the main window used last. False when there is none. */
    async openInMain(href: string): Promise<boolean> {
      const nonce = crypto.randomUUID()
      const answers: { page: string, focusedAt: number }[] = []
      waiting.set(nonce, answer => answers.push(answer))
      post({ t: 'find', nonce })
      await pause(answerWait)
      if (!answers.length && (await heldLocks())?.has(mainLock)) {
        for (let waited = 0; waited < sleepingWait && !answers.length; waited += answerWait) await pause(answerWait)
      }
      waiting.delete(nonce)
      const latest = answers.sort((a, b) => b.focusedAt - a.focusedAt)[0]
      if (latest) post({ t: 'go', page: latest.page, href })
      return Boolean(latest)
    },
    dispose() {
      leave()
      channel.close()
    },
  }
}

export interface ThreadWindowHostOptions {
  /** Called with the threads that are out, each time that changes. */
  changed: (threads: readonly number[]) => void
  go: (href: string) => void
}

/** The side with the sidebar. */
export function createThreadWindowHost({ changed, go }: ThreadWindowHostOptions) {
  const channel = new BroadcastChannel(channelName)
  const post = (message: Message): void => channel.postMessage(message)
  const page = crypto.randomUUID()
  const release = holdLock(mainLock, 'shared')
  const windows = new Map<number, { focused: boolean, missed: number }>()
  let focusedAt = Date.now()
  let timer: ReturnType<typeof setInterval> | undefined

  function drop(thread: number): boolean {
    const known = windows.delete(thread)
    if (!windows.size) {
      clearInterval(timer)
      timer = undefined
    }
    return known
  }
  // A window that crashed cannot say goodbye. One that is hidden may only be
  // asleep, which its lock tells apart. Without locks, two unanswered calls end it.
  async function check(): Promise<void> {
    const held = await heldLocks()
    let lost = false
    for (const [thread, state] of windows) {
      if (state.missed >= 2 && !held?.has(lockName(thread))) lost = drop(thread) || lost
      else state.missed += 1
    }
    if (lost) changed([...windows.keys()])
    if (windows.size) post({ t: 'hello' })
  }
  channel.onmessage = ({ data }: MessageEvent<Message>) => {
    if (data.t === 'window') {
      const isNew = !windows.has(data.thread)
      windows.set(data.thread, { focused: data.focused, missed: 0 })
      timer ??= setInterval(() => void check(), presenceInterval)
      if (isNew) changed([...windows.keys()])
    }
    else if (data.t === 'gone') { if (drop(data.thread)) changed([...windows.keys()]) }
    else if (data.t === 'find') post({ t: 'main', nonce: data.nonce, page, focusedAt })
    else if (data.t === 'go' && data.page === page) go(data.href)
  }
  post({ t: 'hello' })

  return {
    focused() { focusedAt = Date.now() },
    /** The thread a person is looking at in another window, or 0. */
    viewed(): number { return [...windows].find(([, state]) => state.focused)?.[0] ?? 0 },
    show(thread: number) { post({ t: 'show', thread }) },
    bringBack(thread: number) { post({ t: 'return', thread }) },
    /** Passes a menu choice to the thread window in front. False when there is none. */
    menu(action: string): boolean {
      const thread = this.viewed()
      if (thread) post({ t: 'menu', thread, action })
      return Boolean(thread)
    },
    dispose() {
      clearInterval(timer)
      release()
      channel.close()
    },
  }
}

interface CraftWindows {
  window?: { open?: (options: Record<string, unknown>) => Promise<unknown> }
}

const windowSize = { width: 980, height: 820 }

/** Whether this browser or app can show a second window at all. Phones cannot. */
export function canOpenThreadWindow(craft: CraftWindows | null): boolean {
  return craft ? typeof craft.window?.open === 'function' : typeof window.open === 'function'
}

/** Opens a thread in its own window, or brings forward the one it already has. */
export async function openThreadWindow(thread: number, title: string, craft: CraftWindows | null): Promise<void> {
  const url = new URL(threadWindowAddress(thread), window.location.href).href
  if (craft?.window?.open) {
    // The windows share one store, or a draft typed in one would be missing in the other.
    await craft.window.open({ name: `thread-${thread}`, title, url, ...windowSize, minWidth: 420, minHeight: 420, persistentStorage: true })
    return
  }
  // An empty address finds the open window by name without loading it again.
  const opened = window.open('', `harness-thread-${thread}`, `popup,width=${windowSize.width},height=${windowSize.height}`)
  if (!opened) throw new Error('The new window was blocked. Allow pop-ups for Harness, then try again.')
  if (opened.location.href === 'about:blank') opened.location.replace(url)
  opened.focus()
}
