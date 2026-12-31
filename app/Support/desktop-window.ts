import type { DesktopSshConnection } from './desktop-ssh'
import type { DesktopStartup } from './desktop-startup'
import type { AppUpdater } from '@buddy/server/app-update'
import type { BuddyCommand } from '@buddy/server/buddy-command'
import type { DesktopTailnetState } from '@buddy/server/direct-environment'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { release } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { setTimeout as pause } from 'node:timers/promises'
import { runningHost } from '@buddy/engine'
import { dataRoot } from '@buddy/server/app-root'
import { desktopSshConnection, openDesktopSsh } from './desktop-ssh'
import { openDesktopSshRoute } from './desktop-ssh-route'
import { openDesktopPreviewRelay } from './desktop-preview-relay'
import { saveDesktopStartup } from './desktop-startup'
import { readDesktopTailnetPort, saveDesktopTailnetPort } from './desktop-tailnet'
import { carryWindowStorage } from './desktop-storage'
import { DB_PATH } from './engine'
import { lanAddress } from './network'
import { openDesktopTailnet } from './tailscale'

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
/** The app's own window, on a host running on this machine. */
function openLocalWindow(craftBin: string, url: string, dimensions: string[], tray: boolean) {
  carryWindowStorage('harness', 'Buddy')
  return openWindow(craftBin, [
    '--url', url,
    '--title', 'Buddy',
    // The menu bar's name (craft v0.0.77+). Before this flag existed the
    // same effect took a symlink with that name in a temp dir, so that
    // NSProcessInfo.processName read right.
    '--app-name', 'Buddy',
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
    child.once('exit', (code, signal) => resolve(interrupted ? 0 : (code ?? (signal ? 1 : 0))))
  }).finally(() => {
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
  })
  return { exited, close, wasInterrupted: () => interrupted }
}

/**
 * Make the window's first page while the window is still opening, so what only
 * the first one needs is ready when the window asks. Returns whether it was
 * made. The window makes the page itself when this could not.
 */
export async function prepareFirstPage(address: string, token?: string): Promise<boolean> {
  try {
    const page = await fetch(address, token ? { headers: { authorization: `Bearer ${token}` } } : undefined)
    await page.arrayBuffer()
    return page.ok
  }
  catch { return false }
}

// Craft reserves this result for the configured native menu action.
const returnFromRemote = 42

function openRemoteWindow(craftBin: string, origin: string, dimensions: string[], canReturn: boolean, environment?: { key: string, label: string }, relayPath?: string) {
  carryWindowStorage('Harness Remote', 'Buddy Remote')
  const storeKey = createHash('sha256').update(environment?.key ?? origin).digest('hex').slice(0, 32)
  return openWindow(craftBin, [
    '--external-webview', `harness-remote-${storeKey}`,
    '--url', origin,
    '--title', `Buddy • ${environment?.label ?? new URL(origin).host}`,
    '--app-name', 'Buddy Remote',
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
    console.log(`SSH connected to ${host}. Enter a pairing code from that Buddy host if prompted.`)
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

export interface DesktopWindowOptions {
  craftBin: string
  port?: number | string
  width?: number | string
  height?: number | string
  tray?: boolean
  remote?: boolean
  /** Open this host instead of one on this machine. */
  startup?: DesktopStartup
  /** `startup` was asked for once, so closing it keeps the saved choice. */
  oneShot?: boolean
  preferencePath: string
  appUpdater?: AppUpdater
  buddyCommand?: BuddyCommand
}

/** Open the window, and keep it on the host the person picks, until it closes. */
export async function runDesktopWindow(options: DesktopWindowOptions): Promise<never> {
  const { craftBin, preferencePath } = options
  const remote = options.remote === true
  let { startup, oneShot = false } = options
  let preparedSsh: { tunnel: Awaited<ReturnType<typeof openDesktopSsh>>, canReturn: boolean } | undefined
  const tailnetPath = join(dataRoot(), 'storage/private/desktop-tailscale')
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
    const { firstBuddyFolders, readLocalToken, serve } = await import('@buddy/server')
    // A background service may already own this database. The window is a
    // client like any other, so show that host rather than fail to start a
    // second one.
    const { host: running } = runningHost(DB_PATH)
    if (running) {
      console.log(`Buddy is already running at ${running.url}. Opening a window on it.`)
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
      projectTools: { earlier: firstBuddyFolders() },
      appUpdater: options.appUpdater,
      buddyCommand: options.buddyCommand,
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
    console.log(`Buddy is running on http://127.0.0.1:${localPort} — ${engine.current.profiles.size} profile(s)`)

    if (access && (remote || tailnet.origin)) {
      const { code } = access.openPairing()
      console.log('')
      const address = tailnet.origin ?? `http://${lanAddress() ?? '127.0.0.1'}:${localPort}`
      console.log(`  Pair a phone: open ${address}/ and enter  ${code}`)
      console.log(`  Five minutes, once. Another: ./buddy host:pair`)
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
    void prepareFirstPage(landing, access?.localToken)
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
}
