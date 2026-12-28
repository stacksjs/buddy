import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { firstBuddyFolders, localTokenPath, serve } from '@harness/server'
import { lanAddress } from '../Support/network'
import { stopOnSignal } from '../Support/shutdown'
import { ensureTailscaleHttps, tailscalePort } from '../Support/tailscale'

/**
 * Boot the harness server.
 *
 * Everything that executes anything lives behind this process -- provider
 * processes, git, the filesystem. Clients (desktop, web, this CLI) dispatch
 * commands over the socket and render what comes back.
 */

export default function (cli: CLI) {
  cli
    .command('host:ssh:serve', 'Serve a paired Buddy over an SSH session')
    .alias('harness:ssh:serve')
    .option('--port <port>', 'Loopback port on the SSH host', { default: 3789 })
    .action(async (options: { port?: string | number }) => {
      const port = Number(options.port ?? 3789)
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        console.error('Enter a valid Buddy port.')
        process.exit(1)
      }
      // Avoid starting recovery or rotating the host token when the requested
      // address is already occupied.
      const reservation = Bun.listen({ hostname: '127.0.0.1', port, socket: { data() {} } })
      reservation.stop()
      let host: Awaited<ReturnType<typeof serve>> | undefined
      const stop = stopOnSignal(() => host)
      process.stdin.once('end', stop)
      process.stdin.resume()
      host = await serve({ port, hostname: '127.0.0.1', remote: true, projectTools: { earlier: firstBuddyFolders() } })
      console.log(`Buddy is ready on the SSH host. Pairing code: ${host.access!.openPairing().code}`)
    })

  cli
    .command('host:serve', 'Run the Buddy host')
    .alias('harness:serve')
    .alias('hserve')
    .option('-p, --port [port]', 'Port to listen on', { default: 3789 })
    .option('--host [host]', 'Hostname to bind', { default: '127.0.0.1' })
    .option('--remote', 'Accept paired devices (phones, other machines)', { default: false })
    .option('--tailscale-serve', 'Accept paired devices over private Tailscale HTTPS')
    .option('--tailscale-serve-port <port>', 'Tailscale HTTPS port', { default: 443 })
    .option('--tunnel', 'Also reachable from outside this network, through a relay', { default: false })
    .option('--relay [url]', 'Relay to tunnel through', { default: '' })
    .action(async (options: { port?: number | string, host?: string, remote?: boolean, tailscaleServe?: boolean, tailscaleServePort?: string | number, tunnel?: boolean, relay?: string }) => {
      const port = Number(options.port ?? 3789)
      const hostname = options.host ?? (options.remote ? '0.0.0.0' : '127.0.0.1')
      const remote = options.remote === true || options.tailscaleServe === true

      const host = await serve({
        port,
        hostname,
        remote,
        projectTools: { earlier: firstBuddyFolders() },
        ...(options.tunnel ? { tunnel: options.relay ? { server: options.relay } : true } : {}),
      }).catch((error: unknown) => {
        console.error(error instanceof Error ? error.message : String(error))
        return process.exit(1)
      })
      // Bun keeps the process alive for the listening socket; nothing to await.
      stopOnSignal(() => host)
      const { engine, access, tunnelUrl, server } = host

      const localPort = server.port ?? port
      let tailnet: string | undefined
      if (options.tailscaleServe) {
        try {
          tailnet = await ensureTailscaleHttps(localPort, tailscalePort(options.tailscaleServePort))
        }
        catch (error) {
          console.error(`Tailscale HTTPS unavailable. ${error instanceof Error ? error.message : String(error)}`)
        }
      }

      const shown = options.remote ? (lanAddress() ?? hostname) : hostname
      console.log(`Buddy is listening on http://${shown}:${localPort}`)
      console.log(`  ws        ws://${shown}:${localPort}/ws`)
      console.log(`  health    http://${shown}:${localPort}/health`)
      console.log(`  hydrated  ${engine.current.profiles.size} profile(s), ${engine.current.sessions.size} session(s)`)

      if (access) {
        const { code } = access.openPairing()
        console.log('')
        console.log(`  Remote access is ON. Every connection needs a token, including this machine's.`)
        console.log(`  Local clients read one from ${localTokenPath()}`)
        console.log('')
        if (tailnet) console.log(`  Tailscale HTTPS: ${tailnet}`)
        console.log(`  Pair a phone:  open ${tailnet ?? `http://${shown}:${localPort}`}/ and enter`)
        console.log('')
        console.log(`      ${code}`)
        console.log('')
        console.log(`  The code lasts 5 minutes and works once. For another: ./buddy host:pair`)
        console.log(`  Paired devices: ./buddy host:devices`)
        if (tunnelUrl) {
          console.log('')
          console.log(`  Reachable from anywhere at ${tunnelUrl}`)
          console.log(`  Anyone with that URL reaches the pairing page, and nothing else without a code.`)
        }
      }
    })
}
