/**
 * External agent enrollment and scoped token authorization.
 *
 * External agents (headless workers, CI bots, third-party ACP clients) enroll
 * per profile with an explicit set of scopes and optional expiration. Only the
 * SHA-256 hash of the bearer token is persisted; plaintext tokens are returned
 * once at enrollment and never stored or exported.
 */

import type { Database } from 'bun:sqlite'
import { randomBytes } from 'node:crypto'
import { hashesMatch, hashToken } from './access'

export const EXTERNAL_AGENT_SCOPES = [
  'threads:read',
  'threads:write',
  'approvals:decide',
  'mcp:invoke',
  'workflows:trigger',
] as const

export type ExternalAgentScope = typeof EXTERNAL_AGENT_SCOPES[number]

export interface ExternalAgentRecord {
  id: string
  profileId: number
  name: string
  scopes: ExternalAgentScope[]
  createdAt: number
  expiresAt: number | null
  revokedAt: number | null
  lastUsedAt: number | null
}

export interface ExternalAgentEnrollment {
  agent: ExternalAgentRecord
  /** Plaintext bearer token, returned once at enrollment and never persisted. */
  token: string
}

type AgentRow = {
  id: string
  profile_id: number
  name: string
  token_hash: string
  scopes: string
  created_at: number
  expires_at: number | null
  revoked_at: number | null
  last_used_at: number | null
}

function present(row: AgentRow): ExternalAgentRecord {
  return {
    id: row.id,
    profileId: row.profile_id,
    name: row.name,
    scopes: JSON.parse(row.scopes) as ExternalAgentScope[],
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    lastUsedAt: row.last_used_at,
  }
}

export function validateExternalAgentScopes(input: unknown): ExternalAgentScope[] | null {
  if (!Array.isArray(input) || input.length === 0) return null
  const allowed = new Set<string>(EXTERNAL_AGENT_SCOPES)
  const out = new Set<ExternalAgentScope>()
  for (const item of input) {
    if (typeof item !== 'string' || !allowed.has(item)) return null
    out.add(item as ExternalAgentScope)
  }
  return [...out]
}

export class ExternalAgentStore {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS harness_external_agents (
        id TEXT PRIMARY KEY,
        profile_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        scopes TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        revoked_at INTEGER,
        last_used_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS harness_external_agents_profile
        ON harness_external_agents (profile_id);
    `)
  }

  enroll(input: {
    profileId: number
    name: string
    scopes: ExternalAgentScope[]
    expiresInMs?: number | null
  }, now = Date.now()): ExternalAgentEnrollment {
    const name = input.name.trim()
    if (!name || name.length > 80 || /\p{Cc}/u.test(name))
      throw new Error('External agent name must be 1 to 80 printable characters.')
    const scopes = validateExternalAgentScopes(input.scopes)
    if (!scopes)
      throw new Error('External agent requires at least one valid scope.')
    const expiresAt = typeof input.expiresInMs === 'number' && input.expiresInMs > 0
      ? now + input.expiresInMs
      : null
    const id = crypto.randomUUID()
    const token = 'hag_' + randomBytes(32).toString('base64url')
    const tokenHash = hashToken(token)

    this.db.query(`INSERT INTO harness_external_agents
      (id, profile_id, name, token_hash, scopes, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(id, input.profileId, name, tokenHash, JSON.stringify(scopes), now, expiresAt)

    const row = this.db.query<AgentRow, [string]>(
      'SELECT * FROM harness_external_agents WHERE id = ?',
    ).get(id)!
    return { agent: present(row), token }
  }

  list(profileId: number): ExternalAgentRecord[] {
    return this.db.query<AgentRow, [number]>(
      'SELECT * FROM harness_external_agents WHERE profile_id = ? ORDER BY created_at DESC',
    ).all(profileId).map(present)
  }

  revoke(profileId: number, agentId: string, now = Date.now()): boolean {
    return this.db.query(
      'UPDATE harness_external_agents SET revoked_at = ? WHERE profile_id = ? AND id = ? AND revoked_at IS NULL',
    ).run(now, profileId, agentId).changes === 1
  }

  authenticate(
    token: string,
    requiredScope: ExternalAgentScope,
    now = Date.now(),
  ): { ok: true, agent: ExternalAgentRecord } | { ok: false, error: 'invalid_token' | 'revoked' | 'expired' | 'insufficient_scope' } {
    if (!token.startsWith('hag_') || token.length < 20)
      return { ok: false, error: 'invalid_token' }
    const tokenHash = hashToken(token)
    const row = this.db.query<AgentRow, [string]>(
      'SELECT * FROM harness_external_agents WHERE token_hash = ?',
    ).get(tokenHash)
    if (!row || !hashesMatch(row.token_hash, tokenHash))
      return { ok: false, error: 'invalid_token' }
    if (row.revoked_at !== null)
      return { ok: false, error: 'revoked' }
    if (row.expires_at !== null && row.expires_at <= now)
      return { ok: false, error: 'expired' }
    const agent = present(row)
    if (!agent.scopes.includes(requiredScope))
      return { ok: false, error: 'insufficient_scope' }
    this.db.query('UPDATE harness_external_agents SET last_used_at = ? WHERE id = ?').run(now, row.id)
    return { ok: true, agent: { ...agent, lastUsedAt: now } }
  }
}
