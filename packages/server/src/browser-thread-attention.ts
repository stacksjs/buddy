import type { EventLogCursor } from '@harness/engine'
import type { ThreadAttention, ThreadAttentionBatch } from './thread-attention'
import { createSessionSocket } from './browser-session-socket'

export const threadAttentionLabels = {
  approval: 'Approval needed',
  input: 'Input needed',
  complete: 'Thread completed',
  failed: 'Thread failed',
} as const

export type ThreadAttentionKind = keyof typeof threadAttentionLabels

interface CraftNotifications {
  supportsSilent?: boolean
  schedule?: (options: { id: string, title: string, body: string, silent: boolean, data: Record<string, string> }) => Promise<unknown>
  onTap?: (callback: (data: unknown) => void) => () => void
  show: (options: { id: string, title: string, body: string, silent: boolean }) => Promise<unknown> | void
  cancel?: (id: string) => Promise<unknown> | void
  setBadge?: (count: number) => Promise<unknown> | void
  onClick?: (callback: (event: { notificationId: string }) => void) => () => void
  onAction?: (callback: (event: { notificationId: string, actionId: string }) => void) => () => void
  getPermissionStatus?: () => Promise<string>
  requestPermission?: () => Promise<boolean>
}
interface CraftAttention {
  platform?: string
  capabilities?: { localNotifications?: boolean }
  permissions?: { check: (permission: 'notifications') => Promise<string>, request: (permission: 'notifications') => Promise<string> }
  notifications?: CraftNotifications
  window?: { focus?: () => Promise<unknown> | void }
}
interface ThreadAttentionOptions {
  sessionId: number
  mode: () => string
  inApp: () => boolean
  /** Keep system notifications for threads that failed or need a response. */
  skipFinished?: () => boolean
  /** The thread is in front in a window of its own. */
  viewed?: (sessionId: number) => boolean
  show: (notice: { sessionId: number, title: string, label: string }) => void
  clear: (sessionId: number) => void
  open: (sessionId: number) => void
  desktop: () => CraftAttention | null
  permission: (value: string) => void
}

const noticeId = (id: number) => 'harness-thread-' + id

function notificationThreadId(value: unknown): number | undefined {
  const id = typeof value === 'string' ? Number(/^harness-thread-([1-9]\d*)$/u.exec(value)?.[1]) : NaN
  return Number.isSafeInteger(id) ? id : undefined
}

export function craftThreadNotifications(craft: CraftAttention | null, origin: string): CraftNotifications | undefined {
  const bridge = craft?.notifications
  if (bridge?.supportsSilent !== true) return
  if (craft?.platform !== 'ios' && craft?.platform !== 'android') return bridge
  const permissions = craft.permissions
  const schedule = bridge.schedule?.bind(bridge)
  const subscribe = bridge.onTap?.bind(bridge)
  if (!craft.capabilities?.localNotifications || !schedule || !subscribe || !permissions) return

  return {
    show: options => schedule({ ...options, data: { kind: 'harness-thread', origin, notificationId: options.id } }),
    cancel: id => bridge.cancel?.(id),
    setBadge: count => bridge.setBadge?.(count),
    getPermissionStatus: () => permissions.check('notifications'),
    async requestPermission() { return await permissions.request('notifications') === 'granted' },
    onClick: callback => subscribe((payload) => {
      if (!payload || typeof payload !== 'object') return
      const { kind, origin: targetOrigin, notificationId } = payload as Record<string, unknown>
      if (kind === 'harness-thread' && targetOrigin === origin && typeof notificationId === 'string' && notificationThreadId(notificationId))
        callback({ notificationId })
    }),
  }
}
const nativeNoticeKey = 'harness.native-thread-notices'
const presentedKey = 'harness.presented-thread-notices'
const cursorKey = 'harness.thread-attention-cursor'

function stored<T>(storage: Storage, key: string, fallback: T): T {
  try { return JSON.parse(storage.getItem(key) ?? 'null') ?? fallback }
  catch { return fallback }
}

export function createThreadAttention(options: ThreadAttentionOptions) {
  const web = new Map<number, Notification>()
  const live = new Map<number, number>()
  const restored = stored<unknown>(sessionStorage, nativeNoticeKey, [])
  const native = new Set<number>(Array.isArray(restored) ? restored.filter(Number.isSafeInteger) : [])
  const events = new AbortController()
  let audio: AudioContext | undefined
  let playingUntil = 0
  let removeClick: (() => void) | undefined
  let removeAction: (() => void) | undefined
  let grantedByBridge = false

  const focused = () => document.visibilityState === 'visible' && document.hasFocus()
  const hasDesktop = () => options.mode() === 'notifications' || options.mode() === 'notifications-and-sound'
  const showsDesktop = (kind: ThreadAttentionKind) => hasDesktop() && !(kind === 'complete' && options.skipFinished?.())
  const hasSound = () => options.mode() === 'sound' || options.mode() === 'notifications-and-sound'
  const notification = () => craftThreadNotifications(options.desktop(), window.location.origin)
  const browserNotification = () => typeof Notification === 'function' && globalThis.isSecureContext ? Notification : undefined

  function saveNative() {
    try { sessionStorage.setItem(nativeNoticeKey, JSON.stringify([...native])) }
    catch {}
    void Promise.resolve(notification()?.setBadge?.(native.size)).catch(() => {})
  }

  function dismiss(id: number) {
    live.delete(id)
    options.clear(id)
    const open = web.get(id)
    web.delete(id)
    open?.close()
    if (open) updateWebBadge()
    if (!native.delete(id)) return
    void Promise.resolve(notification()?.cancel?.(noticeId(id))).catch(() => {})
    saveNative()
  }

  function open(id: number) {
    dismiss(id)
    window.focus()
    void Promise.resolve(options.desktop()?.window?.focus?.()).catch(() => {})
    options.open(id)
  }

  async function permission() {
    const bridge = notification()
    if (!bridge) return browserNotification()?.permission ?? 'unavailable'
    try { return await bridge.getPermissionStatus?.() ?? (grantedByBridge ? 'granted' : 'unknown') }
    catch { return grantedByBridge ? 'granted' : 'unknown' }
  }

  function refreshPermission() {
    void permission().then((value) => {
      if (!events.signal.aborted) options.permission(value === 'authorized' || value === 'provisional' ? 'granted' : value)
    })
  }

  async function requestPermission() {
    try {
      const bridge = notification()
      if (bridge) grantedByBridge = await bridge.requestPermission?.() === true
      else await browserNotification()?.requestPermission()
    }
    catch {}
    refreshPermission()
  }

  function unlock() {
    if (!hasSound() || typeof AudioContext !== 'function') return
    try {
      audio ??= new AudioContext()
      void audio.resume().catch(() => {})
    }
    catch {}
  }

  function play(kind: ThreadAttentionKind) {
    if (!audio || audio.state !== 'running' || audio.currentTime < playingUntil) return
    const start = audio.currentTime
    const tone = audio.createOscillator()
    const volume = audio.createGain()
    tone.frequency.setValueAtTime(kind === 'complete' ? 523 : 392, start)
    tone.frequency.setValueAtTime(kind === 'complete' ? 659 : 494, start + 0.1)
    volume.gain.setValueAtTime(0.001, start)
    volume.gain.exponentialRampToValueAtTime(0.065, start + 0.026)
    volume.gain.exponentialRampToValueAtTime(0.001, start + 0.26)
    tone.connect(volume)
    volume.connect(audio.destination)
    tone.start(start)
    tone.stop(start + 0.26)
    playingUntil = start + 0.26
  }

  function updateWebBadge() {
    void navigator.setAppBadge?.(web.size).catch(() => {})
  }

  function deliver(notice: Extract<ThreadAttention, { title: string }>, title: string) {
    // Lock the local deduplication read and write across tabs when the browser supports it.
    const run = async () => {
      if (events.signal.aborted || live.get(notice.sessionId) !== notice.seq || options.viewed?.(notice.sessionId)) return
      if (!hasSound() && (!showsDesktop(notice.kind) || focused())) return
      const key = notice.sessionId + ':' + notice.seq
      const observed = stored<unknown>(localStorage, presentedKey, [])
      const recent = Array.isArray(observed) ? observed : []
      if (recent.includes(key)) return
      try { localStorage.setItem(presentedKey, JSON.stringify([...recent.slice(-63), key])) }
      catch {}

      if (hasSound()) play(notice.kind)
      if (!showsDesktop(notice.kind) || focused()) return
      const bridge = notification()
      const allowed = await permission()
      if (events.signal.aborted || live.get(notice.sessionId) !== notice.seq || !showsDesktop(notice.kind) || focused()
        || !['granted', 'authorized', 'provisional'].includes(allowed)) return
      if (bridge) {
        await bridge.show({ id: noticeId(notice.sessionId), title, body: notice.title, silent: true })
        native.add(notice.sessionId)
        if (live.get(notice.sessionId) !== notice.seq || !hasDesktop()) dismiss(notice.sessionId)
        else saveNative()
        return
      }
      const BrowserNotice = browserNotification()
      if (!BrowserNotice) return
      web.get(notice.sessionId)?.close()
      const alert = new BrowserNotice(title, { body: notice.title, tag: noticeId(notice.sessionId), silent: true })
      web.set(notice.sessionId, alert)
      updateWebBadge()
      alert.addEventListener('click', () => open(notice.sessionId))
      alert.addEventListener('close', () => {
        if (web.get(notice.sessionId) === alert) {
          web.delete(notice.sessionId)
          updateWebBadge()
        }
      })
    }
    void (navigator.locks ? navigator.locks.request('harness.thread-attention', run) : run()).catch(() => {})
  }

  function refreshDesktop() {
    if (events.signal.aborted) return
    removeClick?.()
    removeAction?.()
    const bridge = notification()
    removeClick = bridge?.onClick?.(({ notificationId }) => {
      const id = notificationThreadId(notificationId)
      if (id) open(id)
    })
    removeAction = bridge?.onAction?.(({ notificationId, actionId }) => {
      const id = notificationThreadId(notificationId)
      if (id && actionId === 'dismiss' && native.delete(id)) saveNative()
    })
    if (focused() && options.sessionId) dismiss(options.sessionId)
    if (hasDesktop()) refreshPermission()
  }

  window.addEventListener('craftReady', refreshDesktop, { signal: events.signal })
  window.addEventListener('pointerdown', unlock, { signal: events.signal })
  window.addEventListener('keydown', unlock, { signal: events.signal })
  window.addEventListener('focus', () => {
    if (focused() && options.sessionId) dismiss(options.sessionId)
    if (hasDesktop()) refreshPermission()
  }, { signal: events.signal })
  document.addEventListener('visibilitychange', () => {
    if (focused() && options.sessionId) dismiss(options.sessionId)
    if (hasDesktop()) refreshPermission()
  }, { signal: events.signal })
  refreshDesktop()

  function receiveNotice(frame: ThreadAttention) {
    if (frame.kind === 'clear') {
      dismiss(frame.sessionId)
      return
    }
    live.delete(frame.sessionId)
    if (live.size >= 128) live.delete(live.keys().next().value!)
    live.set(frame.sessionId, frame.seq)
    if (!focused() || options.sessionId !== frame.sessionId) {
      const label = threadAttentionLabels[frame.kind]
      if (focused() && options.inApp()) options.show({ sessionId: frame.sessionId, title: frame.title, label })
      deliver(frame, label)
    }
    else if (hasSound()) deliver(frame, threadAttentionLabels[frame.kind])
  }

  return {
    watchRequest(enabled: boolean) {
      if (!enabled) {
        try { sessionStorage.removeItem(cursorKey) }
        catch {}
      }
      return {
        t: 'watch-thread-attention',
        enabled,
        resume: enabled ? stored<EventLogCursor | null>(sessionStorage, cursorKey, null) : null,
        knownSessions: [...new Set([...native, ...live.keys()])].slice(-128),
      }
    },
    receive(frame: ThreadAttention | ThreadAttentionBatch | null) {
      if (frame?.t === 'thread-attention-batch') {
        if (options.inApp() || hasSound() || hasDesktop()) {
          for (const notice of frame.notices) receiveNotice(notice)
          try { sessionStorage.setItem(cursorKey, JSON.stringify(frame.cursor)) }
          catch {}
        }
        return true
      }
      if (frame?.t !== 'thread-attention') return false
      receiveNotice(frame)
      return true
    },
    preferencesChanged() {
      if (!hasDesktop()) {
        for (const id of [...native, ...web.keys()]) dismiss(id)
      }
      else refreshPermission()
      unlock()
    },
    refreshDesktop,
    requestPermission,
    dispose() {
      events.abort()
      removeClick?.()
      removeAction?.()
      for (const alert of web.values()) alert.close()
      web.clear()
      updateWebBadge()
      void audio?.close().catch(() => {})
    },
  }
}

/** The top-level workspaces without a transcript only need the attention feed. */
export function createRouteThreadAttention(options: Omit<ThreadAttentionOptions, 'sessionId' | 'permission'>) {
  const attention = createThreadAttention({ ...options, sessionId: 0, permission: () => {} })
  const url = new URL('/ws', window.location.href)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  const enabled = () => options.inApp() || options.mode() !== 'off'
  const watch = () => connection.send(attention.watchRequest(enabled()))
  const connection = createSessionSocket({
    url: url.href, sessionId: null, cursor: () => 0, onSocket: () => {},
    onOnline(online) { if (online) watch() },
    onFrame(frame) { attention.receive(frame as ThreadAttention | ThreadAttentionBatch | null) },
  })
  return {
    update() {
      attention.preferencesChanged()
      if (enabled()) connection.open()
      watch()
    },
    refreshDesktop: attention.refreshDesktop,
    dispose() {
      connection.dispose()
      attention.dispose()
    },
  }
}
