/**
 * Patterns for credentials that must never reach a log or a transcript.
 *
 * Deliberately broad: a false positive costs a masked string in a debug line,
 * while a false negative writes a live key into CI output that is retained and
 * often world-readable.
 */
const SECRET_PATTERNS: RegExp[] = [
  // PEM private key blocks
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  // Provider keys: sk-..., sk-ant-api03-..._..., sk-proj-..._..., sk-or-v1-...
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  // Google API keys
  /\bAIza[\w-]{20,}\b/g,
  // GitHub classic & fine-grained PATs
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,})\b/g,
  // GitLab PATs
  /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
  // npm access tokens
  /\bnpm_[A-Za-z0-9]{30,}\b/g,
  // AWS access key IDs
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  // Slack tokens & incoming webhook URLs
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /(https?:\/\/hooks\.slack\.com\/services\/)[^\s\u0022\u0027)]+/gi,
  // Discord incoming webhook URLs
  /(https?:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/)[^\s\u0022\u0027)]+/gi,
  // Authorization Bearer / Basic headers
  /\b((?:bearer|basic)\s+)[\w.\-~+/=]{16,}/gi,
  // Basic auth embedded in URLs (https://user:pass@host)
  /(https?:\/\/[^/\s:@]+:)[^/\s@]+@/gi,
]

/**
 * Anything shaped like an assignment to a secret-named variable.
 *
 * Quotes are written as escapes so the pattern reads the same under any
 * quote-style lint rule.
 */
const SECRET_ASSIGNMENT = /\b([\w-]*(?:token|secret|password|api[_-]?key|credential)[\w-]*\s*[=:]\s*)([\u0022\u0027]?)(?!\[redacted\])([^\s\u0022\u0027,}]{8,})\2/gi

/** Longer than any name worth keeping. */
const MAX_REFERENCE_LENGTH = 80

/** Values that point at a secret however they are written: `$TOKEN`, `process.env.TOKEN`, `getToken()`. */
const REFERENCE = /^(?:\$[a-z_{(]|process\.env\b|(?:secrets|env)\.\w+[;)\]`.]*$|[a-z_$][\w$.]*\([^)]*\))/i

/**
 * Values that do so in code or prose, where a space follows the separator: a
 * call, a member of an object, or another variable named after a secret.
 */
const SPACED_REFERENCE = /^(?:[a-z_$][\w$.]*\(|[a-z_$]+(?:\??\.[a-z_$]+)+[;)\]`.]*$|[a-z_$]*(?:token|secret|password|api_?key|credential)[a-z_$]*[;)\]`.]*$|(?:undefined|required|optional)\b)/i

/** Whether an assignment names where a secret comes from, rather than giving it. */
function isReference(name: string, value: string): boolean {
  return value.length <= MAX_REFERENCE_LENGTH
    && (REFERENCE.test(value) || (/\s$/.test(name) && SPACED_REFERENCE.test(value)))
}

/** Replacement written in place of a detected secret. */
export const REDACTED = '[redacted]'

/**
 * Mask anything that looks like a credential.
 *
 * Applied to every log line, error message and transcript entry the AI layer
 * produces — a provider error often echoes the request headers back, and those
 * carry the key.
 *
 * @param value - Text that may contain credentials
 * @returns The same text with credentials replaced
 * @example
 * ```ts
 * redact('failed with key sk-ant-api03-abcdefghijklmnop')
 * // => 'failed with key [redacted]'
 * ```
 */
export function redact(value: string): string {
  let masked = value

  for (const pattern of SECRET_PATTERNS) {
    masked = masked.replace(pattern, (_match: string, prefix?: unknown, quote?: unknown) => {
      // Preserve URL scheme+user prefix (`https://user:`) or webhook base URL
      if (typeof prefix === 'string' && /^https?:\/\//i.test(prefix))
        return prefix.endsWith(':') ? `${prefix}${REDACTED}@` : `${prefix}${REDACTED}`
      // Assignment-shaped or auth-header matches keep their key/scheme prefix.
      // Guard `typeof quote === 'string'` because JS passes the numeric match
      // offset as the 3rd arg when a pattern has only one capture group.
      if (typeof prefix === 'string' && prefix.length > 0) {
        const q = typeof quote === 'string' ? quote : ''
        return `${prefix}${q}${REDACTED}${q}`
      }
      return REDACTED
    })
  }

  return masked.replace(SECRET_ASSIGNMENT, (match: string, name: string, quote: string, secret: string) =>
    !quote && isReference(name, secret) ? match : `${name}${quote}${REDACTED}${quote}`)
}

/**
 * Mask credentials anywhere inside an arbitrary value.
 *
 * @param value - Value to sanitize; objects and arrays are walked
 */
export function redactDeep(value: unknown): unknown {
  if (typeof value === 'string')
    return redact(value)

  if (Array.isArray(value))
    return value.map(redactDeep)

  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) => [key, redactDeep(entry)]),
    )
  }

  return value
}

/**
 * Format an unknown error for logging, with credentials masked.
 *
 * @param error - Thrown value
 */
export function redactError(error: unknown): string {
  if (error instanceof Error)
    return redact(error.message)
  return redact(String(error))
}
