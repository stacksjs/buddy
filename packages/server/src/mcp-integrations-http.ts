/**
 * Host-privileged HTTP endpoints for a profile's MCP servers, external agent
 * enrollment, and secret reference checks.
 */

import type { HarnessState } from '@harness/engine'
import type { McpServerRow } from './browser-mcp-servers'
import { threadMcpServers } from '@harness/engine'
import { Database } from 'bun:sqlite'
import { ExternalAgentStore, validateExternalAgentScopes } from './external-agents'
import { checkFeaturePolicy, loadEffectivePolicy } from './managed-policy'
import { agentToolsAddress } from './agent-tools-address'
import { resolveForDriver, secretReferencesOf } from './mcp'
import { readRepositoryBody } from './repository-commit'

export const mcpIntegrationRoutes = new Set([
  '/api/mcp/servers',
  '/api/external-agents',
  '/api/secrets/check',
])

const headers = { 'cache-control': 'private, no-store', 'x-frame-options': 'DENY' }

export class McpIntegrationStores {
  private readonly db: Database
  readonly agents: ExternalAgentStore

  constructor(databasePath: string) {
    this.db = new Database(databasePath)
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
  const session = state.sessions.get(Number(url.searchParams.get('session')))
  if (url.searchParams.has('session') && !session) return json({ error: 'missing-session' }, 404)
  const profileId = Number(session ? state.workspaces.get(session.workspaceId)?.profileId : url.searchParams.get('profile') ?? state.profiles.keys().next().value)
  const profile = state.profiles.get(profileId)
  if (!profile) return json({ error: 'missing-profile' }, 404)

  if (url.pathname === '/api/mcp/servers') {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET' } })
    const servers = session ? threadMcpServers(state, session) : profile.mcpServers
    return json({ servers: servers.map((server): McpServerRow => ({
      name: server.name,
      transport: server.transport,
      enabled: server.enabled,
      ...(server.url === agentToolsAddress ? { builtIn: true } : {}),
      target: server.url === agentToolsAddress ? 'Built into Harness' : server.transport === 'stdio' ? [server.command ?? '', ...server.args ?? []].map(quoteWord).join(' ') : server.url ?? '',
      keys: Object.keys((server.transport === 'stdio' ? server.env : server.headers) ?? {}),
      references: secretReferencesOf(server).map(ref => ref.raw),
    })) })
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

/** An argument as it would be typed, so a saved command reads the way it was entered. */
function quoteWord(word: string): string {
  return /^[^\s"'\\]+$/u.test(word) ? word : `"${word.replace(/["\\]/gu, '\\$&')}"`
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
