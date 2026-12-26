/**
 * Host-privileged loopback HTTP endpoints for managed policy inspection,
 * SQLite storage maintenance, scoped guest links, and settings export/import.
 */

import type { HarnessState } from '@harness/engine'
import { Database } from 'bun:sqlite'
import { GUEST_ACCESS_SCOPES, GuestAccessStore, type GuestAccessScope } from './hosted-relay'
import { loadEffectivePolicy } from './managed-policy'
import { readRepositoryBody } from './repository-commit'
import { exportSettingsBundle, importSettingsBundle, type EnvironmentScopedPreferences } from './settings-i18n'
import { inspectStorage, runStorageMaintenance } from './storage-maintenance'

export const operationRoutes = new Set([
  '/api/policy',
  '/api/storage',
  '/api/guest-links',
  '/api/settings/export',
  '/api/settings/import',
])

const headers = { 'cache-control': 'private, no-store', 'x-frame-options': 'DENY' }

export class OperationStores {
  private readonly db: Database
  readonly guests: GuestAccessStore

  constructor(databasePath: string) {
    this.db = new Database(databasePath)
    this.guests = new GuestAccessStore(this.db)
  }

  close() {
    this.db.close()
  }
}

async function parseJson(request: Request): Promise<Record<string, unknown> | null> {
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

export async function respondOperations(
  stores: OperationStores,
  state: HarnessState,
  databasePath: string,
  request: Request,
  url: URL,
): Promise<Response> {
  const json = (value: unknown, status = 200) => Response.json(value, { status, headers })

  if (url.pathname === '/api/policy') {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET' } })
    return json({ policy: loadEffectivePolicy() })
  }

  if (url.pathname === '/api/storage') {
    if (request.method === 'GET') {
      return json({ storage: inspectStorage(databasePath) })
    }
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, POST' } })
    const body = await parseJson(request)
    if (!body) return json({ error: 'invalid' }, 400)
    const vacuum = body.vacuum === true
    const pruneDays = typeof body.pruneReceiptsOlderThanDays === 'number' && Number.isFinite(body.pruneReceiptsOlderThanDays)
      ? Math.floor(body.pruneReceiptsOlderThanDays)
      : undefined
    return json({ result: runStorageMaintenance(databasePath, { vacuum, pruneReceiptsOlderThanDays: pruneDays }) })
  }

  if (url.pathname === '/api/guest-links') {
    const profileId = Number(url.searchParams.get('profile') ?? state.profiles.keys().next().value)
    if (!state.profiles.has(profileId)) return json({ error: 'missing-profile' }, 404)
    if (request.method === 'GET') {
      return json({ profileId, grants: stores.guests.list(profileId) })
    }
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, POST' } })
    const body = await parseJson(request)
    if (!body) return json({ error: 'invalid' }, 400)
    if (body.action === 'issue') {
      const allowedScopes = new Set<string>(GUEST_ACCESS_SCOPES)
      const scopes = Array.isArray(body.scopes)
        ? body.scopes.filter((s): s is GuestAccessScope => typeof s === 'string' && allowedScopes.has(s))
        : []
      const label = typeof body.label === 'string' ? body.label : ''
      const ttlMs = typeof body.ttlMs === 'number' ? body.ttlMs : 3_600_000
      const sessionIds = Array.isArray(body.sessionIds)
        ? body.sessionIds.filter((id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0)
        : null
      try {
        return json(stores.guests.issue({ profileId, label, scopes, sessionIds, ttlMs }), 201)
      }
      catch (error) {
        return json({ error: error instanceof Error ? error.message : 'invalid' }, 400)
      }
    }
    if (body.action === 'revoke') {
      if (typeof body.id !== 'string') return json({ error: 'invalid' }, 400)
      const revoked = stores.guests.revoke(profileId, body.id)
      return json({ id: body.id, revoked }, revoked ? 200 : 404)
    }
    return json({ error: 'invalid' }, 400)
  }

  if (url.pathname === '/api/settings/export') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })
    const body = await parseJson(request)
    if (!body) return json({ error: 'invalid' }, 400)
    const prefs = (body.preferences ?? {}) as EnvironmentScopedPreferences
    const overrides = (body.environmentOverrides ?? {}) as Record<string, Partial<EnvironmentScopedPreferences>>
    return json({ bundle: exportSettingsBundle(prefs, overrides) })
  }

  if (url.pathname === '/api/settings/import') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })
    const raw = await readRepositoryBody(request, 256_000)
    if (raw === null) return json({ error: 'invalid' }, 400)
    const result = importSettingsBundle(raw)
    return json(result, result.ok ? 200 : 400)
  }

  return json({ error: 'not-found' }, 404)
}
