import { createServer } from 'node:http'
import { connect } from 'node:net'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { previewTunnelDestination } from './preview-tunnel'

const maxPreviewConnections = 16

/** Chromium sends WebSocket upgrades through an HTTP CONNECT tunnel. */
export async function openPreviewBrowserProxy(destination: URL, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  const target = previewTunnelDestination(destination.href)
  if (!target) throw new Error('Invalid preview listener.')
  const authority = `${destination.hostname}:${target.port}`
  const clients = new Set<Duplex>()
  const server = createServer((_request, response) => response.writeHead(403).end())
  server.on('connect', (request, client, head) => {
    if (signal.aborted || request.url !== authority || clients.size >= maxPreviewConnections) {
      client.destroy()
      return
    }
    clients.add(client)
    const upstream = connect(target)
    const timeout = setTimeout(() => upstream.destroy(), 5000)
    const close = () => {
      clearTimeout(timeout)
      clients.delete(client)
      client.destroy()
      upstream.destroy()
    }
    client.once('close', close)
    client.on('error', close)
    upstream.once('close', close)
    upstream.on('error', close)
    upstream.once('connect', () => {
      clearTimeout(timeout)
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) upstream.write(head)
      client.pipe(upstream).pipe(client)
    })
  })
  const stop = () => {
    server.close()
    for (const client of clients) client.destroy()
  }
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    signal.throwIfAborted()
    signal.addEventListener('abort', stop, { once: true })
    server.unref()
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }
  catch (error) {
    stop()
    throw error
  }
}
