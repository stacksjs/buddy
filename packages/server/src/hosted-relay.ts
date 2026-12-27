/**
 * Hosted relay server, linked environment route directory with failover, and
 * scoped, time-limited guest access links.
 *
 * Guest tokens only store SHA-256 hashes, enforce expiry and explicit scope
 * boundaries, and never grant host-privileged operations.
 */

import type { Database } from 'bun:sqlite'
import { randomBytes } from 'node:crypto'
import { hashesMatch, hashToken } from './access'

export const GUEST_ACCESS_SCOPES = [
  'thread:read',
  'thread:comment',
  'approval:decide',
  'preview:view',
] as const

export type GuestAccessScope = typeof GUEST_ACCESS_SCOPES[number]

export interface GuestGrant {
  id: string
  profileId: number
  label: string
  scopes: GuestAccessScope[]
  sessionIds: number[] | null
  createdAt: number
  expiresAt: number
  revokedAt: number | null
  lastUsedAt: number | null
}

type GuestRow = {
  id: string
  profile_id: number
  label: string
  token_hash: string
  scopes: string
  session_ids: string | null
  created_at: number
  expires_at: number
  revoked_at: number | null
  last_used_at: number | null
}

function presentGuest(row: GuestRow): GuestGrant {
  return {
    id: row.id,
    profileId: row.profile_id,
    label: row.label,
    scopes: JSON.parse(row.scopes) as GuestAccessScope[],
    sessionIds: row.session_ids ? JSON.parse(row.session_ids) as number[] : null,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    lastUsedAt: row.last_used_at,
  }
}

export class GuestAccessStore {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS harness_guest_links (
        id TEXT PRIMARY KEY,
        profile_id INTEGER NOT NULL,
        label TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        scopes TEXT NOT NULL,
        session_ids TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER,
        last_used_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS harness_guest_links_profile ON harness_guest_links (profile_id);
    `)
  }

  issue(input: {
    profileId: number
    label: string
    scopes: GuestAccessScope[]
    sessionIds?: number[] | null
    ttlMs: number
  }, now = Date.now()): { grant: GuestGrant, token: string } {
    const label = input.label.trim()
    if (!label || label.length > 80 || /\p{Cc}/u.test(label))
      throw new Error('Guest link label must be 1 to 80 printable characters.')
    const allowed = new Set<string>(GUEST_ACCESS_SCOPES)
    const scopes = [...new Set(input.scopes.filter(s => allowed.has(s)))] as GuestAccessScope[]
    if (!scopes.length) throw new Error('Guest link requires at least one valid guest scope.')
    if (!Number.isFinite(input.ttlMs) || input.ttlMs < 60_000 || input.ttlMs > 30 * 86_400_000)
      throw new Error('Guest link expiry must be between 1 minute and 30 days.')
    const sessionIds = input.sessionIds?.length
      ? [...new Set(input.sessionIds.filter(id => Number.isSafeInteger(id) && id > 0))]
      : null

    const id = crypto.randomUUID()
    const token = 'hgl_' + randomBytes(32).toString('base64url')
    const expiresAt = now + input.ttlMs
    this.db.query(`INSERT INTO harness_guest_links
      (id, profile_id, label, token_hash, scopes, session_ids, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, input.profileId, label, hashToken(token), JSON.stringify(scopes),
        sessionIds ? JSON.stringify(sessionIds) : null, now, expiresAt)
    const row = this.db.query<GuestRow, [string]>('SELECT * FROM harness_guest_links WHERE id = ?').get(id)!
    return { grant: presentGuest(row), token }
  }

  list(profileId: number): GuestGrant[] {
    return this.db.query<GuestRow, [number]>(
      'SELECT * FROM harness_guest_links WHERE profile_id = ? ORDER BY created_at DESC',
    ).all(profileId).map(presentGuest)
  }

  revoke(profileId: number, grantId: string, now = Date.now()): boolean {
    return this.db.query(
      'UPDATE harness_guest_links SET revoked_at = ? WHERE profile_id = ? AND id = ? AND revoked_at IS NULL',
    ).run(now, profileId, grantId).changes === 1
  }

  /** List currently active shared threads and their active guest grants (T3 Code #66787). */
  listSharedThreads(profileId: number, now = Date.now()): Array<{ sessionId: number | 'all', grantIds: string[], labels: string[] }> {
    const active = this.list(profileId).filter(g => g.revokedAt === null && g.expiresAt > now)
    const bySession = new Map<number | 'all', { grantIds: string[], labels: string[] }>()
    for (const grant of active) {
      const keys: Array<number | 'all'> = grant.sessionIds === null ? ['all'] : grant.sessionIds
      for (const key of keys) {
        let entry = bySession.get(key)
        if (!entry) {
          entry = { grantIds: [], labels: [] }
          bySession.set(key, entry)
        }
        entry.grantIds.push(grant.id)
        entry.labels.push(grant.label)
      }
    }
    return [...bySession.entries()].map(([sessionId, info]) => ({ sessionId, ...info }))
  }

  /** Stop sharing a specific thread across all active guest grants in a profile (#66787). */
  revokeForSession(profileId: number, sessionId: number, now = Date.now()): { revokedGrantIds: string[], updatedGrantIds: string[] } {
    const active = this.list(profileId).filter(g => g.revokedAt === null && g.expiresAt > now)
    const revokedGrantIds: string[] = []
    const updatedGrantIds: string[] = []

    this.db.transaction(() => {
      for (const grant of active) {
        if (grant.sessionIds === null) continue
        if (!grant.sessionIds.includes(sessionId)) continue
        const remaining = grant.sessionIds.filter(id => id !== sessionId)
        if (remaining.length === 0) {
          this.db.query('UPDATE harness_guest_links SET revoked_at = ? WHERE id = ?').run(now, grant.id)
          revokedGrantIds.push(grant.id)
        }
        else {
          this.db.query('UPDATE harness_guest_links SET session_ids = ? WHERE id = ?').run(JSON.stringify(remaining), grant.id)
          updatedGrantIds.push(grant.id)
        }
      }
    })()

    return { revokedGrantIds, updatedGrantIds }
  }

  authenticate(
    token: string,
    check: { scope: GuestAccessScope, sessionId?: number, now?: number },
  ): { ok: true, grant: GuestGrant } | { ok: false, error: 'invalid' | 'revoked' | 'expired' | 'out-of-scope' } {
    if (!token.startsWith('hgl_') || token.length < 20) return { ok: false, error: 'invalid' }
    const now = check.now ?? Date.now()
    const tokenHash = hashToken(token)
    const row = this.db.query<GuestRow, [string]>(
      'SELECT * FROM harness_guest_links WHERE token_hash = ?',
    ).get(tokenHash)
    if (!row || !hashesMatch(row.token_hash, tokenHash)) return { ok: false, error: 'invalid' }
    if (row.revoked_at !== null) return { ok: false, error: 'revoked' }
    if (row.expires_at <= now) return { ok: false, error: 'expired' }
    const grant = presentGuest(row)
    if (!grant.scopes.includes(check.scope)) return { ok: false, error: 'out-of-scope' }
    if (grant.sessionIds !== null && check.sessionId !== undefined && !grant.sessionIds.includes(check.sessionId))
      return { ok: false, error: 'out-of-scope' }
    this.db.query('UPDATE harness_guest_links SET last_used_at = ? WHERE id = ?').run(now, row.id)
    return { ok: true, grant: { ...grant, lastUsedAt: now } }
  }
}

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
