import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { connect, createServer } from 'node:net'
import { createDesktopPreviewForwards } from './desktop-preview-forwards'

const offline = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="refresh" content="3">
  <title>Reconnecting to Buddy</title>
  <style>
    :root { color-scheme: light dark; background: Canvas; color: CanvasText; font: 1rem system-ui, sans-serif; }
    body { display: grid; place-items: center; min-height: 100vh; margin: 0; }
    main { max-width: 30rem; padding: 1.5rem; }
    h1 { margin: 0 0 .5rem; font-size: 1.25rem; }
    p { margin: 0; line-height: 1.5; }
  </style>
</head>
<body>
  <main>
    <h1>Reconnecting to Buddy</h1>
    <p>Waiting for the SSH host. This window will reload when the connection returns.</p>
  </main>
</body>
</html>`
/** Keep Craft's origin bound while an OpenSSH forward is replaced. */
export async function openDesktopSshRoute() {
  const clients = new Set<Duplex>()
  const forwards = createDesktopPreviewForwards()
  let destination: URL | undefined
  let origin = ''
  const http = createHttpServer((client, response) => {
    const path = client.url ?? '/'
    if (client.headers.host !== new URL(origin).host || !path.startsWith('/') || path.startsWith('//')) {
      response.writeHead(400).end()
      return
    }
    if (path.split('?')[0] === '/__harness/preview-forwards') {
      if (!['GET', 'POST', 'DELETE'].includes(client.method ?? '')) {
        response.writeHead(405, { allow: 'GET, POST, DELETE' }).end()
        return
      }
      if (!destination) {
        response.writeHead(503, { 'cache-control': 'no-store' }).end()
        return
      }
      const request = new Request(origin + path, { method: client.method, headers: new Headers(client.headers as Record<string, string>) })
      void forwards.handle(request, destination.origin).then(async (result) => {
        response.writeHead(result.status, Object.fromEntries(result.headers))
        response.end(await result.text())
      }).catch(() => response.writeHead(500).end())
      return
    }
    if (!destination) {
      response.writeHead(503, { 'cache-control': 'no-store', 'retry-after': '3', 'content-type': 'text/html; charset=utf-8' }).end(offline)
      return
    }
    const upstream = httpRequest({
      hostname: '127.0.0.1',
      port: destination.port,
      method: client.method,
      path,
      headers: { ...client.headers, connection: 'close' },
      agent: false,
    }, (result) => {
      response.writeHead(result.statusCode ?? 502, result.rawHeaders)
      result.on('error', () => response.destroy())
      result.pipe(response)
    })
    upstream.on('error', () => {
      if (response.headersSent) response.destroy()
      else response.writeHead(502).end()
    })
    response.on('close', () => upstream.destroy())
    client.pipe(upstream)
  })
  function track(client: Duplex): void {
    if (clients.has(client)) return
    clients.add(client)
    client.once('close', () => clients.delete(client))
    client.on('error', () => client.destroy())
  }
  const httpPort = await bindLoopback(http)
  // Bun's HTTP upgrade socket does not provide a transparent stream. Route
  // WebSocket handshakes directly, while ordinary HTTP goes through its parser.
  const listener = createServer({ allowHalfOpen: true }, (client) => {
    track(client)
    let prefix = Buffer.alloc(0)
    const deadline = setTimeout(() => client.destroy(), 10_000)
    client.once('close', () => clearTimeout(deadline))
    client.on('data', function routeChunk(chunk: Buffer) {
      prefix = Buffer.concat([prefix, chunk])
      const headerEnd = prefix.indexOf('\r\n\r\n')
      if (headerEnd > 32768 || (headerEnd === -1 && prefix.length > 32768)) {
        client.destroy()
        return
      }
      if (headerEnd === -1) return
      clearTimeout(deadline)
      client.off('data', routeChunk)
      const header = prefix.toString('latin1', 0, headerEnd)
      const upgrade = /\r\nupgrade:[ \t]*websocket[ \t]*(?:\r\n|$)/iu.test(header)
      const port = upgrade && destination ? Number(destination.port) : httpPort
      const upstream = connect({ host: '127.0.0.1', port, allowHalfOpen: true })
      upstream.on('error', () => client.destroy())
      upstream.once('close', () => {
        if (!upstream.readableEnded) client.destroy()
      })
      client.once('close', () => upstream.destroy())
      upstream.write(prefix)
      prefix = Buffer.alloc(0)
      client.pipe(upstream).pipe(client)
    })
  })

  try { origin = `http://127.0.0.1:${await bindLoopback(listener)}` }
  catch (error) { http.close(); throw error }
  let resetting = Promise.resolve()
  function setTunnel(target?: string): void {
    destination = target === undefined ? undefined : new URL(target)
    resetting = Promise.all([resetting, forwards.reset()]).then(() => {})
    for (const client of clients) client.destroy()
  }

  return {
    origin,
    setTunnel,
    close: async (): Promise<void> => {
      setTunnel()
      await Promise.all([
        new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve())),
        new Promise<void>((resolve, reject) => http.close(error => error ? reject(error) : resolve())),
      ])
      await resetting
    },
  }
}

async function bindLoopback(listener: ReturnType<typeof createServer> | ReturnType<typeof createHttpServer>): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject)
    listener.listen(0, '127.0.0.1', () => {
      listener.off('error', reject)
      resolve()
    })
  })
  return (listener.address() as AddressInfo).port
}
