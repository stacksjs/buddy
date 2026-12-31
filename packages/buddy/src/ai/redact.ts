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
  // Stripe live keys
  /\b[rs]k_live_[A-Za-z0-9]{16,}\b/g,
  // Linear API keys
  /\blin_api_[A-Za-z0-9]{20,}\b/g,
  // PyPI, RubyGems, and HuggingFace tokens
  /\b(?:pypi-[A-Za-z0-9_-]{24,}|rubygems_[a-f0-9]{32,}|hf_[A-Za-z0-9]{20,})\b/g,
  // Telegram bot API URLs
  /(https?:\/\/api\.telegram\.org\/bot)[^/\s\u0022\u0027)]+/gi,
  // Passwords embedded in URLs (https://user:pass@host, postgres://user:pass@host)
  /(\b[a-z][a-z\d+.-]*:\/\/[^/\s:@]*:)[^/\s@]+@/gi,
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

/**
 * Values that point at a secret however they are written: `$TOKEN`,
 * `process.env.TOKEN`, `secrets.TOKEN`, `getToken()`.
 *
 * A shell variable has to be nothing but its name, because a password may well
 * start with a dollar sign.
 */
const REFERENCE = [
  /^\$[A-Z_][A-Z0-9_]*[;)\]`.]*$/,
  /^\$\{[a-z_$][\w$.]*$/i,
  /^(?:process\.env|import\.meta\.env|Bun\.env|os\.environ)(?:[.[]|$)/,
  /^(?:secrets|env)\.\w+[;)\]`.]*$/,
  /^[a-z_$][\w$.]*\((?:[^()]*\)(?:\.\w+\([^()]*\))*[;)\]`.]*)?$/i,
]

/** Where the members of an object usually hold a setting, rather than being a dotted phrase. */
const RECEIVER = /^(?:this|self|config|options|opts|settings|env|process|secrets|props|params|args|req|request|ctx|context|input|state|user|account|auth|client|session|data|response|result|event|body)(?:\??\.[a-z_$]+)+[;)\]`.]*$/i

/** `undefined`, and what a schema says about a field instead of its value. */
const PLACEHOLDER = /^(?:undefined|required|optional)\b/

/** A path of names, or one name that says it holds a secret. No digits: a name rarely has one, a password often does. */
const NAME_IN_CODE = /^(?:\$?[a-z_]+(?:(?:\??\.|->)[a-z_$]+)+|\$?[a-z_]*(?:token|secret|password|api_?key|credential)[a-z_]*)[;)\]`]*$/i

/** `authToken`, but neither `my_password` nor `Mypassword`. */
const CAMEL_CASE = /^[a-z]+(?:[A-Z][a-z]+)+[;)\]`]*$/

/** Whether the text around an assignment shows that it is code, where a bare word is a variable. */
function isCode(before: string, value: string, after: string): boolean {
  const line = before.slice(before.lastIndexOf('\n') + 1)
  return value.endsWith(';')
    || /(?:\b(?:const|let|var|return|readonly|private|public)\s+|\b(?:this|self)\.)$/.test(line)
    || (CAMEL_CASE.test(value) && (line.includes('{') || /^ (?:is|was|are|may|can|could|should|has|must|never)\b/.test(after)))
}

/** Whether an assignment names where a secret comes from, rather than giving it. */
function isReference(name: string, value: string, before: string, after: string): boolean {
  if (value.length > MAX_REFERENCE_LENGTH)
    return false
  if (REFERENCE.some(pattern => pattern.test(value)))
    return true
  // `KEY=value` is how an environment file writes a secret. Code has a space.
  return /\s$/.test(name)
    && (/^[a-z_$][\w$.]*\(/i.test(value) || RECEIVER.test(value) || PLACEHOLDER.test(value)
      || (NAME_IN_CODE.test(value) && isCode(before, value, after)))
}

/** Settings that are named like a secret and cannot hold one. */
function isHarmless(name: string, value: string): boolean {
  return (/tokens\W*$/i.test(name) && /^\d[\d_]*$/.test(value))
    || (/credentials\W*$/i.test(name) && value === 'same-origin')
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
      if (typeof prefix === 'string' && /^[a-z][a-z\d+.-]*:\/\//i.test(prefix))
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

  return masked.replace(SECRET_ASSIGNMENT, (match: string, name: string, quote: string, secret: string, offset: number, text: string) => {
    // In quotes, only a shell variable still stands for something else.
    const isKept = isHarmless(name, secret) || (quote
      ? REFERENCE[0]!.test(secret)
      : isReference(name, secret, text.slice(0, offset), text.slice(offset + match.length)))
    return isKept ? match : `${name}${quote}${REDACTED}${quote}`
  })
}

/**
 * Mask credentials anywhere inside an arbitrary value.
 *
 * @param value - Value to sanitize; objects and arrays are walked
 */
export function redactDeep(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (typeof value === 'string')
    return redact(value)

  if (!value || typeof value !== 'object')
    return value

  if (seen.has(value))
    return '[circular]'

  seen.add(value)

  if (Array.isArray(value))
    return value.map(item => redactDeep(item, seen))

  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, entry]) => [key, redactDeep(entry, seen)]),
  )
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
