import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'

export type PiRecord = Record<string, unknown>

interface PiConnectionOptions {
  binary: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  onEvent?: (event: PiRecord) => void
  onClose?: (error: Error) => void
}

interface PendingRequest {
  type: string
  resolve: (data: unknown) => void
  reject: (error: Error) => void
  timer?: ReturnType<typeof setTimeout>
  timeoutMs: number
  interactive: boolean
}

const DEFAULT_TIMEOUT_MS = 30_000
// Pi can report image data alongside text. Keep a bounded buffer even when LF never arrives.
const MAX_RECORD_CHARS = 24 * 1024 * 1024

export function piRecord(value: unknown): PiRecord | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as PiRecord : undefined
}

/**
 * Pi uses LF-delimited commands, responses and events on the same pipe.
 * Keep events in wire order and correlate each response by both ID and command.
 */
export class PiConnection {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly pending = new Map<string, PendingRequest>()
  private readonly decoder = new StringDecoder('utf8')
  private readonly exited: Promise<void>
  private nextId = 0
  private partial = ''
  private closed?: Error
  private shutdown?: Promise<void>
  private waitingForInput = false

  constructor(private readonly options: PiConnectionOptions) {
    this.child = spawn(options.binary, options.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: 'pipe',
      windowsHide: true,
    })
    this.child.stdout.on('data', (chunk: Buffer) => this.read(this.decoder.write(chunk)))
    this.child.stdout.on('end', () => this.read(this.decoder.end()))
    // Provider diagnostics can include credentials or workspace content.
    this.child.stderr.resume()
    this.child.on('error', () => this.fail(new Error('Pi could not start or communicate with the host.')))
    this.child.stdin.on('error', () => this.fail(new Error('Pi closed its command pipe.')))
    this.child.stdout.on('error', () => this.fail(new Error('Pi closed its event pipe.')))
    this.exited = new Promise<void>((resolve) => {
      this.child.once('close', (code, signal) => {
        this.fail(new Error(signal ? `Pi exited on ${signal}.` : `Pi exited with code ${code ?? 'unknown'}.`))
        resolve()
      })
    })
  }

  request(type: string, fields: PiRecord = {}, timeoutMs = DEFAULT_TIMEOUT_MS, interactive = false): Promise<unknown> {
    if (this.closed) return Promise.reject(this.closed)
    const id = String(++this.nextId)
    return new Promise((resolve, reject) => {
      const request = { type, resolve, reject, timeoutMs, interactive }
      this.pending.set(id, request)
      this.armTimeout(id, request)
      this.send({ ...fields, type, id }).catch((error: Error) => {
        const pending = this.take(id)
        pending?.reject(error)
      })
    })
  }

  /** Pi can wait for an extension dialog before acknowledging a command. */
  waitForInput(waiting: boolean): void {
    if (this.waitingForInput === waiting) return
    this.waitingForInput = waiting
    for (const [id, request] of this.pending) {
      if (!request.interactive) continue
      clearTimeout(request.timer)
      this.armTimeout(id, request)
    }
  }

  private armTimeout(id: string, request: PendingRequest): void {
    if (request.interactive && this.waitingForInput) return
    request.timer = setTimeout(() => {
      this.take(id)?.reject(new Error(`Pi did not answer ${request.type} in time.`))
    }, request.timeoutMs)
  }

  send(record: PiRecord): Promise<void> {
    if (this.closed) return Promise.reject(this.closed)
    return new Promise((resolve, reject) => {
      this.child.stdin.write(`${JSON.stringify(record)}\n`, (error) => {
        if (error) reject(new Error('Could not write a Pi command.'))
        else resolve()
      })
    })
  }

  close(terminate = false): Promise<void> {
    this.shutdown ??= this.stop(terminate)
    return this.shutdown
  }

  private async stop(terminate: boolean): Promise<void> {
    this.fail(new Error('Pi connection closed.'))
    if (terminate && this.child.exitCode === null && this.child.signalCode === null) this.child.kill('SIGTERM')
    this.child.stdin.end()
    const timer = setTimeout(() => {
      if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill('SIGKILL')
      // An extension child can inherit a pipe and keep it open after Pi exits.
      this.child.stdout.destroy()
      this.child.stderr.destroy()
    }, 1000)
    await this.exited
    clearTimeout(timer)
  }

  private read(chunk: string): void {
    let start = 0
    while (!this.closed && start < chunk.length) {
      const newline = chunk.indexOf('\n', start)
      const end = newline === -1 ? chunk.length : newline
      if (this.partial.length + end - start > MAX_RECORD_CHARS) {
        this.fail(new Error('Pi exceeded the event size limit.'))
        void this.close()
        return
      }
      this.partial += chunk.slice(start, end)
      if (newline === -1) return
      const line = this.partial
      this.partial = ''
      start = newline + 1
      this.handleLine(line)
    }
  }

  private handleLine(line: string): void {
    let record: PiRecord | undefined
    try {
      record = piRecord(JSON.parse(line))
    }
    catch {
      // An installed extension may print a non-protocol line to stdout.
      return
    }
    if (!record || typeof record.type !== 'string') return
    if (record.type === 'response') {
      if (typeof record.id !== 'string') return
      const request = this.pending.get(record.id)
      if (!request || record.command !== request.type) return
      this.take(record.id)
      if (record.success === true) request.resolve(record.data)
      else request.reject(new Error(`Pi rejected ${request.type}.`))
      return
    }
    this.options.onEvent?.(record)
  }

  private take(id: string): PendingRequest | undefined {
    const request = this.pending.get(id)
    if (!request) return
    this.pending.delete(id)
    clearTimeout(request.timer)
    return request
  }

  private fail(error: Error): void {
    if (this.closed) return
    this.closed = error
    this.partial = ''
    for (const id of this.pending.keys()) this.take(id)?.reject(error)
    this.options.onClose?.(error)
  }
}
