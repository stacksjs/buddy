/**
 * Issues from Jira Cloud, read and written with an account connected in Settings.
 *
 * The searches, workflow moves, internal notes, and issue types follow T3 Code
 * pull request #38003 (MIT).
 */
import type { IssueActivityItem } from './issue-activity'
import type { IssueCreationAdapter } from './issue-create'
import type { JiraIssueRepository } from './issue-repositories'
import type { IssueStatusPlan } from './issue-status'
import type { TrackerAccountIdentity } from './issue-tracker-accounts'
import type { IssueScope } from './issue-workspace'
import type { WorkspaceState } from '@harness/engine'
import { createHash } from 'node:crypto'
import { jiraIssueProject } from '@harness/contract'
import { fetchWithCredential } from './credentialed-fetch'
import { accountBindings, readTrackerKey, TrackerAccountError } from './issue-tracker-accounts'
import { jiraDocument, jiraMarkdown, losesFormatting } from './jira-document'
import { RepositoryPullRequestError } from './repository-pull-request'

type JiraUser = { accountId?: string, displayName?: string | null, emailAddress?: string | null, accountType?: string | null }
type JiraStatus = { id?: string, name?: string, statusCategory?: { key?: string } | null }
type JiraTransition = { id?: string, name?: string, to?: JiraStatus }
type JiraChange = { field?: string, fromString?: string | null, toString?: string | null }
type JiraHistory = { id?: string, author?: JiraUser | null, created?: string, items?: JiraChange[] }
type JiraIssue = {
  id?: string, key?: string, properties?: Record<string, unknown>, transitions?: JiraTransition[]
  changelog?: { histories?: JiraHistory[], total?: number }
  fields?: {
    summary?: string, status?: JiraStatus, project?: { key?: string, projectTypeKey?: string }, reporter?: JiraUser | null, creator?: JiraUser | null,
    assignee?: JiraUser | null, labels?: string[] | null, created?: string, updated?: string, description?: unknown
  }
}
type JiraComment = { id?: string, author?: JiraUser | null, body?: unknown, created?: string, jsdPublic?: boolean | null, properties?: { key?: string, value?: unknown }[] }
type Reply = { status: number, body: unknown }
type Site = { host: string, email: string }

const dateLabel = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
const issueFields = ['summary', 'status', 'project', 'reporter', 'assignee', 'labels', 'created', 'updated']
const statusOrder = ['new', 'indeterminate', 'done']
const accountPattern = /^[\w:-]{1,128}$/u
const emailPattern = /^[\w.+-]+@[\w.-]+$/u
const commentsPage = 20
/** Marks what Harness made, so an answer lost on the way back can be checked. Not shown in Jira. */
const intentProperty = 'harness.intent'

/** Jira writes `+0000` where the date standard has `+00:00`. */
const time = (value: string | undefined) => Date.parse(value?.replace(/([+-]\d{2})(\d{2})$/u, '$1:$2') ?? '')
const shown = (value: unknown) => typeof value === 'string' ? value.trim().slice(0, 512) : ''
const person = (user: JiraUser | null | undefined) => shown(user?.displayName) || shown(user?.accountId)
const quoted = (value: string) => '"' + value.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"'
const closed = (status: JiraStatus | undefined) => status?.statusCategory?.key === 'done'

export function jiraAccountKey(value: unknown): value is string {
  return typeof value === 'string' && accountPattern.test(value)
}
export function jiraLabelKey(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 255 && !/[\s\p{Cc}]/u.test(value)
}

/** `acme`, `acme.atlassian.net`, or any page of the site. The key is only ever sent to Atlassian's own host. */
export function jiraSite(value: string): string | null {
  const site = value.trim().toLowerCase()
  const host = /^[a-z\d-]+$/u.test(site) ? site + '.atlassian.net' : URL.parse(/^https?:\/\//u.test(site) ? site : 'https://' + site)?.hostname
  return host && /^[a-z\d][a-z\d-]{0,62}\.atlassian\.net$/u.test(host) ? host : null
}

async function send(site: Site, key: string, path: string, signal: AbortSignal, method = 'GET', body?: unknown): Promise<Reply> {
  const response = await fetchWithCredential('Jira', fetch, 'https://' + site.host + '/rest/api/3/' + path, {
    method, signal,
    headers: {
      Accept: 'application/json', Authorization: 'Basic ' + Buffer.from(site.email + ':' + key).toString('base64'),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return { status: response.status, body: response.status === 204 ? null : await response.json().catch(() => null) }
}

const succeeded = (reply: Reply | null) => Boolean(reply && reply.status >= 200 && reply.status < 300)
const query = (values: Record<string, string | number>) => '?' + new URLSearchParams(Object.entries(values).map(([key, value]) => [key, String(value)]))

/** Requests for one project, with the key read once so a replaced file cannot switch accounts midway. */
async function connection(repository: JiraIssueRepository, signal: AbortSignal) {
  const key = await readTrackerKey(repository.credentialFile)
  if (!key) throw new RepositoryPullRequestError('Connect this Jira account again in Settings to read this project.')
  const read = async <T>(path: string, body?: unknown): Promise<T> => {
    const reply = await send(repository, key, path, signal, body === undefined ? 'GET' : 'POST', body)
      .catch(() => { throw new RepositoryPullRequestError('Jira did not respond. Try again.') })
    if (succeeded(reply) && reply.body) return reply.body as T
    throw new RepositoryPullRequestError(reply.status === 401 ? 'Jira rejected the saved API token. Connect the account again in Settings.'
      : reply.status === 429 ? 'Jira is limiting requests from this account. Try again in a few minutes.'
        : reply.status === 403 || reply.status === 404 ? 'The Jira account on this host cannot read this.'
          : 'Jira could not complete this request. Try again.', reply.status)
  }
  /** Null when no answer arrived, so the caller checks before calling it a failure. */
  const write = (path: string, method: 'POST' | 'PUT', body: unknown) => send(repository, key, path, signal, method, body).catch(() => null)
  return { read, write }
}
type Connection = Awaited<ReturnType<typeof connection>>

const issueKey = (repository: JiraIssueRepository, number: number) => repository.project + '-' + number
const refusal = (reply: Reply | null) => !reply || reply.status >= 500 || reply.status === 429 ? null
  : reply.status === 401 || reply.status === 403 ? 'denied' as const : 'refused' as const

function scopeOf(repository: JiraIssueRepository, id: string, operation: string) {
  return createHash('sha256').update(JSON.stringify(['jira-issue-' + operation, repository.workspace.profileId, repository.workspace.id,
    repository.path, repository.key, id, repository.viewer])).digest('hex')
}

export async function probeJiraAccount(token: string, input: { site?: string, email?: string }, signal: AbortSignal): Promise<TrackerAccountIdentity> {
  const host = jiraSite(input.site ?? '')
  const email = input.email?.trim() ?? ''
  if (!host) throw new TrackerAccountError('Enter your Jira site, such as yourteam.atlassian.net.')
  if (!emailPattern.test(email) || email.length > 254) throw new TrackerAccountError('Enter the email of your Atlassian account.')
  if (!/^[\x21-\x7E]{8,1000}$/u.test(token)) throw new TrackerAccountError('Enter an Atlassian API token.')
  const read = async <T>(path: string) => {
    const reply = await send({ host, email }, token, path, signal).catch(() => { throw new TrackerAccountError('Could not reach ' + host + '. Check the site and try again.') })
    if (reply.status === 401 || reply.status === 403) throw new TrackerAccountError('Jira did not accept this email and API token.')
    if (!succeeded(reply)) throw new TrackerAccountError(reply.status === 404 ? 'There is no Jira site at ' + host + '.' : 'Jira could not read this account. Try again.')
    return reply.body as T
  }
  const viewer = await read<JiraUser | null>('myself')
  if (!jiraAccountKey(viewer?.accountId)) throw new TrackerAccountError('Jira could not read this account. Try again.')
  const projects: TrackerAccountIdentity['projects'] = []
  for (let page = 0; page < 10; page++) {
    const batch = await read<{ values?: { key?: string, name?: string }[], isLast?: boolean } | null>('project/search'
      + query({ startAt: page * 100, maxResults: 100, orderBy: 'name' }))
    for (const project of batch?.values ?? []) {
      const binding = jiraIssueProject(host, project?.key)
      if (binding) projects.push({ key: binding.project, name: shown(project.name).slice(0, 160) || binding.project })
    }
    if (batch?.isLast !== false || !batch.values?.length) break
  }
  return { scope: host, viewer: viewer.accountId, name: (person(viewer) || email).slice(0, 160), email, projects }
}

export function jiraIssueBindingsFor(workspace: WorkspaceState): JiraIssueRepository[] {
  const bindings = new Map<string, JiraIssueRepository>()
  for (const { account, project } of accountBindings(workspace, 'jira')) {
    const binding = jiraIssueProject(account.scope, project)
    if (!binding || !account.email) continue
    const key = 'jira:' + binding.host + '/' + binding.repository
    if (!bindings.has(key)) bindings.set(key, {
      tracker: 'jira', host: binding.host, key, name: binding.repository, path: workspace.path, workspace, project: binding.project,
      organization: binding.host.split('.')[0]!, email: account.email, viewer: account.viewer, credentialFile: account.credentialFile,
    })
  }
  return [...bindings.values()]
}

function summary(issue: JiraIssue | undefined, repository: JiraIssueRepository) {
  const { fields, key } = issue ?? {}
  const number = Number(key?.startsWith(repository.project + '-') ? key.slice(repository.project.length + 1) : Number.NaN)
  if (!fields || !Number.isSafeInteger(number) || number < 1 || typeof fields.summary !== 'string' || typeof fields.status?.name !== 'string') return null
  const assignee = fields.assignee
  // Filters take an email. Jira often hides one, but the host knows its own.
  const email = assignee?.emailAddress || (assignee?.accountId === repository.viewer ? repository.email : '')
  return {
    tracker: 'jira' as const, sourceLabel: 'Jira', sourceKey: repository.key, repository: repository.name, number, identifier: key!,
    title: fields.summary.slice(0, 512), url: 'https://' + repository.host + '/browse/' + key,
    state: closed(fields.status) ? 'closed' as const : 'open' as const, status: fields.status.name.slice(0, 160),
    created: time(fields.created) || 0, updated: time(fields.updated) || 0, author: person(fields.reporter),
    assignees: email && emailPattern.test(email) ? [email] : [],
    labels: (fields.labels ?? []).filter(jiraLabelKey).slice(0, 30).map(name => ({ name, color: '' })),
  }
}

export async function listJiraIssues(repository: JiraIssueRepository, scope: IssueScope, signal: AbortSignal) {
  const { read } = await connection(repository, signal)
  let assignee = scope.assignee === '@me' ? 'currentUser()' : ''
  if (scope.assignee && !assignee) {
    const people = await read<JiraUser[]>('user/search' + query({ query: scope.assignee, maxResults: 20 }))
    const wanted = scope.assignee.toLowerCase()
    // Jira searches hidden emails without showing them, so a single match is the person.
    const found = people.find(user => [user.emailAddress, user.displayName].some(value => value?.toLowerCase() === wanted))
      ?? (wanted.includes('@') && people.length === 1 && !people[0]!.emailAddress ? people[0] : undefined)
    if (!jiraAccountKey(found?.accountId)) return { rows: [], partial: false }
    assignee = quoted(found.accountId)
  }
  const reference = new RegExp('^(?:' + repository.project + '-|#)?([1-9]\\d{0,14})$', 'iu').exec(scope.search)
  const jql = (byNumber: boolean) => [
    'project = ' + quoted(repository.project),
    ...(scope.state === 'all' ? [] : ['statusCategory ' + (scope.state === 'closed' ? '=' : '!=') + ' Done']),
    // Jira cannot search for mentions. Watching is the closest thing it keeps.
    ...(scope.involvement ? [{ assigned: 'assignee', authored: 'reporter', mentioned: 'watcher' }[scope.involvement] + ' = currentUser()'] : []),
    ...(assignee ? ['assignee = ' + assignee] : []),
    ...scope.labels.map(label => 'labels = ' + quoted(label)),
    ...(!scope.search ? [] : reference && byNumber
      ? ['(text ~ ' + quoted(scope.search) + ' OR key = ' + quoted(repository.project + '-' + reference[1]) + ')'] : ['text ~ ' + quoted(scope.search)]),
  ].join(' AND ') + ' ORDER BY ' + scope.sort + ' DESC'
  const rows = new Map<number, NonNullable<ReturnType<typeof summary>>>()
  const limit = Math.min(1000, scope.page * 20 + 1)
  let byNumber = Boolean(reference)
  let next = ''
  let partial = false
  for (let page = 0; page < 20 && rows.size < limit; page++) {
    const search = () => read<{ issues?: JiraIssue[], nextPageToken?: string | null }>('search/jql', {
      jql: jql(byNumber), maxResults: Math.min(100, limit - rows.size), fields: issueFields, ...(next && { nextPageToken: next }),
    })
    const batch = await search().catch((error) => {
      // Jira refuses the whole search over a key that names no issue.
      if (!byNumber || error.status !== 400) throw error
      byNumber = false
      return search()
    })
    for (const issue of batch.issues ?? []) {
      const row = summary(issue, repository)
      if (row) rows.set(row.number, row)
    }
    if (!batch.nextPageToken) break
    if (batch.nextPageToken === next || page === 19 || rows.size >= 1000) {
      partial = true
      break
    }
    next = batch.nextPageToken
  }
  return { rows: [...rows.values()], partial }
}

async function permissions(read: Connection['read'], target: Record<string, string>, names: string[]) {
  const answer = await read<{ permissions?: Record<string, { havePermission?: boolean }> }>('mypermissions' + query({ ...target, permissions: names.join(',') }))
  return (name: string) => answer.permissions?.[name]?.havePermission === true
}

function statusPlan(issue: JiraIssue): IssueStatusPlan | null {
  const current = issue.fields?.status
  if (!current?.id || !current.name || !Array.isArray(issue.transitions)) return null
  const moves = issue.transitions.filter(move => /^\d{1,20}$/u.test(move?.id ?? '') && /^\d{1,20}$/u.test(move.to?.id ?? '') && move.to?.name && move.to.id !== current.id)
  const rank = (move: JiraTransition) => {
    const index = statusOrder.indexOf(move.to?.statusCategory?.key ?? '')
    return index < 0 ? 1 : index
  }
  const choices: IssueStatusPlan['choices'] = moves.sort((a, b) => rank(a) - rank(b)).map((move) => {
    // Two moves can reach one status with different rules, so both are named.
    const shared = moves.filter(other => other.to!.id === move.to!.id).length > 1
    return { key: move.to!.id + ':' + move.id, name: (move.to!.name! + (shared && move.name ? ' (' + move.name + ')' : '')).slice(0, 160),
      state: closed(move.to) ? 'closed' : 'open', reason: null }
  })
  const all: IssueStatusPlan['all'] = [{ key: current.id, name: current.name, state: closed(current) ? 'closed' : 'open', reason: null }, ...choices]
  return { current: current.name.slice(0, 160), all, choices, allowed: choices.length > 0, scope: JSON.stringify([current.id, all]),
    matches: choice => choice.key.split(':')[0] === current.id }
}

/** One issue's identity, checked against the project it is asked for in. */
async function readFor(repository: JiraIssueRepository, number: number, read: Connection['read'], fields: string[], expand = '') {
  const issue = await read<JiraIssue>('issue/' + issueKey(repository, number) + query({ fields: fields.join(','), ...(expand && { expand }) }))
  // A moved issue still answers to its old key.
  return issue.key === issueKey(repository, number) && /^\d{1,20}$/u.test(issue.id ?? '') ? issue as JiraIssue & { id: string } : null
}

export async function jiraIssueStatusWriter(repository: JiraIssueRepository, number: number, signal: AbortSignal) {
  const { read, write } = await connection(repository, signal)
  const current = async () => {
    const issue = await readFor(repository, number, read, ['status'], 'transitions')
    const status = issue && statusPlan(issue)
    return issue && status ? { status, statusScope: scopeOf(repository, issue.id, 'state') } : null
  }
  const authority = await current()
  if (!authority) return null
  return {
    ...authority,
    async readStatus() {
      const after = await current()
      return after?.statusScope === authority.statusScope ? after.status : null
    },
    async write(target: IssueStatusPlan['choices'][number], trusted: () => boolean) {
      const latest = await current().catch(() => null)
      if (!trusted() || latest?.statusScope !== authority.statusScope || latest.status.scope !== authority.status.scope) return 'changed' as const
      return refusal(await write('issue/' + issueKey(repository, number) + '/transitions', 'POST', { transition: { id: target.key.split(':')[1] } }))
    },
  }
}

const bodyLock = 'This description has formatting that Markdown cannot keep, such as attachments, mentions, or panels. Edit it in Jira.'

function issueText(issue: JiraIssue) {
  return typeof issue.fields?.summary === 'string' ? { title: issue.fields.summary, body: jiraMarkdown(issue.fields.description) } : null
}

export async function jiraIssueTextWriter(repository: JiraIssueRepository, number: number, field: 'title' | 'body', signal: AbortSignal) {
  const { read, write } = await connection(repository, signal)
  const current = async () => {
    const [issue, allowed] = await Promise.all([
      readFor(repository, number, read, ['summary', 'description']), permissions(read, { issueKey: issueKey(repository, number) }, ['EDIT_ISSUES']),
    ])
    const text = issue && issueText(issue)
    return issue && text ? { text, scope: scopeOf(repository, issue.id, 'text'),
      canEditText: allowed('EDIT_ISSUES') && (field === 'title' || !losesFormatting(issue.fields?.description)) } : null
  }
  const authority = await current()
  if (!authority) return null
  return {
    ...authority,
    /** What Jira answers with once it has saved this text. */
    saved: (value: string) => field === 'title' ? value : jiraMarkdown(jiraDocument(value)),
    async write(value: string, trusted: () => boolean) {
      const latest = await current().catch(() => null)
      if (!latest) return 'unavailable' as const
      if (!trusted() || latest.scope !== authority.scope || latest.text[field] !== authority.text[field]) return 'stale' as const
      if (!latest.canEditText) return 'denied' as const
      const reply = await write('issue/' + issueKey(repository, number), 'PUT', {
        fields: field === 'title' ? { summary: value } : { description: value.trim() ? jiraDocument(value) : null },
      })
      return succeeded(reply) ? 'updated' as const : refusal(reply) ?? 'pending' as const
    },
  }
}

export async function jiraIssueCommentWriter(repository: JiraIssueRepository, number: number, signal: AbortSignal) {
  const { read, write } = await connection(repository, signal)
  const [issue, allowed] = await Promise.all([
    readFor(repository, number, read, ['project']), permissions(read, { issueKey: issueKey(repository, number) }, ['ADD_COMMENTS']),
  ])
  if (!issue) return null
  const path = 'issue/' + issueKey(repository, number) + '/comment'
  return {
    scope: scopeOf(repository, issue.id, 'comment'), blocked: allowed('ADD_COMMENTS') ? '' : 'This Jira account cannot comment here.',
    async post(body: string, intent: string) {
      const reply = await write(path, 'POST', { body: jiraDocument(body), properties: [
        { key: intentProperty, value: { id: intent } },
        // In Service Management, a comment is an email to the customer unless it is marked.
        ...(issue.fields?.project?.projectTypeKey === 'service_desk' ? [{ key: 'sd.public.comment', value: { internal: true } }] : []),
      ] })
      const id = (reply?.body as JiraComment | null)?.id
      return succeeded(reply) && typeof id === 'string' ? { id } : refusal(reply)
    },
    async find(_body: string, trusted: () => boolean, intent: string) {
      const recent = await read<{ comments?: JiraComment[] }>(path + query({ maxResults: 50, orderBy: '-created' }))
      const ids = (recent.comments ?? []).flatMap(comment => comment.author?.accountId === repository.viewer && /^\d{1,15}$/u.test(comment.id ?? '') ? [Number(comment.id)] : [])
      if (!ids.length || !trusted()) return null
      const own = await read<{ values?: JiraComment[] }>('comment/list?expand=properties', { ids })
      const found = own.values?.find(comment => comment.properties?.some(property =>
        property.key === intentProperty && (property.value as { id?: unknown } | null)?.id === intent))
      return trusted() && typeof found?.id === 'string' ? found.id : null
    },
  }
}

async function labelNames(read: Connection['read']) {
  const names: string[] = []
  for (let page = 0; page < 5; page++) {
    const batch = await read<{ values?: string[], isLast?: boolean }>('label' + query({ startAt: page * 1000, maxResults: 1000 }))
    names.push(...(batch.values ?? []).filter(jiraLabelKey))
    if (batch.isLast !== false || !batch.values?.length) return { names, more: false }
  }
  return { names, more: true }
}
const labelChoice = (name: string) => ({ key: name, name, description: '' })

export async function jiraIssueLabelWriter(repository: JiraIssueRepository, number: number, signal: AbortSignal) {
  const { read, write } = await connection(repository, signal)
  const current = async () => {
    const [issue, allowed] = await Promise.all([
      readFor(repository, number, read, ['labels']), permissions(read, { issueKey: issueKey(repository, number) }, ['EDIT_ISSUES']),
    ])
    return issue && { applied: (issue.fields?.labels ?? []).filter(jiraLabelKey).map(labelChoice), canTriage: allowed('EDIT_ISSUES'),
      triageScope: scopeOf(repository, issue.id, 'labels'), multipleAssignees: null }
  }
  const authority = await current()
  return authority && {
    authority, read: current,
    async search(search: string) {
      const { names, more } = await labelNames(read)
      const matching = names.filter(name => name.toLowerCase().includes(search.toLowerCase()))
      // The exact name first, so a chosen label is found again past the limit.
      matching.sort((a, b) => Number(b === search) - Number(a === search))
      return { choices: matching.slice(0, 100).map(labelChoice), more: more || matching.length > 100 }
    },
    async write(added: { key: string }[], removed: { key: string }[]) {
      const reply = await write('issue/' + issueKey(repository, number), 'PUT', {
        update: { labels: [...added.map(label => ({ add: label.key })), ...removed.map(label => ({ remove: label.key }))] },
      })
      return refusal(reply?.status === 204 || succeeded(reply) ? null : reply)
    },
  }
}

function personChoice(user: JiraUser | null | undefined) {
  const name = person(user).slice(0, 255)
  return jiraAccountKey(user?.accountId) && name && !/\p{Cc}/u.test(name) ? { key: user.accountId, name, description: shown(user.emailAddress).slice(0, 160) } : null
}

async function assignable(read: Connection['read'], target: Record<string, string>) {
  const people = new Map<string, NonNullable<ReturnType<typeof personChoice>>>()
  // Jira drops hidden people after paging, so only an empty page is the last one.
  for (let page = 0; page < 5; page++) {
    const batch = await read<JiraUser[]>('user/assignable/search' + query({ ...target, startAt: page * 100, maxResults: 100 }))
    if (!batch.length) return { choices: [...people.values()], more: false }
    for (const user of batch) {
      const choice = personChoice(user)
      if (choice && people.size < 100) people.set(choice.key, choice)
    }
  }
  return { choices: [...people.values()], more: true }
}

export async function jiraIssueAssigneeWriter(repository: JiraIssueRepository, number: number, signal: AbortSignal) {
  const { read, write } = await connection(repository, signal)
  const target = { issueKey: issueKey(repository, number) }
  const current = async () => {
    const [issue, allowed] = await Promise.all([readFor(repository, number, read, ['assignee']), permissions(read, target, ['ASSIGN_ISSUES'])])
    const assignee = personChoice(issue?.fields?.assignee)
    return issue && (assignee || !issue.fields?.assignee) ? { applied: assignee ? [assignee] : [], canTriage: allowed('ASSIGN_ISSUES'),
      triageScope: scopeOf(repository, issue.id, 'assignees'), multipleAssignees: false } : null
  }
  const authority = await current()
  return authority && {
    authority, read: current,
    search: (search: string) => assignable(read, { ...target, ...(search && { query: search }) }),
    async validateCandidate(choice: { key: string, name: string }) {
      const people = await read<JiraUser[]>('user/assignable/search' + query({ ...target, accountId: choice.key }))
      return people.some(user => user.accountId === choice.key && personChoice(user)?.name === choice.name)
    },
    async write(_added: { key: string }[], _removed: { key: string }[], people: { key: string }[]) {
      const reply = await write('issue/' + target.issueKey + '/assignee', 'PUT', { accountId: people[0]?.key ?? null })
      return refusal(succeeded(reply) ? null : reply)
    },
  }
}

export async function bindJiraIssueCreation(repository: JiraIssueRepository, signal: AbortSignal): Promise<IssueCreationAdapter> {
  const { read, write } = await connection(repository, signal)
  const target = { project: repository.project }
  const created = (key: unknown, id: string) => {
    const number = typeof key === 'string' && key.startsWith(repository.project + '-') ? Number(key.slice(repository.project.length + 1)) : 0
    return number > 0 && Number.isSafeInteger(number)
      ? { id, number, html_url: 'https://' + repository.host + '/browse/' + key, user: { id: repository.viewer } } : null
  }
  return {
    async readAuthority() {
      const [project, allowed] = await Promise.all([
        read<{ id?: string, key?: string, archived?: boolean }>('project/' + repository.project),
        permissions(read, { projectKey: repository.project }, ['CREATE_ISSUES']),
      ])
      return project.key === repository.project && project.id
        ? { repoId: project.id, viewer: repository.viewer, archived: project.archived === true, issuesEnabled: true, canCreate: allowed('CREATE_ISSUES'),
            canTriage: true, multipleAssignees: false } : null
    },
    async templates() {
      const [labels, people] = await Promise.all([labelNames(read), assignable(read, target)])
      // The form joins labels with commas.
      return { blankIssuesEnabled: true, templates: [], labelChoices: labels.names.filter(name => !name.includes(',')).slice(0, 250).map(labelChoice), assigneeChoices: people.choices }
    },
    async prepare(payload, _authority, id) {
      if (!payload.labels.every(jiraLabelKey)) return { status: 'unknown-label' }
      const [assignee] = payload.assignees
      const [types, people] = await Promise.all([
        read<{ issueTypes?: { id?: string, name?: string, subtask?: boolean }[] }>('issue/createmeta/' + repository.project + '/issuetypes' + query({ maxResults: 100 })),
        assignee ? read<JiraUser[]>('user/assignable/search' + query({ ...target, accountId: assignee })) : [],
      ])
      if (assignee && !people.some(user => user.accountId === assignee)) return { status: 'unknown-assignee' }
      // Jira needs a type. Nearly every project has Task.
      const type = types.issueTypes?.find(item => item.name === 'Task' && !item.subtask) ?? types.issueTypes?.find(item => !item.subtask)
      if (!type?.id) return { status: 'refused' }
      return { body: {
        fields: { project: { key: repository.project }, issuetype: { id: type.id }, summary: payload.title,
          ...(payload.body.trim() && { description: jiraDocument(payload.body) }), ...(payload.labels.length && { labels: payload.labels }),
          ...(assignee && { assignee: { accountId: assignee } }) },
        properties: [{ key: intentProperty, value: { id } }],
      } }
    },
    async submit(body) {
      const reply = await write('issue', 'POST', body)
      if (succeeded(reply)) return created((reply!.body as JiraIssue | null)?.key, (body as { properties: { value: { id: string } }[] }).properties[0]!.value.id)
      if (refusal(reply)) throw new RepositoryPullRequestError('Jira refused issue creation.', reply!.status)
      return null
    },
    async recover(id) {
      const recent = await read<{ issues?: JiraIssue[] }>('search/jql', {
        jql: 'project = ' + quoted(repository.project) + ' AND creator = currentUser() AND created >= -7d ORDER BY created DESC',
        maxResults: 100, fields: ['summary'], properties: [intentProperty],
      })
      const found = recent.issues?.find(issue => (issue.properties?.[intentProperty] as { id?: unknown } | undefined)?.id === id)
      return found ? created(found.key, id) : null
    },
  }
}

type TimedActivity = IssueActivityItem & { at: number }
const words = (value: string | null | undefined) => new Set((value ?? '').split(/\s+/u).filter(Boolean))

function changeEvents(histories: JiraHistory[], oldest: number, before: number) {
  const events: TimedActivity[] = []
  for (const entry of histories.slice(0, 200)) {
    const at = time(entry?.created)
    if (!entry?.id || !Number.isFinite(at) || at < oldest || at >= before || !Array.isArray(entry.items)) continue
    const add = (suffix: string, action: string, value: unknown) => {
      const detail = shown(value)
      if (detail) events.push({ kind: 'event', id: entry.id + ':' + suffix, at, dateLabel: dateLabel.format(at), author: person(entry.author), label: action + ' ' + detail })
    }
    // Jira records a resolution beside the move that closes or reopens an issue.
    const resolution = entry.items.find(item => item.field === 'resolution')
    // An absent `toString` would otherwise read as the method every object has.
    const text = (item: JiraChange, side: 'fromString' | 'toString') => typeof item[side] === 'string' ? item[side] : null
    entry.items.forEach((item, index) => {
      const from = text(item, 'fromString')
      const to = text(item, 'toString')
      if (item.field === 'status') add('status' + index, !resolution ? 'changed status to' : text(resolution, 'toString') ? 'closed the issue as' : 'reopened the issue as', to)
      else if (item.field === 'summary') add('summary' + index, 'renamed the issue to', to)
      else if (item.field === 'assignee') {
        add('unassigned' + index, 'unassigned', from)
        add('assigned' + index, 'assigned', to)
      }
      else if (item.field === 'labels') {
        for (const label of words(to).difference(words(from))) add('added-' + label, 'added label', label)
        for (const label of words(from).difference(words(to))) add('removed-' + label, 'removed label', label)
      }
    })
  }
  return events
}

export async function readJiraIssue(repository: JiraIssueRepository, number: number, before: string, signal: AbortSignal) {
  const { read } = await connection(repository, signal)
  const window = /^jira1:(\d{1,15}):(\d{1,9})$/u.exec(before)
  const startAt = Number(window?.[2] ?? 0)
  const key = issueKey(repository, number)
  const [issue, page, allowed] = await Promise.all([
    readFor(repository, number, read, [...issueFields, 'description'], 'transitions,changelog'),
    read<{ comments?: JiraComment[], total?: number }>('issue/' + key + '/comment' + query({ startAt, maxResults: commentsPage, orderBy: '-created' })).catch(() => null),
    permissions(read, { issueKey: key }, ['ADD_COMMENTS', 'EDIT_ISSUES', 'ASSIGN_ISSUES']).catch(() => () => false),
  ])
  const row = issue && summary(issue, repository)
  if (!issue || !row) throw new RepositoryPullRequestError('This issue is unavailable to the Jira account on this host.')
  const comments = (page?.comments ?? []).slice(0, commentsPage)
  const activity = comments.flatMap<TimedActivity>((comment) => {
    if (!/^\d{1,20}$/u.test(comment?.id ?? '')) return []
    const at = time(comment.created)
    return [{ kind: 'comment', id: comment.id!, body: jiraMarkdown(comment.body).slice(0, 32_768), at: Number.isFinite(at) ? at : 0,
      dateLabel: Number.isFinite(at) ? dateLabel.format(at) : '', author: person(comment.author), url: row.url + '?focusedCommentId=' + comment.id,
      ...(comment.jsdPublic === false && { internal: true }) }]
  })
  // Changes land on exactly one page of comments, by time.
  const times = comments.map(comment => time(comment?.created)).filter(Number.isFinite)
  const oldest = times.length ? Math.min(...times) : 0
  const older = Boolean(oldest && startAt + comments.length < (page?.total ?? 0))
  const histories = issue.changelog?.histories
  const events = changeEvents(histories ?? [], older ? oldest : -Infinity, window ? Number(window[1]) : Infinity)
  const text = issueText(issue)
  const status = statusPlan(issue)
  const assignee = personChoice(issue.fields?.assignee)
  return {
    ...row, assignees: assignee ? [assignee.name] : [], dateLabel: row.created ? dateLabel.format(row.created) : '',
    description: jiraMarkdown(issue.fields?.description).slice(0, 65_536),
    commentScope: allowed('ADD_COMMENTS') ? scopeOf(repository, issue.id, 'comment') : '',
    commentNote: issue.fields?.project?.projectTypeKey === 'service_desk' ? 'Harness posts this as an internal note. Customers do not see it.' : '',
    canEditLabels: allowed('EDIT_ISSUES'), canEditAssignees: allowed('ASSIGN_ISSUES'),
    statusAuthority: status && { status, statusScope: scopeOf(repository, issue.id, 'state') },
    editableText: text && allowed('EDIT_ISSUES') ? { ...text, scope: scopeOf(repository, issue.id, 'text') } : null,
    bodyLock: allowed('EDIT_ISSUES') && losesFormatting(issue.fields?.description) ? bodyLock : '',
    activity: [...activity, ...events].sort((a, b) => a.at - b.at), reactions: null,
    activityAvailable: Boolean(page) || Array.isArray(histories), activityDegraded: !page || !Array.isArray(histories),
    activityLimited: Boolean(histories && (issue.changelog?.total ?? 0) > histories.length), commentTotal: page?.total ?? activity.length,
    olderActivity: older ? 'jira1:' + oldest + ':' + (startAt + comments.length) : '', newerActivity: '', commentPage: 0, moreComments: false,
    relatedRequests: [], relatedRequestsIncomplete: false,
  }
}
