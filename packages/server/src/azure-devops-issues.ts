import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { azureDevOpsIssueProject, issueUrl } from '@harness/contract'
import MarkdownIt from 'markdown-it'
import type { IssueCreationAdapter } from './issue-create'
import { issueCreationMarker } from './issue-creation-marker'
import type { IssueActivityItem } from './issue-activity'
import type { AzureDevOpsIssueRepository } from './issue-repositories'
import type { IssueStatusPlan } from './issue-status'
import type { IssueRelatedRequest, IssueScope } from './issue-workspace'
import { RepositoryPullRequestError } from './repository-pull-request'

const closedDefaults = ['Closed', 'Completed', 'Done', 'Removed', 'Resolved']
const closedCategories = new Set(['resolved', 'completed', 'removed'])
const fields = [
  'System.Id', 'System.Title', 'System.State', 'System.TeamProject', 'System.CreatedDate',
  'System.ChangedDate', 'System.CreatedBy', 'System.AssignedTo', 'System.Tags', 'System.CommentCount',
]
const dates = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
let markdown: InstanceType<typeof MarkdownIt> | undefined
const guid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/iu
const wiqlLiteral = (value: string) => "'" + value.replaceAll("'", "''") + "'"

type RawItem = { id?: unknown, rev?: unknown, fields?: Record<string, unknown>, multilineFieldsFormat?: unknown }
type AzureTextField = 'title' | 'body'
type TimedActivity = IssueActivityItem & { at: number }
type Comment = { id?: number, workItemId?: number, text?: string, format?: string, createdDate?: string, createdBy?: unknown, isDeleted?: boolean }

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? value as Record<string, unknown> : null
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 2_147_483_647
}

function time(value: unknown) {
  return typeof value === 'string' ? Date.parse(value) || 0 : 0
}

function dateLabel(value: number) {
  return value ? dates.format(value) : ''
}

function identity(value: unknown, key: 'uniqueName' | 'displayName') {
  const name = typeof value === 'string' ? value : record(value)?.[key]
  return typeof name === 'string' ? name.trim().slice(0, 160) : ''
}

function tagNames(value: unknown) {
  return typeof value === 'string'
    ? value.split(';').map(name => name.trim()).filter(Boolean).slice(0, 100).map(name => name.slice(0, 100))
    : []
}

function issueRow(repository: AzureDevOpsIssueRepository, item: RawItem | null, closed: ReadonlySet<string>) {
  const { id, fields } = item ?? {}
  if (!positive(id) || !fields || typeof fields['System.TeamProject'] !== 'string'
    || fields['System.TeamProject'].toLowerCase() !== repository.project.toLowerCase()
    || typeof fields['System.Title'] !== 'string' || typeof fields['System.State'] !== 'string') return null
  const assignee = identity(fields['System.AssignedTo'], 'uniqueName')
  const labels = tagNames(fields['System.Tags']).slice(0, 30).map(name => ({ name, color: '', description: '' }))
  const status = fields['System.State']
  return {
    tracker: repository.tracker,
    sourceKey: repository.key,
    sourceLabel: 'Azure DevOps',
    repository: repository.name,
    number: id,
    url: issueUrl({ tracker: repository.tracker, host: repository.host, repository: repository.name, number: id }),
    title: fields['System.Title'].slice(0, 512),
    state: closed.has(status.toLowerCase()) ? 'closed' as const : 'open' as const,
    status,
    created: time(fields['System.CreatedDate']),
    updated: time(fields['System.ChangedDate']),
    author: identity(fields['System.CreatedBy'], 'displayName'),
    assignees: assignee ? [assignee] : [],
    labels,
  }
}

async function runAzure(repository: AzureDevOpsIssueRepository, signal: AbortSignal, args: string[]) {
  const az = Bun.which('az', { PATH: process.env.PATH })
  if (!az) throw new RepositoryPullRequestError('Install Azure CLI and its azure-devops extension, then sign in on this host.')
  signal.throwIfAborted()
  const child = Bun.spawn([az, ...args, '--only-show-errors', '--output', 'json'], { cwd: repository.path, env: { ...process.env, AZURE_EXTENSION_USE_DYNAMIC_INSTALL: 'no' },
    stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', signal, timeout: 15_000 })
  const [output, status] = await Promise.all([new Response(child.stdout).text(), child.exited])
  signal.throwIfAborted()
  if (status !== 0) throw new RepositoryPullRequestError('Azure DevOps could not read work items. Check the host CLI sign-in and project access.')
  if (output.length > 8 * 1024 * 1024) throw new RepositoryPullRequestError('Azure DevOps returned too much data.')
  return record(JSON.parse(output))
}

async function invoke(repository: AzureDevOpsIssueRepository, signal: AbortSignal, resource: string,
  options: { route?: string[], query?: string[], select?: string, version?: string, body?: object } = {}) {
  const args = ['devops', 'invoke', '--detect', 'false', '--organization',
    'https://dev.azure.com/' + repository.organization, '--area', 'wit', '--resource', resource,
    '--api-version', options.version ?? '7.1', '--route-parameters', 'project=' + repository.project, ...(options.route ?? [])]
  if (options.query?.length) args.push('--query-parameters', ...options.query)
  if (options.select) args.push('--query', options.select)
  const temporary = options.body ? await mkdtemp(join(tmpdir(), 'harness-azure-boards-')) : ''
  try {
    if (temporary) {
      const file = join(temporary, 'request.json')
      await writeFile(file, JSON.stringify(options.body), { mode: 0o600 })
      args.push('--http-method', 'POST', '--in-file', file, '--media-type', 'application/json')
    }
    return await runAzure(repository, signal, args)
  }
  finally {
    if (temporary) await rm(temporary, { recursive: true, force: true })
  }
}

async function workItemStates(repository: AzureDevOpsIssueRepository, signal: AbortSignal) {
  const workflows = await invoke(repository, signal, 'workitemtypes', {
    select: '{value: value[].{states: (states || `[]`)[].{name: name, category: category}}}',
  })
  if (!Array.isArray(workflows?.value)) throw new RepositoryPullRequestError('Azure DevOps did not return work item workflow states.')
  const custom = new Set<string>()
  for (const type of workflows.value) {
    const states = record(type)?.states
    if (!Array.isArray(states)) continue
    for (const value of states) {
      const state = record(value)
      if (typeof state?.name === 'string' && state.name.length <= 100 && !/\p{Cc}/u.test(state.name)
        && typeof state.category === 'string' && closedCategories.has(state.category.toLowerCase())) custom.add(state.name)
    }
  }
  return [...(custom.size ? custom : closedDefaults)]
}

export async function listAzureDevOpsIssues(repository: AzureDevOpsIssueRepository, scope: IssueScope, signal: AbortSignal) {
  if (scope.involvement === 'mentioned' || (scope.assignee && scope.assignee !== '@me'
    && !/^[\w.+-]+@[\w.-]+$/u.test(scope.assignee))) return { rows: [], partial: false }
  const done = await workItemStates(repository, signal)
  const closed = new Set(done.map(state => state.toLowerCase()))
  const limit = scope.labels.length ? 1001 : scope.page * 20 + 1
  const sort = scope.sort === 'created' ? '[System.CreatedDate]' : '[System.ChangedDate]'
  const clauses = ['[System.TeamProject] = ' + wiqlLiteral(repository.project)]
  if (scope.state !== 'all') clauses.push('[System.State] ' + (scope.state === 'open' ? 'NOT IN' : 'IN') + ' (' + done.map(wiqlLiteral).join(', ') + ')')
  if (scope.involvement === 'assigned' || scope.assignee === '@me') clauses.push('[System.AssignedTo] = @Me')
  if (scope.involvement === 'authored') clauses.push('[System.CreatedBy] = @Me')
  if (scope.assignee && scope.assignee !== '@me') clauses.push('[System.AssignedTo] = ' + wiqlLiteral(scope.assignee))
  if (scope.search) clauses.push('[System.Title] CONTAINS ' + wiqlLiteral(scope.search))
  for (const label of scope.labels) clauses.push('[System.Tags] CONTAINS ' + wiqlLiteral(label))
  const result = await invoke(repository, signal, 'wiql', {
    query: ['timePrecision=true', '$top=' + limit],
    body: { query: 'SELECT [System.Id] FROM WorkItems WHERE ' + clauses.join(' AND ') + ' ORDER BY ' + sort + ' DESC, [System.Id] DESC' },
  })
  if (!Array.isArray(result?.workItems) && result?.workItems !== null) throw new RepositoryPullRequestError('Azure DevOps did not return readable search results.')
  const ids = [...new Set(((result?.workItems ?? []) as RawItem[]).slice(0, limit).map(row => row?.id).filter(positive))]
  const rows = []
  let partial = Boolean(scope.labels.length && ids.length === limit)
  for (let offset = 0; offset < ids.length; offset += 200) {
    const batch = ids.slice(offset, offset + 200)
    const items = await invoke(repository, signal, 'workitemsbatch', { body: { ids: batch, fields, errorPolicy: 'Omit' } })
    if (!Array.isArray(items?.value)) throw new RepositoryPullRequestError('Azure DevOps did not return readable work items.')
    let found = 0
    for (const row of items.value) {
      const issue = issueRow(repository, row, closed)
      if (!issue || !batch.includes(issue.number)) continue
      found++
      if ((scope.state === 'all' || scope.state === issue.state)
        && scope.labels.every(label => issue.labels.some(tag => tag.name.toLowerCase() === label.toLowerCase()))) rows.push(issue)
    }
    if (found !== batch.length) partial = true
  }
  return { rows, partial }
}

export function azureText(source: unknown, limit: number) {
  if (typeof source !== 'string') return ''
  const html = source.slice(0, limit)
  const withoutRawText = new HTMLRewriter().on('script, style, template', { element(node) { node.remove() } }).transform(html)
  const parts: string[] = []
  new HTMLRewriter().on('p, div, li, br, pre, h1, h2, h3, h4, tr', {
    element(node) {
      if (node.tagName === 'br') parts.push('\n')
      else node.onEndTag(() => { parts.push('\n') })
    },
  }).onDocument({ text(chunk) { parts.push(chunk.text) } }).transform(withoutRawText)
  return (markdown ??= new MarkdownIt()).utils.unescapeAll(parts.join('')).trim()
}

async function relatedPullRequests(repository: AzureDevOpsIssueRepository, relations: unknown, signal: AbortSignal) {
  const targets = new Map<number, { project: string, repository: string }>()
  for (const relation of Array.isArray(relations) ? relations : []) {
    const artifact = record(relation)
    if (artifact?.rel !== 'ArtifactLink' || typeof artifact.url !== 'string'
      || !artifact.url.startsWith('vstfs:///Git/PullRequestId/')) continue
    try {
      const [project, repo, key, extra] = decodeURIComponent(artifact.url.slice('vstfs:///Git/PullRequestId/'.length)).split('/')
      const number = Number(key)
      if (extra === undefined && project && repo && guid.test(project) && guid.test(repo) && key && /^[1-9]\d*$/u.test(key) && positive(number))
        targets.set(number, { project: project.toLowerCase(), repository: repo.toLowerCase() })
    }
    catch { continue }
    if (targets.size === 10) break
  }
  const pulls: IssueRelatedRequest[] = []
  const jobs = [...targets]
  for (let offset = 0; offset < jobs.length; offset += 2) {
    const results = await Promise.all(jobs.slice(offset, offset + 2).map(async ([number, target]) => {
      const pull = await runAzure(repository, signal, ['repos', 'pr', 'show', '--detect', 'false',
        '--organization', 'https://dev.azure.com/' + repository.organization, '--id', String(number)]).catch(() => null)
      const repo = record(pull?.repository)
      const project = record(repo?.project)
      const scope = azureDevOpsIssueProject(repository.organization, project?.name)
      if (pull?.pullRequestId !== number || typeof pull.title !== 'string' || !scope || typeof repo?.name !== 'string'
        || !repo.name || /[\p{Cc}\p{Cs}\\/]|^\.+$/u.test(repo.name)
        || typeof repo.id !== 'string' || repo.id.toLowerCase() !== target.repository
        || typeof project?.id !== 'string' || project.id.toLowerCase() !== target.project) return null
      return {
        href: 'https://dev.azure.com/' + repository.organization + '/' + encodeURIComponent(scope.project)
          + '/_git/' + encodeURIComponent(repo.name) + '/pullrequest/' + number,
        label: pull.title.slice(0, 512) + ' #' + number,
        status: pull.isDraft === true ? 'Draft' : pull.status === 'completed' ? 'Merged' : pull.status === 'abandoned' ? 'Closed' : 'Open',
      }
    }))
    signal.throwIfAborted()
    for (const pull of results) if (pull) pulls.push(pull)
  }
  return pulls
}

function revisionEvents(revision: Record<string, unknown>, id: number, closed: ReadonlySet<string>) {
  const fields = record(revision.fields)
  if (id === 1 || !fields) return []
  // Azure's revised date is the end of the revision, with an open-ended date
  // on the latest one. The field delta is the time the change actually happened.
  const revised = typeof revision.revisedDate === 'string' && !revision.revisedDate.startsWith('9999-') ? time(revision.revisedDate) : 0
  const at = time(record(fields['System.ChangedDate'])?.newValue) || revised
  const author = identity(revision.revisedBy, 'displayName') || identity(revision.revisedBy, 'uniqueName')
  const events: TimedActivity[] = []
  const add = (label: string, detail: string) => {
    events.push({ kind: 'event', id: 'azure-update-' + id + '-' + events.length,
      at, dateLabel: dateLabel(at), author, label: label + ' ' + detail.slice(0, 512) })
  }
  const state = record(fields['System.State'])
  if (typeof state?.oldValue === 'string' && typeof state.newValue === 'string' && state.oldValue !== state.newValue) {
    const wasClosed = closed.has(state.oldValue.toLowerCase())
    const isClosed = closed.has(state.newValue.toLowerCase())
    add(wasClosed === isClosed ? 'changed status to' : isClosed ? 'closed the work item as' : 'reopened the work item as', state.newValue)
  }
  const title = record(fields['System.Title'])
  if (typeof title?.oldValue === 'string' && typeof title.newValue === 'string' && title.oldValue !== title.newValue)
    add('renamed the work item to', title.newValue)
  const tags = record(fields['System.Tags'])
  if (tags) {
    const before = new Map(tagNames(tags.oldValue).map(name => [name.toLowerCase(), name]))
    const after = new Map(tagNames(tags.newValue).map(name => [name.toLowerCase(), name]))
    for (const [key, name] of before) if (!after.has(key)) add('removed label', name)
    for (const [key, name] of after) if (!before.has(key)) add('added label', name)
  }
  const assigned = record(fields['System.AssignedTo'])
  if (assigned) {
    const beforeName = identity(assigned.oldValue, 'displayName')
    const afterName = identity(assigned.newValue, 'displayName')
    const beforeId = identity(assigned.oldValue, 'uniqueName') || beforeName
    const afterId = identity(assigned.newValue, 'uniqueName') || afterName
    if (beforeId.toLowerCase() !== afterId.toLowerCase()) {
      if (beforeId) add('unassigned', beforeName || beforeId)
      if (afterId) add('assigned', afterName || afterId)
    }
  }
  return events
}

async function readRevisionHistory(repository: AzureDevOpsIssueRepository, workItem: number, closed: ReadonlySet<string>, signal: AbortSignal) {
  const events: TimedActivity[] = []
  const revisions = new Set<number>()
  const pageSize = 100
  const pageLimit = 5
  let available = false
  for (let page = 0; page < pageLimit; page++) {
    const result = await invoke(repository, signal, 'updates', {
      route: ['id=' + workItem],
      query: ['$top=' + pageSize, ...(page ? ['$skip=' + page * pageSize] : [])],
    }).catch(() => null)
    signal.throwIfAborted()
    if (!Array.isArray(result?.value)) return { events, available, incomplete: true, limited: false }
    available = true
    for (const value of result.value.slice(0, pageSize)) {
      const revision = record(value)
      if (!revision || !positive(revision.id) || revisions.has(revision.id)
        || (revision.workItemId != null && revision.workItemId !== workItem)) continue
      revisions.add(revision.id)
      for (const event of revisionEvents(revision, revision.id, closed)) events.push(event)
    }
    if (result.value.length < pageSize) return { events, available, incomplete: false, limited: false }
  }
  return { events, available, incomplete: false, limited: true }
}

async function readWorkItem(repository: AzureDevOpsIssueRepository, number: number, signal: AbortSignal) {
  const item = await runAzure(repository, signal, ['boards', 'work-item', 'show', '--detect', 'false',
    '--organization', 'https://dev.azure.com/' + repository.organization, '--id', String(number), '--expand', 'relations'])
  const fields = record(item?.fields)
  if (item?.id !== number || typeof fields?.['System.TeamProject'] !== 'string'
    || fields['System.TeamProject'].toLowerCase() !== repository.project.toLowerCase())
    throw new RepositoryPullRequestError('This work item is unavailable in the selected Azure DevOps project.')
  return { fields, relations: item.relations, multilineFieldsFormat: item.multilineFieldsFormat }
}

async function commentPage(repository: AzureDevOpsIssueRepository, number: number, continuation: string, signal: AbortSignal) {
  const result = await invoke(repository, signal, 'comments', {
    version: '7.1-preview',
    route: ['workItemId=' + number],
    query: ['$top=20', 'order=desc', 'api-version=7.1-preview.4', ...(continuation ? ['continuationToken=' + continuation] : [])],
  })
  return parseCommentPage(result, number, continuation)
}

function parseCommentPage(result: Record<string, unknown> | null, number: number, continuation: string) {
  const entries = result?.comments
  const available = Array.isArray(entries) || (result !== null && (entries === null || result.count === 0))
  const comments = Array.isArray(entries) ? (entries as Comment[]).slice(0, 20).filter(
    (comment): comment is Comment & { id: number, text: string } =>
      Boolean(comment && !comment.isDeleted && positive(comment.id) && comment.workItemId === number && typeof comment.text === 'string'),
  ) : []
  const token = result?.continuationToken
  const more = typeof token === 'string' && /^[A-Za-z0-9_+/=:-]{1,1000}$/u.test(token) && token !== continuation ? token : ''
  return { comments, available, more }
}

async function readDiscussion(repository: AzureDevOpsIssueRepository, number: number, cursor: string, signal: AbortSignal) {
  const window = /^az-(\d{1,15}):(.+)$/u.exec(cursor)
  const { comments, available, more } = await commentPage(repository, number, window?.[2] ?? cursor, signal)
  const upper = window ? Number(window[1]) : 0
  const items = comments.map((comment): TimedActivity => {
    const at = time(comment.createdDate)
    const body = comment.format === 'markdown'
      ? comment.text.slice(0, 32_768).replace(/^<!-- harness:issue-comment:[a-f0-9-]{36} -->\r?\n\r?\n/u, '')
      : azureText(comment.text, 32_768)
    return { kind: 'comment', id: comment.id, at, dateLabel: dateLabel(at),
      author: identity(comment.createdBy, 'displayName'), body }
  }).reverse()
  const oldest = items.reduce((earliest, item) => item.at && (!earliest || item.at < earliest) ? item.at : earliest, 0)
  return { items, available, upper, lower: more ? oldest : 0, older: more ? 'az-' + oldest + ':' + more : '' }
}

async function azureIssueAccount(repository: AzureDevOpsIssueRepository, signal: AbortSignal) {
  // Keep identity, write and recovery requests on one credential. Azure CLI's
  // DevOps extension can't discover the organization connectionData endpoint.
  const pat = process.env.AZURE_DEVOPS_EXT_PAT
  const token = pat ? null : (await runAzure(repository, signal, ['account', 'get-access-token',
    '--resource', '499b84ac-1321-427f-aa17-267ca6975798', '--query', '{accessToken:accessToken}']))?.accessToken
  if (!pat && (typeof token !== 'string' || !token)) return null
  const authorization = pat ? 'Basic ' + Buffer.from(':' + pat).toString('base64') : 'Bearer ' + token
  const organization = 'https://dev.azure.com/' + repository.organization
  const request = (route: string, body?: object, method = body ? 'POST' : 'GET') => fetch(organization + route, {
    method,
    headers: { authorization, accept: 'application/json',
      ...(body ? { 'content-type': Array.isArray(body) ? 'application/json-patch+json' : 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  })
  const response = await request('/_apis/connectionData?api-version=7.1-preview.1')
  const viewer = response.ok ? record(record(await response.json())?.authorizedUser) : null
  const id = viewer?.id
  if (typeof id !== 'string' || !guid.test(id) || viewer?.isActive !== true) return null
  const account = id.toLowerCase()
  // Azure reports an active Anonymous identity for unauthenticated public requests.
  if (account === 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' || account === '00000000-0000-0000-0000-000000000000') return null
  return { viewer: account, request }
}

function azureCommentScope(repository: AzureDevOpsIssueRepository, number: number, viewer: string) {
  return viewer ? createHash('sha256').update(JSON.stringify([
    'azure-issue-comment', repository.workspace.profileId, repository.workspace.id, repository.path, repository.key, number, viewer,
  ])).digest('hex') : ''
}

export async function azureDevOpsIssueCommentWriter(repository: AzureDevOpsIssueRepository, number: number, signal: AbortSignal) {
  const [account] = await Promise.all([azureIssueAccount(repository, signal), readWorkItem(repository, number, signal)])
  if (!account) return null
  const { viewer, request } = account
  const scope = azureCommentScope(repository, number, viewer)
  const endpoint = '/' + encodeURIComponent(repository.project) + '/_apis/wit/workItems/' + number + '/comments?'
  const version = 'api-version=7.1-preview.4'
  const matches = (comment: Comment | null, body: string) => comment && !comment.isDeleted && comment.workItemId === number
    && typeof comment.text === 'string' && comment.text.replace(/\r\n?/gu, '\n') === body
    && String(record(comment.createdBy)?.id ?? '').toLowerCase() === viewer && positive(comment.id) ? comment.id : null
  return {
    scope, blocked: '',
    async post(body: string) {
      const response = await request(endpoint + version + '&format=markdown', { text: body }).catch(() => null)
      if (response?.status === 401 || response?.status === 403) return 'denied' as const
      if (response?.status === 400 || response?.status === 422) return 'refused' as const
      if (!response?.ok) return null
      const comment = await response.json().catch(() => null) as Comment | null
      return matches(comment, body)
    },
    async find(body: string, trusted: () => boolean) {
      let cursor = ''
      for (let page = 0; page < 4 && trusted(); page++) {
        const query = new URLSearchParams({ '$top': '20', 'order': 'desc' })
        if (cursor) query.set('continuationToken', cursor)
        const response = await request(endpoint + version + '&' + query)
        if (!response.ok || !trusted()) break
        const { comments, more } = parseCommentPage(record(await response.json()), number, cursor)
        if (!trusted()) break
        const match = comments.find(comment => matches(comment, body))
        if (match) return match.id
        if (!more) break
        cursor = more
      }
      return null
    },
  }
}

function azureBody(fields: Record<string, unknown>, formats: unknown) {
  const desc = fields['System.Description']
  const repro = fields['Microsoft.VSTS.TCM.ReproSteps']
  const type = fields['System.WorkItemType']
  const field = !(typeof desc === 'string' && desc.trim())
    && ((typeof type === 'string' && type.toLowerCase() === 'bug') || (typeof repro === 'string' && repro.trim()))
    ? 'Microsoft.VSTS.TCM.ReproSteps' : 'System.Description'
  const value = fields[field]
  const format = record(formats)?.[field]
  return { field, value: typeof value === 'string' ? value.replace(/\r\n?/gu, '\n') : '',
    html: !(typeof format === 'string' && format.toLowerCase() === 'markdown') }
}

type AzureIssueAccount = NonNullable<Awaited<ReturnType<typeof azureIssueAccount>>>

async function azureWorkItemAuthority(repository: AzureDevOpsIssueRepository, number: number, account: AzureIssueAccount) {
  const route = '/' + encodeURIComponent(repository.project) + '/_apis/wit/workitems/' + number + '?api-version=7.1'
  const response = await account.request(route)
  if (!response.ok) return null
  const item = await response.json() as RawItem | null
  const fields = item?.fields
  const project = fields?.['System.TeamProject']
  const title = fields?.['System.Title']
  if (!item || item.id !== number || !positive(item.rev) || !fields
    || typeof title !== 'string' || typeof project !== 'string' || project.toLowerCase() !== repository.project.toLowerCase()) return null
  const guard = { op: 'test', path: '/rev', value: item.rev }
  const patch = (field: string, value: string, validateOnly = false) => account.request(
    route + (validateOnly ? '&validateOnly=true' : ''),
    [guard, { op: 'add', path: '/fields/' + field, value }], 'PATCH',
  )
  const identity = [repository.workspace.profileId, repository.workspace.id, repository.path, repository.key, number, account.viewer]
  return {
    item, fields, title, patch, identity,
    async write(field: string, value: string) {
      const result = await patch(field, value).catch(() => null)
      if (!result) return 'pending' as const
      if (result.status === 401 || result.status === 403) return 'denied' as const
      if (result.status === 409 || result.status === 412) return 'stale' as const
      if (result.status === 400 || result.status === 422) {
        // Azure can report a failed /rev test as a validation error.
        const latest = await account.request(route).catch(() => null)
        const current = latest?.ok ? record(await latest.json().catch(() => null)) : null
        if (current?.id === number && positive(current.rev) && current.rev !== item.rev) return 'stale' as const
        return 'refused' as const
      }
      if (!result.ok) return 'pending' as const
      const saved = await result.json().catch(() => null) as RawItem | null
      const project = saved?.fields?.['System.TeamProject']
      const updated = saved?.fields?.[field]
      return saved?.id === number && typeof project === 'string' && project.toLowerCase() === repository.project.toLowerCase()
        && (updated ?? '') === value ? 'updated' as const : 'pending' as const
    },
  }
}

type AzureWorkItemAuthority = NonNullable<Awaited<ReturnType<typeof azureWorkItemAuthority>>>

async function azureTextAuthority(workItem: AzureWorkItemAuthority, checkPermission: boolean) {
  const { item, fields, title, patch, identity } = workItem
  const body = azureBody(fields, item.multilineFieldsFormat)
  const scope = createHash('sha256').update(JSON.stringify(['azure-issue-text', ...identity, body.field, body.html])).digest('hex')
  const marker = body.value.match(issueCreationMarker)?.[0] ?? ''
  const canEditText = !checkPermission || (await patch('System.Title', title, true).catch(() => null))?.ok === true
  return { text: { title, body: body.value.slice(marker.length) }, scope, canEditText, htmlBody: body.html,
    write: (field: AzureTextField, value: string) => field === 'title' ? workItem.write('System.Title', value) : workItem.write(body.field, marker + value) }
}

async function azureStatusAuthority(repository: AzureDevOpsIssueRepository, account: AzureIssueAccount, workItem: AzureWorkItemAuthority,
  signal: AbortSignal, checkTransitions: boolean) {
  const field = 'System.State'
  const current = workItem.fields[field]
  const type = workItem.fields['System.WorkItemType']
  if (typeof current !== 'string' || typeof type !== 'string' || !type.trim() || type.length > 128 || /[\p{Cc}/\\]/u.test(type) || type === '.' || type === '..') return null
  const route = '/' + encodeURIComponent(repository.project) + '/_apis/wit/workitemtypes/' + encodeURIComponent(type) + '/states?api-version=7.1'
  const response = await account.request(route)
  if (!response.ok) return null
  const entries = record(await response.json())?.value
  if (!Array.isArray(entries) || entries.length > 100) return null
  const all: IssueStatusPlan['all'] = []
  const names = new Set<string>()
  for (const entry of entries) {
    const { name, category } = record(entry) ?? {}
    if (typeof name !== 'string' || !name.trim() || name.length > 100 || /\p{Cc}/u.test(name) || typeof category !== 'string') return null
    if (names.has(name)) continue
    names.add(name)
    all.push({ key: createHash('sha256').update(name).digest('hex'), name,
      state: closedCategories.has(category.toLowerCase()) ? 'closed' : 'open', reason: null })
  }
  const destinations = all.filter(choice => choice.name !== current)
  const choices: typeof all = []
  const canSet = async (value: string) => (await workItem.patch(field, value, true).catch(() => null))?.ok === true
  if (checkTransitions) {
    for (let offset = 0; offset < destinations.length; offset += 6) {
      signal.throwIfAborted()
      const batch = destinations.slice(offset, offset + 6)
      const allowed = await Promise.all(batch.map(choice => canSet(choice.name)))
      choices.push(...batch.filter((_, index) => allowed[index]))
    }
  }
  else choices.push(...destinations)
  const status: IssueStatusPlan = { current, all, choices, allowed: choices.length > 0,
    scope: JSON.stringify([workItem.item.rev, current, all]), matches: choice => choice.name === current }
  const statusScope = createHash('sha256').update(JSON.stringify(['azure-issue-state', ...workItem.identity, type])).digest('hex')
  return { status, statusScope, state: all.find(choice => choice.name === current)?.state,
    async write(choice: (typeof all)[number]) {
      const result = await workItem.write(field, choice.name)
      return result === 'stale' ? 'changed' as const : result === 'denied' || result === 'refused' ? result : null
    } }
}

export async function azureDevOpsIssueStatusWriter(repository: AzureDevOpsIssueRepository, number: number, signal: AbortSignal) {
  const account = await azureIssueAccount(repository, signal)
  const workItem = account && await azureWorkItemAuthority(repository, number, account)
  return account && workItem && azureStatusAuthority(repository, account, workItem, signal, false)
}

const labelsField = 'System.Tags'
const assigneeField = 'System.AssignedTo'
type AzureTriageKind = 'labels' | 'assignees'
type AzureTriageChoice = { key: string, name: string, description: string }

function azureChoice(name: string, description = ''): AzureTriageChoice {
  return { key: createHash('sha256').update(name.toLowerCase()).digest('hex'), name, description }
}

function azureLabel(value: unknown) {
  const name = typeof value === 'string' ? value.trim() : ''
  if (!name || name.length > 255 || /[;\p{Cc}]/u.test(name)) return null
  return azureChoice(name)
}

function azureAssignee(value: unknown) {
  const person = record(value)
  const login = typeof value === 'string' ? value : typeof person?.uniqueName === 'string' && person.uniqueName.trim()
    ? person.uniqueName : person?.principalName
  if (typeof login !== 'string' || !login.trim() || login.trim().length > 255 || /\p{Cc}/u.test(login)) return null
  const displayName = typeof person?.displayName === 'string' ? person.displayName.trim().replace(/\p{Cc}/gu, '').slice(0, 160) : ''
  return azureChoice(login.trim(), displayName.toLowerCase() === login.trim().toLowerCase() ? '' : displayName)
}

async function azureTriageAuthority(workItem: AzureWorkItemAuthority, kind: AzureTriageKind) {
  const labels = kind === 'labels'
  const field = labels ? labelsField : assigneeField
  const value = workItem.fields[field]
  if (labels && value != null && typeof value !== 'string') return null
  const assignee = labels ? null : azureAssignee(value)
  if (!labels && value != null && value !== '' && !assignee) return null
  const source = labels && typeof value === 'string' ? value : assignee?.name ?? ''
  const choices = labels ? source.split(';').map(name => name.trim()).filter(Boolean).map(azureLabel) : assignee ? [assignee] : []
  if (choices.length > 150 || choices.some(choice => !choice)) return null
  const applied = [...new Map(choices.flatMap(choice => choice ? [[choice.key, choice]] : [])).values()]
  const triageScope = createHash('sha256').update(JSON.stringify(['azure-issue-' + kind, ...workItem.identity])).digest('hex')
  const canTriage = (await workItem.patch(field, source, true).catch(() => null))?.ok === true
  return { applied, triageScope, canTriage, multipleAssignees: labels ? null : false }
}

async function azureCatalogEntries(account: AzureIssueAccount, route: string) {
  const response = await account.request(route)
  if (!response.ok) return null
  const body = await response.json() as unknown
  const entries = record(body)?.value ?? (Array.isArray(body) ? record(body[0])?.value ?? body : null)
  return Array.isArray(entries) ? entries : null
}

async function azureAssigneeCatalog(repository: AzureDevOpsIssueRepository, account: AzureIssueAccount, signal: AbortSignal) {
  const route = '/_apis/projects/' + encodeURIComponent(repository.project) + '/teams'
  const teams = await azureCatalogEntries(account, route + '?api-version=7.1&$top=11').catch(() => null)
  if (!teams) return { choices: [], limited: true }
  const choices: AzureTriageChoice[] = []
  let limited = teams.length > 10
  const ids = [...new Set(teams.slice(0, 10).map(team => record(team)?.id).filter(
    (id): id is string => typeof id === 'string' && guid.test(id),
  ))]
  limited ||= ids.length < Math.min(teams.length, 10)
  for (let index = 0; index < ids.length; index += 3) {
    signal.throwIfAborted()
    const lists = await Promise.all(ids.slice(index, index + 3).map(id =>
      azureCatalogEntries(account, route + '/' + id + '/members?api-version=7.1&$top=101').catch(() => null)))
    for (const members of lists) {
      if (!members || members.length > 100) limited = true
      for (const member of members?.slice(0, 100) ?? []) {
        const person = record(record(member)?.identity)
        if (person?.isContainer === true || person?.inactive === true || person?.isDeletedInOrigin === true) continue
        const candidate = azureAssignee(person)
        if (candidate) choices.push(candidate)
      }
    }
  }
  return { choices, limited }
}

const preferredWorkItemTypes = ['Issue', 'Bug', 'Task', 'User Story', 'Product Backlog Item']

export async function bindAzureIssueCreation(repository: AzureDevOpsIssueRepository, signal: AbortSignal, pageSize: number): Promise<IssueCreationAdapter> {
  const account = await azureIssueAccount(repository, signal)
  if (!account) throw new RepositoryPullRequestError('Sign in to Azure DevOps on this host.', 401)
  const path = '/' + encodeURIComponent(repository.project) + '/_apis/wit/'
  const getProject = async () => {
    const response = await account.request('/_apis/projects/' + encodeURIComponent(repository.project) + '?api-version=7.1')
    if (!response.ok) return null
    const project = record(await response.json())
    return typeof project?.id === 'string' && guid.test(project.id) && typeof project.name === 'string'
      && project.name.toLowerCase() === repository.project.toLowerCase() ? project : null
  }
  const getType = async () => {
    const types = await azureCatalogEntries(account, path + 'workitemtypes?api-version=7.1')
    const names = (types ?? []).flatMap((type) => {
      const { name, isDisabled } = record(type) ?? {}
      return isDisabled !== true && typeof name === 'string' && name.trim() && name.length <= 128 && !/[\p{Cc}/\\]/u.test(name) ? [name] : []
    })
    return preferredWorkItemTypes.find(name => names.includes(name)) ?? names[0]
  }
  let preparedType: string | undefined
  const submit = async (type: string, body: object, validateOnly = false) => {
    const response = await account.request(path + 'workitems/$' + encodeURIComponent(type) + '?api-version=7.1'
      + (validateOnly ? '&validateOnly=true' : ''), body)
    if (!response.ok) throw new RepositoryPullRequestError('Azure DevOps refused the work item request.', response.status)
    return (await response.json()) as RawItem
  }
  const normalize = (item: RawItem) => {
    const fields = item?.fields
    const project = fields?.['System.TeamProject']
    if (!positive(item?.id) || typeof project !== 'string' || project.toLowerCase() !== repository.project.toLowerCase() || !fields) return null
    const author = record(fields['System.CreatedBy'])?.id
    return {
      number: item.id, title: fields['System.Title'], body: azureBody(fields, item.multilineFieldsFormat).value,
      user: { id: typeof author === 'string' ? author.toLowerCase() : null },
      html_url: issueUrl({ tracker: 'azure-devops', host: repository.host, repository: repository.name, number: item.id }),
    }
  }
  return {
    async readAuthority() {
      const [project, type] = await Promise.all([getProject(), getType()])
      if (!project) return null
      return { repoId: String(project.id).toLowerCase(), viewer: account.viewer, archived: project.state === 'deleted',
        issuesEnabled: true, canCreate: Boolean(type), canTriage: true, multipleAssignees: false, createType: type }
    },
    async templates() { return { blankIssuesEnabled: true, templates: [] } },
    async prepare(payload, authority) {
      const type = authority.createType
      if (!type) return { status: 'refused' }
      const { title, body, labels, assignees } = payload
      if (title.length > 255) return { status: 'refused' }
      const [labelEntries, people] = await Promise.all([
        labels.length ? azureCatalogEntries(account, path + 'tags?api-version=7.1') : [],
        assignees.length ? azureAssigneeCatalog(repository, account, signal) : null,
      ])
      const names = new Map<string, string>()
      for (const entry of labelEntries ?? []) {
        const tag = azureLabel(record(entry)?.name)
        if (tag && !names.has(tag.name.toLowerCase())) names.set(tag.name.toLowerCase(), tag.name)
      }
      const selected = [...new Set(labels.map(label => names.get(label.toLowerCase())))]
      if (selected.includes(undefined)) return { status: 'unknown-label' }
      if (assignees.length > 1 || assignees.some(name => !people?.choices.some(person => person.name.toLowerCase() === name.toLowerCase())))
        return { status: 'unknown-assignee' }
      const description = type === 'Bug' ? 'Microsoft.VSTS.TCM.ReproSteps' : 'System.Description'
      const patch = [
        { op: 'add', path: '/fields/System.Title', value: title },
        { op: 'add', path: '/fields/' + description, value: body },
        { op: 'add', path: '/multilineFieldsFormat/' + description, value: 'Markdown' },
        ...(selected.length ? [{ op: 'add', path: '/fields/' + labelsField, value: selected.join('; ') }] : []),
        ...(assignees[0] ? [{ op: 'add', path: '/fields/' + assigneeField, value: assignees[0] }] : []),
      ]
      try { await submit(type, patch, true) }
      catch (error) {
        if (error instanceof RepositoryPullRequestError && error.status) {
          if (error.status === 401 || error.status === 403) return { status: 'denied' }
          if (error.status === 400 || error.status === 404 || error.status === 422) return { status: 'refused' }
        }
        throw error
      }
      preparedType = type
      return { body: patch }
    },
    async submit(body) {
      if (!preparedType) throw new RepositoryPullRequestError('The work item type could not be selected.')
      return normalize(await submit(preparedType, body))
    },
    async list(page, title) {
      const limit = page * pageSize + 1
      const query = 'SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = ' + wiqlLiteral(repository.project)
        + ' AND [System.Title] = ' + wiqlLiteral(title) + ' AND [System.CreatedBy] = @Me ORDER BY [System.Id] DESC'
      const response = await account.request(path + 'wiql?api-version=7.1&$top=' + limit, { query })
      if (!response.ok) return { body: [], more: false }
      const rows = record(await response.json())?.workItems
      if (!Array.isArray(rows)) return { body: [], more: false }
      const ids = [...new Set(rows.slice((page - 1) * pageSize, page * pageSize).map(row => record(row)?.id).filter(positive))]
      if (!ids.length) return { body: [], more: false }
      const batch = await account.request(path + 'workitemsbatch?api-version=7.1', { ids, errorPolicy: 'Omit' })
      const items = batch.ok ? record(await batch.json())?.value : null
      return { body: Array.isArray(items) ? items.filter(item => ids.includes(item?.id)).map(normalize) : [], more: rows.length === limit }
    },
  }
}

export async function azureDevOpsIssueTriageWriter(repository: AzureDevOpsIssueRepository, number: number, kind: AzureTriageKind, signal: AbortSignal) {
  const account = await azureIssueAccount(repository, signal)
  if (!account) return null
  const labels = kind === 'labels'
  const readItem = async () => {
    const item = await azureWorkItemAuthority(repository, number, account)
    const authority = item && await azureTriageAuthority(item, kind)
    return item && authority ? { item, authority } : null
  }
  const initial = await readItem()
  if (!initial) return null
  let current = initial
  const fetchCatalog = async () => {
    if (!labels) return azureAssigneeCatalog(repository, account, signal)
    const entries = await azureCatalogEntries(account, '/' + encodeURIComponent(repository.project) + '/_apis/wit/tags?api-version=7.1')
    return entries && { choices: entries.flatMap(entry => {
      const tag = azureLabel(record(entry)?.name)
      return tag ? [tag] : []
    }), limited: false }
  }
  let catalog: ReturnType<typeof fetchCatalog> | undefined
  return {
    authority: initial.authority,
    async read() {
      const updated = await readItem()
      if (updated) current = updated
      return updated?.authority ?? null
    },
    async search(query: string) {
      const result = await (catalog ??= fetchCatalog())
      if (!result) return null
      const term = query.toLowerCase()
      const indexed = new Map<string, AzureTriageChoice>()
      for (const choice of result.choices) {
        if ((choice.name.toLowerCase().includes(term) || choice.description.toLowerCase().includes(term))
          && !indexed.has(choice.key)) indexed.set(choice.key, choice)
      }
      const choices = [...indexed.values()].sort((left, right) => left.name.localeCompare(right.name))
      const exact = choices.findIndex(choice => choice.name.toLowerCase() === term)
      if (exact > 0) choices.unshift(...choices.splice(exact, 1))
      return { choices: choices.slice(0, 50), more: choices.length > 50, limited: result.limited }
    },
    async write(target: { key: string, name: string }[]) {
      const existing = new Map(current.authority.applied.map(choice => [choice.key, choice.name]))
      const result = await current.item.write(labels ? labelsField : assigneeField, target.map(choice => existing.get(choice.key) ?? choice.name).join('; '))
      if (result === 'updated') return 'acknowledged' as const
      if (result === 'pending') return 'ambiguous' as const
      return result === 'stale' ? 'changed' as const : result
    },
  }
}

export async function azureDevOpsIssueTextWriter(repository: AzureDevOpsIssueRepository, number: number, signal: AbortSignal) {
  const account = await azureIssueAccount(repository, signal)
  const workItem = account && await azureWorkItemAuthority(repository, number, account)
  return workItem && azureTextAuthority(workItem, false)
}

export async function readAzureDevOpsOlderComments(repository: AzureDevOpsIssueRepository, number: number, cursor: string, signal: AbortSignal) {
  await readWorkItem(repository, number, signal)
  const result = await readDiscussion(repository, number, cursor, signal)
  if (!result.available) throw new RepositoryPullRequestError('Azure DevOps did not return readable comments.')
  return result
}

export async function readAzureDevOpsIssue(repository: AzureDevOpsIssueRepository, number: number, cursor: string, signal: AbortSignal) {
  const accountRead = azureIssueAccount(repository, signal).catch(() => null)
  const [states, item] = await Promise.all([
    workItemStates(repository, signal),
    readWorkItem(repository, number, signal),
  ])
  const closed = new Set(states.map(state => state.toLowerCase()))
  const issue = issueRow(repository, { id: number, fields: item.fields }, closed)
  if (!issue) throw new RepositoryPullRequestError('Azure DevOps did not return a readable work item.')
  const [discussion, relatedRequests, history, account] = await Promise.all([
    readDiscussion(repository, number, cursor, signal).catch(() => null),
    relatedPullRequests(repository, item.relations, signal),
    readRevisionHistory(repository, number, closed, signal),
    accountRead.then(async (account) => {
      if (!account) return null
      const workItem = await azureWorkItemAuthority(repository, number, account).catch(() => null)
      const [authority, statusAuthority, labelAuthority, assigneeAuthority] = workItem ? await Promise.all([
        azureTextAuthority(workItem, true).catch(() => null),
        azureStatusAuthority(repository, account, workItem, signal, true).catch(() => null),
        azureTriageAuthority(workItem, 'labels').catch(() => null),
        azureTriageAuthority(workItem, 'assignees').catch(() => null),
      ]) : [null, null, null, null]
      return { viewer: account.viewer, authority, statusAuthority, labelAuthority, assigneeAuthority }
    }).catch(() => null),
  ])
  signal.throwIfAborted()
  // The live timeline starts with all saved revisions. Direct links to older
  // pages show only revisions in that page's comment window.
  const windowEvents = cursor && discussion
    ? history.events.filter(event => (!discussion.upper || event.at < discussion.upper) && (!discussion.lower || event.at >= discussion.lower))
    : history.events
  const activity = [...(discussion?.items ?? []), ...windowEvents].sort((left, right) => left.at - right.at)
  const commentCount = item.fields['System.CommentCount']
  const authority = account?.authority
  const fallbackBody = azureBody(item.fields, item.multilineFieldsFormat)
  const body = authority?.text.body ?? fallbackBody.value.replace(issueCreationMarker, '')
  const htmlBody = authority?.htmlBody ?? fallbackBody.html
  return {
    ...issue,
    title: authority?.text.title ?? issue.title,
    state: account?.statusAuthority?.state ?? issue.state,
    status: account?.statusAuthority?.status.current ?? issue.status,
    statusAuthority: account?.statusAuthority ?? null,
    canEditLabels: account?.labelAuthority?.canTriage === true,
    canEditAssignees: account?.assigneeAuthority?.canTriage === true,
    assignees: account?.assigneeAuthority?.applied.map(person => person.name) ?? issue.assignees,
    labels: account?.labelAuthority?.applied.map(tag => ({ name: tag.name, description: '', color: '' })) ?? issue.labels,
    description: htmlBody ? azureText(body, 65_536) : body.slice(0, 65_536),
    editableText: authority?.canEditText ? { ...authority.text, scope: authority.scope } : null,
    htmlBody,
    dateLabel: dateLabel(issue.created),
    activity,
    activityAvailable: Boolean(discussion?.available || history.available),
    activityDegraded: history.incomplete || !discussion?.available,
    activityLimited: history.limited,
    commentTotal: positive(commentCount) ? commentCount : discussion?.items.length ?? 0,
    commentScope: azureCommentScope(repository, number, account?.viewer ?? ''),
    commentPage: 0,
    moreComments: false,
    olderActivity: discussion?.older ?? '',
    newerActivity: '',
    reactions: null,
    relatedRequests,
  }
}
