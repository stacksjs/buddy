/**
 * Event-loop stall (host freeze) monitor and WebSocket idle heartbeat controller
 * (adapted conceptually from T3 Code's socketHeartbeat.ts and stall diagnostics #66133).
 */

export interface EventLoopStallEntry {
  at: number
  lagMs: number
  severity: 'warning' | 'critical'
}

export interface EventLoopHealthSnapshot {
  stallCount: number
  criticalStallCount: number
  maxLagMs: number
  recentStalls: EventLoopStallEntry[]
}

/**
 * Lightweight, non-blocking event-loop lag monitor that records stalls above
 * `warningMs` (default 250ms) without blocking request paths.
 */
export class EventLoopStallMonitor {
  private readonly stalls: EventLoopStallEntry[] = []
  private maxLagMs = 0
  private stallCount = 0
  private criticalStallCount = 0
  private timer: ReturnType<typeof setInterval> | null = null
  private lastTick = 0

  constructor(
    private readonly options: {
      intervalMs?: number
      warningMs?: number
      criticalMs?: number
      maxHistory?: number
    } = {},
  ) {}

  start(): void {
    if (this.timer) return
    const intervalMs = Math.max(50, this.options.intervalMs ?? 200)
    this.lastTick = performance.now()
    this.timer = setInterval(() => {
      const now = performance.now()
      const lagMs = Math.max(0, Math.round(now - this.lastTick - intervalMs))
      this.lastTick = now
      this.recordLag(lagMs, Date.now())
    }, intervalMs)
    if (typeof this.timer === 'object' && 'unref' in this.timer) {
      this.timer.unref()
    }
  }

  recordLag(lagMs: number, at = Date.now()): void {
    const warningMs = this.options.warningMs ?? 250
    const criticalMs = this.options.criticalMs ?? 2000
    const maxHistory = this.options.maxHistory ?? 20
    if (lagMs > this.maxLagMs) this.maxLagMs = lagMs
    if (lagMs < warningMs) return
    const severity = lagMs >= criticalMs ? 'critical' : 'warning'
    this.stallCount += 1
    if (severity === 'critical') this.criticalStallCount += 1
    this.stalls.push({ at, lagMs, severity })
    if (this.stalls.length > maxHistory) this.stalls.shift()
  }

  snapshot(): EventLoopHealthSnapshot {
    return {
      stallCount: this.stallCount,
      criticalStallCount: this.criticalStallCount,
      maxLagMs: this.maxLagMs,
      recentStalls: [...this.stalls],
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }
}

export const SOCKET_HEARTBEAT_INTERVAL_MS = 20_000
export const SOCKET_HEARTBEAT_FRAME = '{"t":"pong"}'

/**
 * Sends a lightweight heartbeat frame whenever a WebSocket has been idle for
 * `intervalMs` (default 20s) so reverse proxies (nginx, ALB, Cloudflare) do
 * not drop long-lived sessions at 60s.
 */
export class SocketHeartbeatController {
  private lastWriteAt: number
  private timer: ReturnType<typeof setInterval> | null = null
  private stopped = false

  constructor(
    private readonly sendFrame: (frame: string) => void,
    private readonly options: {
      intervalMs?: number
      frame?: string
      now?: () => number
    } = {},
  ) {
    this.lastWriteAt = (options.now ?? Date.now)()
  }

  markWrite(): void {
    this.lastWriteAt = (this.options.now ?? Date.now)()
  }

  tick(): boolean {
    if (this.stopped) return false
    const now = (this.options.now ?? Date.now)()
    const intervalMs = this.options.intervalMs ?? SOCKET_HEARTBEAT_INTERVAL_MS
    if (now - this.lastWriteAt < intervalMs) return false
    this.lastWriteAt = now
    try {
      this.sendFrame(this.options.frame ?? SOCKET_HEARTBEAT_FRAME)
      return true
    }
    catch {
      return false
    }
  }

  start(): void {
    if (this.timer || this.stopped) return
    const intervalMs = Math.max(50, this.options.intervalMs ?? SOCKET_HEARTBEAT_INTERVAL_MS)
    const checkEvery = Math.max(50, Math.floor(intervalMs / 2))
    this.timer = setInterval(() => {
      this.tick()
    }, checkEvery)
    if (typeof this.timer === 'object' && 'unref' in this.timer) {
      this.timer.unref()
    }
  }

  stop(): void {
    this.stopped = true
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }
}
