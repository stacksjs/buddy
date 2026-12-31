import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { isLoopbackHost, readLocalToken } from '@harness/server'
import { hostOrigin } from '../Support/engine'
import { listPreviewForwards, openPreviewForward, pairPreviewForward, previewHost } from '../Support/preview-forward'

export default function (cli: CLI) {
  cli.command('host:forward <session> [port]', 'List preview ports or forward one to this machine')
    .alias('harness:forward')
    .option('--url <url>', 'Buddy host origin (default: the host running here)')
    .option('--local-port <port>', 'Local port, or 0 to select a free port', { default: '0' })
    .option('--token-file <path>', 'File containing an existing Buddy device token')
    .option('--pair', 'Enter a one-time code from the Buddy host')
    .option('--pick', 'Choose a port from the discovered list')
    .action(async (session: string, port: string | undefined, options: { url?: string, localPort: string, tokenFile?: string, pair?: boolean, pick?: boolean }) => {
      try {
        const origin = previewHost(options.url ?? hostOrigin())
        if (options.tokenFile && options.pair) throw new Error('Choose either --pair or --token-file.')
        if (port !== undefined && options.pick) throw new Error('Omit the port to use --pick.')
        const token = options.pair ? await pairPreviewForward(origin, prompt('Buddy pairing code') ?? '')
          : options.tokenFile || isLoopbackHost(new URL(origin).hostname) ? await readLocalToken(options.tokenFile) : null
        if (!token) throw new Error('Use --pair or provide a Buddy token file.')
        let selectedPort = port
        if (selectedPort === undefined) {
          const inventory = await listPreviewForwards({ origin, sessionId: Number(session), token })
          if (inventory.status === 'unavailable') throw new Error('Preview discovery is unavailable on this host.')
          if (!inventory.ports.length) {
            console.log('No running dev server in this thread.')
            return
          }
          for (const entry of inventory.ports) {
            // Remote process labels can contain terminal escape characters.
            // eslint-disable-next-line no-control-regex
            console.log(`${entry.port}\t${entry.label.replace(/[\u0000-\u001f\u007f-\u009f]/gu, '')}`)
          }
          if (!options.pick) return
          selectedPort = prompt('Port to forward (Enter to cancel)')?.trim()
          if (!selectedPort) return
          if (!inventory.ports.some(entry => String(entry.port) === selectedPort)) throw new Error('Choose a port from the discovered list.')
        }
        const forward = await openPreviewForward({ origin, sessionId: Number(session), port: Number(selectedPort), token, localPort: Number(options.localPort) })
        console.log(`Forwarding thread ${session} port ${selectedPort} at ${forward.url}. Press Ctrl+C to stop.`)
        const stop = async () => {
          process.removeListener('SIGINT', stop)
          process.removeListener('SIGTERM', stop)
          await forward.close()
        }
        process.once('SIGINT', stop)
        process.once('SIGTERM', stop)
      }
      catch (error) {
        console.error(error instanceof Error ? error.message : String(error))
        process.exitCode = 1
      }
    })
}
