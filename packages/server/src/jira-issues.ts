/**
 * Jira Cloud REST API v3 issue tracker client.
 *
 * Supports JQL search with pagination, issue inspection, ADF text extraction,
 * workflow transitions, commenting, and issue creation.
 */

import { fetchWithCredential } from './credentialed-fetch'

export interface JiraCloudConfig {
  siteUrl: string
  email: string
  apiToken: string
  fetch?: typeof globalThis.fetch
}

export interface JiraIssueSummary {
  id: string
  key: string
  title: string
  status: string
  statusCategory: string
  issueType: string
  priority: string
  assignee: string
  reporter: string
  labels: string[]
  url: string
  createdAt: number
  updatedAt: number
}

export interface JiraIssueComment {
  id: string
  author: string
  body: string
  createdAt: number
  updatedAt: number
}

export interface JiraIssueDetail extends JiraIssueSummary {
  description: string
  comments: JiraIssueComment[]
}

export interface JiraTransition {
  id: string
  name: string
  toStatus: string
  toCategory: string
}

export interface JiraSearchOptions {
  jql?: string
  maxResults?: number
  nextPageToken?: string
}

export interface JiraSearchResult {
  issues: JiraIssueSummary[]
  nextPageToken: string | null
  isLast: boolean
}

export interface JiraCreateIssueInput {
  projectKey: string
  summary: string
  description?: string
  issueType?: string
  labels?: string[]
}

export interface JiraCreatedIssue {
  id: string
  key: string
  url: string
}

export function normalizeJiraSiteUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error('Jira site URL is required.')
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  }
  catch {
    throw new Error('Jira site URL is invalid.')
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Jira site URL must use http or https.')
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('Jira site URL must not include credentials, query parameters, or fragments.')
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/u, '')}`
}

/**
 * Recursively convert Atlassian Document Format (ADF) JSON to readable plain text.
 */
export function extractAdfText(node: unknown, depth = 0): string {
  if (depth > 32 || node === null || node === undefined) return ''
  if (typeof node === 'string') return node
  if (Array.isArray(node)) {
    return node.map(item => extractAdfText(item, depth + 1)).filter(Boolean).join('')
  }
  if (typeof node !== 'object') return ''

  const record = node as Record<string, unknown>
  const type = typeof record.type === 'string' ? record.type : ''

  if (type === 'text' && typeof record.text === 'string') {
    return record.text
  }
  if (type === 'hardBreak') return '\n'
  if (type === 'mention') {
    const attrs = record.attrs as Record<string, unknown> | undefined
    return typeof attrs?.text === 'string' ? attrs.text : '@user'
  }
  if (type === 'inlineCard') {
    const attrs = record.attrs as Record<string, unknown> | undefined
    return typeof attrs?.url === 'string' ? attrs.url : ''
  }

  const children = Array.isArray(record.content)
    ? record.content.map(child => extractAdfText(child, depth + 1))
    : []

  if (type === 'paragraph' || type === 'heading' || type === 'codeBlock') {
    return children.join('').trimEnd() + '\n'
  }
  if (type === 'listItem') {
    const body = children.join('').trim()
    return body ? `- ${body}\n` : ''
  }
  if (type === 'doc') {
    return children.join('').replace(/\n{3,}/gu, '\n\n').trim()
  }

  return children.join('')
}

/**
 * Wrap plain text paragraphs into a minimal Atlassian Document Format v1 document.
 */
export function toAdfDocument(text: string): Record<string, unknown> {
  const normalized = text.replace(/\r\n/gu, '\n').trim()
  const paragraphs = normalized ? normalized.split(/\n{2,}/u) : ['']

  return {
    type: 'doc',
    version: 1,
    content: paragraphs.map((paragraph) => {
      const lines = paragraph.split('\n')
      const content: Array<Record<string, unknown>> = []
      lines.forEach((line, idx) => {
        if (idx > 0) content.push({ type: 'hardBreak' })
        if (line.length > 0) content.push({ type: 'text', text: line })
      })
      return {
        type: 'paragraph',
        content: content.length > 0 ? content : [{ type: 'text', text: ' ' }],
      }
    }),
  }
}

function parseTimestamp(value: unknown): number {
  return typeof value === 'string' ? Date.parse(value) || 0 : 0
}

function displayName(user: unknown): string {
  if (!user || typeof user !== 'object') return ''
  const record = user as Record<string, unknown>
  if (typeof record.displayName === 'string' && record.displayName.trim()) return record.displayName.trim()
  if (typeof record.emailAddress === 'string' && record.emailAddress.trim()) return record.emailAddress.trim()
  return ''
}

function mapIssueSummary(siteUrl: string, raw: unknown): JiraIssueSummary | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  const id = typeof record.id === 'string' ? record.id : ''
  const key = typeof record.key === 'string' ? record.key : ''
  if (!id || !key) return null
  const fields = (record.fields && typeof record.fields === 'object' ? record.fields : {}) as Record<string, unknown>
  const statusObj = (fields.status && typeof fields.status === 'object' ? fields.status : {}) as Record<string, unknown>
  const statusCat = (statusObj.statusCategory && typeof statusObj.statusCategory === 'object' ? statusObj.statusCategory : {}) as Record<string, unknown>
  const issueTypeObj = (fields.issuetype && typeof fields.issuetype === 'object' ? fields.issuetype : {}) as Record<string, unknown>
  const priorityObj = (fields.priority && typeof fields.priority === 'object' ? fields.priority : {}) as Record<string, unknown>

  return {
    id,
    key,
    title: typeof fields.summary === 'string' ? fields.summary.slice(0, 512) : key,
    status: typeof statusObj.name === 'string' ? statusObj.name : 'Unknown',
    statusCategory: typeof statusCat.key === 'string' ? statusCat.key : '',
    issueType: typeof issueTypeObj.name === 'string' ? issueTypeObj.name : 'Task',
    priority: typeof priorityObj.name === 'string' ? priorityObj.name : '',
    assignee: displayName(fields.assignee),
    reporter: displayName(fields.reporter),
    labels: Array.isArray(fields.labels)
      ? fields.labels.filter((l): l is string => typeof l === 'string').slice(0, 50)
      : [],
    url: `${siteUrl}/browse/${encodeURIComponent(key)}`,
    createdAt: parseTimestamp(fields.created),
    updatedAt: parseTimestamp(fields.updated),
  }
}

export class JiraCloudClient {
  readonly siteUrl: string
  private readonly authHeader: string
  private readonly fetchImpl: typeof globalThis.fetch

  constructor(config: JiraCloudConfig) {
    this.siteUrl = normalizeJiraSiteUrl(config.siteUrl)
    const email = config.email.trim()
    const token = config.apiToken.trim()
    if (!email) throw new Error('Jira email is required.')
    if (!token) throw new Error('Jira API token is required.')
    this.authHeader = 'Basic ' + Buffer.from(`${email}:${token}`).toString('base64')
    this.fetchImpl = config.fetch ?? globalThis.fetch
  }

  private async requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await fetchWithCredential('Jira', this.fetchImpl, `${this.siteUrl}${path}`, {
      ...init,
      headers: {
        accept: 'application/json',
        authorization: this.authHeader,
        ...(init.body ? { 'content-type': 'application/json' } : {}),
        ...(init.headers ?? {}),
      },
    })
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new Error(`Jira API error (${response.status}): ${detail.slice(0, 240) || response.statusText}`)
    }
    if (response.status === 204) return undefined as T
    return await response.json() as T
  }

  async searchIssues(options: JiraSearchOptions = {}): Promise<JiraSearchResult> {
    const maxResults = Math.min(Math.max(Math.floor(options.maxResults ?? 20), 1), 100)
    const jql = options.jql?.trim() || 'ORDER BY updated DESC'
    const payload: Record<string, unknown> = {
      jql,
      maxResults,
      fields: ['summary', 'status', 'issuetype', 'priority', 'assignee', 'reporter', 'labels', 'created', 'updated'],
    }
    if (options.nextPageToken) payload.nextPageToken = options.nextPageToken

    const data = await this.requestJson<{
      issues?: unknown[]
      nextPageToken?: string
      isLast?: boolean
    }>('/rest/api/3/search/jql', {
      method: 'POST',
      body: JSON.stringify(payload),
    })

    const issues = Array.isArray(data.issues)
      ? data.issues.map(item => mapIssueSummary(this.siteUrl, item)).filter((i): i is JiraIssueSummary => i !== null)
      : []

    return {
      issues,
      nextPageToken: typeof data.nextPageToken === 'string' && data.nextPageToken ? data.nextPageToken : null,
      isLast: data.isLast ?? !data.nextPageToken,
    }
  }

  async getIssue(issueKey: string): Promise<JiraIssueDetail> {
    const key = issueKey.trim()
    if (!/^[A-Z][A-Z0-9_]*-\d+$/iu.test(key)) throw new Error('Invalid Jira issue key.')
    const data = await this.requestJson<Record<string, unknown>>(
      `/rest/api/3/issue/${encodeURIComponent(key)}?fields=summary,description,status,issuetype,priority,assignee,reporter,labels,created,updated,comment`,
    )
    const summary = mapIssueSummary(this.siteUrl, data)
    if (!summary) throw new Error('Jira returned an unreadable issue payload.')
    const fields = (data.fields ?? {}) as Record<string, unknown>
    const commentBlock = (fields.comment ?? {}) as Record<string, unknown>
    const rawComments = Array.isArray(commentBlock.comments) ? commentBlock.comments : []

    const comments: JiraIssueComment[] = rawComments
      .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
      .map(c => ({
        id: typeof c.id === 'string' ? c.id : '',
        author: displayName(c.author),
        body: extractAdfText(c.body),
        createdAt: parseTimestamp(c.created),
        updatedAt: parseTimestamp(c.updated),
      }))

    return {
      ...summary,
      description: extractAdfText(fields.description),
      comments,
    }
  }

  async listTransitions(issueKey: string): Promise<JiraTransition[]> {
    const key = issueKey.trim()
    if (!/^[A-Z][A-Z0-9_]*-\d+$/iu.test(key)) throw new Error('Invalid Jira issue key.')
    const data = await this.requestJson<{ transitions?: Array<Record<string, unknown>> }>(
      `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`,
    )
    const transitions = Array.isArray(data.transitions) ? data.transitions : []
    return transitions
      .filter(t => typeof t.id === 'string' && typeof t.name === 'string')
      .map((t) => {
        const to = (t.to && typeof t.to === 'object' ? t.to : {}) as Record<string, unknown>
        const cat = (to.statusCategory && typeof to.statusCategory === 'object' ? to.statusCategory : {}) as Record<string, unknown>
        return {
          id: t.id as string,
          name: t.name as string,
          toStatus: typeof to.name === 'string' ? to.name : '',
          toCategory: typeof cat.key === 'string' ? cat.key : '',
        }
      })
  }

  async transitionIssue(issueKey: string, transitionId: string): Promise<void> {
    const key = issueKey.trim()
    const id = transitionId.trim()
    if (!/^[A-Z][A-Z0-9_]*-\d+$/iu.test(key)) throw new Error('Invalid Jira issue key.')
    if (!id) throw new Error('transitionId is required.')
    await this.requestJson<void>(`/rest/api/3/issue/${encodeURIComponent(key)}/transitions`, {
      method: 'POST',
      body: JSON.stringify({ transition: { id } }),
    })
  }

  async addComment(issueKey: string, bodyText: string): Promise<JiraIssueComment> {
    const key = issueKey.trim()
    const trimmed = bodyText.trim()
    if (!/^[A-Z][A-Z0-9_]*-\d+$/iu.test(key)) throw new Error('Invalid Jira issue key.')
    if (!trimmed) throw new Error('Comment body cannot be empty.')
    const data = await this.requestJson<Record<string, unknown>>(
      `/rest/api/3/issue/${encodeURIComponent(key)}/comment`,
      {
        method: 'POST',
        body: JSON.stringify({ body: toAdfDocument(trimmed) }),
      },
    )
    return {
      id: typeof data.id === 'string' ? data.id : '',
      author: displayName(data.author),
      body: extractAdfText(data.body) || trimmed,
      createdAt: parseTimestamp(data.created),
      updatedAt: parseTimestamp(data.updated),
    }
  }

  async createIssue(input: JiraCreateIssueInput): Promise<JiraCreatedIssue> {
    const projectKey = input.projectKey.trim().toUpperCase()
    const summary = input.summary.trim()
    if (!/^[A-Z][A-Z0-9_]{0,31}$/u.test(projectKey)) throw new Error('Invalid Jira project key.')
    if (!summary) throw new Error('Issue summary is required.')

    const fields: Record<string, unknown> = {
      project: { key: projectKey },
      summary: summary.slice(0, 255),
      issuetype: { name: input.issueType?.trim() || 'Task' },
    }
    if (input.description?.trim()) {
      fields.description = toAdfDocument(input.description)
    }
    if (Array.isArray(input.labels) && input.labels.length > 0) {
      fields.labels = input.labels.map(l => l.trim()).filter(Boolean).slice(0, 30)
    }

    const data = await this.requestJson<{ id?: string, key?: string }>('/rest/api/3/issue', {
      method: 'POST',
      body: JSON.stringify({ fields }),
    })
    if (!data.id || !data.key) throw new Error('Jira returned an unreadable created issue response.')
    return {
      id: data.id,
      key: data.key,
      url: `${this.siteUrl}/browse/${encodeURIComponent(data.key)}`,
    }
  }
}
