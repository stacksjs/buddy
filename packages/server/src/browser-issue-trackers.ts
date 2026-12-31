import type { IssueProjectBinding } from '@harness/contract'

export interface IssueTrackerView {
  accounts: { id: string, tracker: string, name: string, scope: string, projects: { key: string, name: string }[] }[]
  projects: { id: number, name: string, path: string, issueProjects: IssueProjectBinding[] }[]
}

/** Read the connected trackers, or make one change and read them after it. */
export async function issueTrackers(profile: number, method: 'GET' | 'POST' | 'PUT' | 'DELETE' = 'GET', body?: object, account?: string): Promise<IssueTrackerView> {
  const query = new URLSearchParams({ profile: String(profile), ...(account ? { id: account } : {}) })
  const response = await fetch('/issue-trackers?' + query, {
    method, cache: 'no-store', signal: AbortSignal.timeout(30_000),
    ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  }).catch(() => null)
  if (!response) throw new Error('Could not reach the host. Try again.')
  const answer = await response.json().catch(() => null) as IssueTrackerView & { error?: string } | null
  if (!response.ok || !answer) throw new Error(answer?.error || 'Could not read the issue trackers. Try again.')
  return answer
}
