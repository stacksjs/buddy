/**
 * A PTY without a native dependency to install.
 *
 * Two backends behind one interface, tried in order:
 *
 * **Native (preferred).** `pty-shim.c`, compiled at runtime by bun:ffi's
 * bundled TinyCC on macOS, with a libc-backed Linux equivalent. It uses
 * posix_openpt for a real master/slave pair, attaches the controlling
 * terminal for job control, and uses TIOCSWINSZ on a retained slave fd, which is
 * what makes `resize()` real. The master is read non-blocking on a short
 * poll; the same tick reaps the child with waitpid, so a dead shell is
 * noticed and never left a zombie. Why not plain dlopen: ioctl/fcntl/open are
 * variadic, and on Apple arm64 variadic args go on the stack while
 * fixed-signature FFI puts them in registers — C callers are the only ones
 * that compile correctly. And on macOS/BSD the winsize ioctls live on the
 * *slave* side; against the master they return ENOTTY.
 *
 * **script(1) (fallback).** Every machine this server targets ships `script`,
 * whose whole job is running a command under a pseudo-terminal. The BSD and
 * util-linux spellings differ and are both pinned here. The `cat |` in front
 * is load-bearing: both runtimes hand a child *socketpairs* for piped stdio
 * on macOS, and BSD `script` calls tcgetattr on its stdin, which fails
 * fatally on a socket while tolerating a real pipe. This backend cannot
 * resize after spawn — `resize()` is accepted and dropped — and COLUMNS/LINES
 * are exported so full-screen programs at least start at the right size.
 */

import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, isAbsolute, join } from 'node:path'
import process from 'node:process'
import { version as harnessVersion } from '../../../package.json'

export interface PtyOptions {
  /** Absolute path the shell starts in. */
  cwd: string
  cols: number
  rows: number
  /** Defaults to the user's shell, then to a sane per-platform fallback. */
  shell?: string
  /** Use the host's executable override for a new interactive system shell. */
  useHostShellOverride?: boolean
  /** Ask Den to send prompt and command metadata. */
  denIntegration?: boolean
  /** Run one saved project action and keep its exit status and output. */
  command?: string
  env?: Record<string, string>
  authorized?: () => boolean
}

export function findDenShell(): string | null {
  const installPaths = [
    join(homedir(), '.local', 'bin'),
    ...(process.platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : []),
  ]
  return Bun.which('den', { PATH: process.env.PATH }) ?? Bun.which('den', { PATH: installPaths.join(delimiter) })
}

function shellEnvironment(shell: string, options: PtyOptions) {
  const shellName = basename(shell).toLowerCase().replace(/\.exe$/u, '')
  const env: Record<string, string | undefined> = {
    ...process.env,
    SHELL: shell,
    TERM: 'xterm-256color',
    ...((options.denIntegration || (options.useHostShellOverride && shellName === 'den'))
      && { DEN_SHELL_INTEGRATION: '1', DEN_TERMINAL_PROMPT_ANCHOR: '1' }),
    ...options.env,
  }
  if (options.command === undefined) {
    env.TERM_PROGRAM = 'harness'
    env.TERM_PROGRAM_VERSION = harnessVersion
    env.COLORTERM ||= 'truecolor'
  }
  if (shellName === 'fish' && options.command === undefined) {
    const features = env.fish_features?.split(',').map(flag => flag.trim()) ?? []
    if (!features.includes('query-term') && !features.includes('no-query-term'))
      env.fish_features = env.fish_features ? env.fish_features + ',no-query-term' : 'no-query-term'
  }
  return env
}

function terminalShellCandidates(options: PtyOptions): string[] {
  const fallback = process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash'
  if (!options.useHostShellOverride) return [options.shell ?? process.env.SHELL ?? fallback]
  const path = { PATH: process.env.PATH }
  const override = (process.env.BUDDY_TERMINAL_SHELL || process.env.HARNESS_TERMINAL_SHELL)?.trim()
  const configured = override && (isAbsolute(override) || !/[\\/]/u.test(override)) ? Bun.which(override, path) : null
  const login = process.env.SHELL?.trim()
  const candidates = [configured, login && Bun.which(login, path), Bun.which(fallback, path), '/bin/sh']
  return [...new Set(candidates.filter((shell): shell is string => Boolean(shell)))]
}

interface PtyBackend {
  readonly processId: number | undefined
  onData: (listener: (chunk: string) => void) => void
  onExit: (listener: (code: number | null) => void) => void
  write: (data: string) => void
  resize: (cols: number, rows: number) => void
  kill: () => void
}

/** The platform facts the C shim takes as arguments rather than #ifdef'ing. */
const PLATFORM = process.platform === 'darwin'
  ? { tiocswinsz: 0x80087467n, setsidFlag: 0x0400, oNonblock: 0x0004, libc: '/usr/lib/libSystem.B.dylib' }
  : { tiocswinsz: 0x5414n, setsidFlag: 0x0080, oNonblock: 0x0800, libc: 'libc.so.6' }

interface NativeShim {
  shim: {
    harness_open_pty_master: () => number
    harness_open_pty_slave: (master: number) => number
    harness_set_winsize: (fd: number, cols: number, rows: number, request: bigint) => number
    harness_set_nonblocking: (fd: number, flag: number) => number
    harness_spawn_on_pty: (master: number, shell: unknown, cwd: unknown, envp: unknown, setsidFlag: number, command: unknown) => number
    harness_poll_exit: (pid: number) => number
  }
  io: {
    read: (fd: number, buf: unknown, n: bigint) => bigint | number
    write: (fd: number, buf: unknown, n: bigint) => bigint | number
    close: (fd: number) => number
  }
  ptr: (view: ArrayBufferView) => number
}

/**
 * Resolved once, the first time a terminal opens; null forever after the
 * first failure, so a machine where neither strategy works just uses
 * script(1) without retrying per terminal.
 */
let nativeShim: NativeShim | null | undefined

/**
 * macOS: the C shim, because Apple arm64 passes variadic args on the stack
 * and fixed-signature FFI puts them in registers — ioctl/fcntl/open can only
 * be called correctly from compiled C, and bun:ffi's bundled TinyCC makes
 * that a runtime compile instead of a build step.
 */
async function loadDarwinShim(): Promise<NativeShim['shim']> {
  const { cc } = await import('bun:ffi')
  const { symbols } = cc({
    source: join(import.meta.dir, 'pty-shim.c'),
    symbols: {
      harness_open_pty_master: { args: [], returns: 'int' },
      harness_open_pty_slave: { args: ['int'], returns: 'int' },
      harness_set_winsize: { args: ['int', 'int', 'int', 'u64'], returns: 'int' },
      harness_set_nonblocking: { args: ['int', 'int'], returns: 'int' },
      harness_spawn_on_pty: { args: ['int', 'ptr', 'ptr', 'ptr', 'int', 'ptr'], returns: 'int' },
      harness_poll_exit: { args: ['int'], returns: 'int' },
    },
  })
  return symbols as unknown as NativeShim['shim']
}

/**
 * Linux: plain dlopen, no TinyCC. The variadic trap is Apple-specific — SysV
 * x86_64 and standard AAPCS64 pass variadic args in registers like fixed
 * ones, so ioctl/fcntl resolve correctly through FFI. (TinyCC was tried
 * first: it wants the libc.so dev symlink runtime-only systems lack, and
 * where the symlink existed its x86_64 codegen crashed the process — a
 * segfault no try/catch sees.) The opaque posix_spawn structs are allocated
 * as oversized buffers and initialised by libc itself, so their real layout
 * never matters here.
 */
async function loadLinuxShim(): Promise<NativeShim['shim']> {
  const { dlopen, FFIType, ptr, CString } = await import('bun:ffi')
  const libc = dlopen(PLATFORM.libc, {
    posix_openpt: { args: [FFIType.i32], returns: FFIType.i32 },
    grantpt: { args: [FFIType.i32], returns: FFIType.i32 },
    unlockpt: { args: [FFIType.i32], returns: FFIType.i32 },
    ptsname: { args: [FFIType.i32], returns: FFIType.ptr },
    open: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    close: { args: [FFIType.i32], returns: FFIType.i32 },
    ioctl: { args: [FFIType.i32, FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
    fcntl: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    waitpid: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    posix_spawn_file_actions_init: { args: [FFIType.ptr], returns: FFIType.i32 },
    posix_spawn_file_actions_addopen: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    posix_spawn_file_actions_adddup2: { args: [FFIType.ptr, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    posix_spawn_file_actions_addclose: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    posix_spawn_file_actions_addchdir_np: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    posix_spawn_file_actions_destroy: { args: [FFIType.ptr], returns: FFIType.i32 },
    posix_spawnattr_init: { args: [FFIType.ptr], returns: FFIType.i32 },
    posix_spawnattr_setflags: { args: [FFIType.ptr, FFIType.i16], returns: FFIType.i32 },
    posix_spawnattr_destroy: { args: [FFIType.ptr], returns: FFIType.i32 },
    posix_spawn: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  }).symbols

  const O_RDWR = 0x0002
  const F_SETFL = 4
  const WNOHANG = 1
  const winsize = new Uint16Array(4)

  return {
    harness_open_pty_master: () => {
      const fd = libc.posix_openpt(O_RDWR)
      if (fd < 0) return -1
      if (libc.grantpt(fd) !== 0 || libc.unlockpt(fd) !== 0) {
        libc.close(fd)
        return -1
      }
      return fd
    },
    harness_open_pty_slave: (master: number) => {
      const path = libc.ptsname(master)
      if (!path) return -1
      return libc.open(ptr(cstr(new CString(path as never).toString())), O_RDWR)
    },
    harness_set_winsize: (fd: number, cols: number, rows: number, request: bigint) => {
      winsize[0] = rows
      winsize[1] = cols
      winsize[2] = 0
      winsize[3] = 0
      return libc.ioctl(fd, request, ptr(winsize))
    },
    harness_set_nonblocking: (fd: number, flag: number) => libc.fcntl(fd, F_SETFL, flag),
    harness_spawn_on_pty: (master: number, shell: unknown, cwd: unknown, envp: unknown, setsidFlag: number, command: unknown) => {
      const slavePath = libc.ptsname(master)
      if (!slavePath) return -1
      const slaveBuf = cstr(new CString(slavePath as never).toString())
      // Job control needs the slave as the child's *controlling* terminal,
      // and glibc's spawn path never acquires one (verified: tpgid stayed 0).
      // util-linux setsid(1) with -c is the exec wrapper that does it —
      // setsid(), TIOCSCTTY on stdin (the slave, via the addopen below),
      // then exec of the shell in the same pid, so waitpid still watches the
      // right process. Without the binary, fall back to the SETSID attribute:
      // a working shell, no job control.
      const setsidBin = ['/usr/bin/setsid', '/bin/setsid'].find(p => existsSync(p))
      const exePath = setsidBin ? cstr(setsidBin) : null
      const dashC = cstr('-c')
      // Oversized on purpose: glibc's real structs are smaller, and libc's
      // own init/destroy are the only code that reads their layout.
      const fa = new Uint8Array(512)
      const attr = new Uint8Array(512)
      if (libc.posix_spawn_file_actions_init(ptr(fa)) !== 0) return -1
      libc.posix_spawn_file_actions_addopen(ptr(fa), 0, ptr(slaveBuf), O_RDWR, 0)
      libc.posix_spawn_file_actions_adddup2(ptr(fa), 0, 1)
      libc.posix_spawn_file_actions_adddup2(ptr(fa), 0, 2)
      libc.posix_spawn_file_actions_addclose(ptr(fa), master)
      if (libc.posix_spawn_file_actions_addchdir_np(ptr(fa), cwd as never) !== 0) {
        libc.posix_spawn_file_actions_destroy(ptr(fa))
        return -1
      }
      libc.posix_spawnattr_init(ptr(attr))
      libc.posix_spawnattr_setflags(ptr(attr), exePath ? 0 : setsidFlag)
      const shellArgv = command ? [BigInt(shell as number), BigInt(ptr(dashC)), BigInt(command as number), 0n] : [BigInt(shell as number), 0n]
      const argvArr = new BigUint64Array(exePath ? [BigInt(ptr(exePath)), BigInt(ptr(dashC)), ...shellArgv] : shellArgv)
      const pidOut = new Int32Array(1)
      const rc = libc.posix_spawn(ptr(pidOut), exePath ? ptr(exePath) as never : shell as never, ptr(fa), ptr(attr), ptr(argvArr), envp as never)
      libc.posix_spawn_file_actions_destroy(ptr(fa))
      libc.posix_spawnattr_destroy(ptr(attr))
      return rc === 0 ? (pidOut[0] ?? -1) : -1
    },
    harness_poll_exit: (pid: number) => {
      const status = new Int32Array(1)
      const rc = libc.waitpid(pid, ptr(status), WNOHANG)
      if (rc !== pid) return -1
      const raw = status[0] ?? 0
      if ((raw & 0x7F) === 0) return (raw >> 8) & 0xFF
      return 128 + (raw & 0x7F)
    },
  }
}

async function loadNativeShim(): Promise<NativeShim | null> {
  if (nativeShim !== undefined) return nativeShim
  try {
    const { dlopen, FFIType, ptr } = await import('bun:ffi')
    const shim = process.platform === 'darwin' ? await loadDarwinShim() : await loadLinuxShim()
    const io = dlopen(PLATFORM.libc, {
      read: { args: [FFIType.i32, FFIType.ptr, FFIType.u64], returns: FFIType.i64 },
      write: { args: [FFIType.i32, FFIType.ptr, FFIType.u64], returns: FFIType.i64 },
      close: { args: [FFIType.i32], returns: FFIType.i32 },
    })
    nativeShim = { shim, io: io.symbols as unknown as NativeShim['io'], ptr: ptr as unknown as NativeShim['ptr'] }
  }
  catch {
    nativeShim = null
  }
  return nativeShim
}

/** A NUL-terminated C string the FFI can point at. */
function cstr(text: string): Uint8Array {
  const bytes = new TextEncoder().encode(text)
  const out = new Uint8Array(bytes.length + 1)
  out.set(bytes)
  return out
}

class NativePty implements PtyBackend {
  private dataListener: ((_chunk: string) => void) | null = null
  private exitListener: ((_code: number | null) => void) | null = null
  private buffered = ''
  private finished = false
  private readonly master: number
  private readonly slave: number
  private readonly pid: number
  private readonly poll: ReturnType<typeof setInterval>
  private readonly readBuf = new Uint8Array(65536)
  private readonly input: Uint8Array[] = []
  private readonly decoder = new TextDecoder('utf-8', { fatal: false })

  get processId(): number | undefined { return this.finished ? undefined : this.pid }

  constructor(private readonly native: NativeShim, options: PtyOptions, shell: string) {
    const { shim } = native
    this.master = shim.harness_open_pty_master()
    if (this.master < 0) throw new Error('posix_openpt failed')
    // Retained for exactly one job: TIOCSWINSZ aims at the slave (macOS/BSD).
    this.slave = shim.harness_open_pty_slave(this.master)
    if (this.slave < 0) {
      native.io.close(this.master)
      throw new Error('pty slave open failed')
    }
    shim.harness_set_winsize(this.slave, options.cols, options.rows, PLATFORM.tiocswinsz)
    shim.harness_set_nonblocking(this.master, PLATFORM.oNonblock)

    // The child gets the server's whole environment with TERM pinned; the
    // buffers must stay referenced across the call, which the locals do.
    const envStrings = Object.entries(shellEnvironment(shell, options))
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => cstr(`${key}=${String(value)}`))
    const envArr = new BigUint64Array([...envStrings.map(b => BigInt(native.ptr(b))), 0n])
    const shellBuf = cstr(shell)
    const cwdBuf = cstr(options.cwd)
    const commandBuf = options.command === undefined ? undefined : cstr(options.command)

    this.pid = shim.harness_spawn_on_pty(this.master, native.ptr(shellBuf), native.ptr(cwdBuf), native.ptr(envArr), PLATFORM.setsidFlag,
      commandBuf ? native.ptr(commandBuf) : null)
    if (this.pid < 0) {
      native.io.close(this.slave)
      native.io.close(this.master)
      throw new Error('posix_spawn on pty failed')
    }

    // One short tick does both jobs: drain the master, reap the child. The
    // drain runs again after an exit is seen, so the shell's last bytes are
    // delivered before the exit is.
    this.poll = setInterval(() => {
      this.flushInput()
      this.drain()
      const code = shim.harness_poll_exit(this.pid)
      if (code >= 0) {
        this.drain()
        this.finish(code)
      }
    }, 15)
  }

  private drain(): void {
    for (;;) {
      const n = Number(this.native.io.read(this.master, this.native.ptr(this.readBuf), 65536n))
      if (n <= 0) return
      const chunk = this.decoder.decode(this.readBuf.subarray(0, n), { stream: true })
      if (this.dataListener) this.dataListener(chunk)
      else this.buffered += chunk
    }
  }

  private finish(code: number | null): void {
    if (this.finished) return
    this.finished = true
    clearInterval(this.poll)
    this.native.io.close(this.slave)
    this.native.io.close(this.master)
    this.exitListener?.(code)
  }

  onData(listener: (chunk: string) => void): void {
    this.dataListener = listener
    if (this.buffered) {
      const held = this.buffered
      this.buffered = ''
      listener(held)
    }
  }

  onExit(listener: (code: number | null) => void): void {
    this.exitListener = listener
  }

  write(data: string): void {
    if (this.finished) return
    this.input.push(new TextEncoder().encode(data))
    this.flushInput()
  }

  // The terminal takes about a kilobyte at a time and the descriptor does not
  // block, so a paste is written in parts. What it refuses now waits for the
  // next tick instead of being lost.
  private flushInput(): void {
    while (this.input.length && !this.finished) {
      const next = this.input[0]!
      const written = Number(this.native.io.write(this.master, this.native.ptr(next), BigInt(next.length)))
      if (written <= 0 && next.length) return
      if (written < next.length) this.input[0] = next.subarray(written)
      else this.input.shift()
    }
  }

  resize(cols: number, rows: number): void {
    if (this.finished) return
    // The kernel raises SIGWINCH at the foreground group itself.
    this.native.shim.harness_set_winsize(this.slave, cols, rows, PLATFORM.tiocswinsz)
  }

  kill(): void {
    this.dataListener = null
    this.exitListener = null
    if (this.finished) return
    try {
      // The child is its own session leader, so its group id is its pid.
      process.kill(-this.pid, 'SIGKILL')
    }
    catch {
      try { process.kill(this.pid, 'SIGKILL') } catch {}
    }
    // The poll keeps running until waitpid reaps — killing must not leave a
    // zombie — and finish() closes the fds then.
  }
}

class ScriptPty implements PtyBackend {
  private readonly child: ChildProcessWithoutNullStreams
  private dataListener: ((_chunk: string) => void) | null = null
  private exitListener: ((_code: number | null) => void) | null = null
  /** Bytes that arrived before anyone listened — the shell's banner races the reply frame. */
  private buffered = ''

  get processId(): number | undefined { return this.child.pid }

  constructor(options: PtyOptions, shell: string) {
    // `"$0"` carries the shell path through untouched, so a path with spaces
    // never meets the shell's word splitter.
    const pipeline = process.platform === 'darwin'
      ? 'cat | exec script -q /dev/null "$0" "$@"'
      : 'cat | exec script -qec "$0" /dev/null'
    const args = options.command === undefined ? [] : ['-c', options.command]
    const argv = process.platform === 'darwin' ? [shell, ...args]
      : [[shell, ...args].map(value => "'" + value.replaceAll("'", "'\\''") + "'").join(' ')]

    this.child = spawn('sh', ['-c', pipeline, ...argv], {
      cwd: options.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      // Its own group, so kill() can take down the whole pipeline — killing
      // only `sh` would orphan `script` and the live shell under it.
      detached: true,
      env: {
        ...shellEnvironment(shell, options),
        COLUMNS: String(options.cols),
        LINES: String(options.rows),
      },
    }) as ChildProcessWithoutNullStreams

    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (chunk: string) => {
      if (this.dataListener) this.dataListener(chunk)
      else this.buffered += chunk
    })
    // script's own diagnostics; the PTY's bytes all arrive on stdout.
    this.child.stderr.resume()
    this.child.on('exit', code => this.exitListener?.(code))
    this.child.on('error', () => this.exitListener?.(null))
  }

  onData(listener: (chunk: string) => void): void {
    this.dataListener = listener
    if (this.buffered) {
      const held = this.buffered
      this.buffered = ''
      listener(held)
    }
  }

  onExit(listener: (code: number | null) => void): void {
    this.exitListener = listener
  }

  write(data: string): void {
    this.child.stdin.write(data)
  }

  resize(): void {
    // script(1) has no way to change the PTY's size after spawn.
  }

  kill(): void {
    this.dataListener = null
    this.exitListener = null
    if (this.child.pid !== undefined) {
      try {
        // The negative pid addresses the process group (see `detached` above).
        process.kill(-this.child.pid, 'SIGKILL')
        return
      }
      catch {
        // The group is already gone — fall through for the direct child.
      }
    }
    this.child.kill()
  }
}

/**
 * The facade the server holds. Construction is synchronous and always
 * succeeds; the backend resolves on the first tick, and anything written or
 * asked before then is queued the way pre-listener output already was.
 */
export class Pty implements PtyBackend {
  private backend: PtyBackend | null = null
  private pendingWrites: string[] = []
  private pendingResize: { cols: number, rows: number } | null = null
  private pendingData: ((_chunk: string) => void) | null = null
  private pendingExit: ((_code: number | null) => void) | null = null
  private killed = false

  /** Which backend actually opened, for doctors and tests: 'native' | 'script'. */
  backendKind: 'native' | 'script' | 'pending' = 'pending'

  get processId(): number | undefined { return this.killed ? undefined : this.backend?.processId }

  constructor(options: PtyOptions) {
    void this.open(options).catch(() => { if (!this.killed) this.pendingExit?.(null) })
  }

  private async open(options: PtyOptions): Promise<void> {
    let backend: PtyBackend | null = null
    const native = await loadNativeShim()
    if (this.killed) return
    if (options.authorized && !options.authorized()) throw new Error('Terminal access changed.')
    const shells = terminalShellCandidates(options)
    if (native) {
      for (const shell of shells) {
        try {
          backend = new NativePty(native, options, shell)
          this.backendKind = 'native'
          break
        }
        catch { /* Try the next executable before changing PTY backends. */ }
      }
    }
    if (!backend) {
      backend = new ScriptPty(options, shells[0]!)
      this.backendKind = 'script'
    }
    if (this.killed) {
      backend.kill()
      return
    }
    this.backend = backend
    if (this.pendingData) backend.onData(this.pendingData)
    if (this.pendingExit) backend.onExit(this.pendingExit)
    if (this.pendingResize) backend.resize(this.pendingResize.cols, this.pendingResize.rows)
    for (const data of this.pendingWrites) backend.write(data)
    this.pendingWrites = []
  }

  onData(listener: (chunk: string) => void): void {
    this.pendingData = listener
    this.backend?.onData(listener)
  }

  onExit(listener: (code: number | null) => void): void {
    this.pendingExit = listener
    this.backend?.onExit(listener)
  }

  write(data: string): void {
    if (this.backend) this.backend.write(data)
    else this.pendingWrites.push(data)
  }

  resize(cols: number, rows: number): void {
    if (this.backend) this.backend.resize(cols, rows)
    else this.pendingResize = { cols, rows }
  }

  kill(): void {
    this.killed = true
    this.pendingData = null
    this.pendingExit = null
    this.backend?.kill()
  }
}
