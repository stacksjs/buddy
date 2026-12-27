/**
 * MCP servers, configured per profile.
 *
 * An agent is only as useful as the tools it can reach, and MCP is how it
 * reaches them. Attaching servers to a *profile* rather than globally is the
 * point: a work project wants its issue tracker and its database, a personal
 * one does not, and neither should inherit the other's credentials.
 *
 * ## Secrets are referenced, not stored
 *
 * An MCP config carries tokens — an `Authorization` header, an API key in
 * `env`. Harness records every command in an append-only log, in plaintext
 * SQLite, that exists precisely so it can be replayed and inspected. Writing a
 * live credential into it would put the secret in the one file designed never
 * to forget.
 *
 * So a value may be `${NAME}`, resolved from the server process's own
 * environment when the agent is spawned. The log holds the reference; the
 * secret stays wherever you already keep it. A literal value still works — this
 * is not a lock — but the reference is what the CLI suggests and what the docs
 * show.
 *
 * What this does *not* protect: a transcript records what the agent says. Ask
 * one to print a token and the token is in the log, exactly as it would be in
 * any chat history. Verified while testing this — the configuration held only
 * `${DEMO_WORD}`, and the single row containing the value was the assistant's
 * own reply after being asked for it. The guarantee is about what harness
 * writes, not about what an agent can be talked into saying.
 */

import type { SecretReference, SecretResolveOptions } from './secret-references'
import { parseSecretReferences, resolveSecretString } from './secret-references'

/** One MCP server as harness stores it. */
export interface McpServer {
  name: string
  transport: 'stdio' | 'sse' | 'http'
  /** stdio only. */
  command?: string
  args?: string[]
  /** stdio only. Values may be `${VAR}` references. */
  env?: Record<string, string>
  /** sse and http only. */
  url?: string
  /** sse and http only. Values may be `${VAR}` references. */
  headers?: Record<string, string>
  enabled: boolean
}

/** What a driver receives: the same server with every reference resolved. */
export type ResolvedMcpServer =
  | { name: string, type: 'stdio', command: string, args: string[], env: Record<string, string> }
  | { name: string, type: 'sse' | 'http', url: string, headers: Record<string, string> }

/**
 * List all secret references (`${VAR}`, `op://...`, `secret://...`) declared
 * in an MCP server configuration without resolving any values.
 */
export function secretReferencesOf(server: McpServer): SecretReference[] {
  const out: SecretReference[] = []
  const seen = new Set<string>()
  const scan = (value: string | undefined) => {
    if (!value) return
    for (const ref of parseSecretReferences(value)) {
      if (seen.has(ref.raw)) continue
      seen.add(ref.raw)
      out.push(ref)
    }
  }
  scan(server.command)
  scan(server.url)
  for (const arg of server.args ?? []) scan(arg)
  for (const value of Object.values(server.env ?? {})) scan(value)
  for (const value of Object.values(server.headers ?? {})) scan(value)
  return out
}

/** An enabled server Harness left out because its configuration refers to something it could not read. */
export interface UnavailableMcpServer {
  name: string
  missing: SecretReference[]
}

/**
 * Prepare a profile's servers for a driver, reading `${VAR}`, 1Password
 * `op://`, and custom `secret://` references.
 *
 * Disabled servers are dropped rather than passed along disabled: the point of
 * the switch is that the agent never sees the tools, and a provider that
 * ignored an `enabled: false` flag would silently offer them anyway.
 *
 * A server that cannot work is dropped too: one missing its own required
 * field, or one whose reference did not resolve. An empty bearer token would
 * otherwise come back as an authentication error from inside the server, which
 * sends you to check a token that was never passed. `unavailable` names those
 * so the caller can say what is actually wrong.
 *
 * `resolvedSecrets` lets callers redact the values from diagnostic text.
 */
export async function resolveForDriver(
  servers: McpServer[],
  options: SecretResolveOptions = {},
): Promise<{ servers: ResolvedMcpServer[], unavailable: UnavailableMcpServer[], resolvedSecrets: string[] }> {
  const prepared = await Promise.all(servers.filter(server => server.enabled).map(async (server) => {
    const missing: SecretReference[] = []
    const secrets: string[] = []
    const text = async (input: string): Promise<string> => {
      const result = await resolveSecretString(input, options)
      missing.push(...result.missing)
      secrets.push(...result.resolvedSecrets)
      return result.value
    }
    const record = async (values: Record<string, string> = {}) => Object.fromEntries(
      await Promise.all(Object.entries(values).map(async ([key, value]) => [key, await text(value)] as const)),
    )

    let resolved: ResolvedMcpServer | undefined
    if (server.transport === 'stdio') {
      if (server.command) {
        resolved = {
          name: server.name,
          type: 'stdio',
          command: await text(server.command),
          args: await Promise.all((server.args ?? []).map(text)),
          env: await record(server.env),
        }
      }
    }
    else if (server.url) {
      resolved = { name: server.name, type: server.transport, url: await text(server.url), headers: await record(server.headers) }
    }
    return { name: server.name, resolved, missing, secrets }
  }))

  return {
    servers: prepared.flatMap(entry => entry.resolved && !entry.missing.length ? [entry.resolved] : []),
    unavailable: prepared.filter(entry => entry.missing.length)
      .map(({ name, missing }) => ({ name, missing: [...new Map(missing.map(ref => [ref.raw, ref])).values()] })),
    resolvedSecrets: prepared.flatMap(entry => entry.secrets),
  }
}
