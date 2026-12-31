import type { ItemKind, WorkItem } from '../runs/model'
import process from 'node:process'
import { command } from '../runs/command'

/** `owner/name` of a GitHub remote, in lower case, or null for any other address. */
export function githubRepository(remote: string): string | null {
  const match = remote.trim().match(/^(?:https?:\/\/(?:[^/@]+@)?github\.com\/|ssh:\/\/git@github\.com(?::\d+)?\/|git@github\.com:)([\w.-]+)\/([\w.-]+?)\/?$/i)
  if (!match) return null
  const [, owner, name] = match
  const repo = name.replace(/\.git$/i, '')
  return [owner, repo].every(part => part && part !== '.' && part !== '..') ? `${owner}/${repo}`.toLowerCase() : null
}

export async function githubToken(): Promise<string | undefined> {
  const token = process.env.GH_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim() || process.env.BUDDY_TOKEN?.trim()
  if (token) return token
  try {
    const result = await command(['gh', 'auth', 'token', '--hostname', 'github.com'], { timeout: 4_000 })
    return result.code === 0 ? result.output.trim() || undefined : undefined
  }
  catch { return undefined }
}

export async function github<T>(path: string, token?: string, fetcher: (url: URL, init: RequestInit) => Promise<Response> = fetch): Promise<T> {
  const origin = 'https://api.github.com'
  let url = new URL(path, origin)
  const headers = {
    accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  }
  const signal = AbortSignal.timeout(18_000)
  let response: Response
  for (let redirects = 0; ; redirects++) {
    if (url.origin !== origin || !/^\/(?:repos|repositories|user)(?:\/|$)/.test(url.pathname))
      throw new Error('GitHub redirected the request to an unexpected endpoint.')
    response = await fetcher(url, { headers, redirect: 'manual', signal })
    if (![301, 302, 303, 307, 308].includes(response.status)) break
    const target = response.headers.get('location')
    await response.body?.cancel()
    if (!target || redirects >= 3) throw new Error('GitHub could not resolve the repository’s current address.')
    url = new URL(target, url)
  }
  if (response.status === 429 || ((response.status === 403 || !response.ok) && (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after'))))
    throw new Error('GitHub rate limit reached. Try again after it resets.')
  if (response.status === 401 || response.status === 403 || response.status === 404)
    throw new Error('Repository unavailable with the current GitHub credentials.')
  if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}.`)
  return await response.json() as T
}

export interface GitHubRecord {
  number: number
  title: string
  body?: string
  state: 'open' | 'closed'
  merged_at?: string | null
  draft?: boolean
  updated_at: string
  user: { login: string, type?: string } | null
  labels?: Array<{ name: string } | string>
  pull_request?: { merged_at?: string | null }
}

export function workItem(repository: string, item: GitHubRecord): WorkItem {
  const kind: ItemKind = item.pull_request ? 'pull' : 'issue'
  const state = (item.merged_at || item.pull_request?.merged_at) ? 'merged' : item.state
  return {
    repository, kind, state, number: item.number, title: item.title, updatedAt: item.updated_at,
    author: item.user?.login ?? null, bot: item.user?.type === 'Bot',
    labels: item.labels?.map(label => typeof label === 'string' ? label : label.name) ?? [],
  }
}
