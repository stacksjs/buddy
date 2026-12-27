import type { DesktopSshConnection } from '../Support/desktop-ssh'
import type { DesktopStartup } from '../Support/desktop-startup'
import type { DesktopTailnetState } from '@harness/server/direct-environment'
import type { CLI } from '@stacksjs/types'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { homedir, release } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { setTimeout as pause } from 'node:timers/promises'
import { runningHost } from '@harness/engine'
import { directOrigin } from '@harness/server/direct-environment'
import { ExitCode } from '@stacksjs/types'
import { desktopSshConnection, openDesktopSsh, sshDestination, sshHarnessPort, sshProjectPath } from '../Support/desktop-ssh'
import { openDesktopSshRoute } from '../Support/desktop-ssh-route'
import { openDesktopPreviewRelay } from '../Support/desktop-preview-relay'
import { readDesktopStartup, saveDesktopStartup } from '../Support/desktop-startup'
import { readDesktopTailnetPort, saveDesktopTailnetPort } from '../Support/desktop-tailnet'
import { DB_PATH } from '../Support/engine'
import { lanAddress } from '../Support/network'
import { openDesktopTailnet } from '../Support/tailscale'

/**
 * The desktop surface: a Craft window over the same server the web app uses.
 *
 * One process, one execution boundary. The window is a client like any other —
 * it renders the same SSR views and speaks the same socket, so a session
 * started here is visible in a browser and on a phone.
 *
 * `--web-sidebar-material` is the mode stx's sidebar was written for: AppKit
 * draws the real macOS sidebar material and the web UI sits on top of it, so
 * the profile rail gets native translucency without reimplementing the sidebar
 * natively.
 */
function resolveCraft(explicit?: string): string | null {
  const candidates = [
    explicit,
    process.env.CRAFT_BIN,
    join(process.cwd(), 'node_modules/.bin/craft'),
    // The local Zig checkout, which is where the upstream fixes harness
    // depends on (§10) actually live until they ship in a release.
    join(homedir(), 'Documents/Projects/craft/packages/zig/zig-out/bin/craft'),
    join(homedir(), 'Code/Tools/craft/packages/zig/zig-out/bin/craft'),
  ].filter((c): c is string => Boolean(c))
  return candidates.find(c => existsSync(c)) ?? Bun.which('craft')
}

/** The app's own window, on a host running on this machine. */
function openLocalWindow(craftBin: string, url: string, dimensions: string[], tray: boolean) {
  return openWindow(craftBin, [
    '--url', url,
    '--title', 'harness',
    // The menu bar's name (craft v0.0.77+). Before this flag existed the
    // same effect took a symlink named `harness` in a temp dir, so that
    // NSProcessInfo.processName read right.
    '--app-name', 'harness',
    // Keep composer drafts and appearance preferences across app restarts.
    '--persistent-storage',
    // AppKit remembers the frame under this key; width/height below are
    // first-launch defaults, not overrides.
    '--frame-autosave', 'harness',
    ...dimensions,
    // The web UI draws the sidebar; AppKit draws the material behind it.
    '--web-sidebar-material',
    // Matches the aside's width in the view, so the material lines up with
    // the rendered sidebar rather than showing a seam.
    '--web-sidebar-width', '280',
    // The full bridge — and with it tray polling — is gated on this flag
    // host-side, so asking for a tray also turns on the surface that
    // drives it.
    ...(tray ? ['--system-tray'] : []),
  ])
}

function openWindow(craftBin: string, args: string[]) {
  const child = spawn(craftBin, args, {
    stdio: 'inherit',
    // Keep the window in its own process group.
    detached: true,
  })
  let interrupted = false
  const close = () => { child.kill() }
  const interrupt = () => {
    interrupted = true
    close()
  }
  process.once('SIGINT', interrupt)
  process.once('SIGTERM', interrupt)
  const exited = new Promise<number>((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => resolve(interrupted ? 0 : (code ?? (signal ? ExitCode.FatalError : 0))))
  }).finally(() => {
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
  })
  return { exited, close, wasInterrupted: () => interrupted }
}

// Craft reserves this result for the configured native menu action.
const returnFromRemote = 42

function openRemoteWindow(craftBin: string, origin: string, dimensions: string[], canReturn: boolean, environment?: { key: string, label: string }, relayPath?: string) {
  const storeKey = createHash('sha256').update(environment?.key ?? origin).digest('hex').slice(0, 32)
  return openWindow(craftBin, [
    '--external-webview', `harness-remote-${storeKey}`,
    '--url', origin,
    '--title', `Harness • ${environment?.label ?? new URL(origin).host}`,
    '--app-name', 'Harness Remote',
    '--frame-autosave', 'harness-remote',
    ...(canReturn ? ['--external-return-label', 'Open Local Environment'] : []),
    ...(relayPath ? ['--external-cookie-relay', relayPath, 'harness_token'] : []),
    ...dimensions,
  ])
}

function checkRemoteWindow(craftBin: string) {
  if (process.platform !== 'darwin' || Number.parseInt(release(), 10) < 23) throw new Error('Isolated Craft desktop connections require macOS 14 or later.')
  // Older Craft binaries ignore unknown switches.
  const help = spawnSync(craftBin, ['--help'], { encoding: 'utf8', timeout: 5000 })
  if (help.status !== 0 || !/^\s*--external-webview <NAME>/mu.test(help.stdout))
    throw new Error('Set CRAFT_BIN to a Craft build that supports --external-webview.')
  return {
    canReturn: /^\s*--external-return-label <LABEL>/mu.test(help.stdout),
    canRelay: /^\s*--external-cookie-relay <SOCKET> <COOKIE>/mu.test(help.stdout),
  }
}

async function runDirectWindow(craftBin: string, origin: string, dimensions: string[], capabilities: ReturnType<typeof checkRemoteWindow>) {
  const relay = capabilities.canRelay && origin.startsWith('https://')
    ? await openDesktopPreviewRelay(origin).catch((error) => {
        console.error('Could not start the desktop preview relay.', error instanceof Error ? error.message : error)
        return undefined
      })
    : undefined
  try {
    return await openRemoteWindow(craftBin, origin, dimensions, capabilities.canReturn, undefined, relay?.path).exited
  }
  finally { await relay?.close() }
}

async function runSshWindow(
  craftBin: string,
  connection: DesktopSshConnection,
  dimensions: string[],
  canReturn: boolean,
  prepared?: Awaited<ReturnType<typeof openDesktopSsh>>,
): Promise<number> {
  const { host, port, project } = connection
  const controller = new AbortController()
  const { signal } = controller
  const interrupt = () => controller.abort()
  process.once('SIGINT', interrupt)
  process.once('SIGTERM', interrupt)
  let tunnel = prepared
  let route: Awaited<ReturnType<typeof openDesktopSshRoute>> | undefined
  let windowOpened = false
  try {
    tunnel ??= await openDesktopSsh(host, port, signal, project)
    route = await openDesktopSshRoute()
    signal.throwIfAborted()
    route.setTunnel(tunnel.origin)
    console.log(`SSH connected to ${host}. Enter a pairing code from that Harness host if prompted.`)
    const window = openRemoteWindow(craftBin, route.origin, dimensions, canReturn, { key: `ssh:${host}:${port}`, label: host })
    windowOpened = true
    const exited = window.exited.finally(interrupt)
    void exited.catch(() => {})
    const cancelled = new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))

    while (!signal.aborted) {
      await Promise.race([tunnel.exited, cancelled])
      route.setTunnel()
      await tunnel.close()
      if (signal.aborted) break

      console.log(`SSH connection to ${host} dropped. Reconnecting…`)
      let delay = 500
      while (!signal.aborted) {
        try {
          await pause(delay, undefined, { signal })
          tunnel = await openDesktopSsh(host, port, signal, project)
          if (signal.aborted) break
          route.setTunnel(tunnel.origin)
          console.log(`SSH reconnected to ${host}.`)
          break
        }
        catch (error) {
          if (signal.aborted) break
          if (delay === 500)
            console.error(error instanceof Error ? error.message : String(error))
          delay = Math.min(15_000, delay * 2)
        }
      }
    }
    return await exited
  }
  catch (error) {
    if (!signal.aborted || windowOpened) throw error
    return 0
  }
  finally {
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
    await route?.close()
    await tunnel?.close()
  }
}

export default function (cli: CLI) {
  cli
    .command('harness:desktop', 'Open the harness desktop window')
    .option('-p, --port [port]', 'Port for the embedded server', { default: 3789 })
    .option('--craft [path]', 'Path to the craft binary', { default: '' })
    .option('--width [width]', 'Window width', { default: 1280 })
    .option('--height [height]', 'Window height', { default: 820 })
    .option('--tray', 'Show a system tray icon', { default: false })
    .option('--remote', 'Also accept paired devices, so a phone can drive this window', { default: false })
    .option('--connect <origin>', 'Open an existing host in an isolated desktop window')
    .option('--ssh <host>', 'Connect to a Harness server through an OpenSSH host or alias')
    .option('--ssh-project <path>', 'Installed Harness project on the SSH host to start if needed')
    .option('--ssh-harness-port <port>', 'Harness server port on the SSH host', { default: 3789 })
    .option('--local', 'Clear the saved remote address and start the local environment', { default: false })
    .action(async (options: { port?: number | string, craft?: string, width?: number, height?: number, tray?: boolean, remote?: boolean, connect?: string, local?: boolean, ssh?: string, sshProject?: string, sshHarnessPort?: string | number }) => {
      const remote = options.remote === true
      const address = directOrigin(options.connect)
      const sshHost = sshDestination(options.ssh)
      const sshPort = sshHarnessPort(options.sshHarnessPort ?? 3789)
      const sshProject = sshProjectPath(options.sshProject)
      if (options.sshProject !== undefined && (!sshHost || !sshProject)) {
        console.error('Use --ssh-project with --ssh and an absolute project path on the remote host.')
        process.exit(ExitCode.FatalError)
      }
      if (options.ssh !== undefined && (!sshHost || !sshPort || options.connect !== undefined || options.local || remote || options.tray)) {
        console.error('Enter an OpenSSH host or alias and a valid Harness port. Use --ssh on its own.')
        process.exit(ExitCode.FatalError)
      }
      const preferencePath = process.env.HARNESS_DESKTOP_STARTUP_FILE || join(process.cwd(), 'storage/private/desktop-startup')
      if (options.local && options.connect !== undefined) {
        console.error('Choose either --local or --connect.')
        process.exit(ExitCode.FatalError)
      }
      if (options.connect !== undefined && !address) {
        console.error('Enter an HTTP or HTTPS address such as https://harness.example.com. Enter the pairing code in the window.')
        process.exit(ExitCode.FatalError)
      }
      if (options.local) await rm(preferencePath, { force: true })
      const explicit: DesktopStartup | undefined = sshHost && sshPort
        ? { kind: 'ssh', host: sshHost, port: sshPort, project: sshProject }
        : address ? { kind: 'direct', origin: address } : undefined
      let startup = explicit ?? await readDesktopStartup(preferencePath)
      let oneShot = Boolean(explicit)
      let preparedSsh: { tunnel: Awaited<ReturnType<typeof openDesktopSsh>>, canReturn: boolean } | undefined
      if (startup && (remote || options.tray)) {
        console.error('Use --local to start a host with --remote or --tray.')
        process.exit(ExitCode.FatalError)
      }
      const craftBin = resolveCraft(options.craft || undefined)

      if (!craftBin) {
        console.error('Could not find the craft binary.')
        console.error('Build it with `cd ~/Code/Tools/craft/packages/zig && zig build`, or set CRAFT_BIN.')
        process.exit(ExitCode.FatalError)
      }

      const tailnetPath = join(process.cwd(), 'storage/private/desktop-tailscale')
      let reopenAccess = false
      const dimensions = ['--width', String(options.width ?? 1280), '--height', String(options.height ?? 820)]
      for (;;) {
        if (startup) {
          const capabilities = preparedSsh ? { canReturn: preparedSsh.canReturn, canRelay: false } : checkRemoteWindow(craftBin)
          const code = startup.kind === 'ssh'
            ? await runSshWindow(craftBin, startup, dimensions, capabilities.canReturn, preparedSsh?.tunnel)
            : await runDirectWindow(craftBin, startup.origin, dimensions, capabilities)
          preparedSsh = undefined
          if (!capabilities.canReturn || code !== returnFromRemote) process.exit(code)
          if (!oneShot) await rm(preferencePath, { force: true })
          oneShot = false
          startup = undefined
        }

        const port = Number(options.port ?? 3789)
        const tailnet: DesktopTailnetState = {}
        if (process.platform === 'darwin') {
          try { tailnet.port = await readDesktopTailnetPort(tailnetPath) }
          catch { tailnet.error = 'The saved Tailscale port is invalid. Choose a port to save it again.' }
        }
        const { readLocalToken, serve } = await import('@harness/server')
        // A background service may already own this database. The window is a
        // client like any other, so show that host rather than fail to start a
        // second one.
        const { host: running } = runningHost(DB_PATH)
        if (running) {
          console.log(`Harness is already running at ${running.url}. Opening a window on it.`)
          const token = await readLocalToken()
          process.exit(await openLocalWindow(craftBin, `${running.url}/${token ? `?token=${token}` : ''}`, dimensions, options.tray === true).exited)
        }
        let window: ReturnType<typeof openWindow> | undefined
        let destination: DesktopStartup | undefined
        const localLifetime = new AbortController()
        let sshSwitch: Promise<void> | undefined
        let restarting = false
        let restartForTailnet = false
        let restartTimer: ReturnType<typeof setTimeout> | undefined
        const { server, engine, access, markWindowSpawned, stop } = await serve({
          port,
          remote: remote || tailnet.port !== undefined,
          desktopTailnet: process.platform === 'darwin' ? {
            status: () => ({ ...tailnet }),
            configure: async (httpsPort) => {
              if (restarting || !window) throw new Error('The desktop window is restarting.')
              restarting = true
              try {
                await saveDesktopTailnetPort(tailnetPath, httpsPort)
                restartForTailnet = true
                restartTimer = setTimeout(() => window?.close(), 250)
              }
              catch (error) {
                restarting = false
                throw error
              }
            },
          } : undefined,
          craftExecutable: craftBin,
          switchDesktopEnvironment: process.platform === 'darwin' ? async (target) => {
            if (restarting || !window) throw new Error('The desktop window is restarting.')
            restarting = true
            try {
              checkRemoteWindow(craftBin)
              await saveDesktopStartup(preferencePath, { kind: 'direct', origin: target })
              destination = { kind: 'direct', origin: target }
              restartTimer = setTimeout(() => window?.close(), 250)
            }
            catch (error) {
              restarting = false
              throw error
            }
          } : undefined,
          switchDesktopSsh: process.platform === 'darwin' ? (input, requestSignal) => {
            const target = desktopSshConnection(input)
            if (!target) throw new Error('Enter an OpenSSH host or alias, a valid port, and an absolute project path if needed.')
            if (restarting || !window) throw new Error('The desktop window is restarting.')
            restarting = true
            const signal = AbortSignal.any([requestSignal, localLifetime.signal])
            sshSwitch = (async () => {
              let tunnel: Awaited<ReturnType<typeof openDesktopSsh>> | undefined
              try {
                const { canReturn } = checkRemoteWindow(craftBin)
                tunnel = await openDesktopSsh(target.host, target.port, signal, target.project)
                signal.throwIfAborted()
                await saveDesktopStartup(preferencePath, target)
                preparedSsh = { tunnel, canReturn }
                destination = target
                restartTimer = setTimeout(() => window?.close(), 250)
              }
              catch (error) {
                await tunnel?.close()
                restarting = false
                throw error
              }
            })()
            return sshSwitch
          } : undefined,
          // Bound to every interface only when there is something to let in.
          ...(remote ? { hostname: '0.0.0.0' } : {}),
        })
        const localPort = server.port ?? port
        let tailnetRoute: Awaited<ReturnType<typeof openDesktopTailnet>> | undefined
        if (tailnet.port !== undefined) {
          const interruptRouteStart = () => localLifetime.abort()
          process.once('SIGINT', interruptRouteStart)
          process.once('SIGTERM', interruptRouteStart)
          try {
            tailnetRoute = await openDesktopTailnet(localPort, tailnet.port, localLifetime.signal)
            tailnet.origin = tailnetRoute.origin
            void tailnetRoute.exited.then(() => {
              tailnet.origin = undefined
              tailnet.error = 'The Tailscale route closed. Enable it again to reconnect.'
            })
          }
          catch (error) {
            tailnet.error = error instanceof Error ? error.message : String(error)
          }
          finally {
            process.off('SIGINT', interruptRouteStart)
            process.off('SIGTERM', interruptRouteStart)
          }
          if (localLifetime.signal.aborted) {
            await stop()
            await tailnetRoute?.close()
            process.exit(0)
          }
        }
        console.log(`harness server on http://127.0.0.1:${localPort} — ${engine.current.profiles.size} profile(s)`)

        if (access && (remote || tailnet.origin)) {
          const { code } = access.openPairing()
          console.log('')
          const address = tailnet.origin ?? `http://${lanAddress() ?? '127.0.0.1'}:${localPort}`
          console.log(`  Pair a phone: open ${address}/ and enter  ${code}`)
          console.log(`  Five minutes, once. Another: ./buddy harness:pair`)
        }

        // Marked immediately before the spawn, so the reported cold start covers
        // the window and its page — not this command's own startup, which the
        // user pays once and which tells us nothing about page weight.
        const landing = `http://127.0.0.1:${localPort}${reopenAccess ? '/settings/access' : '/'}`
        reopenAccess = false
        markWindowSpawned()
        // The window authenticates through a one-time token in the URL; the
        // server swaps it for a cookie and redirects, so it does not linger.
        window = openLocalWindow(craftBin, access ? `${landing}?token=${access.localToken}` : landing, dimensions, options.tray === true)
        let code: number
        try {
          code = await window.exited
        }
        finally {
          clearTimeout(restartTimer)
          localLifetime.abort()
          await stop()
          await tailnetRoute?.close()
          await sshSwitch?.catch(() => {})
        }
        if (restartForTailnet && !window.wasInterrupted()) {
          reopenAccess = true
          continue
        }
        if (!destination || window.wasInterrupted()) {
          await preparedSsh?.tunnel.close()
          process.exit(code)
        }
        startup = destination
      }
    })
}
