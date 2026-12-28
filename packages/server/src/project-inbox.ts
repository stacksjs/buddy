/**
 * The issues and pull requests of every project on this computer, in one list.
 *
 * The first Buddy's window did this for the projects of the Stacks CLI and the
 * folders added to it. Those still show, together with the projects of this app.
 */

import type { Feed, ItemState, WorkItem } from '@buddysh/buddy/runs'
import { loadBuddyProjects, redact, unregisterBuddyProject, visibleItems } from '@buddysh/buddy/runs'
import type { ProjectTools } from './project-tools'

const PAGE = 45

export interface InboxQuery {
  kind: 'issue' | 'pull'
  state: ItemState
  repository: string
  search: string
  /** Leave out what the person signed in to GitHub wrote */
  others: boolean
  hideBots: boolean
  page: number
}

export function inboxQuery(params: URLSearchParams): InboxQuery {
  const state = params.get('state')
  return {
    kind: params.get('kind') === 'pull' ? 'pull' : 'issue',
    state: state === 'closed' || state === 'all' ? state : 'open',
    repository: (params.get('repository') ?? '').toLowerCase(),
    search: (params.get('search') ?? '').slice(0, 200),
    others: params.get('others') === '1',
    hideBots: params.get('bots') === 'hide',
    page: Math.max(1, Math.min(10_000, Math.floor(Number(params.get('page'))) || 1)),
  }
}

/** Where this app shows an item, and Buddy's tools for it. */
function itemLinks({ kind, repository, number }: WorkItem) {
  const url = `https://github.com/${repository}/${kind === 'pull' ? 'pull' : 'issues'}/${number}`
  return { url, toolsHref: `/tools?${new URLSearchParams({ repository, [kind]: String(number), from: '/inbox' })}` }
}

/** One page of the list, with what the filters offer. */
export function inboxPage(feed: Feed, query: InboxQuery) {
  // A search for a number finds it wherever it is typed, with or without the sign.
  const matching = visibleItems(feed.items, {
    kind: query.kind, repository: query.repository || undefined, query: query.search,
    otherAuthors: query.others, hideBots: query.hideBots, excludeAuthors: feed.viewer ? [feed.viewer] : [],
  })
  const pages = Math.max(1, Math.ceil(matching.length / PAGE))
  const page = Math.min(query.page, pages)
  const added = new Set(loadBuddyProjects().map(project => project.id))
  const projects = new Map<string, { repository: string, name: string, removable: string }>()
  for (const project of feed.projects) {
    if (!projects.has(project.repository))
      projects.set(project.repository, { repository: project.repository, name: project.name, removable: added.has(project.id) ? project.id : '' })
  }
  return {
    items: matching.slice((page - 1) * PAGE, page * PAGE).map(item => ({ ...item, ...itemLinks(item) })),
    total: matching.length, page, pages, first: matching.length ? (page - 1) * PAGE + 1 : 0, last: Math.min(page * PAGE, matching.length),
    projects: [...projects.values()].sort((a, b) => a.name.localeCompare(b.name)),
    loading: feed.loading, checked: feed.completed, repositories: feed.total,
    signedIn: feed.authenticated, viewer: feed.viewer ?? '', failures: feed.failures,
  }
}

const headers = { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY' }

export const projectInboxRoutes = new Set(['/api/inbox', '/api/inbox/item', '/api/inbox/projects'])

export async function respondProjectInbox(tools: ProjectTools, request: Request, url: URL): Promise<Response> {
  const json = (value: unknown, status = 200) => Response.json(value, { status, headers })
  const only = (allow: string) => new Response(null, { status: 405, headers: { ...headers, allow } })
  try {
    if (url.pathname === '/api/inbox/projects') {
      if (request.method !== 'DELETE') return only('DELETE')
      const removed = unregisterBuddyProject(url.searchParams.get('id') ?? '')
      if (removed) tools.workspace.invalidate()
      return json({ removed }, removed ? 200 : 404)
    }
    if (request.method !== 'GET') return only('GET')
    if (url.pathname === '/api/inbox') {
      const query = inboxQuery(url.searchParams)
      return json(inboxPage(await tools.workspace.feed(query.state, url.searchParams.get('refresh') === '1'), query))
    }
    const repository = (url.searchParams.get('repository') ?? '').toLowerCase()
    const number = Number(url.searchParams.get('number'))
    const kind = url.searchParams.get('kind')
    if (!Number.isSafeInteger(number) || number < 1 || (kind !== 'issue' && kind !== 'pull')) return json({ message: 'Choose an issue or a pull request.' }, 400)
    const item = await tools.workspace.detail(repository, number, kind)
    if (!item) return json({ message: `There is no checkout of ${repository} on this computer.` }, 404)
    return json({ item: { ...item, ...itemLinks(item), related: item.related.slice(0, 12).map(linked => ({ ...linked, ...itemLinks(linked) })) } })
  }
  catch (error) {
    return json({ message: redact(error instanceof Error ? error.message : String(error)) }, 502)
  }
}
