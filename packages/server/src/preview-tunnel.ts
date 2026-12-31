import type { Socket } from 'node:net'
import { connect, isIP } from 'node:net'
import { isLoopbackHost } from './access'

export const PREVIEW_TUNNEL_FRAME_BYTES = 64 * 1024
export const PREVIEW_TUNNEL_QUEUE_BYTES = 256 * 1024

export interface PreviewForwardInventory {
  status: 'ready' | 'unavailable'
  ports: { port: number, label: string }[]
}

export interface PreviewTunnelTarget {
  deviceId: string
  tokenHash?: string
  workspaceId: number
  sessionId: number
  hostname: string
  port: number
}

interface PreviewTunnelSocket {
  send: (data: Uint8Array) => number
  close: (code?: number, reason?: string) => void
}

export function previewTunnelDestination(address: string): Pick<PreviewTunnelTarget, 'hostname' | 'port'> | undefined {
  const url = URL.parse(address)
  if (!url || url.protocol !== 'http:' || !isLoopbackHost(url.hostname)) return
  const port = Number(url.port || '80')
  const hostname = url.hostname.replace(/^\[|\]$/gu, '')
  if (port > 0 && isIP(hostname)) return { hostname, port }
}

export class PreviewTunnels<Client extends PreviewTunnelSocket> {
  private readonly clients = new Map<Client, { stream: Socket, target: PreviewTunnelTarget }>()

  open(client: Client, target: PreviewTunnelTarget): void {
    if (this.clients.size >= 64) {
      client.close(1013, 'Preview forwarding is busy.')
      return
    }
    const stream = connect({ host: target.hostname, port: target.port, allowHalfOpen: true })
    this.clients.set(client, { stream, target })
    const deadline = setTimeout(() => this.end(client, 1011, 'Preview service did not connect.'), 5000)
    stream.once('connect', () => clearTimeout(deadline))
    stream.once('close', () => {
      clearTimeout(deadline)
      if (this.clients.has(client)) this.end(client, 1000, 'Preview service closed.')
    })
    stream.on('error', () => this.end(client, 1011, 'Preview service is unavailable.'))
    stream.once('end', () => { client.send(new Uint8Array(0)) })
    stream.on('data', (data) => {
      if (typeof data === 'string') {
        this.end(client, 1002, 'Invalid preview response.')
        return
      }
      const queued = client.send(data)
      if (queued < 0) stream.pause()
      else if (!queued) this.end(client, 1013, 'Preview forwarding is busy.')
    })
  }

  write(client: Client, data: string | Uint8Array): void {
    const stream = this.clients.get(client)?.stream
    if (!stream) return
    if (typeof data === 'string' || data.byteLength > PREVIEW_TUNNEL_FRAME_BYTES
      || stream.writableLength + data.byteLength > PREVIEW_TUNNEL_QUEUE_BYTES) {
      this.end(client, 1009, 'Preview forwarding buffer limit.')
      return
    }
    if (data.byteLength === 0) stream.end()
    else if (!stream.writableEnded) stream.write(data)
    else this.end(client, 1002, 'Preview input has closed.')
  }

  drain(client: Client): void {
    this.clients.get(client)?.stream.resume()
  }

  disconnect(client: Client): void {
    const connection = this.clients.get(client)
    if (!connection) return
    this.clients.delete(client)
    connection.stream.destroy()
  }

  endMatching(matches: (target: PreviewTunnelTarget) => boolean, reason: string): void {
    for (const [client, { target }] of this.clients) {
      if (matches(target)) this.end(client, 4001, reason)
    }
  }

  private end(client: Client, code: number, reason: string): void {
    this.disconnect(client)
    try { client.close(code, reason) }
    catch { /* The websocket was already closed. */ }
  }
}
