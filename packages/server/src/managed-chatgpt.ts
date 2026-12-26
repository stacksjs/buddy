/**
 * Disconnecting a managed ChatGPT plan from the host.
 *
 * Connecting one already works from `buddy harness:provider-chatgpt-connect`,
 * and so does disconnecting, but a host with no terminal in front of it had no
 * way to end a connection it can see in Providers. The reference states the
 * consequence of disconnecting plainly, and it is the part worth getting right:
 * disconnecting stops running threads, keeps their history, and lets you
 * reconnect later. [Reference behaviour](https://github.com/pingdotgg/t3code/blob/431da7f4e55b82b386e68a9f32c543fac2efedf5/docs/user/providers-codex.md)
 *
 * The saved account and its host registration both survive, so reconnecting is
 * the same account rather than a new one. Only the session goes.
 */
import type { HarnessState } from '@harness/engine'
import { createHash, randomBytes } from 'node:crypto'
import { hashesMatch, hashToken } from './access'

export interface ManagedDisconnect {
  /** Threads stopped because the credential they launched with is going away. */
  stopped: number[]
  /** Whether OpenAI confirmed the revocation. The host credential goes either way. */
  revoked: boolean
}

export interface ManagedChatGptPendingAuth {
  state: string
  nonce: string
  codeVerifier: string
  codeChallenge: string
  profileId: number
  accountId: number
  clientId: string
  redirectUri: string
  authorizationUrl: string
  expiresAt: number
}

/**
 * In-app PKCE OAuth flow coordinator for connecting a Managed ChatGPT plan
 * directly from Providers settings without requiring a terminal.
 */
export class ManagedChatGptBrowserFlow {
  private readonly pending = new Map<string, ManagedChatGptPendingAuth>()

  start(input: {
    profileId: number
    accountId: number
    clientId: string
    redirectUri: string
    issuerUrl?: string
    now?: number
    ttlMs?: number
  }): ManagedChatGptPendingAuth {
    const now = input.now ?? Date.now()
    this.sweep(now)
    const state = randomBytes(24).toString('base64url')
    const nonce = randomBytes(16).toString('base64url')
    const codeVerifier = randomBytes(32).toString('base64url')
    const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url')
    const issuer = (input.issuerUrl ?? 'https://auth.openai.com').replace(/\/+$/, '')
    const url = new URL(`${issuer}/oauth/authorize`)
    url.searchParams.set('response_type', 'code')
    url.searchParams.set('client_id', input.clientId)
    url.searchParams.set('redirect_uri', input.redirectUri)
    url.searchParams.set('scope', 'openid profile email offline_access')
    url.searchParams.set('state', state)
    url.searchParams.set('nonce', nonce)
    url.searchParams.set('code_challenge', codeChallenge)
    url.searchParams.set('code_challenge_method', 'S256')

    const entry: ManagedChatGptPendingAuth = {
      state,
      nonce,
      codeVerifier,
      codeChallenge,
      profileId: input.profileId,
      accountId: input.accountId,
      clientId: input.clientId,
      redirectUri: input.redirectUri,
      authorizationUrl: url.toString(),
      expiresAt: now + (input.ttlMs ?? 10 * 60_000),
    }
    this.pending.set(hashToken(state), entry)
    return entry
  }

  cancel(state: string): boolean {
    return this.pending.delete(hashToken(state))
  }

  async complete<T>(
    state: string,
    code: string,
    exchange: (pending: ManagedChatGptPendingAuth, code: string) => Promise<T>,
    now = Date.now(),
  ): Promise<{ ok: true, result: T, pending: ManagedChatGptPendingAuth } | { ok: false, error: 'invalid_state' | 'expired_state' | 'exchange_failed' }> {
    const stateHash = hashToken(state)
    const entry = this.pending.get(stateHash)
    if (!entry || !hashesMatch(hashToken(entry.state), stateHash))
      return { ok: false, error: 'invalid_state' }
    // One-use state: delete before exchanging the code.
    this.pending.delete(stateHash)
    if (entry.expiresAt <= now)
      return { ok: false, error: 'expired_state' }
    try {
      const result = await exchange(entry, code)
      return { ok: true, result, pending: entry }
    }
    catch {
      return { ok: false, error: 'exchange_failed' }
    }
  }

  private sweep(now: number) {
    for (const [key, entry] of this.pending) {
      if (entry.expiresAt <= now) this.pending.delete(key)
    }
  }
}

/**
 * The threads an account is still holding.
 *
 * A thread that already stopped or failed is left alone: its history is the
 * point of keeping it. Anything else is either mid-turn or idle with a live
 * provider instance behind it, and both would otherwise be left bound to a
 * credential that no longer exists, looking ready and unable to take a turn.
 */
export function accountThreads(state: HarnessState, profileId: number, accountId: number): number[] {
  const threads: number[] = []
  for (const session of state.sessions.values()) {
    if (session.providerInstanceId !== accountId) continue
    if (session.state === 'stopped' || session.state === 'failed') continue
    if (state.workspaces.get(session.workspaceId)?.profileId !== profileId) continue
    threads.push(session.id)
  }
  return threads
}

/**
 * Stop the account's threads, then drop the credential.
 *
 * The order is the behaviour, not an implementation detail. Revoking first
 * leaves a live turn to discover mid-flight that its token stopped working,
 * which surfaces as a provider authentication error on a thread the user did
 * not touch. Stopping first means each thread ends on a stop it can be told
 * about, and the credential goes once nothing is using it.
 *
 * A thread that refuses to stop does not hold up the disconnect. The user
 * asked for the connection to end, and a provider that will not shut down
 * cleanly is the strongest reason to take its credential away.
 */
export async function disconnectManagedChatGpt(options: {
  threads: readonly number[]
  stopThread: (sessionId: number) => Promise<void>
  signOut: () => Promise<{ revoked: boolean }>
}): Promise<ManagedDisconnect> {
  const stopped: number[] = []
  for (const sessionId of options.threads) {
    await options.stopThread(sessionId).then(() => stopped.push(sessionId), () => {})
  }
  const { revoked } = await options.signOut()
  return { stopped, revoked }
}
