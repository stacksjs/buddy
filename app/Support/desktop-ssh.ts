import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { isIPv6 } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { setTimeout as pause } from 'node:timers/promises'
import { environmentProbePath } from '@harness/server/direct-environment'

export function sshDestination(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 255 || /[\s\x00-\x1f]/u.test(value)) return
  const match = /^(?:([a-z0-9_][a-z0-9_.-]*)@)?(.+)$/iu.exec(value)
  const host = match?.[2]
  if (host && (/^[a-z0-9_][a-z0-9_.-]*$/iu.test(host) || isIPv6(host))) return value
}

export function sshHarnessPort(value: unknown): number | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return
  if (!/^\d{1,5}$/u.test(String(value))) return
  const port = Number(value)
  if (port > 0 && port <= 65535) return port
}

export function sshProjectPath(value: unknown): string | undefined {
  if (typeof value === 'string' && value.startsWith('/') && !/[\0\r\n]/u.test(value)) return value
}

export interface DesktopSshConnection {
  kind: 'ssh'
  host: string
  port: number
  project?: string
}

export function desktopSshConnection(value: unknown): DesktopSshConnection | undefined {
  if (!value || typeof value !== 'object' || !('host' in value)) return
  const host = sshDestination(value.host)
  const port = sshHarnessPort('port' in value ? value.port : 3789)
  const rawProject = 'project' in value ? value.project : undefined
  const project = sshProjectPath(rawProject)
  if (!host || !port || (rawProject !== undefined && !project)) return
  return { kind: 'ssh', host, port, ...(project && { project }) }
}

function remoteHarnessCommand(path: string, port: number): string {
  const directory = Buffer.from(path).toString('base64')
  // The login shell only parses a fixed POSIX script and plain arguments.
  // Decode the path inside /bin/sh so quotes in it never reach that shell.
  // Its first name, because the other computer may run an older version. Newer ones answer to it too.
  return `/bin/sh -c 'root=$(printf %s "$1" | base64 -d) && cd "$root" && exec ./buddy harness:ssh:serve --port "$2"' harness ${directory} ${port}`
}

async function configuredControl(ssh: string, host: string, signal: AbortSignal): Promise<string | undefined> {
  const query = Bun.spawn([ssh, '-G', '-T', '--', host], {
    stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', signal, timeout: 4000,
  })
  const [config, code] = await Promise.all([new Response(query.stdout).text(), query.exited])
  signal.throwIfAborted()
  if (code !== 0) return
  const control = /^controlpath (.+)$/mu.exec(config)?.[1]
  return control && control !== 'none' ? control : undefined
}

function controlCommand(ssh: string, control: string, host: string, command: 'check' | 'forward' | 'cancel', forward?: string, signal?: AbortSignal) {
  // Operate on a resolved control socket without inheriting any forwarding
  // directives from the user's SSH configuration.
  return Bun.spawn([ssh, '-F', '/dev/null', '-S', control, '-O', command, ...(forward ? ['-L', forward] : []), '--', host], {
    stdin: 'ignore', stdout: 'ignore', stderr: command === 'check' ? 'pipe' : 'ignore', signal, timeout: 4000,
  })
}

async function masterIdentity(ssh: string, control: string, host: string, signal?: AbortSignal): Promise<string | undefined> {
  const check = controlCommand(ssh, control, host, 'check', undefined, signal)
  const [output, code] = await Promise.all([new Response(check.stderr).text(), check.exited])
  if (code === 0) return /\(pid=(\d+)\)/u.exec(output)?.[1]
}

export async function openDesktopSsh(host: string, remotePort: number, signal: AbortSignal, project?: string) {
  const executable = Bun.which('ssh', { PATH: process.env.PATH })
  if (!executable) throw new Error('Install OpenSSH to connect to a Buddy host over SSH.')
  const ssh = executable
  signal.throwIfAborted()

  let control = await configuredControl(ssh, host, signal)
  const sharedPid = control ? await masterIdentity(ssh, control, host, signal) : undefined
  signal.throwIfAborted()

  let directory: string | undefined
  let master: Bun.Subprocess | undefined
  let remoteHost: { stdin: { end: () => unknown }, exited: Promise<number>, exitCode: number | null, kill: () => unknown } | undefined
  let forward: string | undefined
  let closed: Promise<void> | undefined
  const watch = new AbortController()

  function close(): Promise<void> {
    return closed ??= (async () => {
      watch.abort()
      try {
        if (remoteHost && remoteHost.exitCode === null) {
          remoteHost.stdin.end()
          await Promise.race([remoteHost.exited, Bun.sleep(1500)])
        }
      }
      finally {
        if (master) {
          master.kill()
          await master.exited
        }
        else if (sharedPid && control && forward && await masterIdentity(ssh, control, host).catch(() => undefined) === sharedPid) {
          // A shared master can have other clients and forwards. Cancel only
          // the listener we added, and only on the master that acknowledged it.
          await controlCommand(ssh, control, host, 'cancel', forward).exited
        }
        if (remoteHost?.exitCode === null) remoteHost.kill()
        await remoteHost?.exited
        if (directory) await rm(directory, { recursive: true, force: true })
      }
    })()
  }

  try {
    if (!sharedPid) {
      directory = await mkdtemp(join(tmpdir(), 'hssh-'))
      control = join(directory, 'ctl')
      const errorLog = join(directory, 'ssh.log')
      master = Bun.spawn([ssh, '-M', '-S', control, '-E', errorLog, '-N', '-T', '-a', '-x',
        '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=8',
        '-o', 'ClearAllForwardings=yes', '-o', 'ControlPersist=no', '-o', 'ForkAfterAuthentication=no',
        '-o', 'PermitLocalCommand=no', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=2',
        '--', host], { stdin: 'ignore', stdout: 'ignore', stderr: 'inherit' })

      const deadline = Date.now() + 12_000
      let connected = false
      while (Date.now() < deadline && master.exitCode === null) {
        signal.throwIfAborted()
        if (await masterIdentity(ssh, control, host, signal)) {
          connected = true
          break
        }
        await pause(150, undefined, { signal })
      }
      if (!connected) {
        const detail = (await readFile(errorLog, 'utf8').catch(() => '')).trim()
        throw new Error('SSH could not connect. Verify the host key and sign in with OpenSSH first.' + (detail ? '\n' + detail : ''))
      }
    }
    if (!control) throw new Error('Could not locate the OpenSSH control socket.')
    const socket = control
    signal.throwIfAborted()

    const reservation = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
    const port = reservation.port
    reservation.stop()
    const requestedForward = `127.0.0.1:${port}:127.0.0.1:${remotePort}`
    // Wait for an acknowledgement even if the caller cancels. When borrowing
    // a shared master the acknowledged listener belongs to this call to close.
    if (await controlCommand(ssh, socket, host, 'forward', requestedForward).exited !== 0)
      throw new Error('SSH could not open the local Buddy forward.')
    forward = requestedForward
    signal.throwIfAborted()

    const origin = `http://127.0.0.1:${port}`
    async function hostReady() {
      const response = await fetch(origin + environmentProbePath, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
        redirect: 'error',
        headers: { connection: 'close' },
      }).catch(() => null)
      signal.throwIfAborted()
      return response?.status === 204 && response.headers.get('x-harness-route-ready') === '1'
    }

    let ready = await hostReady()
    if (!ready && project && (master?.exitCode ?? null) === null) {
      remoteHost = Bun.spawn([ssh, '-F', '/dev/null', '-S', socket, '-o', 'ControlMaster=no',
        '-o', 'ProxyCommand=false', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
        '-o', 'StdinNull=no', '-o', 'ForkAfterAuthentication=no', '-o', 'ClearAllForwardings=yes',
        '-T', '-a', '-x', '--', host, remoteHarnessCommand(project, remotePort)], {
        stdin: 'pipe', stdout: 'inherit', stderr: 'inherit',
      })
      const startDeadline = Date.now() + 65_000
      while (!ready && Date.now() < startDeadline && remoteHost.exitCode === null && (master?.exitCode ?? null) === null) {
        await pause(650, undefined, { signal })
        ready = await hostReady()
      }
    }
    if (!ready || (master?.exitCode ?? null) !== null || (sharedPid && await masterIdentity(ssh, socket, host, signal) !== sharedPid))
      throw new Error(`Start a Buddy server with pairing enabled on the SSH host at port ${remotePort}, or provide an installed Buddy project with --ssh-project.`)

    const exited = master?.exited ?? (async () => {
      while (!watch.signal.aborted) {
        await pause(1500, undefined, { signal: watch.signal }).catch(() => {})
        if (watch.signal.aborted) break
        if (await masterIdentity(ssh, socket, host, watch.signal).catch(() => undefined) !== sharedPid) return 1
      }
      return 0
    })()
    return { origin, close, exited }
  }
  catch (error) {
    await close()
    throw error
  }
}
