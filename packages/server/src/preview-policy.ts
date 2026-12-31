/**
 * Project-configured preview URLs, guest/revoked preview isolation, external
 * multi-repo tracking, and sparse snapshot rewind planning.
 */

import { isAbsolute, resolve } from 'node:path'

export interface ProjectPreviewTarget {
  label: string
  url: string
  port?: number
}

/** Parse and validate project-configured preview URLs (loopback HTTP or HTTPS only). */
export function parseProjectPreviewTargets(input: unknown): ProjectPreviewTarget[] {
  if (!Array.isArray(input)) return []
  const out: ProjectPreviewTarget[] = []
  const seen = new Set<string>()
  for (const item of input) {
    if (!item || typeof item !== 'object') continue
    const raw = item as { label?: unknown, url?: unknown }
    if (typeof raw.url !== 'string') continue
    let parsed: URL
    try { parsed = new URL(raw.url.trim()) }
    catch { continue }
    const host = parsed.hostname.toLowerCase()
    const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1'
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) continue
    const normalized = parsed.toString()
    if (seen.has(normalized)) continue
    seen.add(normalized)
    const label = typeof raw.label === 'string' && raw.label.trim()
      ? raw.label.trim().slice(0, 80)
      : parsed.host
    const port = parsed.port ? Number(parsed.port) : undefined
    out.push({ label, url: normalized, ...(port && Number.isSafeInteger(port) ? { port } : {}) })
  }
  return out
}

export type PreviewActorRole = 'host' | 'paired-device' | 'guest'

export interface PreviewAccessCheck {
  role: PreviewActorRole
  revoked: boolean
  action: 'view' | 'interact' | 'forward-port' | 'debug'
  guestPreviewAllowed?: boolean
}

/** Enforce isolation for revoked clients and guests across previews and port forwards. */
export function checkPreviewAccess(input: PreviewAccessCheck): { allowed: boolean, reason?: string } {
  if (input.revoked) {
    return { allowed: false, reason: 'This client credential has been revoked.' }
  }
  if (input.role === 'host') return { allowed: true }
  if (input.role === 'paired-device') {
    if (input.action === 'debug') return { allowed: false, reason: 'Host debugger inspection is restricted to the local host.' }
    return { allowed: true }
  }
  // Guest role: strictly read-only preview viewing when explicitly permitted.
  if (input.action !== 'view') {
    return { allowed: false, reason: `Guest access does not permit "${input.action}" on previews.` }
  }
  if (!input.guestPreviewAllowed) {
    return { allowed: false, reason: 'Preview sharing is disabled for this guest link.' }
  }
  return { allowed: true }
}

export interface ExternalRepositoryEntry {
  id: string
  label: string
  path: string
  readOnly: boolean
}

/** Track external repositories linked to a multi-repo project with canonical path deduplication. */
export class ExternalRepositoryRegistry {
  private readonly entries = new Map<string, ExternalRepositoryEntry>()

  add(input: { label: string, path: string, readOnly?: boolean }): ExternalRepositoryEntry {
    const rawPath = input.path.trim()
    if (!rawPath || !isAbsolute(rawPath) || rawPath.includes('\0'))
      throw new Error('External repository path must be an absolute path.')
    const canonical = resolve(rawPath)
    const label = input.label.trim().slice(0, 80) || canonical.split('/').at(-1) || 'External repo'
    for (const existing of this.entries.values()) {
      if (existing.path === canonical) return existing
    }
    const entry: ExternalRepositoryEntry = {
      id: crypto.randomUUID(),
      label,
      path: canonical,
      readOnly: Boolean(input.readOnly),
    }
    this.entries.set(entry.id, entry)
    return entry
  }

  remove(id: string): boolean {
    return this.entries.delete(id)
  }

  list(): ExternalRepositoryEntry[] {
    return [...this.entries.values()]
  }
}

export interface SparseRewindPlan {
  restore: string[]
  deleteUntracked: string[]
  untouched: string[]
}

/**
 * Compute a minimal sparse snapshot rewind plan so only files actually
 * modified or created after a checkpoint are touched.
 */
export function planSparseRewind(
  checkpointHashes: Readonly<Record<string, string>>,
  currentHashes: Readonly<Record<string, string>>,
  excludedPrefixes: readonly string[] = [],
): SparseRewindPlan {
  const isExcluded = (file: string) => excludedPrefixes.some(prefix => file === prefix || file.startsWith(prefix + '/'))
  const restore: string[] = []
  const deleteUntracked: string[] = []
  const untouched: string[] = []

  const allPaths = new Set([...Object.keys(checkpointHashes), ...Object.keys(currentHashes)])
  for (const file of [...allPaths].sort()) {
    if (isExcluded(file)) {
      untouched.push(file)
      continue
    }
    const expected = checkpointHashes[file]
    const actual = currentHashes[file]
    if (expected === undefined && actual !== undefined) {
      deleteUntracked.push(file)
    }
    else if (expected !== undefined && actual !== expected) {
      restore.push(file)
    }
    else {
      untouched.push(file)
    }
  }
  return { restore, deleteUntracked, untouched }
}
