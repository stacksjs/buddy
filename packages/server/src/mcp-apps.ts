/**
 * MCP connector OAuth lifecycle and sandboxed MCP app content preparation.
 *
 * Connector credentials are kept in host-private SQLite tables, never written
 * to the append-only conversation event log, and never echoed in public status
 * responses or diagnostic exports.
 */

import type { Database } from 'bun:sqlite'
import { createHash, randomBytes } from 'node:crypto'
import { hashesMatch, hashToken } from './access'

export interface McpConnectorAuthConfig {
  serverName: string
  profileId: number
  authorizationUrl: string
  tokenUrl: string
  clientId: string
  redirectUri: string
  scopes: string[]
}

export interface McpConnectorStatus {
  serverName: string
  profileId: number
  connected: boolean
  scopes: string[]
  expiresAt: number | null
  status: 'disconnected' | 'pending' | 'connected' | 'expired'
}

export interface McpOAuthStartResult {
  authorizationUrl: string
  state: string
  expiresAt: number
}

export interface McpTokenExchangeResponse {
  access_token: string
  refresh_token?: string
  expires_in?: number
  scope?: string
  token_type?: string
}

type PendingRow = {
  state_hash: string
  profile_id: number
  server_name: string
  code_verifier: string
  token_url: string
  client_id: string
  redirect_uri: string
  scopes: string
  expires_at: number
}

type CredentialRow = {
  profile_id: number
  server_name: string
  access_token: string
  refresh_token: string | null
  token_url: string
  client_id: string
  scopes: string
  expires_at: number | null
  updated_at: number
}

export class McpConnectorAuthStore {
  private readonly refreshing = new Map<string, Promise<string | null>>()

  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS harness_mcp_oauth_pending (
        state_hash TEXT PRIMARY KEY,
        profile_id INTEGER NOT NULL,
        server_name TEXT NOT NULL,
        code_verifier TEXT NOT NULL,
        token_url TEXT NOT NULL,
        client_id TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        scopes TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS harness_mcp_oauth_credentials (
        profile_id INTEGER NOT NULL,
        server_name TEXT NOT NULL,
        access_token TEXT NOT NULL,
        refresh_token TEXT,
        token_url TEXT NOT NULL,
        client_id TEXT NOT NULL,
        scopes TEXT NOT NULL,
        expires_at INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (profile_id, server_name)
      );
    `)
  }

  /** Begin an OAuth 2.1 + PKCE S256 authorization flow for an MCP connector. */
  beginAuthorization(config: McpConnectorAuthConfig, now = Date.now(), ttlMs = 10 * 60_000): McpOAuthStartResult {
    const authUrl = new URL(config.authorizationUrl)
    if (authUrl.protocol !== 'https:' && authUrl.hostname !== '127.0.0.1' && authUrl.hostname !== 'localhost')
      throw new Error('MCP OAuth authorization URL must use HTTPS (or loopback for local fixtures).')
    const state = randomBytes(24).toString('base64url')
    const codeVerifier = randomBytes(32).toString('base64url')
    const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url')
    const expiresAt = now + ttlMs

    this.db.query('DELETE FROM harness_mcp_oauth_pending WHERE expires_at <= ?').run(now)
    this.db.query(`INSERT INTO harness_mcp_oauth_pending
      (state_hash, profile_id, server_name, code_verifier, token_url, client_id, redirect_uri, scopes, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(hashToken(state), config.profileId, config.serverName, codeVerifier,
        config.tokenUrl, config.clientId, config.redirectUri, JSON.stringify(config.scopes), expiresAt)

    authUrl.searchParams.set('response_type', 'code')
    authUrl.searchParams.set('client_id', config.clientId)
    authUrl.searchParams.set('redirect_uri', config.redirectUri)
    authUrl.searchParams.set('state', state)
    authUrl.searchParams.set('code_challenge', codeChallenge)
    authUrl.searchParams.set('code_challenge_method', 'S256')
    if (config.scopes.length) authUrl.searchParams.set('scope', config.scopes.join(' '))

    return { authorizationUrl: authUrl.toString(), state, expiresAt }
  }

  /** Complete an OAuth callback, enforcing one-use state and PKCE verifier match. */
  async completeAuthorization(
    state: string,
    code: string,
    exchange: (params: {
      tokenUrl: string
      clientId: string
      redirectUri: string
      code: string
      codeVerifier: string
    }) => Promise<McpTokenExchangeResponse>,
    now = Date.now(),
  ): Promise<{ ok: true, status: McpConnectorStatus } | { ok: false, error: 'invalid_state' | 'expired_state' | 'exchange_failed' }> {
    const stateHash = hashToken(state)
    const row = this.db.query<PendingRow, [string]>(
      'SELECT * FROM harness_mcp_oauth_pending WHERE state_hash = ?',
    ).get(stateHash)
    if (!row || !hashesMatch(row.state_hash, stateHash))
      return { ok: false, error: 'invalid_state' }
    // One-use state: delete immediately before network exchange.
    this.db.query('DELETE FROM harness_mcp_oauth_pending WHERE state_hash = ?').run(stateHash)
    if (row.expires_at <= now)
      return { ok: false, error: 'expired_state' }

    let tokens: McpTokenExchangeResponse
    try {
      tokens = await exchange({
        tokenUrl: row.token_url,
        clientId: row.client_id,
        redirectUri: row.redirect_uri,
        code,
        codeVerifier: row.code_verifier,
      })
      if (!tokens.access_token) return { ok: false, error: 'exchange_failed' }
    }
    catch {
      return { ok: false, error: 'exchange_failed' }
    }

    const expiresAt = typeof tokens.expires_in === 'number' && tokens.expires_in > 0
      ? now + tokens.expires_in * 1000
      : null
    const scopes = tokens.scope ? tokens.scope.split(/\s+/).filter(Boolean) : JSON.parse(row.scopes) as string[]
    this.db.query(`INSERT INTO harness_mcp_oauth_credentials
      (profile_id, server_name, access_token, refresh_token, token_url, client_id, scopes, expires_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(profile_id, server_name) DO UPDATE SET
        access_token = excluded.access_token,
        refresh_token = COALESCE(excluded.refresh_token, harness_mcp_oauth_credentials.refresh_token),
        token_url = excluded.token_url,
        client_id = excluded.client_id,
        scopes = excluded.scopes,
        expires_at = excluded.expires_at,
        updated_at = excluded.updated_at`)
      .run(row.profile_id, row.server_name, tokens.access_token, tokens.refresh_token ?? null,
        row.token_url, row.client_id, JSON.stringify(scopes), expiresAt, now)

    return { ok: true, status: this.status(row.profile_id, row.server_name, now) }
  }

  /** Get a valid bearer token for launch-time headers, serializing concurrent refreshes. */
  async accessToken(
    profileId: number,
    serverName: string,
    refresh?: (params: { tokenUrl: string, clientId: string, refreshToken: string }) => Promise<McpTokenExchangeResponse>,
    now = Date.now(),
  ): Promise<string | null> {
    const row = this.db.query<CredentialRow, [number, string]>(
      'SELECT * FROM harness_mcp_oauth_credentials WHERE profile_id = ? AND server_name = ?',
    ).get(profileId, serverName)
    if (!row) return null
    if (row.expires_at === null || row.expires_at > now + 30_000) return row.access_token
    if (!row.refresh_token || !refresh) return null

    const key = `${profileId}:${serverName}`
    const inflight = this.refreshing.get(key)
    if (inflight) return inflight

    const task = (async () => {
      try {
        const next = await refresh({ tokenUrl: row.token_url, clientId: row.client_id, refreshToken: row.refresh_token! })
        if (!next.access_token) return null
        const expiresAt = typeof next.expires_in === 'number' && next.expires_in > 0 ? now + next.expires_in * 1000 : null
        this.db.query(`UPDATE harness_mcp_oauth_credentials
          SET access_token = ?, refresh_token = COALESCE(?, refresh_token), expires_at = ?, updated_at = ?
          WHERE profile_id = ? AND server_name = ?`)
          .run(next.access_token, next.refresh_token ?? null, expiresAt, now, profileId, serverName)
        return next.access_token
      }
      catch {
        return null
      }
      finally {
        this.refreshing.delete(key)
      }
    })()
    this.refreshing.set(key, task)
    return task
  }

  /** Revoke and delete a connector's stored credential without touching other servers. */
  revoke(profileId: number, serverName: string): boolean {
    this.db.query('DELETE FROM harness_mcp_oauth_pending WHERE profile_id = ? AND server_name = ?').run(profileId, serverName)
    return this.db.query('DELETE FROM harness_mcp_oauth_credentials WHERE profile_id = ? AND server_name = ?')
      .run(profileId, serverName).changes > 0
  }

  status(profileId: number, serverName: string, now = Date.now()): McpConnectorStatus {
    const row = this.db.query<CredentialRow, [number, string]>(
      'SELECT * FROM harness_mcp_oauth_credentials WHERE profile_id = ? AND server_name = ?',
    ).get(profileId, serverName)
    if (row) {
      const expired = row.expires_at !== null && row.expires_at <= now
      return {
        serverName,
        profileId,
        connected: !expired,
        scopes: JSON.parse(row.scopes) as string[],
        expiresAt: row.expires_at,
        status: expired ? 'expired' : 'connected',
      }
    }
    const pending = this.db.query<{ expires_at: number }, [number, string, number]>(
      'SELECT expires_at FROM harness_mcp_oauth_pending WHERE profile_id = ? AND server_name = ? AND expires_at > ? LIMIT 1',
    ).get(profileId, serverName, now)
    return {
      serverName,
      profileId,
      connected: false,
      scopes: [],
      expiresAt: pending?.expires_at ?? null,
      status: pending ? 'pending' : 'disconnected',
    }
  }

  listStatuses(profileId: number, serverNames: readonly string[], now = Date.now()): McpConnectorStatus[] {
    return serverNames.map(name => this.status(profileId, name, now))
  }
}

export interface McpAppResource {
  uri: string
  mimeType: string
  title?: string
  html?: string
  text?: string
}

export interface PreparedMcpAppSurface {
  allowed: boolean
  mode: 'sandbox-iframe' | 'text-card' | 'blocked'
  uri: string
  title: string
  sandbox: string
  csp: string
  content: string
  reason?: string
}

const MAX_MCP_APP_BYTES = 256 * 1024

/**
 * Prepare an embedded MCP app payload for safe rendering in a sandboxed iframe
 * or text fallback card. Guests and restricted scopes cannot mount active HTML.
 */
export function prepareMcpAppSurface(
  resource: McpAppResource,
  options: { allowHtml?: boolean } = {},
): PreparedMcpAppSurface {
  const title = (resource.title ?? resource.uri).replace(/\p{Cc}/gu, ' ').trim().slice(0, 160)
  const validUri = /^(?:ui|mcp-app|https):\/\/[^\s<>"]+$/i.test(resource.uri)
  if (!validUri) {
    return {
      allowed: false,
      mode: 'blocked',
      uri: resource.uri,
      title,
      sandbox: '',
      csp: "default-src 'none'",
      content: '',
      reason: 'Unsupported MCP app resource URI.',
    }
  }

  const isHtml = resource.mimeType === 'text/html' || resource.mimeType === 'text/html;profile=mcp-app'
  if (isHtml && resource.html !== undefined) {
    if (options.allowHtml === false) {
      return {
        allowed: false,
        mode: 'blocked',
        uri: resource.uri,
        title,
        sandbox: '',
        csp: "default-src 'none'",
        content: '',
        reason: 'Embedded MCP app HTML is disabled for restricted or guest scopes.',
      }
    }
    if (Buffer.byteLength(resource.html, 'utf8') > MAX_MCP_APP_BYTES) {
      return {
        allowed: false,
        mode: 'blocked',
        uri: resource.uri,
        title,
        sandbox: '',
        csp: "default-src 'none'",
        content: '',
        reason: 'MCP app payload exceeds the 256 KB rendering budget.',
      }
    }
    // Strip meta refresh and base tags so embedded apps cannot hijack navigation.
    const sanitized = resource.html
      .replace(/<base\b[^>]*>/gi, '')
      .replace(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>/gi, '')
    return {
      allowed: true,
      mode: 'sandbox-iframe',
      uri: resource.uri,
      title,
      // Intentionally omits allow-same-origin so the app cannot touch Harness cookies/DOM.
      sandbox: 'allow-scripts',
      csp: "default-src 'none'; style-src 'unsafe-inline'; img-src data: https:; script-src 'unsafe-inline'; connect-src 'none'; frame-ancestors 'self'",
      content: sanitized,
    }
  }

  const text = (resource.text ?? '').slice(0, MAX_MCP_APP_BYTES)
  return {
    allowed: true,
    mode: 'text-card',
    uri: resource.uri,
    title,
    sandbox: '',
    csp: "default-src 'none'",
    content: text,
  }
}
