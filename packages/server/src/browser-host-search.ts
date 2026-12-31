import type { HostSearchReply, SearchGrant, SearchHost } from './host-search'
import type { ThreadSearchMatch } from './thread-search'
import { environmentRouteHref } from './browser-environments'

export interface HostSearchSettings {
  reachable: boolean
  grants: SearchGrant[]
  hosts: SearchHost[]
  link?: string
  expiresAt?: number
}

/** Read which hosts search each other, or make one change and read them after it. */
export async function hostSearchSettings(profile: number, method: 'GET' | 'POST' | 'DELETE' = 'GET', body?: object, removed: { host?: string, grant?: number } = {}): Promise<HostSearchSettings> {
  const query = new URLSearchParams({ profile: String(profile), ...(removed.host ? { host: removed.host } : {}), ...(removed.grant ? { grant: String(removed.grant) } : {}) })
  const response = await fetch('/search-hosts?' + query, {
    method, cache: 'no-store', signal: AbortSignal.timeout(30_000),
    ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  }).catch(() => null)
  if (!response) throw new Error('Could not reach the host. Try again.')
  const answer = await response.json().catch(() => null) as HostSearchSettings & { error?: string } | null
  if (!response.ok || !answer) throw new Error(answer?.error || 'Could not read which hosts search each other. Try again.')
  return answer
}

interface HostSearchGroup {
  label: string
  items: (Omit<ThreadSearchMatch, 'id'> & { id: string, href: string })[]
}

/** Threads on the hosts this profile searches. Each opens on its own host, which asks for its own sign-in. */
export async function searchOtherHosts(profile: number, query: string, signal: AbortSignal): Promise<{ groups: HostSearchGroup[], problem: string }> {
  const response = await fetch('/threads/search/hosts?' + new URLSearchParams({ profile: String(profile), q: query }), { cache: 'no-store', signal })
  if (!response.ok) throw new Error('Could not search other hosts.')
  const { hosts } = await response.json() as { hosts: HostSearchReply[] }
  return {
    groups: hosts.flatMap(host => host.results.length
      ? [{ label: 'On ' + host.label, items: host.results.map(result => ({
          ...result, id: host.id + '-' + result.id, href: environmentRouteHref(host.environmentId, host.origin, result),
        })) }]
      : []),
    problem: hosts.flatMap(host => host.error ?? []).join(' '),
  }
}
