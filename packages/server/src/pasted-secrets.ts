/**
 * Recognizes a pasted API key and names it, before it is saved out of the message.
 *
 * Adapted from T3 Code pull request #60929 and its secret detection (MIT).
 */

export interface PastedSecret {
  /** The paste's own name, or one guessed from the key's shape. */
  name: string
  /** The key alone, without a `NAME=` the paste carried. */
  value: string
}

interface KeyShape { name: string, pattern: RegExp, body: 'alnum' | 'letters' | null }

// Whole-token matches on documented prefixes and lengths only. A false positive
// interrupts an ordinary paste, so an unlisted key shape is left alone.
const keyShapes: KeyShape[] = [
  { name: 'OPENROUTER_API_KEY', pattern: /^(sk-or-v1-)[0-9a-f]{64}$/u, body: null },
  { name: 'ANTHROPIC_API_KEY', pattern: /^(sk-ant-(?:api03|admin01)-)([A-Za-z0-9_-]{93})AA$/u, body: 'alnum' },
  { name: 'CLAUDE_CODE_OAUTH_TOKEN', pattern: /^(sk-ant-oat01-)[A-Za-z0-9_-]{80,120}$/u, body: 'alnum' },
  { name: 'OPENAI_API_KEY', pattern: /^(sk-(?:proj|svcacct|admin)-)(?:[A-Za-z0-9_-]{74}|[A-Za-z0-9_-]{58})T3BlbkFJ(?:[A-Za-z0-9_-]{74}|[A-Za-z0-9_-]{58})$/u, body: 'alnum' },
  { name: 'OPENAI_API_KEY', pattern: /^(sk-)[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20}$/u, body: 'alnum' },
  { name: 'GITHUB_TOKEN', pattern: /^(gh[pousr]_)[A-Za-z0-9]{36}$/u, body: 'alnum' },
  { name: 'GITHUB_TOKEN', pattern: /^(github_pat_)[A-Za-z0-9]{22}_[A-Za-z0-9]{59}$/u, body: 'alnum' },
  { name: 'GOOGLE_API_KEY', pattern: /^(AIza)[0-9A-Za-z_-]{35}$/u, body: 'alnum' },
  { name: 'GROQ_API_KEY', pattern: /^(gsk_)[A-Za-z0-9]{52}$/u, body: 'alnum' },
  { name: 'XAI_API_KEY', pattern: /^(xai-)[A-Za-z0-9]{80}$/u, body: 'alnum' },
  { name: 'HF_TOKEN', pattern: /^(hf_)[A-Za-z]{34}$/u, body: 'letters' },
  { name: 'PERPLEXITY_API_KEY', pattern: /^(pplx-)[A-Za-z0-9]{48}$/u, body: 'alnum' },
  { name: 'REPLICATE_API_TOKEN', pattern: /^(r8_)[A-Za-z0-9]{37}$/u, body: 'alnum' },
  { name: 'STRIPE_SECRET_KEY', pattern: /^((?:sk|rk)_(?:live|test)_)[A-Za-z0-9]{24,247}$/u, body: 'alnum' },
  { name: 'NPM_TOKEN', pattern: /^(npm_)[A-Za-z0-9]{36}$/u, body: 'alnum' },
  { name: 'LINEAR_API_KEY', pattern: /^(lin_api_)[A-Za-z0-9]{40}$/u, body: 'alnum' },
  { name: 'SENDGRID_API_KEY', pattern: /^(SG\.)[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/u, body: 'alnum' },
  { name: 'SLACK_TOKEN', pattern: /^(xox[bp]-)\d{6,}-\d{6,}(?:-\d{6,})?-[A-Za-z0-9]{24,64}$/u, body: null },
]

// Build tools ship variables with these prefixes to the browser, so they are already public.
const publicPrefixes = ['NEXT_PUBLIC_', 'NUXT_PUBLIC_', 'EXPO_PUBLIC_', 'PUBLIC_', 'VITE_', 'REACT_APP_', 'VUE_APP_', 'GATSBY_', 'STORYBOOK_']
const assignment = /^(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]{0,63})[ \t]*=[ \t]*(["']?)([^\s"'#]+)\2(?:[ \t]*#.*)?$/u

// Random keys mix cases with two capitals in a row somewhere. Names and slugs almost never do.
function looksRandom(body: string, alphabet: 'alnum' | 'letters'): boolean {
  return /[a-z]/u.test(body) && /[A-Z]{2}/u.test(body) && (alphabet === 'letters' || /\d/u.test(body))
}

function keyName(value: string): string | null {
  for (const { name, pattern, body: alphabet } of keyShapes) {
    const match = pattern.exec(value)
    if (!match) continue
    const body = match[2] ?? value.slice(match[1]!.length)
    return alphabet && !looksRandom(body, alphabet) ? null : name
  }
  return null
}

/** The key when the text is one known API key, optionally as a single `NAME=value`. */
export function detectPastedSecret(text: string): PastedSecret | null {
  const trimmed = text.trim()
  if (!trimmed || trimmed.length > 512) return null
  const assigned = assignment.exec(trimmed)
  if (assigned && publicPrefixes.some(prefix => assigned[1]!.toUpperCase().startsWith(prefix))) return null
  const value = assigned?.[3] ?? trimmed
  const name = keyName(value)
  return name === null ? null : { value, name: assigned?.[1] ?? name }
}

/** A paste split where its keys were: `parts` surround `secrets` in order. Null without any key. */
export function splitPastedSecrets(text: string): { secrets: PastedSecret[], parts: string[] } | null {
  const secrets: PastedSecret[] = []
  const parts = ['']
  for (const piece of text.split(/(\r\n?|\n)/u)) {
    const secret = detectPastedSecret(piece)
    if (secret) {
      secrets.push(secret)
      parts.push('')
    }
    else parts[parts.length - 1] += piece
  }
  return secrets.length ? { secrets, parts } : null
}

/** A name must work as an environment variable and must not itself be a key. */
export function secretNameProblem(name: string, taken: readonly string[] = []): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/u.test(name) || detectPastedSecret(name))
    return 'Use letters, digits and underscores, starting with a letter or underscore.'
  return taken.includes(name) ? 'This message already has a secret with that name.' : ''
}

/** `name`, or `name_2`, `name_3` and so on, within the 64 characters a name allows. */
export function uniqueSecretName(name: string, taken: readonly string[]): string {
  let candidate = name
  for (let index = 2; taken.includes(candidate); index++) {
    const suffix = '_' + index
    candidate = name.slice(0, 64 - suffix.length) + suffix
  }
  return candidate
}
