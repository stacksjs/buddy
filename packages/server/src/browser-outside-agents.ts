import type { OutsideAgent, OutsideAgentAccess } from './outside-agents'

export interface OutsideAgentSettings {
  agents: Array<OutsideAgent & { sites: string[] }>
  address: string
  reachable: boolean
  code?: string
  expiresAt?: number
}

/** Read which outside agents use a profile, or make one change and read them after it. */
export async function outsideAgentSettings(profile: number, method: 'GET' | 'POST' | 'DELETE' = 'GET', change: { access?: OutsideAgentAccess, webhooks?: boolean, agent?: number } = {}): Promise<OutsideAgentSettings> {
  const query = new URLSearchParams({ profile: String(profile), ...(change.agent ? { agent: String(change.agent) } : {}) })
  const response = await fetch('/outside-agents?' + query, {
    method, cache: 'no-store', signal: AbortSignal.timeout(15_000),
    ...(change.access ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ access: change.access, webhooks: change.webhooks === true }) } : {}),
  }).catch(() => null)
  if (!response) throw new Error('Could not reach the host. Try again.')
  const answer = await response.json().catch(() => null) as OutsideAgentSettings & { error?: string } | null
  if (!response.ok || !answer) throw new Error(answer?.error || 'Could not read which agents use this profile. Try again.')
  return answer
}
