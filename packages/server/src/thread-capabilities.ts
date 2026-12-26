/**
 * Per-thread MCP server and skill selection overrides, concise question topic
 * pills, and cross-store environment renaming helpers.
 */

import type { Database } from 'bun:sqlite'
import type { McpServer } from './mcp'

export interface ThreadCapabilityOverride {
  sessionId: number
  enabledMcpServers: string[]
  disabledMcpServers: string[]
  enabledSkills: string[]
  disabledSkills: string[]
  updatedAt: number
}

export interface ThreadCapabilityInput {
  enabledMcpServers?: string[]
  disabledMcpServers?: string[]
  enabledSkills?: string[]
  disabledSkills?: string[]
}

function normalizeNameList(values: unknown): string[] {
  if (!Array.isArray(values)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of values) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || trimmed.length > 120) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
  }
  return out
}

function parseJsonArray(raw: string): string[] {
  try {
    return normalizeNameList(JSON.parse(raw))
  }
  catch {
    return []
  }
}

export class ThreadCapabilitiesStore {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS harness_thread_capabilities (
        session_id INTEGER PRIMARY KEY,
        enabled_mcp_servers TEXT NOT NULL,
        disabled_mcp_servers TEXT NOT NULL,
        enabled_skills TEXT NOT NULL,
        disabled_skills TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `)
  }

  get(sessionId: number): ThreadCapabilityOverride {
    const row = this.db.query<{
      session_id: number
      enabled_mcp_servers: string
      disabled_mcp_servers: string
      enabled_skills: string
      disabled_skills: string
      updated_at: number
    }, [number]>(
      'SELECT * FROM harness_thread_capabilities WHERE session_id = ?',
    ).get(sessionId)

    if (!row) {
      return {
        sessionId,
        enabledMcpServers: [],
        disabledMcpServers: [],
        enabledSkills: [],
        disabledSkills: [],
        updatedAt: 0,
      }
    }

    return {
      sessionId: row.session_id,
      enabledMcpServers: parseJsonArray(row.enabled_mcp_servers),
      disabledMcpServers: parseJsonArray(row.disabled_mcp_servers),
      enabledSkills: parseJsonArray(row.enabled_skills),
      disabledSkills: parseJsonArray(row.disabled_skills),
      updatedAt: row.updated_at,
    }
  }

  set(sessionId: number, input: ThreadCapabilityInput): ThreadCapabilityOverride {
    if (!Number.isSafeInteger(sessionId) || sessionId <= 0) {
      throw new Error('sessionId must be a positive integer.')
    }
    const disabledMcpServers = normalizeNameList(input.disabledMcpServers)
    const disabledMcpKeys = new Set(disabledMcpServers.map(s => s.toLowerCase()))
    const enabledMcpServers = normalizeNameList(input.enabledMcpServers)
      .filter(s => !disabledMcpKeys.has(s.toLowerCase()))

    const disabledSkills = normalizeNameList(input.disabledSkills)
    const disabledSkillKeys = new Set(disabledSkills.map(s => s.toLowerCase()))
    const enabledSkills = normalizeNameList(input.enabledSkills)
      .filter(s => !disabledSkillKeys.has(s.toLowerCase()))

    const updatedAt = Date.now()
    this.db.query(`
      INSERT INTO harness_thread_capabilities (
        session_id, enabled_mcp_servers, disabled_mcp_servers, enabled_skills, disabled_skills, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        enabled_mcp_servers = excluded.enabled_mcp_servers,
        disabled_mcp_servers = excluded.disabled_mcp_servers,
        enabled_skills = excluded.enabled_skills,
        disabled_skills = excluded.disabled_skills,
        updated_at = excluded.updated_at
    `).run(
      sessionId,
      JSON.stringify(enabledMcpServers),
      JSON.stringify(disabledMcpServers),
      JSON.stringify(enabledSkills),
      JSON.stringify(disabledSkills),
      updatedAt,
    )

    return {
      sessionId,
      enabledMcpServers,
      disabledMcpServers,
      enabledSkills,
      disabledSkills,
      updatedAt,
    }
  }

  clear(sessionId: number): boolean {
    return this.db.query('DELETE FROM harness_thread_capabilities WHERE session_id = ?').run(sessionId).changes === 1
  }
}

/**
 * Apply per-thread MCP enable/disable overrides on top of a profile's server list.
 * Explicit disables win over enables.
 */
export function resolveThreadMcpServers(
  profileServers: McpServer[],
  override?: ThreadCapabilityOverride | null,
): McpServer[] {
  if (!override) return profileServers.map(server => ({ ...server }))
  const enabledSet = new Set(override.enabledMcpServers.map(s => s.toLowerCase()))
  const disabledSet = new Set(override.disabledMcpServers.map(s => s.toLowerCase()))

  return profileServers.map((server) => {
    const key = server.name.toLowerCase()
    let enabled = server.enabled
    if (enabledSet.has(key)) enabled = true
    if (disabledSet.has(key)) enabled = false
    return { ...server, enabled }
  })
}

/**
 * Apply per-thread skill enable/disable overrides on top of discovered skills.
 */
export function resolveThreadSkills(
  availableSkills: string[],
  override?: ThreadCapabilityOverride | null,
): string[] {
  const base = normalizeNameList(availableSkills)
  if (!override) return base
  const disabledSet = new Set(override.disabledSkills.map(s => s.toLowerCase()))
  const result: string[] = []
  const seen = new Set<string>()

  for (const skill of base) {
    const key = skill.toLowerCase()
    if (disabledSet.has(key) || seen.has(key)) continue
    seen.add(key)
    result.push(skill)
  }

  for (const extra of override.enabledSkills) {
    const key = extra.toLowerCase()
    if (disabledSet.has(key) || seen.has(key)) continue
    seen.add(key)
    result.push(extra)
  }

  return result
}

export interface QuestionTopicInput {
  topic?: string | null
  header?: string | null
  question?: string | null
}

/**
 * Derive a concise topic pill label (1 to 4 words, max 28 chars) for a
 * structured agent question card.
 */
export function normalizeQuestionTopic(input: QuestionTopicInput): string {
  const candidate = [input.topic, input.header, input.question]
    .find(value => typeof value === 'string' && value.trim().length > 0) ?? 'Question'

  const cleaned = candidate
    .replace(/[`*_#[\]()]/gu, ' ')
    .replace(/[?!.:;,/\\]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()

  if (!cleaned) return 'Question'

  const words = cleaned.split(' ').slice(0, 4)
  let label = words.join(' ')
  if (label.length > 28) {
    label = label.slice(0, 25).trimEnd() + '...'
  }
  return label
}

export interface EnvironmentRecord {
  id: string
  name: string
  url?: string
}

export interface EnvironmentRenameSnapshot {
  environments: EnvironmentRecord[]
  environmentOverrides?: Record<string, Record<string, unknown>>
  bookmarks?: Array<{ id: string, environmentId: string, environmentName?: string }>
}

export interface EnvironmentRenameResult {
  snapshot: EnvironmentRenameSnapshot
  previousName: string
  newName: string
  updatedBookmarks: number
  preservedOverride: boolean
}

/**
 * Rename an environment across its primary record, scoped preference map, and
 * cached bookmark labels while enforcing uniqueness.
 */
export function renameEnvironmentEverywhere(
  snapshot: EnvironmentRenameSnapshot,
  environmentId: string,
  requestedName: string,
): EnvironmentRenameResult {
  const id = environmentId.trim()
  const newName = requestedName.replace(/\s+/gu, ' ').trim()
  if (!id) throw new Error('environmentId is required.')
  if (!newName) throw new Error('Environment name cannot be empty.')
  if (newName.length > 80) throw new Error('Environment name must be 80 characters or fewer.')

  const target = snapshot.environments.find(env => env.id === id)
  if (!target) throw new Error(`Environment "${id}" was not found.`)

  const duplicate = snapshot.environments.find(
    env => env.id !== id && env.name.trim().toLowerCase() === newName.toLowerCase(),
  )
  if (duplicate) {
    throw new Error(`An environment named "${newName}" already exists.`)
  }

  const previousName = target.name
  const environments = snapshot.environments.map(env =>
    env.id === id ? { ...env, name: newName } : { ...env },
  )

  let updatedBookmarks = 0
  const bookmarks = snapshot.bookmarks?.map((bookmark) => {
    if (bookmark.environmentId !== id) return { ...bookmark }
    updatedBookmarks += 1
    return { ...bookmark, environmentName: newName }
  })

  const environmentOverrides = snapshot.environmentOverrides
    ? { ...snapshot.environmentOverrides }
    : undefined
  const preservedOverride = Boolean(environmentOverrides && Object.prototype.hasOwnProperty.call(environmentOverrides, id))

  return {
    snapshot: {
      environments,
      ...(environmentOverrides ? { environmentOverrides } : {}),
      ...(bookmarks ? { bookmarks } : {}),
    },
    previousName,
    newName,
    updatedBookmarks,
    preservedOverride,
  }
}
