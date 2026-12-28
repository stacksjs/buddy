import type { AddressInfo, Socket } from 'node:net'
import type { PreviewForwardInventory } from '@harness/server'
import { createServer } from 'node:net'
import { isLoopbackHost, PREVIEW_TUNNEL_FRAME_BYTES, PREVIEW_TUNNEL_QUEUE_BYTES } from '@harness/server'
import { directOrigin } from '@harness/server/direct-environment'

export function previewHost(value: string): string {
  const origin = directOrigin(value)
  if (!origin) throw new Error('Enter a Buddy host origin without a path.')
  const url = new URL(origin)
  if (url.protocol !== 'https:' && !isLoopbackHost(url.hostname))
    throw new Error('Use HTTPS or a loopback SSH connection to forward a preview.')
  return origin
}

export async function pairPreviewForward(origin: string, code: string): Promise<string> {
  const response = await fetch(previewHost(origin) + '/pair', {
    method: 'POST',
    body: new URLSearchParams({ code, name: 'Buddy port forward' }),
    redirect: 'manual',
    signal: AbortSignal.timeout(5000),
  })
  const token = /^harness_token=([^;]+)/u.exec(response.headers.get('set-cookie') ?? '')?.[1]
  if (response.status !== 303 || !token) throw new Error('Pairing failed. Create a fresh code on the Buddy host.')
  return decodeURIComponent(token)
}

function previewTunnelUrl(origin: string, sessionId: number): URL {
  if (!Number.isSafeInteger(sessionId) || sessionId < 1) throw new Error('Enter a valid thread ID.')
  return new URL(`/s/${sessionId}/preview-tunnel`, previewHost(origin))
}

export class PreviewForwardInventoryError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

export async function listPreviewForwards(options: { origin: string, sessionId: number, token: string }): Promise<PreviewForwardInventory> {
  const response = await fetch(previewTunnelUrl(options.origin, options.sessionId), {
    headers: { authorization: `Bearer ${options.token}` },
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  })
  if (response.status === 401 || response.status === 403)
    throw new PreviewForwardInventoryError(response.status, 'Pair with the Buddy host to list preview ports.')
  if (response.status === 404)
    throw new PreviewForwardInventoryError(404, 'The thread is unavailable for forwarding. Check the thread ID and project trust.')
  if (!response.ok) throw new Error('The Buddy host could not list preview ports.')
  return await response.json() as PreviewForwardInventory
}

export async function openPreviewForward(options: { origin: string, sessionId: number, port: number, token: string, localPort?: number }) {
  const { sessionId, port, token, localPort = 0 } = options
  const url = previewTunnelUrl(options.origin, sessionId)
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !Number.isInteger(localPort) || localPort < 0 || localPort > 65535)
    throw new Error('Enter valid port numbers.')
  url.searchParams.set('port', String(port))
  const headers = { authorization: `Bearer ${token}` }
  const probe = await fetch(url, { redirect: 'error', headers, signal: AbortSignal.timeout(5000) })
  if (probe.status !== 204) {
    const error = await probe.json().catch(() => null) as { error?: string } | null
    throw new Error(error?.error || 'The Buddy host refused the preview forward. Check the pairing and project trust.')
  }
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'

  const clients = new Set<Socket>()
  const listener = createServer({ allowHalfOpen: true }, (local) => {
    if (clients.size >= 32) {
      local.destroy()
      return
    }
    clients.add(local)
    // The browser types hide Bun's WebSocket constructor overload for headers.
    const remote = Reflect.construct(WebSocket, [url.href, { headers } satisfies Bun.WebSocketOptions]) as WebSocket
    remote.binaryType = 'arraybuffer'
    const deadline = setTimeout(() => local.destroy(), 8000)
    let buffered: ReturnType<typeof setTimeout> | undefined
    let sentFin = false
    const pending: Uint8Array[] = []
    let pendingBytes = 0

    const flushFin = () => {
      if (local.readableEnded && !sentFin && remote.readyState === WebSocket.OPEN) {
        sentFin = true
        remote.send(new Uint8Array(0))
      }
    }
    function waitForDrain(): void {
      buffered = undefined
      if (remote.readyState !== WebSocket.OPEN || local.destroyed) return
      if (remote.bufferedAmount <= PREVIEW_TUNNEL_FRAME_BYTES) local.resume()
      else buffered = setTimeout(waitForDrain, 10)
    }
    function send(data: Uint8Array): void {
      for (let offset = 0; offset < data.length; offset += PREVIEW_TUNNEL_FRAME_BYTES)
        remote.send(Uint8Array.from(data.subarray(offset, offset + PREVIEW_TUNNEL_FRAME_BYTES)))
      if (remote.bufferedAmount > PREVIEW_TUNNEL_QUEUE_BYTES) {
        local.pause()
        if (!buffered) waitForDrain()
      }
    }
    remote.addEventListener('open', () => {
      clearTimeout(deadline)
      for (const data of pending) send(data)
      pending.length = 0
      pendingBytes = 0
      flushFin()
    })
    remote.addEventListener('message', ({ data }) => {
      if (!(data instanceof ArrayBuffer) || local.writableLength + data.byteLength > PREVIEW_TUNNEL_QUEUE_BYTES) {
        local.destroy()
        return
      }
      if (data.byteLength === 0) local.end()
      else if (!local.writableEnded) local.write(new Uint8Array(data))
    })
    remote.addEventListener('error', () => local.destroy())
    remote.addEventListener('close', ({ code }) => {
      if (code === 1000) local.end()
      else local.destroy()
    })
    local.on('data', (data) => {
      if (typeof data === 'string') {
        local.destroy()
        return
      }
      if (remote.readyState === WebSocket.OPEN) send(data)
      else if (remote.readyState === WebSocket.CONNECTING) {
        pendingBytes += data.length
        if (pendingBytes <= PREVIEW_TUNNEL_QUEUE_BYTES) pending.push(data)
        else local.destroy()
      }
    })
    local.on('end', flushFin)
    local.on('error', () => local.destroy())
    local.once('close', () => {
      clients.delete(local)
      clearTimeout(deadline)
      clearTimeout(buffered)
      remote.close()
    })
  })
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject)
    listener.listen(localPort, '127.0.0.1', () => {
      listener.off('error', reject)
      resolve()
    })
  })
  const boundPort = (listener.address() as AddressInfo).port
  let closing: Promise<void> | undefined
  return {
    port: boundPort,
    // A separate hostname keeps the forwarded page outside Buddy's cookie host.
    url: `http://harness-preview-${boundPort}.localhost:${boundPort}`,
    close: () => closing ??= new Promise<void>((resolve, reject) => {
      for (const client of clients) client.destroy()
      listener.close(error => error ? reject(error) : resolve())
    }),
  }
}
