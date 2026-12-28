import { existsSync } from 'node:fs'
import { release } from 'node:os'
import { win32 } from 'node:path'
import process from 'node:process'

export interface SleepInhibitor {
  exited: Promise<number>
  release: () => void
}

export type LaunchSleepInhibitor = () => SleepInhibitor

// The pipe ties the Windows assertion to the host's lifetime, including WSL.
const windowsInhibitor = `
$ErrorActionPreference = 'Stop'
Add-Type -Name Power -Namespace Harness -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);'
if ([Harness.Power]::SetThreadExecutionState([uint32]2147483649) -eq 0) { exit 1 }
[void][Console]::In.ReadToEnd()
`

export function hostSleepInhibitor(): LaunchSleepInhibitor | undefined {
  const platform = process.platform
  const wsl = platform === 'linux' && /microsoft/i.test(release())
  let command: [string, ...string[]]
  if (platform === 'darwin') {
    command = ['/usr/bin/caffeinate', '-i', '-w', String(process.pid)]
  }
  else if (platform === 'win32' || wsl) {
    const powershell = wsl
      ? Bun.which('powershell.exe')
      : win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    if (!powershell) return
    command = [powershell, '-NoProfile', '-NonInteractive', '-Command', windowsInhibitor]
  }
  else if (platform === 'linux') {
    const holdUntilPipeCloses = '/usr/bin/cat'
    if (!existsSync(holdUntilPipeCloses)) return
    command = ['/usr/bin/systemd-inhibit', '--what=sleep', '--who=Harness', '--why=Agents are working', '--mode=block', holdUntilPipeCloses]
  }
  else {
    return
  }
  if (!existsSync(command[0])) return

  return () => {
    const child = Bun.spawn(command, { env: process.env, stdin: platform === 'darwin' ? 'ignore' : 'pipe', stdout: 'ignore', stderr: 'ignore' })
    child.unref()
    return {
      exited: child.exited,
      release() {
        if (child.stdin) child.stdin.end()
        else child.kill()
      },
    }
  }
}

/** One assertion per host, with a short grace between consecutive turns. */
export function keepAwake(launch: LaunchSleepInhibitor | undefined, graceMs = 60_000) {
  let held: SleepInhibitor | undefined
  let releaseTimer: ReturnType<typeof setTimeout> | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let wanted = false
  let retryMs = 5_000

  function releaseHold(): void {
    clearTimeout(releaseTimer)
    releaseTimer = undefined
    const previous = held
    held = undefined
    try { previous?.release() }
    catch { /* The child may have exited before its promise ran. */ }
  }

  function retry(): void {
    if (!wanted) return
    console.warn('[keep awake] Could not hold the host sleep inhibitor. Retrying while agents are working.')
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      acquire()
    }, retryMs)
    retryTimer.unref()
    retryMs = Math.min(retryMs * 2, 600_000)
  }

  function acquire(): void {
    if (!launch || held || retryTimer || !wanted) return
    try {
      const current = launch()
      held = current
      const lost = () => {
        if (held !== current) return
        held = undefined
        retry()
      }
      void current.exited.then(lost, lost)
    }
    catch {
      retry()
    }
  }

  return (enabled: boolean, working: boolean): void => {
    wanted = enabled && working
    if (wanted) {
      clearTimeout(releaseTimer)
      releaseTimer = undefined
      acquire()
      return
    }

    clearTimeout(retryTimer)
    retryTimer = undefined
    retryMs = 5_000
    if (!enabled) releaseHold()
    else if (held && !releaseTimer) {
      releaseTimer = setTimeout(releaseHold, graceMs)
      releaseTimer.unref()
    }
  }
}
