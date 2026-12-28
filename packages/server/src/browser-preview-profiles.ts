import type { PreviewBrowserProfileList } from './preview-browser-profiles'

export interface BrowserProfileView extends PreviewBrowserProfileList { available: boolean }

/** Read a Harness profile's browser profiles, or make one change and read them after it. */
export async function browserProfiles(profile: number, method: 'GET' | 'POST' | 'PUT' | 'DELETE' = 'GET',
  body?: { name?: string, selected?: boolean }, id?: string, keep = false): Promise<BrowserProfileView> {
  const query = new URLSearchParams({ profile: String(profile), ...(id ? { id } : {}), ...(keep ? { keep: '1' } : {}) })
  const response = await fetch('/browser-profiles?' + query, {
    method, cache: 'no-store', signal: AbortSignal.timeout(30_000),
    ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  }).catch(() => null)
  if (!response) throw new Error('Could not reach the host. Try again.')
  const answer = await response.json().catch(() => null) as BrowserProfileView & { error?: string } | null
  if (!response.ok || !answer) throw new Error(answer?.error || 'Could not read the browser profiles. Try again.')
  return answer
}
