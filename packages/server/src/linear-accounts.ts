/**
 * Multi-account and multi-team Linear registry (T3 Code v0.1.18 #39179).
 *
 * Allows a single Harness profile to connect multiple Linear workspaces and
 * teams, routing issue lookups by team key while keeping credentials as
 * secret references (`${VAR}` or `op://...`).
 */

import type { Database } from 'bun:sqlite'

export interface LinearAccountRecord {
  id: string
  profileId: number
  label: string
  workspaceSlug: string
  teamKeys: string[]
  defaultTeamKey: string | null
  tokenRef: string
  isDefault: boolean
  updatedAt: number
}

export interface LinearAccountInput {
  id?: string
  label: string
  workspaceSlug: string
  teamKeys?: string[]
  defaultTeamKey?: string | null
  tokenRef: string
  isDefault?: boolean
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/iu
const TEAM_KEY_RE = /^[A-Z][A-Z0-9]{0,15}$/u

function normalizeTeamKeys(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const key = item.trim().toUpperCase()
    if (!TEAM_KEY_RE.test(key) || seen.has(key)) continue
    seen.add(key)
    out.push(key)
    if (out.length >= 50) break
  }
  return out
}

export class LinearAccountStore {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS harness_linear_accounts (
        id TEXT PRIMARY KEY,
        profile_id INTEGER NOT NULL,
        label TEXT NOT NULL,
        workspace_slug TEXT NOT NULL,
        team_keys_json TEXT NOT NULL,
        default_team_key TEXT,
        token_ref TEXT NOT NULL,
        is_default INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS harness_linear_accounts_profile ON harness_linear_accounts (profile_id);
    `)
  }

  list(profileId: number): LinearAccountRecord[] {
    const rows = this.db.query<Record<string, unknown>, [number]>(
      'SELECT * FROM harness_linear_accounts WHERE profile_id = ? ORDER BY is_default DESC, label ASC',
    ).all(profileId)

    return rows.map(row => ({
      id: String(row.id),
      profileId: Number(row.profile_id),
      label: String(row.label),
      workspaceSlug: String(row.workspace_slug),
      teamKeys: JSON.parse(String(row.team_keys_json)) as string[],
      defaultTeamKey: typeof row.default_team_key === 'string' ? row.default_team_key : null,
      tokenRef: String(row.token_ref),
      isDefault: Number(row.is_default) === 1,
      updatedAt: Number(row.updated_at),
    }))
  }

  upsert(profileId: number, input: LinearAccountInput): LinearAccountRecord {
    const label = input.label.trim()
    if (!label || label.length > 80 || /\p{Cc}/u.test(label)) {
      throw new Error('Linear account label must be 1 to 80 printable characters.')
    }
    const workspaceSlug = input.workspaceSlug.trim().toLowerCase()
    if (!SLUG_RE.test(workspaceSlug)) {
      throw new Error('Linear workspaceSlug must contain letters, digits, or hyphens.')
    }
    const tokenRef = input.tokenRef.trim()
    if (!tokenRef || tokenRef.length > 256 || /\p{Cc}/u.test(tokenRef)) {
      throw new Error('Linear tokenRef is required.')
    }
    if (!tokenRef.startsWith('${') && !tokenRef.startsWith('op://') && !tokenRef.startsWith('env:')) {
      throw new Error('Linear tokenRef must be a secret reference (${VAR}, env:VAR, or op://...) rather than a raw API key.')
    }

    const teamKeys = normalizeTeamKeys(input.teamKeys)
    const rawDefaultTeam = input.defaultTeamKey?.trim().toUpperCase() || null
    const defaultTeamKey = rawDefaultTeam && TEAM_KEY_RE.test(rawDefaultTeam)
      ? rawDefaultTeam
      : (teamKeys[0] ?? null)
    if (defaultTeamKey && !teamKeys.includes(defaultTeamKey)) {
      teamKeys.unshift(defaultTeamKey)
    }

    const existingList = this.list(profileId)
    const id = input.id?.trim() || crypto.randomUUID()
    const isDefault = input.isDefault === true || existingList.length === 0
    const updatedAt = Date.now()

    this.db.transaction(() => {
      if (isDefault) {
        this.db.query('UPDATE harness_linear_accounts SET is_default = 0 WHERE profile_id = ?').run(profileId)
      }
      this.db.query(`
        INSERT INTO harness_linear_accounts (
          id, profile_id, label, workspace_slug, team_keys_json, default_team_key, token_ref, is_default, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          label = excluded.label,
          workspace_slug = excluded.workspace_slug,
          team_keys_json = excluded.team_keys_json,
          default_team_key = excluded.default_team_key,
          token_ref = excluded.token_ref,
          is_default = excluded.is_default,
          updated_at = excluded.updated_at
      `).run(id, profileId, label, workspaceSlug, JSON.stringify(teamKeys), defaultTeamKey, tokenRef, isDefault ? 1 : 0, updatedAt)
    })()

    return this.list(profileId).find(acc => acc.id === id)!
  }

  resolveForTeam(profileId: number, teamKey?: string | null): LinearAccountRecord | null {
    const accounts = this.list(profileId)
    if (!accounts.length) return null
    const normalized = teamKey?.trim().toUpperCase()
    if (normalized) {
      const exact = accounts.find(acc => acc.teamKeys.includes(normalized))
      if (exact) return exact
    }
    return accounts.find(acc => acc.isDefault) ?? accounts[0] ?? null
  }

  remove(profileId: number, accountId: string): boolean {
    return this.db.query('DELETE FROM harness_linear_accounts WHERE profile_id = ? AND id = ?').run(profileId, accountId).changes === 1
  }
}
