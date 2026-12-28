import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import process from 'node:process'

const activeChildren = new Set<ReturnType<typeof Bun.spawn>>()
let exitHookRegistered = false

/** How long a stopped command gets to stop what it started itself. */
const STOP_GRACE_MS = 2_000

/** Signal a command and everything it started, which share a process group. */
function stopGroup(pid: number, signal: 'SIGTERM' | 'SIGKILL'): void {
  try { process.kill(-pid, signal) }
  catch {}
}

function trackChild(child: ReturnType<typeof Bun.spawn>): void {
  activeChildren.add(child)
  if (!exitHookRegistered) {
    exitHookRegistered = true
    process.once('exit', () => {
      for (const proc of activeChildren) {
        stopGroup(proc.pid, 'SIGTERM')
      }
      activeChildren.clear()
    })
  }
}

/** This process's environment as it is now, with the places tools are installed on its PATH. */
export function commandEnvironment(): Record<string, string | undefined> {
  return {
    ...process.env,
    PATH: [
      process.env.PATH,
      join(homedir(), '.bun', 'bin'),
      join(homedir(), '.local', 'bin'),
      join(homedir(), '.local/share/pantry/global/bin'),
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
    ].filter(Boolean).join(delimiter),
    GH_PROMPT_DISABLED: '1',
    GIT_TERMINAL_PROMPT: '0',
    NO_COLOR: '1',
  }
}

/**
 * Run a command to its end, its time limit, or until `signal` says to stop.
 *
 * @param args - The command and its arguments
 * @param options - Where and how to run it
 * @returns Its exit code and what it printed
 */
export async function command(args: string[], options: { cwd?: string, env?: Record<string, string | undefined>, timeout?: number, input?: string, signal?: AbortSignal } = {}): Promise<{ code: number, output: string, error: string }> {
  const timeout = options.timeout ?? 20_000
  const child = Bun.spawn(args, {
    cwd: options.cwd,
    env: options.env ?? commandEnvironment(),
    stdin: options.input === undefined ? 'ignore' : Buffer.from(options.input),
    stdout: 'pipe',
    stderr: 'pipe',
    detached: true,
  })
  trackChild(child)
  let stopped: string | undefined
  let killing: ReturnType<typeof setTimeout> | undefined
  const stop = (reason: string): void => {
    if (stopped) return
    stopped = reason
    stopGroup(child.pid, 'SIGTERM')
    killing = setTimeout(() => stopGroup(child.pid, 'SIGKILL'), STOP_GRACE_MS)
  }
  const cancel = (): void => stop('Stopped before it finished.')
  const stopping = setTimeout(() => stop(`Stopped after ${Math.round(timeout / 1000)} seconds.`), timeout)
  options.signal?.addEventListener('abort', cancel, { once: true })
  if (options.signal?.aborted) cancel()
  // Nothing a command left in the background outlives it, or holds its output open.
  const exited = child.exited.finally(() => {
    clearTimeout(stopping)
    clearTimeout(killing)
    options.signal?.removeEventListener('abort', cancel)
    stopGroup(child.pid, 'SIGKILL')
  })
  try {
    const [code, output, error] = await Promise.all([exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    return stopped ? { code: code || 124, output, error: `${error}\n${stopped}`.trimStart() } : { code, output, error }
  }
  finally {
    activeChildren.delete(child)
  }
}
