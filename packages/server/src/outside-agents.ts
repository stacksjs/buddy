/**
 * Sign-in for agents Harness did not start, such as Claude Code in a terminal.
 *
 * An agent registers, opens an approval page in a browser, and trades the
 * approval for a key. The key belongs to one profile, only the thread tools
 * accept it, and it ends after 30 days or when someone revokes it.
 *
 * The browser on this computer can approve with one click. Any other browser
 * needs a one-time code made here, and the code decides the profile and access.
 *
 * Adapted from T3 Code's apps/server/src/auth/McpOAuth.ts at 54edf6a and pull
 * request #16336 (MIT). Harness limits an agent to one profile, and sends an
 * approval only to a program on the computer whose browser gave it.
 */

import type { PermissionMode } from '@harness/contract'
import type { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { isPermissionMode } from '@harness/contract'
import { hashesMatch, hashToken, isLoopbackHost, mintPairingCode, mintToken, normaliseCode } from './access'
import { readRepositoryBody, readRepositoryInput } from './repository-commit'

export const outsideAgentsPath = '/mcp'
export const connectAgentPath = '/connect-agent'
const registerPath = '/oauth/agent/register'
const tokenPath = '/oauth/agent/token'
const revokePath = '/oauth/agent/revoke'
const resourceMetadataPath = '/.well-known/oauth-protected-resource'
const serverMetadataPath = '/.well-known/oauth-authorization-server'

const LIFETIME_MS = 30 * 24 * 60 * 60_000
const AUTHORIZATION_TTL_MS = 60_000
const APPROVAL_CODE_TTL_MS = 5 * 60_000
const APPROVAL_CODE_ATTEMPTS = 5
const MAX_REDIRECTS = 10
const MAX_CLIENT_ID_LENGTH = 8192
const challengePattern = /^[\w-]{43}$/u
const verifierPattern = /^[\w\-.~]{43,128}$/u

/** Read only, or the highest permission mode of a thread it may message or start. */
export type OutsideAgentAccess = 'read' | PermissionMode

export interface OutsideAgent {
  id: number
  profileId: number
  name: string
  access: OutsideAgentAccess
  /** Whether its news may go to a web address it names. */
  webhooks: boolean
  createdAt: number
  expiresAt: number
  lastUsedAt: number | null
}

export interface AgentApproval { profileId: number, access: OutsideAgentAccess, webhooks: boolean }

/** A sign-in someone is looking at. Every step reads it again from the address, so nothing is kept for a stranger. */
export interface AgentSignIn {
  clientId: string
  name: string
  redirectUri: string
  challenge: string
  state: string | null
}

export function isOutsideAgentAccess(value: unknown): value is OutsideAgentAccess {
  return value === 'read' || isPermissionMode(value)
}

function loopbackRedirect(value: unknown): URL | null {
  if (typeof value !== 'string' || value.length > 512 || value.includes('#')) return null
  const url = URL.parse(value)
  return url?.protocol === 'http:' && isLoopbackHost(url.hostname) && !url.username && !url.password ? url : null
}

/** A program picks a free port each time it signs in, so the port may differ from the registered one (RFC 8252). */
function sameRedirect(registered: string, presented: URL): boolean {
  const url = loopbackRedirect(registered)
  return url !== null && url.hostname === presented.hostname && url.pathname === presented.pathname && url.search === presented.search
}

function clientName(value: unknown): string {
  return (typeof value === 'string' ? value : '').replace(/[\p{C}\s"]+/gu, ' ').trim().slice(0, 80).toWellFormed() || 'An agent'
}

/** The ID carries what was registered, so registering stores nothing. It proves nothing, and the approval page checks it again. */
function encodeClient(name: string, redirects: string[]): string {
  return Buffer.from(JSON.stringify([name, redirects])).toString('base64url')
}

function decodeClient(id: string | null): { name: string, redirects: string[] } | null {
  if (!id || id.length > MAX_CLIENT_ID_LENGTH) return null
  try {
    const [name, redirects] = JSON.parse(Buffer.from(id, 'base64url').toString()) as [unknown, unknown]
    if (!Array.isArray(redirects) || !redirects.length || redirects.length > MAX_REDIRECTS || !redirects.every(loopbackRedirect)) return null
    return { name: clientName(name), redirects: redirects as string[] }
  }
  catch { return null }
}

function sendBack(signIn: Pick<AgentSignIn, 'redirectUri' | 'state'>, origin: string, fields: Record<string, string>): string {
  const url = new URL(signIn.redirectUri)
  for (const [name, value] of Object.entries({ ...fields, ...(signIn.state === null ? {} : { state: signIn.state }), iss: origin })) url.searchParams.set(name, value)
  return url.href
}

/** Reads a sign-in from the approval page's address. A bad return address is shown here and never followed. */
export function readSignIn(params: URLSearchParams, origin: string): { signIn: AgentSignIn } | { problem: string } | { redirect: string } {
  const clientId = params.get('client_id')
  const client = decodeClient(clientId)
  if (!client) return { problem: 'This link names an app Harness does not know. Start the sign-in again from the app.' }
  const presented = loopbackRedirect(params.get('redirect_uri'))
  if (!presented || !client.redirects.some(registered => sameRedirect(registered, presented)))
    return { problem: 'This link leads somewhere the app did not register. Start the sign-in again from the app.' }
  const signIn: AgentSignIn = {
    clientId: clientId!, name: client.name, redirectUri: params.get('redirect_uri')!, challenge: params.get('code_challenge') ?? '', state: params.get('state'),
  }
  const refuse = (error: string, description: string) => ({ redirect: sendBack(signIn, origin, { error, error_description: description }) })
  if (params.get('response_type') !== 'code') return refuse('unsupported_response_type', 'Use response_type=code.')
  if (params.get('code_challenge_method') !== 'S256' || !challengePattern.test(signIn.challenge)) return refuse('invalid_request', 'Use PKCE with S256.')
  if (!sameResource(params.get('resource'), origin)) return refuse('invalid_target', `Use the resource ${origin + outsideAgentsPath}.`)
  return { signIn }
}

function sameResource(value: string | null, origin: string): boolean {
  return value === null || value.replace(/\/$/u, '') === origin + outsideAgentsPath
}

export class OutsideAgents {
  private readonly authorizations = new Map<string, AgentApproval & { signIn: AgentSignIn, origin: string, expiresAt: number }>()
  /** Hears when an agent's access ends, to stop what was still being sent to it. */
  ended?: (id: number) => void
  /** Only one code works at a time, and it is never written down. */
  private approvalCode: AgentApproval & { hash: string, expiresAt: number, attempts: number } | null = null

  constructor(private readonly db: Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS harness_outside_agents (
      id INTEGER PRIMARY KEY AUTOINCREMENT, profile_id INTEGER NOT NULL, name TEXT NOT NULL, access TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, last_used_at INTEGER)`)
    // An agent approved before this choice existed was not asked, so the answer is no.
    if (!db.query<{ name: string }, []>('PRAGMA table_info(harness_outside_agents)').all().some(({ name }) => name === 'webhooks'))
      db.exec('ALTER TABLE harness_outside_agents ADD COLUMN webhooks INTEGER NOT NULL DEFAULT 0')
  }

  /** A code for approving from a browser on another computer. */
  openApproval(approval: AgentApproval, now = Date.now()): { code: string, expiresAt: number } {
    const code = mintPairingCode()
    this.approvalCode = { ...approval, hash: hashToken(normaliseCode(code)), expiresAt: now + APPROVAL_CODE_TTL_MS, attempts: APPROVAL_CODE_ATTEMPTS }
    return { code, expiresAt: this.approvalCode.expiresAt }
  }

  /** Spend a code. A few wrong tries end it, so nobody can guess one. */
  redeemApproval(code: string, now = Date.now()): AgentApproval | null {
    const offer = this.approvalCode
    if (!offer) return null
    if (now >= offer.expiresAt) {
      this.approvalCode = null
      return null
    }
    if (!hashesMatch(hashToken(normaliseCode(code)), offer.hash)) {
      if (--offer.attempts <= 0) this.approvalCode = null
      return null
    }
    this.approvalCode = null
    return { profileId: offer.profileId, access: offer.access, webhooks: offer.webhooks }
  }

  /** The address that takes an approval back to the app. */
  approve(signIn: AgentSignIn, approval: AgentApproval, origin: string, now = Date.now()): string {
    for (const [hash, entry] of this.authorizations) if (now >= entry.expiresAt) this.authorizations.delete(hash)
    const code = mintToken()
    this.authorizations.set(hashToken(code), { ...approval, signIn, origin, expiresAt: now + AUTHORIZATION_TTL_MS })
    return sendBack(signIn, origin, { code })
  }

  /** Trade an approval for a key. It is spent even when a later check fails (RFC 6749 section 4.1.2). */
  exchange(params: URLSearchParams, origin: string, now = Date.now()): { token: string, expiresIn: number, access: OutsideAgentAccess } | null {
    const hash = hashToken(params.get('code') ?? '')
    const approval = this.authorizations.get(hash)
    this.authorizations.delete(hash)
    const verifier = params.get('code_verifier') ?? ''
    if (!approval || now >= approval.expiresAt || approval.origin !== origin
      || params.get('client_id') !== approval.signIn.clientId || params.get('redirect_uri') !== approval.signIn.redirectUri
      || !sameResource(params.get('resource'), origin) || !verifierPattern.test(verifier)
      || createHash('sha256').update(verifier).digest('base64url') !== approval.signIn.challenge) return null
    const token = mintToken()
    this.db.query('INSERT INTO harness_outside_agents (profile_id, name, access, webhooks, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(approval.profileId, approval.signIn.name, approval.access, approval.webhooks, hashToken(token), now, now + LIFETIME_MS)
    return { token, expiresIn: LIFETIME_MS / 1000, access: approval.access }
  }

  /** The agent a request comes from. A page cannot be one: browsers name their origin, and agents have none. */
  authenticate(request: Request, now = Date.now()): OutsideAgent | null {
    if (request.headers.has('origin')) return null
    const token = /^Bearer ([\w-]{43})$/iu.exec(request.headers.get('authorization') ?? '')?.[1]
    const row = token
      ? this.db.query<AgentRow, [number, string, number]>(`UPDATE harness_outside_agents SET last_used_at = ? WHERE token_hash = ? AND expires_at > ?
        RETURNING ${columns}`).get(now, hashToken(token), now)
      : null
    return row && { ...row, webhooks: row.webhooks === 1 }
  }

  /** Whether an agent may still act, asked again while a long request is open. */
  active(id: number, now = Date.now()): boolean {
    return this.db.query('SELECT 1 FROM harness_outside_agents WHERE id = ? AND expires_at > ?').get(id, now) !== null
  }

  list(profileId: number, now = Date.now()): OutsideAgent[] {
    this.db.query('DELETE FROM harness_outside_agents WHERE expires_at <= ?').run(now)
    return this.db.query<AgentRow, [number]>(`SELECT ${columns} FROM harness_outside_agents WHERE profile_id = ? ORDER BY id`).all(profileId)
      .map(row => ({ ...row, webhooks: row.webhooks === 1 }))
  }

  /** End an agent's access, with any approval still on its way. */
  revoke(profileId: number, id: number): boolean {
    this.approvalCode = null
    this.authorizations.clear()
    const removed = this.db.query('DELETE FROM harness_outside_agents WHERE id = ? AND profile_id = ?').run(id, profileId).changes === 1
    if (removed) this.ended?.(id)
    return removed
  }

  /** An agent signing itself out. */
  forget(token: string): void {
    const row = this.db.query<{ id: number }, [string]>('DELETE FROM harness_outside_agents WHERE token_hash = ? RETURNING id').get(hashToken(token))
    if (row) this.ended?.(row.id)
  }
}

type AgentRow = Omit<OutsideAgent, 'webhooks'> & { webhooks: number }
const columns = 'id, profile_id AS profileId, name, access, webhooks, created_at AS createdAt, expires_at AS expiresAt, last_used_at AS lastUsedAt'

/** What tells an agent without a key how to ask for one. */
export function signInRequired(origin: string): Response {
  return Response.json({ error: 'unauthorized' }, { status: 401, headers: {
    'cache-control': 'no-store', 'www-authenticate': `Bearer resource_metadata="${origin}${resourceMetadataPath}${outsideAgentsPath}"`,
  } })
}

/** The steps an agent takes by itself. None of them grants anything without an approval from the page. */
export async function respondAgentSignIn(agents: OutsideAgents, request: Request, path: string, origin: string): Promise<Response | null> {
  const headers = { 'cache-control': 'no-store' }
  const only = (method: string) => new Response(null, { status: 405, headers: { ...headers, allow: method } })
  if (path === resourceMetadataPath || path === resourceMetadataPath + outsideAgentsPath) {
    return request.method === 'GET' ? Response.json({
      resource: origin + outsideAgentsPath, authorization_servers: [origin], bearer_methods_supported: ['header'], resource_name: 'Harness',
    }, { headers }) : only('GET')
  }
  if (path === serverMetadataPath) {
    return request.method === 'GET' ? Response.json({
      issuer: origin, authorization_endpoint: origin + connectAgentPath, token_endpoint: origin + tokenPath, registration_endpoint: origin + registerPath, revocation_endpoint: origin + revokePath,
      response_types_supported: ['code'], grant_types_supported: ['authorization_code'], code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'], revocation_endpoint_auth_methods_supported: ['none'], authorization_response_iss_parameter_supported: true,
    }, { headers }) : only('GET')
  }
  if (path === registerPath) {
    if (request.method !== 'POST') return only('POST')
    const body = await readRepositoryInput(request, 16_384)
    // An app may also list web addresses. Harness keeps the ones on this computer and says which.
    const redirects = (Array.isArray(body?.redirect_uris) ? body.redirect_uris : []).filter(loopbackRedirect).slice(0, MAX_REDIRECTS) as string[]
    const name = clientName(body?.client_name)
    const clientId = encodeClient(name, redirects)
    if (!redirects.length || clientId.length > MAX_CLIENT_ID_LENGTH)
      return Response.json({ error: 'invalid_redirect_uri', error_description: 'Register an http address on localhost, 127.0.0.1, or [::1].' }, { status: 400, headers })
    return Response.json({ client_id: clientId, client_name: name, redirect_uris: redirects, grant_types: ['authorization_code'], response_types: ['code'], token_endpoint_auth_method: 'none' }, { status: 201, headers })
  }
  if (path === tokenPath || path === revokePath) {
    if (request.method !== 'POST') return only('POST')
    const params = new URLSearchParams(await readRepositoryBody(request, 32_768) ?? '')
    if (path === revokePath) {
      agents.forget(params.get('token') ?? '')
      return new Response(null, { status: 200, headers })
    }
    if (params.get('grant_type') !== 'authorization_code') return Response.json({ error: 'unsupported_grant_type' }, { status: 400, headers })
    const issued = agents.exchange(params, origin)
    return issued
      ? Response.json({ access_token: issued.token, token_type: 'Bearer', expires_in: issued.expiresIn }, { headers })
      : Response.json({ error: 'invalid_grant', error_description: 'This approval was already used or has expired. Sign in again.' }, { status: 400, headers })
  }
  return null
}

/** The address an app gets back to when someone says no. */
export function declineSignIn(signIn: AgentSignIn, origin: string): string {
  return sendBack(signIn, origin, { error: 'access_denied' })
}

/** Settings on this computer: which agents may use a profile, and a code for approving one from another computer. */
export async function respondOutsideAgents(agents: OutsideAgents, request: Request, url: URL, options: {
  /** Whether a browser on another computer can reach this host at all. */
  reachable: boolean
  address: string
  profileExists: (id: number) => boolean
  /** The sites an agent's news is going to. */
  sites: (id: number) => string[]
}): Promise<Response> {
  const headers = { 'cache-control': 'private, no-store' }
  const profileId = Number(url.searchParams.get('profile'))
  if (!options.profileExists(profileId)) return Response.json({ error: 'Choose a Harness profile.' }, { status: 404, headers })
  const view = (extra: object = {}, status = 200) =>
    Response.json({ agents: agents.list(profileId).map(agent => ({ ...agent, sites: options.sites(agent.id) })), address: options.address, reachable: options.reachable, ...extra }, { status, headers })
  if (request.method === 'GET') return view()
  if (request.method === 'DELETE')
    return agents.revoke(profileId, Number(url.searchParams.get('agent'))) ? view() : Response.json({ error: 'That agent was already removed.' }, { status: 404, headers })
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'DELETE, GET, POST' } })
  const input = await readRepositoryInput(request, 1024)
  const access = input?.access
  if (!isOutsideAgentAccess(access)) return Response.json({ error: 'Choose what the agent may do.' }, { status: 400, headers })
  if (!options.reachable) return Response.json({ error: 'Start Harness with remote access to approve an agent from another computer.' }, { status: 409, headers })
  return view(agents.openApproval({ profileId, access, webhooks: input?.webhooks === true }), 201)
}
