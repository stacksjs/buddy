import type { Feed, WorkItem } from '@buddysh/buddy/runs'
import { afterAll, beforeAll, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { emptyState } from '@harness/engine'
import { inboxPage, inboxQuery, respondProjectInbox } from '../src/project-inbox'
import { ProjectTools } from '../src/project-tools'

const folder = mkdtempSync(join(tmpdir(), 'harness-inbox-'))
const savedProjects = process.env.BUDDY_PROJECTS_FILE
beforeAll(() => {
  process.env.BUDDY_PROJECTS_FILE = join(folder, 'projects.json')
  writeFileSync(join(folder, 'projects.json'), JSON.stringify([{ id: 'buddy-1', name: 'tools', path: join(folder, 'tools') }]))
})
afterAll(() => {
  if (savedProjects === undefined) delete process.env.BUDDY_PROJECTS_FILE
  else process.env.BUDDY_PROJECTS_FILE = savedProjects
  rmSync(folder, { recursive: true, force: true })
})

const item = (number: number, more: Partial<WorkItem> = {}): WorkItem => ({
  kind: 'issue', repository: 'acme/app', number, title: `Issue ${number}`, state: 'open', updatedAt: '2026-12-01T00:00:00Z', author: 'sam', bot: false, labels: [], ...more,
})
const feed = (items: WorkItem[]): Feed => ({
  projects: [{ id: 'buddy-1', name: 'tools', path: '/tools', repository: 'acme/tools' }, { id: 'project-1', name: 'app', path: '/app', repository: 'acme/app' }],
  registered: 2, authenticated: true, viewer: 'riley', items, failures: [], completed: 2, total: 2, loading: false,
})
const numbers = (items: WorkItem[], address: string) => inboxPage(feed(items), inboxQuery(new URLSearchParams(address))).items.map(entry => entry.number)

it('filters by kind, project, search, other people, and bots', () => {
  const items = [
    item(1), item(2, { author: 'Riley' }), item(3, { author: 'dependabot', bot: true }), item(4, { repository: 'acme/tools', labels: ['Security'] }), item(5, { kind: 'pull' }),
  ]
  expect(numbers(items, '')).toEqual([1, 2, 3, 4])
  expect(numbers(items, 'kind=pull')).toEqual([5])
  expect(numbers(items, 'repository=Acme/Tools')).toEqual([4])
  expect(numbers(items, 'search=security')).toEqual([4])
  expect(numbers(items, 'search=%232')).toEqual([2])
  expect(numbers(items, 'others=1')).toEqual([1, 3, 4])
  expect(numbers(items, 'others=1&bots=hide')).toEqual([1, 4])
})

it('gives one page at a time, and the last one when a list got shorter', () => {
  const items = Array.from({ length: 100 }, (_, index) => item(index + 1))
  expect(inboxPage(feed(items), inboxQuery(new URLSearchParams('page=2')))).toMatchObject({ page: 2, pages: 3, first: 46, last: 90, total: 100 })
  expect(inboxPage(feed(items), inboxQuery(new URLSearchParams('page=9')))).toMatchObject({ page: 3, first: 91, last: 100 })
  expect(inboxPage(feed([]), inboxQuery(new URLSearchParams('page=nonsense&state=nonsense')))).toMatchObject({ page: 1, pages: 1, first: 0, last: 0, items: [] })
})

it('links each item, and offers to remove only what was added to Buddy', () => {
  const page = inboxPage(feed([item(1), item(5, { kind: 'pull' })]), inboxQuery(new URLSearchParams()))
  expect(page.items[0]).toMatchObject({ url: 'https://github.com/acme/app/issues/1', toolsHref: '/tools?repository=acme%2Fapp&issue=1&from=%2Finbox' })
  expect(page.projects).toEqual([{ repository: 'acme/app', name: 'app', removable: '' }, { repository: 'acme/tools', name: 'tools', removable: 'buddy-1' }])
})

it('removes a project from the list and leaves its folder alone', async () => {
  const tools = new ProjectTools({ directory: join(folder, 'runs'), state: emptyState, registered: () => [], token: async () => undefined })
  const ask = (path: string, method = 'GET') => {
    const url = new URL('http://127.0.0.1' + path)
    return respondProjectInbox(tools, new Request(url, { method }), url)
  }
  expect((await ask('/api/inbox/projects?id=project-1', 'DELETE')).status).toBe(404)
  expect(await (await ask('/api/inbox/projects?id=buddy-1', 'DELETE')).json()).toEqual({ removed: true })
  expect(await Bun.file(join(folder, 'projects.json')).json()).toEqual([])
  expect((await ask('/api/inbox', 'POST')).status).toBe(405)
  expect((await ask('/api/inbox/item?repository=acme/app&number=0&kind=issue')).status).toBe(400)
  expect((await ask('/api/inbox/item?repository=acme/app&number=1&kind=issue')).status).toBe(404)
})
