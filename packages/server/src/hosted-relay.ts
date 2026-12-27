/** Hosted relay server and linked environment route directory with failover. */

import { randomBytes } from 'node:crypto'
import { hashesMatch, hashToken } from './access'

export type EnvironmentRouteKind = 'lan' | 'tailscale' | 'ssh' | 'relay'

export interface LinkedEnvironmentRoute {
  kind: EnvironmentRouteKind
  address: string
  priority: number
  healthy: boolean
  lastCheckedAt: number | null
}

export interface LinkedEnvironment {
  id: string
  name: string
  routes: LinkedEnvironmentRoute[]
}

/**
 * Determine whether a hostname refers to loopback or a private LAN / Tailscale
 * address where plain HTTP peer linking is permitted (T3 Code #52416).
 */
export function isPrivateLanHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/gu, '')
  if (!host) return false
  if (host === 'localhost' || host === '::1' || host.endsWith('.local') || host.endsWith('.ts.net')) return true
  if (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:')) return true
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(host)
  if (!ipv4) return false
  const [a, b, c, d] = ipv4.slice(1).map(Number)
  if ([a, b, c, d].some(n => n === undefined || n < 0 || n > 255)) return false
  if (a === 127 || a === 10) return true
  if (a === 172 && b! >= 16 && b! <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 169 && b === 254) return true
  // Tailscale CGNAT range 100.64.0.0/10
  if (a === 100 && b! >= 64 && b! <= 127) return true
  return false
}

/** Validate a linked peer environment URL, allowing plain HTTP on private LAN hosts only. */
export function validatePeerEnvironmentUrl(raw: string): { ok: true, url: string, privateLan: boolean } | { ok: false, error: string } {
  const trimmed = raw.trim()
  if (!trimmed) return { ok: false, error: 'Environment URL is required.' }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  }
  catch {
    return { ok: false, error: 'Environment URL is invalid.' }
  }
  if (parsed.username || parsed.password || parsed.hash) {
    return { ok: false, error: 'Environment URL must not include credentials or fragments.' }
  }
  const privateLan = isPrivateLanHost(parsed.hostname)
  if (parsed.protocol === 'https:') {
    return { ok: true, url: `${parsed.origin}${parsed.pathname.replace(/\/+$/u, '')}`, privateLan }
  }
  if (parsed.protocol === 'http:' && privateLan) {
    return { ok: true, url: `${parsed.origin}${parsed.pathname.replace(/\/+$/u, '')}`, privateLan: true }
  }
  return { ok: false, error: 'Plain HTTP peer links are only allowed on loopback or private LAN addresses.' }
}

/** Choose the best reachable route for a linked environment with automatic failover. */
export function selectEnvironmentRoute(
  environment: LinkedEnvironment,
  preferredKind?: EnvironmentRouteKind,
): LinkedEnvironmentRoute | null {
  const healthy = environment.routes.filter(route => route.healthy)
  if (!healthy.length) return null
  if (preferredKind) {
    const preferred = healthy.find(route => route.kind === preferredKind)
    if (preferred) return preferred
  }
  return [...healthy].sort((a, b) => a.priority - b.priority)[0] ?? null
}

type RelaySocketData = {
  role: 'host' | 'client'
  envId: string
  clientId: string
}

export interface HostedRelayHandle {
  url: string
  port: number
  registerHost: (envId: string) => { hostToken: string, clientToken: string }
  revokeEnvironment: (envId: string) => boolean
  connectedClients: (envId: string) => number
  hostOnline: (envId: string) => boolean
  stop: () => void
}

/**
 * Lightweight WebSocket relay bridging a Harness host and paired remote/mobile
 * clients across separate networks without exposing direct host ports.
 */
export function startHostedRelay(options: { port?: number, hostname?: string } = {}): HostedRelayHandle {
  const credentials = new Map<string, { hostTokenHash: string, clientTokenHash: string }>()
  const hosts = new Map<string, Bun.ServerWebSocket<RelaySocketData>>()
  const clients = new Map<string, Set<Bun.ServerWebSocket<RelaySocketData>>>()

  const server = Bun.serve<RelaySocketData>({
    port: options.port ?? 0,
    hostname: options.hostname ?? '127.0.0.1',
    fetch(request, srv) {
      const url = new URL(request.url)
      const match = /^\/relay\/(host|client)\/([a-z0-9_-]{3,64})$/i.exec(url.pathname)
      if (!match) return new Response('Not found', { status: 404 })
      const role = match[1] as 'host' | 'client'
      const envId = match[2]!
      const cred = credentials.get(envId)
      const auth = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '').trim() ?? url.searchParams.get('token') ?? ''
      if (!cred || !auth) return new Response('Unauthorized', { status: 401 })
      const expected = role === 'host' ? cred.hostTokenHash : cred.clientTokenHash
      if (!hashesMatch(expected, hashToken(auth))) return new Response('Unauthorized', { status: 401 })
      const upgraded = srv.upgrade(request, {
        data: { role, envId, clientId: crypto.randomUUID() },
      })
      return upgraded ? undefined : new Response('Upgrade required', { status: 426 })
    },
    websocket: {
      open(ws) {
        const { role, envId } = ws.data
        if (role === 'host') {
          const previous = hosts.get(envId)
          if (previous && previous !== ws) previous.close(4000, 'replaced')
          hosts.set(envId, ws)
          for (const client of clients.get(envId) ?? []) {
            client.send(JSON.stringify({ type: 'relay:host-online', envId }))
          }
          return
        }
        let set = clients.get(envId)
        if (!set) {
          set = new Set()
          clients.set(envId, set)
        }
        set.add(ws)
        ws.send(JSON.stringify({ type: hosts.has(envId) ? 'relay:host-online' : 'relay:host-offline', envId }))
      },
      message(ws, message) {
        const { role, envId } = ws.data
        if (role === 'client') {
          const host = hosts.get(envId)
          if (!host) {
            ws.send(JSON.stringify({ type: 'relay:host-offline', envId }))
            return
          }
          host.send(message)
          return
        }
        for (const client of clients.get(envId) ?? []) {
          client.send(message)
        }
      },
      close(ws) {
        const { role, envId } = ws.data
        if (role === 'host') {
          if (hosts.get(envId) === ws) {
            hosts.delete(envId)
            for (const client of clients.get(envId) ?? []) {
              client.send(JSON.stringify({ type: 'relay:host-offline', envId }))
            }
          }
          return
        }
        clients.get(envId)?.delete(ws)
      },
    },
  })

  return {
    url: `ws://${server.hostname}:${server.port}`,
    port: server.port!,
    registerHost(envId: string) {
      const hostToken = 'hrh_' + randomBytes(24).toString('base64url')
      const clientToken = 'hrc_' + randomBytes(24).toString('base64url')
      credentials.set(envId, { hostTokenHash: hashToken(hostToken), clientTokenHash: hashToken(clientToken) })
      return { hostToken, clientToken }
    },
    revokeEnvironment(envId: string) {
      const existed = credentials.delete(envId)
      hosts.get(envId)?.close(4001, 'revoked')
      hosts.delete(envId)
      for (const client of clients.get(envId) ?? []) client.close(4001, 'revoked')
      clients.delete(envId)
      return existed
    },
    connectedClients: envId => clients.get(envId)?.size ?? 0,
    hostOnline: envId => hosts.has(envId),
    stop: () => {
      server.stop(true)
    },
  }
}
