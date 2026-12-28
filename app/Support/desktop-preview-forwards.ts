import { credentialFrom, hashToken } from '@harness/server'
import { listPreviewForwards, openPreviewForward, PreviewForwardInventoryError } from './preview-forward'

const maximumForwards = 12

/** Local listeners are owned by one desktop route and one paired credential. */
export function createDesktopPreviewForwards() {
  const active = new Map<string, { sessionId: number, port: number, owner: string, forward: Awaited<ReturnType<typeof openPreviewForward>> }>()
  const starting = new Map<string, { cancelled: boolean }>()
  let generation = 0

  async function reset(): Promise<void> {
    generation++
    const forwards = [...active.values()]
    active.clear()
    starting.clear()
    await Promise.allSettled(forwards.map(entry => entry.forward.close()))
  }

  async function handle(request: Request, destination: string): Promise<Response> {
    const headers = { 'cache-control': 'no-store' }
    const error = (status: number, message: string) => Response.json({ error: message }, { status, headers })
    const url = new URL(request.url)
    const origin = request.headers.get('origin')
    if (request.headers.get('x-harness-desktop-preview') !== '1' || (origin && origin !== url.origin)
      || (request.method !== 'GET' && origin !== url.origin)) return error(403, 'Use the desktop Browser pane to manage preview forwards.')
    if (!['GET', 'POST', 'DELETE'].includes(request.method)) return error(405, 'Unsupported preview forward action.')

    let token: string | null
    try { token = credentialFrom(request) }
    catch { return error(401, 'Pair with the Buddy host first.') }
    if (!token) return error(401, 'Pair with the Buddy host first.')
    const owner = hashToken(token)
    const sessionId = Number(url.searchParams.get('session'))
    const port = Number(url.searchParams.get('port'))
    if (!Number.isSafeInteger(sessionId) || sessionId < 1
      || (request.method !== 'GET' && (!Number.isInteger(port) || port < 1 || port > 65535)))
      return error(400, 'Choose a valid preview thread and port.')

    const key = `${owner}:${sessionId}:${port}`
    const current = active.get(key)
    if (request.method === 'DELETE') {
      const pending = starting.get(key)
      if (pending) pending.cancelled = true
      if (current) {
        active.delete(key)
        await current.forward.close()
      }
      return new Response(null, { status: 204, headers })
    }

    const version = generation
    try {
      const inventory = await listPreviewForwards({ origin: destination, sessionId, token })
      if (version !== generation) return error(503, 'The SSH route reconnected. Try again.')
      if (request.method === 'GET') {
        if (inventory.status === 'ready') {
          const live = new Set(inventory.ports.map(entry => entry.port))
          for (const [key, entry] of active) {
            if (entry.owner === owner && entry.sessionId === sessionId && !live.has(entry.port)) {
              active.delete(key)
              await entry.forward.close()
            }
          }
        }
        return Response.json({
          status: inventory.status,
          ports: inventory.ports.map((entry) => {
            const local = active.get(`${owner}:${sessionId}:${entry.port}`)
            return { ...entry, url: local?.forward.url ?? null }
          }),
        }, { headers })
      }
      if (!inventory.ports.some(entry => entry.port === port)) return error(404, 'This port is not a running preview for the selected thread.')
      const existing = active.get(key)
      if (existing) return Response.json({ url: existing.forward.url }, { headers })
      if (starting.has(key) || active.size + starting.size >= maximumForwards)
        return error(409, 'Preview forwarding is busy.')
      const pending = { cancelled: false }
      starting.set(key, pending)
      try {
        const forward = await openPreviewForward({ origin: destination, sessionId, port, token })
        if (version !== generation || pending.cancelled) {
          await forward.close()
          if (pending.cancelled) return error(409, 'Preview forwarding was cancelled.')
          return error(503, 'The SSH route reconnected. Try again.')
        }
        active.set(key, { sessionId, port, owner, forward })
        return Response.json({ url: forward.url }, { status: 201, headers })
      }
      finally {
        if (starting.get(key) === pending) starting.delete(key)
      }
    }
    catch (cause) {
      // Revocation and loss of trust must also remove the local listener.
      if (version === generation) {
        for (const [key, entry] of active) {
          if (entry.owner === owner && entry.sessionId === sessionId) {
            active.delete(key)
            await entry.forward.close().catch(() => {})
          }
        }
      }
      const status = cause instanceof PreviewForwardInventoryError ? cause.status : 502
      return error(status, cause instanceof Error ? cause.message : 'Could not manage this preview forward.')
    }
  }

  return { handle, reset }
}
