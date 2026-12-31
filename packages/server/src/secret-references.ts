/**
 * Secret references for MCP servers, providers, and connectors.
 *
 * References are stored in configuration and the event log; actual values are
 * resolved lazily at launch time and never persisted to SQLite events,
 * diagnostics, or exports.
 *
 * Supported reference forms:
 * - `${ENV_VAR}`: read from the host environment
 * - `op://vault/item/field` (or `op://vault/item/section/field`): read via 1Password CLI (`op read`)
 * - `secret://provider/key`: read via a registered host secret provider
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export type SecretReferenceKind = 'env' | 'op' | 'provider'

export interface SecretReference {
  kind: SecretReferenceKind
  raw: string
  provider: string
  target: string
}

export interface SecretResolveOptions {
  env?: Record<string, string | undefined>
  /** Custom 1Password reader (defaults to `op read --no-newline <ref>`). */
  readOnePassword?: (reference: string) => Promise<string | null>
  /** Additional named secret providers keyed by provider name (e.g. `keychain`). */
  providers?: Record<string, (target: string) => Promise<string | null> | string | null>
  /** Timeout in ms for external CLI reads (defaults to 8000). */
  timeoutMs?: number
}

const ENV_REF = /\$\{([A-Z0-9_]+)\}/gi
// Strict 1Password URI shape: no whitespace or shell metacharacters.
const OP_REF = /op:\/\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+){1,2}/g
const PROVIDER_REF = /secret:\/\/([a-z0-9][a-z0-9_-]{0,31})\/([A-Za-z0-9._:/-]{1,160})/gi

export function parseSecretReferences(value: string): SecretReference[] {
  const found: SecretReference[] = []
  for (const match of value.matchAll(ENV_REF)) {
    found.push({ kind: 'env', raw: match[0], provider: 'env', target: match[1]! })
  }
  for (const match of value.matchAll(OP_REF)) {
    found.push({ kind: 'op', raw: match[0], provider: '1password', target: match[0] })
  }
  for (const match of value.matchAll(PROVIDER_REF)) {
    found.push({ kind: 'provider', raw: match[0], provider: match[1]!.toLowerCase(), target: match[2]! })
  }
  return found
}

export function isValidOnePasswordReference(value: string): boolean {
  return /^op:\/\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+){1,2}$/.test(value)
}

async function defaultReadOnePassword(reference: string, timeoutMs: number): Promise<string | null> {
  if (!isValidOnePasswordReference(reference)) return null
  try {
    const { stdout } = await execFileAsync('op', ['read', '--no-newline', reference], {
      timeout: timeoutMs,
      maxBuffer: 64 * 1024,
    })
    return stdout
  }
  catch {
    return null
  }
}

export interface SecretResolutionResult {
  value: string
  resolvedSecrets: string[]
  missing: SecretReference[]
}

/**
 * Resolve all secret references inside a string without throwing on missing
 * entries. Callers inspect `missing` for actionable diagnostics and pass
 * `resolvedSecrets` to `redactSecretValues` if any output might be logged.
 */
export async function resolveSecretString(
  input: string,
  options: SecretResolveOptions = {},
): Promise<SecretResolutionResult> {
  const env = options.env ?? process.env
  const timeoutMs = options.timeoutMs ?? 8_000
  const readOp = options.readOnePassword ?? (ref => defaultReadOnePassword(ref, timeoutMs))
  const refs = parseSecretReferences(input)
  if (!refs.length) return { value: input, resolvedSecrets: [], missing: [] }

  const replacements = new Map<string, string>()
  const missing: SecretReference[] = []
  const resolvedSecrets: string[] = []

  for (const ref of refs) {
    if (replacements.has(ref.raw)) continue
    let resolved: string | null = null
    if (ref.kind === 'env') {
      const envVal = env[ref.target]
      resolved = envVal !== undefined ? envVal : null
    }
    else if (ref.kind === 'op') {
      resolved = await readOp(ref.target)
    }
    else if (ref.kind === 'provider') {
      const reader = options.providers?.[ref.provider]
      resolved = reader ? await reader(ref.target) : null
    }

    if (resolved === null) {
      missing.push(ref)
      replacements.set(ref.raw, '')
    }
    else {
      if (resolved.length > 0) resolvedSecrets.push(resolved)
      replacements.set(ref.raw, resolved)
    }
  }

  let value = input
  for (const [raw, replacement] of replacements) {
    value = value.split(raw).join(replacement)
  }
  return { value, resolvedSecrets, missing }
}

/**
 * Replace any resolved secret values in diagnostic/export text so live tokens
 * never leak into logs, events, or support archives.
 */
export function redactSecretValues(text: string, secrets: readonly string[]): string {
  let out = text
  const ordered = [...new Set(secrets.filter(s => s.length >= 4))].sort((a, b) => b.length - a.length)
  for (const secret of ordered) {
    out = out.split(secret).join('[REDACTED]')
  }
  return out
}
