import type { DriverKind } from '@harness/contract'
import type { ChatGptCredentialStore, DriverConfig } from '@harness/drivers'
import { providerConfigPath } from '@harness/drivers'
import { Database } from 'bun:sqlite'
import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

export type SavedProviderLaunch = Pick<DriverConfig, 'agentArgs' | 'binaryPath' | 'home' | 'codexSharedHome'> & { chatGptClientId?: string, kiroCredentialId?: string }

/** Every refusal that comes from the account being off, rather than gone. */
export const turnedOffAccount = 'This provider account is turned off. Turn it on in Providers settings, or choose another account.'
export const kiroCredentialPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u

export function chatGptCredentialDirectory(): string {
  return join(homedir(), '.harness', 'credentials', 'chatgpt')
}

export async function sameCodexSessionHome(source: SavedProviderLaunch, target: SavedProviderLaunch, workspacePath: string): Promise<boolean> {
  // Compare the native session storage, independent of the account's login.
  // Keep the canonical paths on the host.
  if (source.chatGptClientId || target.chatGptClientId) return false
  const defaultHome = process.env.CODEX_HOME?.trim() || join(homedir(), '.codex')
  const path = (launch: SavedProviderLaunch) => realpath(providerConfigPath(workspacePath, launch.codexSharedHome ?? launch.home ?? defaultHome))
  const [from, to] = await Promise.allSettled([path(source), path(target)])
  return from.status === 'fulfilled' && to.status === 'fulfilled' && from.value === to.value
}

interface ProviderRow {
  binary_path: string | null
  resolved_home: string | null
  config: string | null
}

interface ListedProviderRow extends ProviderRow {
  id: number
  driver_kind: DriverKind
}

interface ProviderAccountInput {
  kind: DriverKind
  name: string
  agentArgs?: string[]
  binaryPath?: string
  home?: string
  codexSharedHome?: string
  chatGptClientId?: string
  kiroCredentialId?: string
}

function resolveAccountPath(path: string, workspacePath?: string): string | undefined {
  if (workspacePath || isAbsolute(path) || path === '~' || path.startsWith('~/') || path.startsWith('~\\'))
    return providerConfigPath(workspacePath ?? '.', path)
}

function launchConfig(row: ProviderRow, workspacePath?: string): SavedProviderLaunch | null {
  const { agentArgs, chatGptClientId, codexSharedHome, kiroCredentialId } = providerSettings(row)
  if (typeof chatGptClientId === 'string' && /^oaiapp_[\w-]+$/u.test(chatGptClientId)) return { chatGptClientId }
  const binary = row.binary_path?.trim()
  const home = row.resolved_home?.trim()
  const shared = typeof codexSharedHome === 'string' ? codexSharedHome.trim() : ''
  const binaryPath = binary && (/[/\\]/.test(binary) ? resolveAccountPath(binary, workspacePath) : binary)
  const resolvedHome = home && resolveAccountPath(home, workspacePath)
  const sharedHome = shared && resolveAccountPath(shared, workspacePath)
  if ((binary && !binaryPath) || (home && !resolvedHome) || (shared && !sharedHome)) return null

  return {
    ...(Array.isArray(agentArgs) ? { agentArgs: agentArgs.map(String) } : {}),
    ...(binaryPath ? { binaryPath } : {}),
    ...(resolvedHome ? { home: resolvedHome } : {}),
    ...(sharedHome ? { codexSharedHome: sharedHome } : {}),
    ...(typeof kiroCredentialId === 'string' && kiroCredentialPattern.test(kiroCredentialId) ? { kiroCredentialId } : {}),
  }
}

function providerSettings(row: Pick<ProviderRow, 'config'>): {
  name?: unknown
  agentArgs?: unknown
  chatGptClientId?: unknown
  codexSharedHome?: unknown
  kiroCredentialId?: unknown
  enabled?: unknown
  accent?: unknown
  disabledWorkspaces?: unknown
} {
  try {
    const parsed = JSON.parse(row.config ?? '{}')
    return parsed && typeof parsed === 'object' ? parsed : {}
  }
  catch {
    return {}
  }
}

const ACCENT_COLOR = /^#[\da-f]{6}$/iu

function accountAccent(row: Pick<ProviderRow, 'config'>): string | undefined {
  const { accent } = providerSettings(row)
  return typeof accent === 'string' && ACCENT_COLOR.test(accent.trim()) ? accent.trim().toLowerCase() : undefined
}

function disabledWorkspaceIds(row: Pick<ProviderRow, 'config'>): number[] {
  const { disabledWorkspaces } = providerSettings(row)
  if (!Array.isArray(disabledWorkspaces)) return []
  return disabledWorkspaces.filter((id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0)
}

function accountName(row: Pick<ListedProviderRow, 'config' | 'id'>): string {
  const { name } = providerSettings(row)
  if (typeof name === 'string' && name.trim()) return name.trim().slice(0, 80)
  return `Account ${row.id}`
}

// An account the host turned off keeps its launch settings and its
// credentials; Harness just stops using it. The reference stores enablement as
// an optional key, so a row written before this setting existed, or by the
// host CLI, is on.
function accountEnabled(row: Pick<ProviderRow, 'config'>): boolean {
  return providerSettings(row).enabled !== false
}

export async function providerLaunchConfig(
  store: ChatGptCredentialStore,
  launch: SavedProviderLaunch,
): Promise<Pick<DriverConfig, 'agentArgs' | 'home' | 'binaryPath' | 'codexSharedHome' | 'chatGptPlan'>> {
  const { chatGptClientId, ...native } = launch
  delete native.kiroCredentialId
  if (!chatGptClientId) return native
  return {
    home: await store.runtimeHome(chatGptClientId),
    chatGptPlan: {
      connected: () => store.connected(chatGptClientId),
      accessToken: () => store.accessToken(chatGptClientId),
    },
  }
}

function hasProviderTable(db: Database): boolean {
  return Boolean(db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'provider_instances'").get())
}

/** Reads the host-side ProviderInstance model for an explicitly selected account. */
export class SavedProviderInstances {
  private db: Database | null = null

  constructor(private readonly databasePath: string) {}

  private table(): Database | null {
    const db = this.db ??= new Database(this.databasePath, { readonly: true })

    // Minimal and pre-migration databases still run default provider accounts.
    return hasProviderTable(db) ? db : null
  }

  find(instanceId: number, profileId: number, driver: DriverKind, workspacePath?: string): SavedProviderLaunch | null {
    if (!Number.isSafeInteger(instanceId) || instanceId <= 0) return null

    const row = this.table()?.query<ProviderRow, [number, number, DriverKind]>(
      `SELECT binary_path, resolved_home, config FROM provider_instances
       WHERE id = ? AND profile_id = ? AND driver_kind = ?`,
    ).get(instanceId, profileId, driver)

    // One chokepoint for every caller that is about to launch, probe or resume
    // through this account, so turning it off cannot be worked around by a
    // path that forgot to ask.
    return row && accountEnabled(row) ? launchConfig(row, workspacePath) : null
  }

  /** The account is saved in this profile, but it was turned off in settings. */
  turnedOff(instanceId: number | undefined, profileId: number, driver: DriverKind): boolean {
    if (instanceId === undefined || !Number.isSafeInteger(instanceId) || instanceId <= 0) return false
    const row = this.table()?.query<Pick<ProviderRow, 'config'>, [number, number, DriverKind]>(
      'SELECT config FROM provider_instances WHERE id = ? AND profile_id = ? AND driver_kind = ?',
    ).get(instanceId, profileId, driver)
    return row ? !accountEnabled(row) : false
  }

  /** The account is saved in this profile, whether or not it can launch. */
  has(instanceId: number | undefined, profileId: number, driver: DriverKind): boolean {
    if (instanceId === undefined || !Number.isSafeInteger(instanceId) || instanceId <= 0) return false
    return Boolean(this.table()?.query<{ id: number }, [number, number, DriverKind]>(
      'SELECT id FROM provider_instances WHERE id = ? AND profile_id = ? AND driver_kind = ?',
    ).get(instanceId, profileId, driver))
  }

  name(instanceId: number | undefined, profileId: number, driver: DriverKind): string | undefined {
    if (instanceId === undefined) return
    const row = this.table()?.query<Pick<ListedProviderRow, 'config' | 'id'>, [number, number, DriverKind]>(
      'SELECT id, config FROM provider_instances WHERE id = ? AND profile_id = ? AND driver_kind = ?',
    ).get(instanceId, profileId, driver)
    return row ? accountName(row) : undefined
  }

  list(profileId: number, workspacePath?: string): Array<{ id: number, kind: DriverKind, name: string, enabled: boolean, launch: SavedProviderLaunch }> {
    const rows = this.table()?.query<ListedProviderRow, [number]>(
      `SELECT id, driver_kind, config, binary_path, resolved_home FROM provider_instances
       WHERE profile_id = ? AND driver_kind IS NOT NULL ORDER BY id`,
    ).all(profileId) ?? []

    return rows.flatMap((row) => {
      const launch = launchConfig(row, workspacePath)
      return launch ? [{ id: row.id, kind: row.driver_kind, name: accountName(row), enabled: accountEnabled(row), launch }] : []
    })
  }

  close(): void {
    this.db?.close()
  }
}

/** Writes provider launch settings from the host CLI. Browser clients only read their catalog. */
export function addSavedProvider(
  databasePath: string,
  profileId: number,
  input: ProviderAccountInput,
): number {
  const name = input.name.trim()
  if (!name || name.length > 80) throw new Error('Enter an account name from 1 to 80 characters.')
  if (input.binaryPath?.includes('\0') || input.home?.includes('\0') || input.codexSharedHome?.includes('\0'))
    throw new Error('Provider paths cannot contain a null character.')
  const codexSharedHome = input.codexSharedHome?.trim() || undefined
  if (codexSharedHome && (input.kind !== 'codex' || !input.home?.trim() || input.chatGptClientId))
    throw new Error('A shared Codex session home requires a separate native login home.')
  if (input.chatGptClientId && (input.kind !== 'codex' || input.home || input.binaryPath || !/^oaiapp_[\w-]+$/u.test(input.chatGptClientId)))
    throw new Error('Managed ChatGPT requires a valid registration and its own Codex settings.')
  if (input.kiroCredentialId !== undefined && (input.kind !== 'kiro' || input.home || !kiroCredentialPattern.test(input.kiroCredentialId)))
    throw new Error('Kiro API key accounts require a separate Kiro home.')

  if (input.kind === 'acp' && !input.binaryPath?.trim()) throw new Error('Enter the command that starts this agent.')
  if (input.agentArgs && (input.kind !== 'acp' || input.agentArgs.some(value => value.includes('\0'))))
    throw new Error('Only a custom agent takes arguments.')

  using db = new Database(databasePath, { readwrite: true })
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000')
  if (!hasProviderTable(db)) throw new Error('Run ./buddy migrate before adding named provider accounts.')
  return db.transaction(() => {
    const profile = db.query<{ type: string, name: string }, [number]>(`
      SELECT type, json_extract(payload, '$.name') AS name FROM events
      WHERE type IN ('profile.created', 'profile.deleted') AND json_extract(payload, '$.profileId') = ?
      ORDER BY id DESC LIMIT 1
    `).get(profileId)
    if (profile?.type !== 'profile.created') throw new Error('No Harness profile has that ID.')

    const binaryPath = input.binaryPath?.trim() || null
    const home = input.home?.trim() || null
    const named = db.query<ListedProviderRow, [number, DriverKind]>(`
      SELECT id, driver_kind, config, binary_path, resolved_home FROM provider_instances
      WHERE profile_id = ? AND driver_kind = ? ORDER BY id
    `).all(profileId, input.kind).find(row => accountName(row).toLowerCase() === name.toLowerCase())
    if (named) {
      if (named.binary_path === binaryPath && named.resolved_home === home
        && providerSettings(named).chatGptClientId === input.chatGptClientId
        && providerSettings(named).kiroCredentialId === input.kiroCredentialId
        && Bun.deepEquals(providerSettings(named).agentArgs, input.agentArgs)
        && providerSettings(named).codexSharedHome === codexSharedHome) return named.id
      throw new Error('That account name already has different launch settings.')
    }

    // Harness profiles come from the event log. Keep a row for the model's
    // foreign key when an account is first attached, including older profiles.
    db.query('INSERT INTO profiles (id, name) VALUES (?, ?) ON CONFLICT (id) DO NOTHING').run(profileId, profile.name)
    const result = db.query<{ id: number }, [number, DriverKind, string, string | null, string | null]>(`
      INSERT INTO provider_instances (profile_id, driver_kind, config, status, binary_path, resolved_home)
      VALUES (?, ?, ?, 'unknown', ?, ?) RETURNING id
    `).get(profileId, input.kind, JSON.stringify({ name, agentArgs: input.agentArgs, chatGptClientId: input.chatGptClientId, codexSharedHome, kiroCredentialId: input.kiroCredentialId }), binaryPath, home)
    if (!result) throw new Error('Could not save the provider account.')
    return result.id
  }).immediate()
}

/**
 * Turns a saved account on or off from Providers settings. Launch settings and
 * stored credentials are kept, so turning it back on resumes the same account.
 */
export function setSavedProviderEnabled(databasePath: string, profileId: number, accountId: number, enabled: boolean): boolean {
  using db = new Database(databasePath, { readwrite: true })
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000')
  if (!hasProviderTable(db)) return false
  return db.transaction(() => {
    const row = db.query<Pick<ProviderRow, 'config'>, [number, number]>(
      'SELECT config FROM provider_instances WHERE id = ? AND profile_id = ?',
    ).get(accountId, profileId)
    if (!row) return false

    // Write the whole envelope back rather than patching the stored JSON, and
    // leave the key out when the account is on, so a row keeps the shape the
    // host CLI and older Harness versions wrote.
    const settings = providerSettings(row)
    delete settings.enabled
    const config = JSON.stringify(enabled ? settings : { ...settings, enabled: false })
    return db.query('UPDATE provider_instances SET config = ? WHERE id = ? AND profile_id = ?')
      .run(config, accountId, profileId).changes === 1
  }).immediate()
}

/**
 * Renames a saved account from Providers settings. The name is what the reader
 * recognises the account by in the picker and the composer, and it is also how
 * `addSavedProvider` decides whether an account already exists, so two
 * accounts of one driver cannot answer to the same name. Threads hold the
 * account's id, so a rename reaches every thread already using it and breaks
 * none of them.
 */
export function renameSavedProvider(databasePath: string, profileId: number, accountId: number, requested: string): boolean {
  const name = requested.trim()
  if (!name || name.length > 80) throw new Error('Enter an account name from 1 to 80 characters.')
  using db = new Database(databasePath, { readwrite: true })
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000')
  if (!hasProviderTable(db)) return false
  return db.transaction(() => {
    const row = db.query<Pick<ListedProviderRow, 'config' | 'driver_kind'>, [number, number]>(
      'SELECT config, driver_kind FROM provider_instances WHERE id = ? AND profile_id = ?',
    ).get(accountId, profileId)
    if (!row) return false
    const taken = db.query<ListedProviderRow, [number, DriverKind, number]>(`
      SELECT id, driver_kind, config, binary_path, resolved_home FROM provider_instances
      WHERE profile_id = ? AND driver_kind = ? AND id != ? ORDER BY id
    `).all(profileId, row.driver_kind, accountId).some(other => accountName(other).toLowerCase() === name.toLowerCase())
    if (taken) throw new Error('Another account of this provider already has that name.')

    // Write the whole envelope back, the way the toggle does, so a row keeps
    // the shape the host CLI and older Harness versions wrote.
    const settings = providerSettings(row)
    return db.query('UPDATE provider_instances SET config = ? WHERE id = ? AND profile_id = ?')
      .run(JSON.stringify({ ...settings, name }), accountId, profileId).changes === 1
  }).immediate()
}

export function removeSavedProvider(databasePath: string, profileId: number, accountId: number): boolean {
  using db = new Database(databasePath, { readwrite: true })
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000')
  if (!hasProviderTable(db)) return false
  return db.query('DELETE FROM provider_instances WHERE id = ? AND profile_id = ?').run(accountId, profileId).changes === 1
}

/** Set or clear a saved provider account's hex accent color (e.g. `#3b82f6`). */
export function setSavedProviderAccent(databasePath: string, profileId: number, accountId: number, accent: string | null): boolean {
  const clean = accent === null || accent === '' ? null : accent.trim().toLowerCase()
  if (clean !== null && !ACCENT_COLOR.test(clean))
    throw new Error('Choose a 6-digit hex accent color such as #3b82f6.')
  using db = new Database(databasePath, { readwrite: true })
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000')
  if (!hasProviderTable(db)) return false
  return db.transaction(() => {
    const row = db.query<Pick<ProviderRow, 'config'>, [number, number]>(
      'SELECT config FROM provider_instances WHERE id = ? AND profile_id = ?',
    ).get(accountId, profileId)
    if (!row) return false
    const settings = providerSettings(row)
    delete settings.accent
    const next = clean ? { ...settings, accent: clean } : settings
    return db.query('UPDATE provider_instances SET config = ? WHERE id = ? AND profile_id = ?')
      .run(JSON.stringify(next), accountId, profileId).changes === 1
  }).immediate()
}

/** Enable or disable a saved provider account for a specific workspace/project. */
export function setSavedProviderProjectEnabled(
  databasePath: string,
  profileId: number,
  accountId: number,
  workspaceId: number,
  enabled: boolean,
): boolean {
  if (!Number.isSafeInteger(workspaceId) || workspaceId <= 0) return false
  using db = new Database(databasePath, { readwrite: true })
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000')
  if (!hasProviderTable(db)) return false
  return db.transaction(() => {
    const row = db.query<Pick<ProviderRow, 'config'>, [number, number]>(
      'SELECT config FROM provider_instances WHERE id = ? AND profile_id = ?',
    ).get(accountId, profileId)
    if (!row) return false
    const settings = providerSettings(row)
    const disabled = new Set(disabledWorkspaceIds(row))
    if (enabled) disabled.delete(workspaceId)
    else disabled.add(workspaceId)
    delete settings.disabledWorkspaces
    const next = disabled.size > 0 ? { ...settings, disabledWorkspaces: [...disabled].sort((a, b) => a - b) } : settings
    return db.query('UPDATE provider_instances SET config = ? WHERE id = ? AND profile_id = ?')
      .run(JSON.stringify(next), accountId, profileId).changes === 1
  }).immediate()
}

/** Check whether a saved provider account is enabled globally and for a given workspace. */
export function readSavedProviderMeta(
  databasePath: string,
  profileId: number,
  accountId: number,
): { enabled: boolean, accent?: string, disabledWorkspaces: number[] } | null {
  using db = new Database(databasePath, { readonly: true })
  if (!hasProviderTable(db)) return null
  const row = db.query<Pick<ProviderRow, 'config'>, [number, number]>(
    'SELECT config FROM provider_instances WHERE id = ? AND profile_id = ?',
  ).get(accountId, profileId)
  if (!row) return null
  return {
    enabled: accountEnabled(row),
    accent: accountAccent(row),
    disabledWorkspaces: disabledWorkspaceIds(row),
  }
}

/** CLI logout command specification for native provider accounts. */
export function providerLogoutCommand(kind: DriverKind): { binary: string, args: string[] } | null {
  if (kind === 'claude') return { binary: 'claude', args: ['auth', 'logout'] }
  if (kind === 'codex') return { binary: 'codex', args: ['logout'] }
  if (kind === 'cursor') return { binary: 'cursor-agent', args: ['logout'] }
  if (kind === 'grok') return { binary: 'grok', args: ['logout'] }
  if (kind === 'antigravity') return { binary: 'agy', args: ['logout'] }
  return null
}
