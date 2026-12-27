import type { JiraNode } from '../../src/jira-document'

type Issue = {
  id: string, key: string, summary: string, description: unknown, status: string, labels: string[], assignee: string | null
  properties: Record<string, unknown>, comments: { id: string, author: string, body: unknown, properties: { key: string, value: unknown }[], created: string }[]
  histories: { id: string, author: object, created: string, items: object[] }[], created: string, serviceDesk?: boolean
}

const statuses: Record<string, { id: string, name: string, statusCategory: { key: string } }> = {
  todo: { id: '1', name: 'To Do', statusCategory: { key: 'new' } },
  doing: { id: '2', name: 'In Progress', statusCategory: { key: 'indeterminate' } },
  done: { id: '3', name: 'Done', statusCategory: { key: 'done' } },
}
const users: Record<string, { accountId: string, displayName: string, emailAddress?: string }> = {
  riley: { accountId: '5b10a2844c20165700ede21g', displayName: 'Riley' },
  sam: { accountId: '712020:sam-account', displayName: 'Sam', emailAddress: 'sam@example.test' },
}
const allowedInside: Record<string, string[]> = {
  doc: ['paragraph', 'heading', 'bulletList', 'orderedList', 'taskList', 'codeBlock', 'blockquote', 'rule', 'table'],
  listItem: ['paragraph', 'bulletList', 'orderedList', 'codeBlock'], blockquote: ['paragraph', 'bulletList', 'orderedList', 'codeBlock'],
  bulletList: ['listItem'], orderedList: ['listItem'], taskList: ['taskItem'], table: ['tableRow'], tableRow: ['tableHeader', 'tableCell'],
  tableHeader: ['paragraph'], tableCell: ['paragraph'], paragraph: ['text', 'hardBreak'], heading: ['text', 'hardBreak'], taskItem: ['text', 'hardBreak'], codeBlock: ['text'],
}

/** Jira refuses a whole document over one node its schema does not allow there. */
export function acceptedByJira(node: JiraNode): boolean {
  if (node.type === 'text') return Boolean(node.text)
  return (node.content ?? []).every(child => (allowedInside[node.type] ?? []).includes(child.type) && acceptedByJira(child))
}

/** Enough of one Jira Cloud site to read and change its issues. `lose` drops the answer to a write it did make. */
export function fakeJira() {
  const issues = new Map<string, Issue>()
  const calls: { method: string, path: string, body: any, authorization: string }[] = []
  const site = { issues, calls, lose: '', denied: new Set<string>(), add, fetch: undefined as unknown as typeof fetch }
  let clock = Date.parse('2026-12-01T09:00:00Z')
  const now = () => new Date(clock += 60_000).toISOString().replace('Z', '+0000')
  const doc = (text: string) => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] })
  function add(number: number, values: Partial<Issue> = {}) {
    const issue: Issue = { id: String(10_000 + number), key: 'ENG-' + number, summary: 'Issue ' + number, description: doc('About ' + number), status: 'todo',
      labels: [], assignee: null, properties: {}, comments: [], histories: [], created: now(), ...values }
    issues.set(issue.key, issue)
    return issue
  }
  const shape = (issue: Issue) => ({ id: issue.id, key: issue.key, properties: issue.properties, fields: {
    summary: issue.summary, description: issue.description, status: statuses[issue.status], labels: issue.labels, created: issue.created, updated: issue.created,
    project: { key: 'ENG', projectTypeKey: issue.serviceDesk ? 'service_desk' : 'software' }, reporter: users.sam, assignee: issue.assignee ? users[issue.assignee] : null },
    transitions: [
      ...(issue.status === 'done' ? [] : [{ id: '21', name: 'Resolve', to: statuses.done }, { id: '31', name: 'Cancel', to: statuses.done }]),
      ...(issue.status === 'todo' ? [{ id: '11', name: 'Start', to: statuses.doing }] : [{ id: '41', name: 'Reopen', to: statuses.todo }]),
    ], changelog: { histories: issue.histories, total: issue.histories.length } })
  const comment = (row: Issue['comments'][number], withProperties = false) => ({ id: row.id, author: users[row.author], body: row.body, created: row.created,
    jsdPublic: !row.properties.some(property => property.key === 'sd.public.comment'), ...(withProperties && { properties: row.properties }) })
  const answer = (method: string, path: string, params: URLSearchParams, body: any): Response => {
    const issue = issues.get(/^issue\/([A-Z]+-\d+)/u.exec(path)?.[1] ?? '')
    if (path === 'myself') return Response.json({ ...users.riley, emailAddress: 'riley@example.test' })
    if (path === 'project/search') return Response.json({ values: [{ key: 'ENG', name: 'Engineering' }], isLast: true })
    if (path === 'project/ENG') return Response.json({ id: '9000', key: 'ENG' })
    if (path === 'mypermissions') return Response.json({ permissions: Object.fromEntries(params.get('permissions')!.split(',').map(name => [name, { havePermission: !site.denied.has(name) }])) })
    if (path === 'label') return Response.json({ values: ['bug', 'needs-triage', 'ui'], isLast: true })
    if (path === 'user/search') return Response.json(Object.values(users).filter(user => user.emailAddress === params.get('query')))
    if (path === 'user/assignable/search') return Response.json(Number(params.get('startAt') ?? 0) ? [] : Object.values(users).filter(user =>
      (!params.get('query') || user.displayName.toLowerCase().includes(params.get('query')!.toLowerCase())) && (!params.get('accountId') || user.accountId === params.get('accountId'))))
    if (path === 'issue/createmeta/ENG/issuetypes') return Response.json({ issueTypes: [{ id: '5', name: 'Sub-task', subtask: true }, { id: '7', name: 'Bug' }, { id: '6', name: 'Task' }] })
    if (path === 'search/jql') {
      const key = /key = "([^"]+)"/u.exec(body.jql)?.[1]
      if (key && !issues.has(key)) return Response.json({ errorMessages: ["An issue with key '" + key + "' does not exist"] }, { status: 400 })
      let rows = [...issues.values()].reverse()
      if (body.jql.includes('statusCategory != Done')) rows = rows.filter(row => row.status !== 'done')
      if (body.jql.includes('statusCategory = Done')) rows = rows.filter(row => row.status === 'done')
      if (key) rows = rows.filter(row => row.key === key)
      const start = Number(body.nextPageToken ?? 0)
      const end = start + Math.min(body.maxResults, 10)
      return Response.json({ issues: rows.slice(start, end).map(shape), nextPageToken: end < rows.length ? String(end) : null })
    }
    if (path === 'comment/list') return Response.json({ values: [...issues.values()].flatMap(row => row.comments).filter(row => body.ids.includes(Number(row.id))).map(row => comment(row, params.get('expand') === 'properties')) })
    if (path === 'issue' && method === 'POST') {
      if (body.fields.description && !acceptedByJira(body.fields.description)) return Response.json({ errors: { description: 'INVALID_INPUT' } }, { status: 400 })
      const made = add(Math.max(0, ...[...issues.keys()].map(key => Number(key.slice(4)))) + 1, { summary: body.fields.summary, description: body.fields.description ?? null,
        labels: body.fields.labels ?? [], assignee: Object.keys(users).find(name => users[name]!.accountId === body.fields.assignee?.accountId) ?? null,
        properties: Object.fromEntries(body.properties.map((property: { key: string, value: unknown }) => [property.key, property.value])) })
      return Response.json({ id: made.id, key: made.key }, { status: 201 })
    }
    if (!issue) return Response.json({ errorMessages: ['Issue does not exist'] }, { status: 404 })
    if (path.endsWith('/comment') && method === 'POST') {
      if (!acceptedByJira(body.body)) return Response.json({ errors: { comment: 'INVALID_INPUT' } }, { status: 400 })
      const row = { id: String(500 + issue.comments.length), author: 'riley', body: body.body, properties: body.properties, created: now() }
      issue.comments.push(row)
      return Response.json(comment(row), { status: 201 })
    }
    if (path.endsWith('/comment')) {
      const start = Number(params.get('startAt') ?? 0)
      return Response.json({ comments: [...issue.comments].reverse().slice(start, start + Number(params.get('maxResults'))).map(row => comment(row)), total: issue.comments.length })
    }
    if (path.endsWith('/transitions')) {
      const move = shape(issue).transitions.find(row => row.id === body.transition.id)
      if (!move) return Response.json({ errorMessages: ['It is not on the screen'] }, { status: 400 })
      const to = Object.keys(statuses).find(name => statuses[name] === move.to)!
      issue.histories.push({ id: String(900 + issue.histories.length), author: users.riley!, created: now(), items: [
        { field: 'status', fromString: statuses[issue.status]!.name, toString: move.to!.name }, ...(to === 'done' ? [{ field: 'resolution', fromString: null, toString: 'Done' }] : [])] })
      issue.status = to
      return new Response(null, { status: 204 })
    }
    if (path.endsWith('/assignee')) {
      issue.assignee = Object.keys(users).find(name => users[name]!.accountId === body.accountId) ?? null
      return new Response(null, { status: 204 })
    }
    if (method === 'PUT') {
      if (body.fields?.description && !acceptedByJira(body.fields.description)) return Response.json({ errors: { description: 'INVALID_INPUT' } }, { status: 400 })
      Object.assign(issue, body.fields ?? {})
      for (const change of body.update?.labels ?? []) issue.labels = change.add ? [...issue.labels, change.add] : issue.labels.filter(label => label !== change.remove)
      return new Response(null, { status: 204 })
    }
    return Response.json(shape(issue))
  }
  site.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    const path = url.pathname.replace('/rest/api/3/', '')
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    const authorization = new Headers(init?.headers).get('authorization') ?? ''
    calls.push({ method, path, body, authorization })
    if (authorization !== 'Basic ' + btoa('riley@example.test:jira-fixture-token')) return Response.json({}, { status: 401 })
    const response = answer(method, path, url.searchParams, body)
    if (site.lose && method === 'POST' && path.endsWith(site.lose)) {
      site.lose = ''
      throw new TypeError('connection closed')
    }
    return response
  }, { preconnect: () => {} }) as unknown as typeof fetch
  return site
}
