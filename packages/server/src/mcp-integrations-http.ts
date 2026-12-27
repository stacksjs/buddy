/**
 * Host-privileged HTTP endpoints for MCP connectors, sandboxed MCP apps,
 * external agent enrollment, and secret reference checks.
 */

import type { HarnessState } from '@harness/engine'
import { Database } from 'bun:sqlite'
import { ExternalAgentStore, validateExternalAgentScopes } from './external-agents'
import { checkFeaturePolicy, loadEffectivePolicy } from './managed-policy'
import { resolveForDriver, secretReferencesOf } from './mcp'
import { McpConnectorAuthStore, prepareMcpAppSurface } from './mcp-apps'
import { readRepositoryBody } from './repository-commit'

export const mcpIntegrationRoutes = new Set([
  '/api/mcp/connectors',
  '/api/external-agents',
  '/api/secrets/check',
])

const headers = { 'cache-control': 'private, no-store', 'x-frame-options': 'DENY' }

export class McpIntegrationStores {
  private readonly db: Database
  readonly connectors: McpConnectorAuthStore
  readonly agents: ExternalAgentStore

  constructor(databasePath: string) {
    this.db = new Database(databasePath)
    this.connectors = new McpConnectorAuthStore(this.db)
    this.agents = new ExternalAgentStore(this.db)
  }

  close() {
    this.db.close()
  }
}

export async function respondMcpIntegrations(
  stores: McpIntegrationStores,
  state: HarnessState,
  request: Request,
  url: URL,
  loadPolicy = loadEffectivePolicy,
): Promise<Response> {
  const json = (value: unknown, status = 200) => Response.json(value, { status, headers })
  const profileId = Number(url.searchParams.get('profile') ?? state.profiles.keys().next().value)
  const profile = state.profiles.get(profileId)
  if (!profile) return json({ error: 'missing-profile' }, 404)

  if (url.pathname === '/api/mcp/connectors') {
    if (request.method === 'GET') {
      const servers = profile.mcpServers.map(server => ({
        name: server.name,
        transport: server.transport,
        enabled: server.enabled,
        secretReferences: secretReferencesOf(server).map(ref => ({ kind: ref.kind, provider: ref.provider, raw: ref.raw })),
        auth: stores.connectors.status(profileId, server.name),
      }))
      return json({ profileId, servers })
    }
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, POST' } })
    const body = await parseJsonBody(request)
    if (!body) return json({ error: 'invalid' }, 400)
    if (body.action === 'oauth.start') {
      if (typeof body.serverName !== 'string' || typeof body.authorizationUrl !== 'string'
        || typeof body.tokenUrl !== 'string' || typeof body.clientId !== 'string' || typeof body.redirectUri !== 'string')
        return json({ error: 'invalid' }, 400)
      const scopes = Array.isArray(body.scopes) ? body.scopes.filter((s): s is string => typeof s === 'string') : []
      try {
        const started = stores.connectors.beginAuthorization({
          profileId,
          serverName: body.serverName,
          authorizationUrl: body.authorizationUrl,
          tokenUrl: body.tokenUrl,
          clientId: body.clientId,
          redirectUri: body.redirectUri,
          scopes,
        })
        return json(started)
      }
      catch (error) {
        return json({ error: error instanceof Error ? error.message : 'invalid' }, 400)
      }
    }
    if (body.action === 'oauth.revoke') {
      if (typeof body.serverName !== 'string') return json({ error: 'invalid' }, 400)
      const revoked = stores.connectors.revoke(profileId, body.serverName)
      return json({ serverName: body.serverName, revoked })
    }
    if (body.action === 'app.prepare') {
      if (typeof body.uri !== 'string' || typeof body.mimeType !== 'string') return json({ error: 'invalid' }, 400)
      const surface = prepareMcpAppSurface({
        uri: body.uri,
        mimeType: body.mimeType,
        title: typeof body.title === 'string' ? body.title : undefined,
        html: typeof body.html === 'string' ? body.html : undefined,
        text: typeof body.text === 'string' ? body.text : undefined,
      }, { allowHtml: body.allowHtml !== false })
      return json({ surface }, surface.allowed ? 200 : 403)
    }
    return json({ error: 'invalid' }, 400)
  }

  if (url.pathname === '/api/external-agents') {
    const policy = checkFeaturePolicy(loadPolicy(), 'allowExternalAgents')
    if (!policy.allowed && request.method === 'POST') return json({ error: policy.reason }, 403)
    if (request.method === 'GET') {
      return json({ profileId, agents: stores.agents.list(profileId) })
    }
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, POST' } })
    const body = await parseJsonBody(request)
    if (!body) return json({ error: 'invalid' }, 400)
    if (body.action === 'enroll') {
      const scopes = validateExternalAgentScopes(body.scopes)
      if (typeof body.name !== 'string' || !scopes) return json({ error: 'invalid' }, 400)
      const expiresInMs = typeof body.expiresInMs === 'number' && body.expiresInMs > 0 ? body.expiresInMs : null
      try {
        return json(stores.agents.enroll({ profileId, name: body.name, scopes, expiresInMs }), 201)
      }
      catch (error) {
        return json({ error: error instanceof Error ? error.message : 'invalid' }, 400)
      }
    }
    if (body.action === 'revoke') {
      if (typeof body.id !== 'string') return json({ error: 'invalid' }, 400)
      const revoked = stores.agents.revoke(profileId, body.id)
      return json({ id: body.id, revoked }, revoked ? 200 : 404)
    }
    return json({ error: 'invalid' }, 400)
  }

  if (url.pathname === '/api/secrets/check') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })
    const resolved = await resolveForDriver(profile.mcpServers)
    return json({
      profileId,
      checked: profile.mcpServers.filter(s => s.enabled).length,
      missing: resolved.unavailable.flatMap(entry => entry.missing.map(ref => ({ server: entry.name, kind: ref.kind, provider: ref.provider, raw: ref.raw }))),
    })
  }

  return json({ error: 'not-found' }, 404)
}

async function parseJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') return null
  const raw = await readRepositoryBody(request, 256_000)
  if (raw === null) return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null
  }
  catch {
    return null
  }
}
