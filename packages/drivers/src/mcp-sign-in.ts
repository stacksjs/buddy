/**
 * Sign an agent's MCP server in from the thread that needs it. The agent keeps
 * the credential itself. The browser may be on another machine than the agent,
 * so the address it ends on can be pasted back and is delivered here.
 *
 * Adapted from T3 Code pull request #39921 (MIT).
 */

/** An error whose message is written for the person signing in. */
export class McpSignInError extends Error {}

export interface McpSignIn {
  /** The page to approve on. Null means the server needs no sign-in any more. */
  authorizationUrl: string | null
  /** Whether a browser on this machine already finished it. */
  signedIn: () => Promise<boolean>
  /** Finish with the address the browser was sent to after approval. */
  complete: (address: string) => Promise<void>
  close: () => Promise<void>
}

/** A page the browser may open, or an error in the agent's name. */
export function authorizationPage(address: unknown, agent: string, server: string): string {
  try {
    const url = new URL(String(address))
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.href
  }
  catch {}
  throw new McpSignInError(`${agent} could not start the sign-in to ${server}.`)
}

/** A URL copied from an address bar, which can hide its `http://`. Throws if it is not one. */
export function pastedUrl(value: string, protocol = 'http:'): URL {
  const pasted = value.trim()
  if (!pasted || pasted.length > 16_384) throw new TypeError('Not an address.')
  return new URL(/^[a-z][a-z\d+.-]*:\/\//iu.test(pasted) ? pasted : `${protocol}//${pasted}`)
}

/**
 * The pasted address, if it answers this sign-in: the redirect's own address,
 * its one state, and one code or one error. Throws otherwise.
 */
export function oauthCallbackUrl(value: string, redirectUri: string, state: string): URL {
  const expected = new URL(redirectUri)
  const callback = pastedUrl(value, expected.protocol)
  const [states, codes, errors] = ['state', 'code', 'error'].map(name => callback.searchParams.getAll(name)) as [string[], string[], string[]]
  if (callback.origin !== expected.origin || callback.pathname !== expected.pathname
    || callback.username || callback.password || callback.hash
    || states.length !== 1 || states[0] !== state
    || !((codes.length === 1 && codes[0] && !errors.length) || (errors.length === 1 && errors[0] && !codes.length)))
    throw new TypeError('Not from this sign-in.')
  return callback
}

export const loopbackHosts: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]'])

export async function within<T>(work: Promise<T>, milliseconds: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try { return await Promise.race([work, new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), milliseconds) })]) }
  finally { clearTimeout(timer) }
}
