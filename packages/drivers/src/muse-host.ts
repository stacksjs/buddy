/**
 * One `muse serve` process and the JSON-RPC connection to it.
 *
 * Muse Code speaks its own session protocol (MSP): newline-delimited JSON-RPC
 * 2.0 over stdio. Commands that change a session carry an id minted here, which
 * is also the id of the turn that `turn/start` creates.
 *
 * Ported from packages/provider-muse/src/server/sdk.ts in T3 Code at
 * 54edf6af83e72fefa86c2977afdd762b9075101c, without its @muse-code/sdk
 * dependency. See T3CODE-LICENSE.md.
 */

import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { DriverConfig } from './types'
import { spawn } from 'node:child_process'
import { createLineReader } from './codex'
import { PREVIEW_THREAD_ENV } from './preview-owner'
import { endProcess } from './process-exit'

const STARTUP_TIMEOUT = 20_000
const PROTOCOL_VERSION = 1

export interface MuseError {
  code?: number
  message?: string
  data?: { kind?: string }
}

export interface MuseReply {
  result?: any
  error?: MuseError
  /** The process ended or did not answer, so the outcome is unknown. */
  lost?: true
}

export interface MuseHostEvents {
  onNotification?: (method: string, params: any) => void
  /** Called once, when the process ends without `close` being called. */
  onLost?: (message: string) => void
}

export function museErrorMessage(error: MuseError | undefined): string {
  return error?.message?.trim().slice(0, 500) || 'Muse Code could not complete the request.'
}

/**
 * The environment Muse runs in.
 *
 * META_API_KEY is left out unless HARNESS_MUSE_API_KEY=1. Muse prefers it over
 * the signed-in plan without saying so, and a key exported for another tool
 * would be billed for every thread.
 */
export function museEnvironment(config: Pick<DriverConfig, 'home' | 'previewOwner'>, host: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...host,
    // A session must not start replacing the program it is running.
    MUSE_NO_AUTO_UPDATE: '1',
    ...(config.home ? { HOME: config.home } : {}),
    ...(config.previewOwner ? { [PREVIEW_THREAD_ENV]: config.previewOwner } : {}),
  }
  if ((host.BUDDY_MUSE_API_KEY || host.HARNESS_MUSE_API_KEY) !== '1') delete env.META_API_KEY
  return env
}

export class MuseHost {
  private child: ChildProcessWithoutNullStreams | undefined
  private nextId = 0
  private readonly pending = new Map<number, (reply: MuseReply) => void>()
  /** The host accepts MCP servers in a session's configuration. */
  acceptsMcpServers = false

  constructor(private readonly config: DriverConfig, private readonly args: string[], private readonly events: MuseHostEvents = {}) {}

  async start(capabilities: string[] = []): Promise<void> {
    const binary = this.config.binaryPath ?? 'muse'
    const child = spawn(binary, ['serve', ...this.args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: this.config.workspacePath,
      env: museEnvironment(this.config),
    }) as ChildProcessWithoutNullStreams
    this.child = child

    const read = createLineReader(line => this.onLine(line))
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { if (this.child === child) read(chunk) })
    // Muse logs to stderr. It must be drained or the process blocks on a full pipe.
    child.stderr.resume()
    child.on('error', () => this.lose(child, 'Could not start Muse Code.'))
    child.on('exit', (code, signal) => this.lose(child, `Muse Code exited (${code ?? signal}).`))
    child.stdin.on('error', () => this.lose(child, 'Lost the connection to Muse Code.'))

    const reply = await this.request('initialize', {
      clientInfo: { name: 'harness', title: 'Buddy', version: '1' },
      capabilities: { requestedCapabilities: capabilities },
    }, STARTUP_TIMEOUT)
    if (reply.error || reply.lost)
      throw new Error(reply.error ? museErrorMessage(reply.error) : 'Muse Code did not start.')
    if (reply.result?.schema?.version !== PROTOCOL_VERSION)
      throw new Error('This version of Muse Code uses a session protocol Buddy does not support.')
    this.acceptsMcpServers = Array.isArray(reply.result.grantedCapabilities) && reply.result.grantedCapabilities.includes('sessionMcp')
    this.send({ method: 'initialized', params: {} })
  }

  request(method: string, params: unknown, timeout?: number): Promise<MuseReply> {
    if (!this.child) return Promise.resolve({ lost: true })
    const id = ++this.nextId
    return new Promise((resolve) => {
      const timer = timeout === undefined ? undefined : setTimeout(() => {
        this.pending.delete(id)
        resolve({ lost: true })
      }, timeout)
      this.pending.set(id, (reply) => {
        clearTimeout(timer)
        resolve(reply)
      })
      this.send({ id, method, params })
    })
  }

  private onLine(line: string): void {
    let frame: { id?: number, method?: string, params?: any, result?: unknown, error?: MuseError }
    try {
      frame = JSON.parse(line)
    }
    catch {
      return
    }
    if (!frame || typeof frame !== 'object') return
    if (frame.method === undefined) {
      const resolve = this.pending.get(frame.id!)
      this.pending.delete(frame.id!)
      resolve?.({ result: frame.result, error: frame.error })
      return
    }
    if (frame.id === undefined) {
      this.events.onNotification?.(frame.method, frame.params ?? {})
      return
    }
    // The reply only confirms that the request arrived. The same request also
    // comes as a notification, and its answer is a separate command.
    if (frame.method === 'approval/request' || frame.method === 'userInput/request') this.send({ id: frame.id, result: {} })
    else this.send({ id: frame.id, error: { code: -32601, message: `Buddy does not serve ${frame.method}` } })
  }

  private send(frame: Record<string, unknown>): void {
    this.child?.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`)
  }

  private release(): void {
    this.child = undefined
    for (const resolve of this.pending.values()) resolve({ lost: true })
    this.pending.clear()
  }

  private lose(child: ChildProcessWithoutNullStreams, message: string): void {
    if (this.child !== child) return
    this.release()
    void endProcess(child)
    this.events.onLost?.(message)
  }

  async close(): Promise<void> {
    const child = this.child
    if (!child) return
    this.release()
    await endProcess(child)
  }
}
