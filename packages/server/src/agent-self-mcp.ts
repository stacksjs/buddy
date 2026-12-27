/**
 * Agent self-orchestration MCP tool primitives (adapted conceptually from
 * T3 Code's threadMetadataMcp.ts, worktreeMcp.ts, and secretRequest.ts).
 */

import type { Database } from 'bun:sqlite'
import { randomBytes } from 'node:crypto'

/** Ensure a string contains no unpaired UTF-16 surrogates (T3 Code threadMetadataMcp.ts). */
export function hasOnlyPairedSurrogates(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index)
    if (codeUnit >= 0xD800 && codeUnit <= 0xDBFF) {
      const nextCodeUnit = value.charCodeAt(index + 1)
      if (index + 1 >= value.length || nextCodeUnit < 0xDC00 || nextCodeUnit > 0xDFFF) {
        return false
      }
      index += 1
    }
    else if (codeUnit >= 0xDC00 && codeUnit <= 0xDFFF) {
      return false
    }
  }
  return true
}

export type ThreadMetadataAction = 'rename' | 'regenerate_title'

export interface ThreadMetadataMutationResult {
  clientRequestId: string
  sessionId: number
  action: ThreadMetadataAction
  title: string
  replayed: boolean
  at: number
}

export class ThreadMetadataMutationStore {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS harness_thread_meta_receipts (
        client_request_id TEXT PRIMARY KEY,
        session_id INTEGER NOT NULL,
        action TEXT NOT NULL,
        title TEXT NOT NULL,
        at INTEGER NOT NULL
      );
    `)
  }

  apply(input: {
    clientRequestId: string
    sessionId: number
    action: ThreadMetadataAction
    title?: string
    fallbackTitle?: string
  }): ThreadMetadataMutationResult {
    const reqId = input.clientRequestId.trim()
    if (!reqId || reqId.length > 256 || !hasOnlyPairedSurrogates(reqId)) {
      throw new Error('clientRequestId must be a valid non-empty string with paired Unicode surrogates.')
    }
    if (!Number.isSafeInteger(input.sessionId) || input.sessionId <= 0) {
      throw new Error('sessionId must be a positive integer.')
    }

    const existing = this.db.query<{
      client_request_id: string
      session_id: number
      action: ThreadMetadataAction
      title: string
      at: number
    }, [string]>(
      'SELECT * FROM harness_thread_meta_receipts WHERE client_request_id = ?',
    ).get(reqId)

    if (existing) {
      return {
        clientRequestId: existing.client_request_id,
        sessionId: existing.session_id,
        action: existing.action,
        title: existing.title,
        replayed: true,
        at: existing.at,
      }
    }

    let resolvedTitle = ''
    if (input.action === 'rename') {
      const candidate = (input.title ?? '').trim()
      if (!candidate || candidate.length > 512 || !hasOnlyPairedSurrogates(candidate)) {
        throw new Error('New display title is required and must be valid UTF-16 text (<= 512 chars).')
      }
      resolvedTitle = candidate
    }
    else {
      resolvedTitle = (input.fallbackTitle?.trim() || `Thread #${input.sessionId}`).slice(0, 120)
    }

    const at = Date.now()
    this.db.query(
      'INSERT INTO harness_thread_meta_receipts (client_request_id, session_id, action, title, at) VALUES (?, ?, ?, ?, ?)',
    ).run(reqId, input.sessionId, input.action, resolvedTitle, at)

    return {
      clientRequestId: reqId,
      sessionId: input.sessionId,
      action: input.action,
      title: resolvedTitle,
      replayed: false,
      at,
    }
  }
}

export interface WorktreeHandoffInput {
  branch: string
  baseRef?: string
  startFromOrigin?: boolean
  runSetupScript?: boolean
}

export interface NormalizedWorktreeHandoff {
  branch: string
  baseRef: string | null
  startFromOrigin: boolean
  runSetupScript: boolean
}

const INVALID_GIT_REF_RE = /(?:^\/|\/$|\/\/|\.\.|@\{|[\s~^:?*[\]\\]|\p{Cc}|\.lock$)/u

export function isValidGitRefName(ref: string): boolean {
  const trimmed = ref.trim()
  if (!trimmed || trimmed.length > 200 || trimmed.startsWith('-') || trimmed === '@' || trimmed.startsWith('.')) {
    return false
  }
  return !INVALID_GIT_REF_RE.test(trimmed)
}

export function validateWorktreeHandoffInput(input: WorktreeHandoffInput): NormalizedWorktreeHandoff {
  const branch = input.branch.trim()
  if (!isValidGitRefName(branch)) {
    throw new Error(`Invalid git branch name: "${input.branch}".`)
  }
  const baseRef = input.baseRef?.trim() ? input.baseRef.trim() : null
  if (baseRef && !isValidGitRefName(baseRef)) {
    throw new Error(`Invalid git baseRef: "${input.baseRef}".`)
  }
  return {
    branch,
    baseRef,
    startFromOrigin: input.startFromOrigin === true,
    runSetupScript: input.runSetupScript !== false,
  }
}

export interface SecretRequestDescriptor {
  id: string
  sessionId: number
  name: string
  reason: string
  pageUrl: string
  status: 'pending' | 'fulfilled' | 'consumed' | 'expired'
  createdAt: number
  expiresAt: number
}

interface StoredSecretRequest {
  descriptor: SecretRequestDescriptor
  secretValue: string | null
}

/**
 * Ephemeral in-memory secret request vault (T3 Code secretRequest.ts).
 *
 * Agents request a named secret, users submit it out-of-band on a local page,
 * and the agent consumes it once without the secret ever entering SQLite logs.
 */
export class SecretRequestStore {
  private readonly items = new Map<string, StoredSecretRequest>()

  create(input: {
    sessionId: number
    name: string
    reason?: string
    ttlMs?: number
    now?: number
  }): SecretRequestDescriptor {
    const name = input.name.trim()
    if (!/^[A-Z][A-Z0-9_]{0,63}$/iu.test(name)) {
      throw new Error('Secret name must be an environment-style identifier (1 to 64 letters, digits, underscores).')
    }
    const now = input.now ?? Date.now()
    const ttlMs = Math.min(Math.max(Math.floor(input.ttlMs ?? 15 * 60_000), 30_000), 60 * 60_000)
    const id = 'sr_' + randomBytes(12).toString('base64url')
    const descriptor: SecretRequestDescriptor = {
      id,
      sessionId: input.sessionId,
      name,
      reason: (input.reason ?? '').trim().slice(0, 240),
      pageUrl: `/secrets/request/${id}`,
      status: 'pending',
      createdAt: now,
      expiresAt: now + ttlMs,
    }
    this.items.set(id, { descriptor, secretValue: null })
    return { ...descriptor }
  }

  get(id: string, now = Date.now()): SecretRequestDescriptor | null {
    const entry = this.items.get(id)
    if (!entry) return null
    if (entry.descriptor.status === 'pending' && now > entry.descriptor.expiresAt) {
      entry.descriptor.status = 'expired'
      entry.secretValue = null
    }
    return { ...entry.descriptor }
  }

  fulfill(id: string, secretValue: string, now = Date.now()): SecretRequestDescriptor {
    const entry = this.items.get(id)
    if (!entry) throw new Error('Secret request not found.')
    if (now > entry.descriptor.expiresAt) {
      entry.descriptor.status = 'expired'
      entry.secretValue = null
      throw new Error('Secret request has expired.')
    }
    if (entry.descriptor.status !== 'pending') {
      throw new Error('Secret request is no longer pending.')
    }
    if (!secretValue || secretValue.length > 16_384) {
      throw new Error('Secret value must be non-empty and <= 16 KiB.')
    }
    entry.secretValue = secretValue
    entry.descriptor.status = 'fulfilled'
    return { ...entry.descriptor }
  }

  /** Burn-on-read consumption so secrets are never retained longer than needed. */
  consume(id: string, now = Date.now()): { name: string, value: string } | null {
    const entry = this.items.get(id)
    if (!entry) return null
    if (now > entry.descriptor.expiresAt) {
      entry.descriptor.status = 'expired'
      entry.secretValue = null
      return null
    }
    if (entry.descriptor.status !== 'fulfilled' || entry.secretValue === null) return null
    const value = entry.secretValue
    entry.secretValue = null
    entry.descriptor.status = 'consumed'
    return { name: entry.descriptor.name, value }
  }
}
