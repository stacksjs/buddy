import type { Socket } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDesktopPreviewForwards } from './desktop-preview-forwards'

/** The launcher owns the sole local endpoint that receives Craft's paired cookie. */
export async function openDesktopPreviewRelay(origin: string) {
  if (new URL(origin).protocol !== 'https:') throw new Error('Desktop preview relays require HTTPS.')
  const dir = await mkdtemp(join(tmpdir(), 'hpr-'))
  const path = join(dir, 'relay')
  const forwards = createDesktopPreviewForwards()
  const clients = new Set<Socket>()

  async function handle(line: string) {
    const fail = (status: number, message: string) => ({ status, body: JSON.stringify({ error: message }) })
    try {
      const envelope = JSON.parse(line)
      const token = envelope?.cookie
      const { method, sessionId, port } = envelope?.request ?? {}
      if (typeof token !== 'string' || !/^[a-z0-9_-]{43}$/iu.test(token)) return fail(401, 'Pair with the Buddy host first.')
      if (!['GET', 'POST', 'DELETE'].includes(method) || !Number.isSafeInteger(sessionId) || sessionId < 1
        || (method !== 'GET' && (!Number.isInteger(port) || port < 1 || port > 65535)))
        return fail(400, 'Choose a valid preview thread and port.')
      const url = new URL('/__harness/preview-forwards', origin)
      url.searchParams.set('session', String(sessionId))
      if (method !== 'GET') url.searchParams.set('port', String(port))
      const result = await forwards.handle(new Request(url, {
        method,
        headers: { origin: url.origin, authorization: `Bearer ${token}`, 'x-harness-desktop-preview': '1' },
      }), url.origin)
      return { status: result.status, body: await result.text() }
    }
    catch {
      return fail(400, 'Could not handle the desktop preview request.')
    }
  }

  const server = createServer((socket) => {
    if (clients.size >= 8) { socket.destroy(); return }
    clients.add(socket)
    socket.setTimeout(14_000, () => socket.destroy())
    socket.once('close', () => clients.delete(socket))
    socket.on('error', () => socket.destroy())
    let buffer: Buffer = Buffer.alloc(0)
    socket.on('data', function read(chunk: Buffer) {
      if (buffer.length + chunk.length > 8192) { socket.destroy(); return }
      buffer = Buffer.concat([buffer, chunk])
      const end = buffer.indexOf(10)
      if (end < 0) return
      socket.off('data', read)
      void handle(buffer.toString('utf8', 0, end)).then(result => {
        if (!socket.destroyed) socket.end(JSON.stringify(result) + '\n')
      })
    })
  })
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(path, () => {
        server.off('error', reject)
        resolve()
      })
    })
  }
  catch (error) {
    await rm(dir, { recursive: true, force: true })
    throw error
  }

  return {
    path,
    async close() {
      for (const socket of clients) socket.destroy()
      try {
        await Promise.all([
          forwards.reset(),
          new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
        ])
      }
      finally { await rm(dir, { recursive: true, force: true }) }
    },
  }
}
