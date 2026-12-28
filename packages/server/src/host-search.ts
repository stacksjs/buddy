/**
 * Search threads on another Harness host.
 *
 * It is off until someone on the computer being searched creates a link for one
 * profile. The other host trades that link for a key of its own. The key only
 * searches: no other route accepts it, so it cannot open a thread, read a file,
 * or send a message. This host keeps a hash of the key, and revoking it here
 * works from the next request.
 *
 * Hosts talk to each other directly. The key stays in a private file on the
 * host that searches and never reaches a page, and a page on another site still
 * cannot read anything here.
 */

import type { Database } from 'bun:sqlite'
import type { ThreadSearchMatch } from './thread-search'
import { randomBytes } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { hashToken } from './access'
import { fetchWithCredential } from './credentialed-fetch'
import { directOrigin, isEnvironmentId } from './direct-environment'
import { writePrivate } from './issue-tracker-accounts'
import { readRepositoryBody, readRepositoryInput } from './repository-commit'

export const HOST_SEARCH_PATH = '/environment/search'
export const HOST_SEARCH_CONNECT_PATH = HOST_SEARCH_PATH + '/connect'

const INVITATION_TTL_MS = 5 * 60_000
const SEARCH_TIMEOUT_MS = 4000
const MAX_HOSTS = 16
const MAX_RESULTS = 30
const MAX_REPLY_BYTES = 256 * 1024
const keyPattern = /^[\w-]{43}$/u

/** A host that may search one profile here. */
export interface SearchGrant {
  id: number
  profileId: number
  label: string
  createdAt: number
  lastUsedAt: number | null
}

/** A host this one may search, shown in one profile. */
export interface SearchHost {
  id: string
  profileId: number
  environmentId: string
  label: string
  origin: string
}

export interface HostSearchReply extends SearchHost {
  results: ThreadSearchMatch[]
  error?: string
}

/** An error whose message is written for the person connecting a host. */
export class HostSearchError extends Error {}

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.replace(/[\p{Cc}\s]+/gu, ' ').trim().slice(0, max) : ''
}

export class SearchGrants {
  /** Only one link works at a time, and it is never written down. */
  private invitation: { codeHash: string, profileId: number, expiresAt: number } | null = null

  constructor(private readonly db: Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS harness_search_grants (
      id INTEGER PRIMARY KEY AUTOINCREMENT, profile_id INTEGER NOT NULL, environment_id TEXT NOT NULL, label TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, last_used_at INTEGER, UNIQUE (environment_id, profile_id))`)
  }

  invite(profileId: number, now = Date.now()): { code: string, expiresAt: number } {
    const code = randomBytes(32).toString('base64url')
    this.invitation = { codeHash: hashToken(code), profileId, expiresAt: now + INVITATION_TTL_MS }
    return { code, expiresAt: this.invitation.expiresAt }
  }

  /** Trade a link for a key. The link stops working, and an earlier key for the same host is replaced. */
  redeem(code: string, environmentId: string, label: string, now = Date.now()): string | null {
    const invitation = this.invitation
    if (!invitation || now >= invitation.expiresAt || hashToken(code) !== invitation.codeHash) return null
    this.invitation = null
    const token = randomBytes(32).toString('base64url')
    this.db.query(`INSERT INTO harness_search_grants (profile_id, environment_id, label, token_hash, created_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (environment_id, profile_id) DO UPDATE SET label = excluded.label, token_hash = excluded.token_hash,
      created_at = excluded.created_at, last_used_at = NULL`).run(invitation.profileId, environmentId, label, hashToken(token), now)
    return token
  }

  /** The profile this key searches, or null for one that is wrong or revoked. */
  use(token: string, now = Date.now()): { id: number, profileId: number } | null {
    return this.db.query<{ id: number, profileId: number }, [number, string]>(
      'UPDATE harness_search_grants SET last_used_at = ? WHERE token_hash = ? RETURNING id, profile_id AS profileId',
    ).get(now, hashToken(token))
  }

  list(profileId: number): SearchGrant[] {
    return this.db.query<SearchGrant, [number]>(`SELECT id, profile_id AS profileId, label, created_at AS createdAt, last_used_at AS lastUsedAt
      FROM harness_search_grants WHERE profile_id = ? ORDER BY id`).all(profileId)
  }

  /** Stop an unused link from working. */
  endInvitation(): void {
    this.invitation = null
  }

  revoke(id: number): boolean {
    return this.db.query('DELETE FROM harness_search_grants WHERE id = ?').run(id).changes === 1
  }
}

/** Answer another host. These routes run before sign-in, so they accept nothing but a link or a search key. */
export async function respondToSearchingHost(grants: SearchGrants, request: Request, url: URL,
  self: () => Promise<{ environmentId: string, label: string }>, search: (profileId: number, query: string) => ThreadSearchMatch[],
): Promise<Response> {
  const headers = { 'cache-control': 'private, no-store' }
  const refuse = (status: number) => new Response(null, { status, headers })
  if (request.method === 'GET')
    return new Response('Paste this link in Settings > Environments on the host that will search.', { headers: { ...headers, 'referrer-policy': 'no-referrer' } })
  // A browser says where a request came from. Hosts do not, so no page can use a key here.
  if (request.headers.has('origin') || request.headers.has('sec-fetch-site')) return refuse(403)

  if (url.pathname === HOST_SEARCH_CONNECT_PATH) {
    if (request.method !== 'POST') return refuse(405)
    const body = await readRepositoryInput(request, 2048)
    const label = text(body?.label, 160)
    if (typeof body?.code !== 'string' || !isEnvironmentId(body.environmentId) || !label) return refuse(400)
    const { environmentId, label: ownLabel } = await self()
    if (body.environmentId === environmentId) return refuse(409)
    const key = grants.redeem(body.code, body.environmentId, label)
    return key ? Response.json({ key, environmentId, label: ownLabel }, { status: 201, headers }) : refuse(401)
  }

  const authorization = request.headers.get('authorization')
  const key = authorization?.startsWith('Bearer ') ? authorization.slice(7) : ''
  const grant = keyPattern.test(key) ? grants.use(key) : null
  if (!grant) return refuse(401)
  if (request.method === 'DELETE') {
    grants.revoke(grant.id)
    return refuse(204)
  }
  if (request.method !== 'POST') return refuse(405)
  const body = await readRepositoryInput(request, 2048)
  if (typeof body?.query !== 'string') return refuse(400)
  return Response.json({ results: search(grant.profileId, body.query.slice(0, 120)) }, { headers })
}

/** Keep only what the search dialog shows, since another host wrote it. */
export function acceptedHostResults(value: unknown): ThreadSearchMatch[] {
  if (!Array.isArray(value)) return []
  const parts = (input: unknown) => Array.isArray(input)
    ? input.slice(0, 64).flatMap((part) => {
        const content = part && typeof part === 'object' && typeof part.text === 'string' ? part.text.slice(0, 500) : ''
        return content ? [part.matched === true ? { text: content, matched: true as const } : { text: content }] : []
      })
    : []
  return value.slice(0, MAX_RESULTS).flatMap((item): ThreadSearchMatch[] => {
    if (!item || typeof item !== 'object' || !Number.isSafeInteger(item.id) || item.id < 1) return []
    const titleParts = parts(item.titleParts)
    const label = (['You', 'Agent', 'Branch', 'Pull request'] as const).find(name => name === item.detail?.label)
    const detail = label && parts(item.detail.parts)
    const pullRequest = text(item.pullRequest, 200)
    const excerpt = text(item.excerpt, 500)
    return [{
      id: item.id,
      title: text(item.title, 300) || 'Untitled thread',
      project: text(item.project, 200),
      ...(titleParts.length ? { titleParts } : {}),
      ...(pullRequest ? { pullRequest } : {}),
      ...(excerpt ? { excerpt } : {}),
      ...(label && detail?.length ? { detail: { label, parts: detail } } : {}),
      ...(Number.isSafeInteger(item.turnId) && item.turnId > 0 ? { turnId: item.turnId } : {}),
    }]
  })
}

export function searchInvitationLink(origin: string, environmentId: string, code: string): string {
  const link = new URL(HOST_SEARCH_PATH, origin)
  link.hash = new URLSearchParams({ environment: environmentId, code }).toString()
  return link.href
}

function parseInvitation(value: string): { origin: string, environmentId: string, code: string } {
  const url = URL.parse(value.trim())
  const fields = new URLSearchParams(url?.hash.slice(1))
  const origin = url && directOrigin(url.origin)
  const environmentId = fields.get('environment')
  const code = fields.get('code')
  if (!url || !origin || url.username || url.password || url.search || url.pathname !== HOST_SEARCH_PATH
    || !isEnvironmentId(environmentId) || !code || !keyPattern.test(code))
    throw new HostSearchError('Paste the whole search link from the other host.')
  return { origin, environmentId, code }
}

async function readReply(response: Response): Promise<Record<string, unknown> | null> {
  const raw = await readRepositoryBody(response, MAX_REPLY_BYTES)
  try {
    const value = JSON.parse(raw ?? '')
    return value && typeof value === 'object' ? value : null
  }
  catch { return null }
}

/** Settings on this computer: who may search here, and which hosts this one searches. */
export async function respondSearchSettings(grants: SearchGrants, hosts: SearchHosts, request: Request, url: URL, options: {
  /** Whether other hosts can reach this one at all. */
  reachable: boolean
  profileExists: (id: number) => boolean
  self: () => Promise<{ environmentId: string, label: string }>
}): Promise<Response> {
  const headers = { 'cache-control': 'private, no-store' }
  const fail = (error: string, status: number) => Response.json({ error }, { status, headers })
  const profileId = Number(url.searchParams.get('profile'))
  if (!options.profileExists(profileId)) return fail('Choose a Harness profile.', 404)
  const view = (extra: object = {}, status = 200) =>
    Response.json({ reachable: options.reachable, grants: grants.list(profileId), hosts: hosts.list(profileId), ...extra }, { status, headers })
  if (request.method === 'GET') return view()
  if (request.method === 'DELETE') {
    const host = url.searchParams.get('host')
    const grant = Number(url.searchParams.get('grant'))
    // Someone revoking a host does not expect a link it may already hold to let it back in.
    if (!host) grants.endInvitation()
    const removed = host
      ? hosts.list(profileId).some(({ id }) => id === host) && await hosts.disconnect(host)
      : grants.list(profileId).some(({ id }) => id === grant) && grants.revoke(grant)
    return removed ? view() : fail('That host was already removed.', 404)
  }
  if (request.method !== 'POST') return new Response(null, { status: 405, headers })
  const body = await readRepositoryInput(request, 4096)
  const self = await options.self().catch(() => null)
  if (!self) return fail('This host could not read its environment identity.', 503)
  if (typeof body?.link === 'string') {
    try { await hosts.connect(body.link, profileId, self, request.signal) }
    // Other failures can hold part of the link.
    catch (cause) { return cause instanceof HostSearchError ? fail(cause.message, 422) : fail('Could not save this host. Try again.', 500) }
    return view({}, 201)
  }
  if (!options.reachable) return fail('Start Harness with remote access before letting another host search it.', 409)
  const origin = directOrigin(body?.address)
  if (!origin) return fail('Enter the HTTP or HTTPS address the other host uses to reach this one, without a path.', 400)
  const { code, expiresAt } = grants.invite(profileId)
  return view({ link: searchInvitationLink(origin, self.environmentId, code), expiresAt }, 201)
}

type SavedHost = SearchHost & { key: string }

export class SearchHosts {
  private readonly hosts = new Map<string, SavedHost>()

  constructor(private readonly directory: string) {
    let names: string[] = []
    try { names = readdirSync(directory).filter(name => name.endsWith('.json')) }
    catch {}
    for (const name of names) {
      try {
        const path = join(directory, name)
        if (process.platform !== 'win32' && statSync(path).mode & 0o077) continue
        const saved = JSON.parse(readFileSync(path, 'utf8')) as SavedHost
        if (saved.id + '.json' === name && directOrigin(saved.origin) === saved.origin && isEnvironmentId(saved.environmentId)
          && keyPattern.test(saved.key)) this.hosts.set(saved.id, saved)
      }
      catch {}
    }
  }

  list(profileId: number): SearchHost[] {
    return [...this.hosts.values()].filter(host => host.profileId === profileId)
      .map(({ key: _key, ...host }) => host).sort((a, b) => a.label.localeCompare(b.label))
  }

  async connect(link: string, profileId: number, self: { environmentId: string, label: string }, signal: AbortSignal): Promise<void> {
    const { origin, environmentId, code } = parseInvitation(link)
    if (environmentId === self.environmentId) throw new HostSearchError('That link is for this host. Create it on the other one.')
    const existing = [...this.hosts.values()].find(host => host.environmentId === environmentId && host.profileId === profileId)
    if (!existing && this.hosts.size >= MAX_HOSTS) throw new HostSearchError(`Harness can search up to ${MAX_HOSTS} other hosts.`)
    let response: Response
    try {
      response = await fetchWithCredential('The other host', fetch, origin + HOST_SEARCH_CONNECT_PATH, {
        method: 'POST', signal, headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code, environmentId: self.environmentId, label: self.label }),
      })
    }
    catch (cause) { throw new HostSearchError((cause as Error).message) }
    if (response.status === 401) throw new HostSearchError('That link was already used or has expired. Create another on the other host.')
    const reply = response.status === 201 ? await readReply(response) : null
    if (typeof reply?.key !== 'string' || !keyPattern.test(reply.key)) throw new HostSearchError('The other host did not accept this link.')
    if (reply.environmentId !== environmentId) throw new HostSearchError('This address belongs to a different host than the link.')
    const saved: SavedHost = {
      id: existing?.id ?? crypto.randomUUID(), profileId, environmentId, origin, key: reply.key,
      label: text(reply.label, 160) || new URL(origin).hostname,
    }
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    await writePrivate(join(this.directory, saved.id + '.json'), JSON.stringify(saved))
    this.hosts.set(saved.id, saved)
  }

  /** Forget the key here, and ask the other host to end it too. */
  async disconnect(id: string): Promise<boolean> {
    const host = this.hosts.get(id)
    if (!host) return false
    await rm(join(this.directory, id + '.json'), { force: true })
    this.hosts.delete(id)
    await fetchWithCredential(host.label, fetch, host.origin + HOST_SEARCH_PATH, {
      method: 'DELETE', headers: { authorization: 'Bearer ' + host.key }, signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
    }).catch(() => {})
    return true
  }

  search(profileId: number, query: string, signal: AbortSignal): Promise<HostSearchReply[]> {
    return Promise.all(this.list(profileId).map(async (host) => {
      try {
        const response = await fetchWithCredential(host.label, fetch, host.origin + HOST_SEARCH_PATH, {
          method: 'POST', signal: AbortSignal.any([signal, AbortSignal.timeout(SEARCH_TIMEOUT_MS)]),
          headers: { 'authorization': 'Bearer ' + this.hosts.get(host.id)!.key, 'content-type': 'application/json' },
          body: JSON.stringify({ query }),
        })
        if (response.status === 401) return { ...host, results: [], error: `${host.label} no longer lets this host search.` }
        const reply = response.ok ? await readReply(response) : null
        if (reply) return { ...host, results: acceptedHostResults(reply.results) }
      }
      catch {}
      return { ...host, results: [], error: `Could not search ${host.label}.` }
    }))
  }
}
