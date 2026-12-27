import type { LinearIssueReference } from '@harness/contract'
import type { HarnessState, WorkspaceState } from '@harness/engine'
import type { IssueCreationAdapter } from './issue-create'
import type { IssueActivityItem } from './issue-activity'
import type { LinearIssueRepository } from './issue-repositories'
import type { IssueStatusPlan } from './issue-status'
import type { IssueReactionContent, IssueReactionForm } from './issue-reactions'
import type { PullRequestReplyReceipts } from './pull-request-reply-receipts'
import type { IssueRelatedRequest, IssueScope } from './issue-workspace'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { gitLabProject, issueRepositoryKey, linearIssueTeam, parseIssueUrl } from '@harness/contract'
import { issueActivityCursor } from './issue-activity'
import { issueReactionEmoji, reactionBar } from './issue-reactions'
import { parsePullRequest } from './prompt-links'
import { RepositoryPullRequestError } from './repository-pull-request'
import type { TrackerAccountIdentity } from './issue-tracker-accounts'
import { accountBindings, TrackerAccountError } from './issue-tracker-accounts'

const endpoint = 'https://api.linear.app/graphql'
const dateLabel = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/iu
const closedStates = ['completed', 'canceled', 'duplicate']
const workflowOrder = ['triage', 'backlog', 'unstarted', 'started', ...closedStates]
const pullAttachmentPath = /^\/(.+?)\/(pull|-\/merge_requests)\/([1-9]\d*)\/?$/u
const workflowFields = 'id name type position team { key }'
const workflowSelection = `
  state { ${workflowFields} }
  team {
    key
    states(first: 100) {
      nodes { ${workflowFields} }
      pageInfo { hasNextPage }
    }
  }
`
const assigneeFields = 'id displayName name email'
const issueFields = `
  id identifier number title url createdAt updatedAt
  state { name type } team { key }
  creator { displayName } botActor { name }
  assignee { ${assigneeFields} } labels(first: 30) { nodes { name color team { key } } }
`
const identity = 'organization { urlKey }'
const viewerIdentity = 'viewer { id }'
const linearReactionFields = 'reactions { id emoji user { id displayName name } }'
const commentIdentity = 'id body user { id } issue { id team { key } }'
const commentMutation = `
  mutation HarnessLinearCommentCreate($input: CommentCreateInput!) {
    commentCreate(input: $input) { success comment { ${commentIdentity} } }
  }
`
const recoverCommentQuery = `
  query HarnessLinearComment($id: String!) {
    ${identity}
    ${viewerIdentity}
    comment(id: $id) { ${commentIdentity} }
  }
`
const issuesQuery = `
  query HarnessLinearIssues($first: Int!, $after: String, $filter: IssueFilter!, $orderBy: PaginationOrderBy!) {
    ${identity}
    issues(first: $first, after: $after, filter: $filter, orderBy: $orderBy) {
      nodes { ${issueFields} }
      pageInfo { hasNextPage endCursor }
    }
  }
`
const issueQuery = `
  query HarnessLinearIssue($id: String!, $before: String) {
    ${identity}
    ${viewerIdentity}
    issue(id: $id) {
      ${issueFields}
      ${workflowSelection}
      description
      ${linearReactionFields}
      attachments(first: 50) {
        nodes { url title metadata }
        pageInfo { hasNextPage }
      }
      comments(last: 20, before: $before, orderBy: createdAt) {
        nodes { id body createdAt url user { displayName } botActor { name } ${linearReactionFields} }
        pageInfo { hasPreviousPage startCursor }
      }
    }
  }
`
const issueHistoryQuery = `
  query HarnessLinearIssueHistory($id: String!) {
    ${identity}
    issue(id: $id) {
      id identifier team { key }
      history(last: 100, orderBy: createdAt) {
        nodes {
          id createdAt actor { ${assigneeFields} } botActor { userDisplayName name }
          fromState { id type } toState { id type name }
          fromAssignee { ${assigneeFields} } toAssignee { ${assigneeFields} }
          addedLabels { id name } removedLabels { id name }
          fromTitle toTitle
        }
        pageInfo { hasPreviousPage }
      }
    }
  }
`
type Connection<T> = { nodes?: T[], pageInfo?: { hasNextPage?: boolean, endCursor?: string, hasPreviousPage?: boolean, startCursor?: string } }
type LinearUser = { id?: string, name?: string, displayName?: string, email?: string }
type LinearReaction = { id?: string, emoji?: string, user?: LinearUser | null }
type LinearReactionSubject = { id?: string, reactions?: LinearReaction[] }
type LinearComment = LinearReactionSubject & { body?: string, createdAt?: string, url?: string, user?: LinearUser, botActor?: { name?: string } }
type WorkflowState = { id?: string, name?: string, type?: string, position?: number, team?: { key?: string } }
type LinearAttachment = { url?: unknown, title?: unknown, metadata?: { status?: unknown, draft?: unknown } | null }
type LinearHistoryEntry = {
  id?: string, createdAt?: string, actor?: LinearUser | null, botActor?: { userDisplayName?: string, name?: string } | null,
  fromState?: WorkflowState | null, toState?: WorkflowState | null,
  fromAssignee?: LinearUser | null, toAssignee?: LinearUser | null, addedLabels?: LinearLabel[] | null, removedLabels?: LinearLabel[] | null,
  fromTitle?: string | null, toTitle?: string | null,
}
type TimedLinearActivity = IssueActivityItem & { at: number }
type LinearIssue = LinearReactionSubject & {
  id?: string, identifier?: string, number?: number, title?: string, url?: string, createdAt?: string, updatedAt?: string,
  state?: WorkflowState, team?: { key?: string, states?: Connection<WorkflowState> }, creator?: LinearUser, botActor?: { name?: string },
  assignee?: LinearUser | null, labels?: Connection<LinearLabel & { color?: string }>, description?: string | null, comments?: Connection<LinearComment>,
  attachments?: Connection<LinearAttachment>,
}

/** The host binds teams explicitly. Credential files are never sent to clients or loaded into process.env. */
export function linearIssueBindingsFor(workspace: WorkspaceState): LinearIssueRepository[] {
  if (!workspace.trusted || workspace.scratch) return []
  const connected = accountBindings(workspace, 'linear').map(({ account, project }) => ({
    profileId: workspace.profileId, workspaceId: workspace.id, organization: account.scope, team: project, credentialFile: account.credentialFile,
  }))
  const bindings = [...connected, ...environmentBindings()]
  const teams = new Map<string, LinearIssueRepository>()
  for (const value of bindings) {
    if (!value || value.profileId !== workspace.profileId || value.workspaceId !== workspace.id) continue
    const team = linearIssueTeam(value.organization, value.team)
    if (!team || typeof value.credentialFile !== 'string' || !isAbsolute(value.credentialFile) || value.credentialFile.includes('\0')) continue
    const key = 'linear:linear.app/' + team.repository
    if (!teams.has(key)) teams.set(key, {
      tracker: 'linear', host: 'linear.app', organization: team.workspace, team: team.team,
      name: team.workspace + '/' + team.team, key, path: workspace.path, workspace, credentialFile: value.credentialFile,
    })
  }
  return [...teams.values()]
}

/** Teams named in the host's environment, which came before accounts in Settings. */
function environmentBindings() {
  const raw = process.env.HARNESS_LINEAR_TEAMS
  if (!raw || raw.length > 32_768) return []
  try {
    const bindings = JSON.parse(raw)
    return Array.isArray(bindings) ? bindings.slice(0, 100) : []
  }
  catch { return [] }
}

const linearKey = /^lin_api_[a-z\d_-]{8,200}$/iu

/** Who a key belongs to and which teams it reads. */
export async function probeLinearAccount(key: string, signal: AbortSignal): Promise<TrackerAccountIdentity> {
  if (!linearKey.test(key)) throw new TrackerAccountError('Enter a Linear API key. It starts with lin_api_.')
  const projects: { key: string, name: string }[] = []
  let identified: Omit<TrackerAccountIdentity, 'projects'> | undefined
  let after: string | null = null
  for (let page = 0; page < 10; page++) {
    const response: Response | null = await linearRequest(key, `
      query HarnessLinearAccount($after: String) {
        ${identity}
        viewer { id displayName email }
        teams(first: 100, after: $after) { nodes { key name } pageInfo { hasNextPage endCursor } }
      }`, { after }, signal).catch(() => null)
    if (!response) throw new TrackerAccountError('Could not reach Linear. Try again.')
    if (response.status === 400 || response.status === 401 || response.status === 403) {
      await response.body?.cancel()
      throw new TrackerAccountError('Linear did not accept this key.')
    }
    type Account = { organization?: { urlKey?: string }, viewer?: LinearUser, teams?: Connection<{ key?: string, name?: string }> }
    const data: Account | undefined = response.ok ? (await response.json().catch(() => null) as { data?: Account } | null)?.data : undefined
    const scope = data?.organization?.urlKey
    const viewer = data?.viewer?.id
    if (!scope || !viewer || !uuid.test(viewer) || !Array.isArray(data?.teams?.nodes))
      throw new TrackerAccountError('Linear could not read this account. Try again.')
    identified ??= { scope: scope.toLowerCase(), viewer, name: (data.viewer?.displayName || data.viewer?.email || scope).slice(0, 160) }
    for (const team of data.teams.nodes) {
      const binding = linearIssueTeam(scope, team?.key)
      if (binding) projects.push({ key: binding.team, name: (team.name || binding.team).slice(0, 160) })
    }
    const next: string | undefined = data.teams.pageInfo?.endCursor
    if (!data.teams.pageInfo?.hasNextPage || !next || next === after) break
    after = next
  }
  return { ...identified!, projects }
}

async function linearCredential(repository: LinearIssueRepository) {
  const file = await open(repository.credentialFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null)
  let key = ''
  if (file) {
    try {
      const stat = await file.stat()
      if (stat.isFile() && stat.size <= 256 && (process.platform === 'win32' || (stat.mode & 0o077) === 0)) {
        const buffer = Buffer.alloc(257)
        const { bytesRead } = await file.read(buffer)
        if (bytesRead <= 256) key = buffer.toString('utf8', 0, bytesRead).trim()
      }
    }
    finally { await file.close() }
  }
  if (!key || !linearKey.test(key))
    throw new RepositoryPullRequestError('Configure the Linear API key on this host to read this team.')
  return key
}

async function linearRequest(key: string, query: string, variables: Record<string, unknown>, signal: AbortSignal) {
  return fetch(endpoint, {
    method: 'POST', redirect: 'error',
    headers: { Authorization: key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
  })
}

async function linearQuery<T>(repository: LinearIssueRepository, query: string, variables: Record<string, unknown>, signal: AbortSignal, key?: string) {
  const response = await linearRequest(key ?? await linearCredential(repository), query, variables, signal)
  if (!response.ok) {
    await response.body?.cancel()
    throw new RepositoryPullRequestError(response.status === 401 || response.status === 403
      ? 'The Linear account could not read this team.' : 'Linear could not complete this request. Try again.')
  }
  const result = await response.json() as { data?: T & { organization?: { urlKey?: unknown } }, errors?: unknown[] }
  if (!result?.data || result.errors?.length)
    throw new RepositoryPullRequestError('Linear could not read this team. Check its access and try again.')
  if (result.data.organization?.urlKey !== repository.organization)
    throw new RepositoryPullRequestError('The Linear account belongs to a different workspace.')
  return result.data
}

function summary(issue: LinearIssue, repository: LinearIssueRepository) {
  if (!issue || issue.team?.key !== repository.team || typeof issue.title !== 'string' || typeof issue.url !== 'string'
    || issue.identifier !== repository.team + '-' + issue.number || !issue.state?.type) return null
  const reference = parseIssueUrl(issue.url)
  if (reference?.tracker !== 'linear' || issueRepositoryKey(reference) !== repository.key || reference.number !== issue.number) return null
  const email = issue.assignee?.email
  return {
    tracker: 'linear' as const, sourceLabel: 'Linear', sourceKey: repository.key, repository: reference.repository,
    number: reference.number, identifier: issue.identifier, title: issue.title.slice(0, 512), url: issue.url,
    state: closedStates.includes(issue.state.type) ? 'closed' as const : 'open' as const,
    status: issue.state.name || '', created: Date.parse(issue.createdAt ?? '') || 0, updated: Date.parse(issue.updatedAt ?? '') || 0,
    author: issue.creator?.displayName ?? issue.botActor?.name ?? '',
    assignees: typeof email === 'string' && /^[\w.+-]+@[\w.-]+$/u.test(email) ? [email] : [],
    labels: (issue.labels?.nodes ?? []).slice(0, 30).flatMap(label => typeof label?.name === 'string'
      ? [{ name: label.name, color: /^#[a-f\d]{6}$/iu.test(label.color ?? '') ? label.color!.slice(1) : '' }] : []),
  }
}

export async function listLinearIssues(repository: LinearIssueRepository, scope: IssueScope, signal: AbortSignal) {
  const rows = new Map<number, NonNullable<ReturnType<typeof summary>>>()
  const needsViewer = scope.involvement || scope.assignee === '@me'
  const viewer = needsViewer
    ? await linearQuery<{ viewer?: { id?: string } }>(repository, 'query HarnessLinearViewer { organization { urlKey } viewer { id } }', {}, signal) : null
  if (needsViewer && !viewer?.viewer?.id) throw new RepositoryPullRequestError('Linear could not identify the host account.')
  const account = viewer?.viewer?.id
  const and = scope.labels.map(name => ({ labels: { some: { name: { eqIgnoreCase: name } } } }))
  const queryNumber = /^(?:([a-z][a-z\d_]*)-|#)?([1-9]\d*)$/iu.exec(scope.search)
  const number = queryNumber && (!queryNumber[1] || queryNumber[1].toUpperCase() === repository.team) ? Number(queryNumber[2]) : 0
  const textMatch = { containsIgnoreCase: scope.search }
  const filter = {
    team: { key: { eq: repository.team } },
    ...(scope.state === 'all' ? {} : { state: { type: { [scope.state === 'closed' ? 'in' : 'nin']: closedStates } } }),
    and: [
      ...and,
      ...(scope.involvement === 'assigned' ? [{ assignee: { id: { eq: account } } }] : []),
      ...(scope.involvement === 'authored' ? [{ creator: { id: { eq: account } } }] : []),
      ...(scope.involvement === 'mentioned' ? [{ subscribers: { some: { id: { eq: account } } } }] : []),
      ...(scope.assignee === '@me' ? [{ assignee: { id: { eq: account } } }]
        : scope.assignee ? [{ assignee: { email: { eqIgnoreCase: scope.assignee } } }] : []),
    ],
    ...(scope.search ? { or: [{ title: textMatch }, { description: textMatch },
      ...(Number.isSafeInteger(number) && number > 0 ? [{ number: { eq: number } }] : [])] } : {}),
  }
  const limit = Math.min(1000, scope.page * 20 + 1)
  let after = ''
  let partial = false
  for (let page = 0; page < 20 && rows.size < limit; page++) {
    const first = Math.min(50, limit - rows.size)
    const data = await linearQuery<{ issues?: Connection<LinearIssue> }>(repository, issuesQuery, {
      first, after: after || null, filter, orderBy: scope.sort === 'created' ? 'createdAt' : 'updatedAt',
    }, signal)
    if (!Array.isArray(data.issues?.nodes)) throw new RepositoryPullRequestError('Linear did not return issues for this team.')
    for (const issue of data.issues.nodes.slice(0, first)) {
      const row = summary(issue, repository)
      if (row && (scope.state === 'all' || row.state === scope.state)) rows.set(row.number, row)
    }
    if (!data.issues.pageInfo?.hasNextPage) break
    const next = issueActivityCursor(data.issues.pageInfo.endCursor)
    if (!next || next === after || page === 19 || limit === 1000 && rows.size === limit) {
      partial = true
      break
    }
    after = next
  }
  return { rows: [...rows.values()], partial }
}

type LinearIssueIdentity = { id?: string, identifier?: string, team?: { key?: string } }
type LinearCommentIdentity = { id?: string, body?: string, user?: { id?: string }, issue?: LinearIssueIdentity }
type LinearViewer = { viewer?: { id?: string } }

function issueAuthority(repository: LinearIssueRepository, number: number, data: LinearViewer & { issue?: LinearIssueIdentity },
  operation: 'comment' | 'text' | 'state' | 'labels' | 'assignees' | 'reaction') {
  const { issue, viewer } = data
  if (!issue?.id || !uuid.test(issue.id) || !viewer?.id || !uuid.test(viewer.id)
    || issue.team?.key !== repository.team || issue.identifier !== repository.team + '-' + number) return null
  const scope = createHash('sha256').update(JSON.stringify([
    'linear-issue-' + operation, repository.workspace.profileId, repository.workspace.id, repository.path,
    repository.key, number, issue.id, viewer.id,
  ])).digest('hex')
  return { scope, issueId: issue.id, viewer: viewer.id }
}

async function linearMutation<Field extends string, Payload>(
  key: string, operation: Field, query: string, variables: Record<string, unknown>, signal: AbortSignal,
) {
  const response = await linearRequest(key, query, variables, signal).catch(() => null)
  if (!response) return { denied: false, mutation: null }
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel()
    return { denied: true, mutation: null }
  }
  if (!response.ok && response.status !== 400 && response.status !== 422) {
    await response.body?.cancel()
    return { denied: false, mutation: null }
  }
  const result = await response.json().catch(() => null) as {
    data?: Partial<Record<Field, Payload>>
    errors?: { path?: string[], extensions?: { code?: string, type?: string } }[]
  } | null
  const mutation = result?.data?.[operation] ?? null
  const denied = !mutation && Boolean(result?.errors?.some(error =>
    (!error.path || error.path.length === 1 && error.path[0] === operation)
    && (error.extensions?.code === 'FORBIDDEN' || error.extensions?.type === 'forbidden')))
  return { denied, mutation: response.ok && !result?.errors?.length ? mutation : null }
}

// Linear accepts emoji glyphs and may return their short names.
const linearEmojiName = {
  THUMBS_UP: '+1', THUMBS_DOWN: '-1', LAUGH: 'smile', HOORAY: 'tada',
  CONFUSED: 'confused', HEART: 'heart', ROCKET: 'rocket', EYES: 'eyes',
} satisfies Record<IssueReactionContent, string>

function linearReactionMatches(reaction: LinearReaction | null | undefined, content: IssueReactionContent, glyph: string) {
  return Boolean(reaction?.id && uuid.test(reaction.id) && (reaction.emoji === glyph || reaction.emoji === linearEmojiName[content]))
}

function linearReactionScope(authority: NonNullable<ReturnType<typeof issueAuthority>>, subject: string, isIssue: boolean) {
  return createHash('sha256').update(JSON.stringify([authority.scope, subject, isIssue])).digest('hex')
}

function linearReactionBar(subject: LinearReactionSubject, authority: ReturnType<typeof issueAuthority>, comment: string | number = 0) {
  const reactions = subject.reactions
  if (!Array.isArray(reactions)) return null
  const reactionGroups = issueReactionEmoji.map(([content, glyph]) => {
    const matching = reactions.filter(reaction => linearReactionMatches(reaction, content, glyph))
    const viewerHasReacted = Boolean(authority && matching.some(reaction => reaction.user?.id === authority.viewer))
    const actors = matching.flatMap(reaction => {
      if (reaction.user?.id === authority?.viewer) return []
      const name = linearActivityText(reaction.user?.displayName || reaction.user?.name)
      return name ? [name] : []
    })
    const totalCount = new Set(matching.map(reaction => reaction.id)).size
    return { content, viewerHasReacted, actors: [...new Set([...(viewerHasReacted ? ['You'] : []), ...actors])].slice(0, 8),
      reactors: { totalCount } }
  })
  return reactionBar({ id: subject.id, viewerCanReact: Boolean(authority), reactionGroups }, authority && subject.id ? linearReactionScope(authority, subject.id, !comment) : '', Boolean(authority), comment)
}

const linearReactionWrites = new Map<string, Promise<unknown>>()

export async function submitLinearIssueReaction(state: HarnessState, profile: number, reference: LinearIssueReference,
  form: IssueReactionForm, signal: AbortSignal, receipts: PullRequestReplyReceipts,
) {
  if (!uuid.test(form.subject)) return null
  const scope = form.scope + ':' + form.content
  const run = () => applyLinearIssueReaction(state, profile, reference, form, signal, receipts)
  const previous = linearReactionWrites.get(scope)
  const pending = previous ? previous.then(run, run) : run()
  linearReactionWrites.set(scope, pending)
  try { return await pending }
  finally {
    if (linearReactionWrites.get(scope) === pending) linearReactionWrites.delete(scope)
  }
}

async function applyLinearIssueReaction(state: HarnessState, profile: number, reference: LinearIssueReference,
  form: IssueReactionForm, signal: AbortSignal, receipts: PullRequestReplyReceipts,
) {
  let comment: string | number = 0
  let attempted = false
  const messages = {
    updated: 'Reaction updated on Linear.', changed: 'The issue, comment, or Linear account changed.',
    denied: 'This Linear account cannot react here.', unavailable: 'Could not check this reaction on Linear.',
    refused: 'Linear refused the reaction. Reopen the issue to check the current state.',
    pending: 'Linear has yet to confirm the reaction.',
  }
  const finish = (result: keyof typeof messages) => ({ result, message: messages[result], comment, draft: result === 'pending' ? form : null })
  try {
    signal.throwIfAborted()
    const source = issueRepositoryKey(reference)
    const repository = [...state.workspaces.values()].filter(workspace => workspace.profileId === profile)
      .flatMap(linearIssueBindingsFor).find(binding => binding.key === source)
    if (!repository) return finish('changed')
    const trusted = () => {
      const current = state.workspaces.get(repository.workspace.id)
      return Boolean(current?.trusted && !current.scratch && current.profileId === profile && current.path === repository.path
        && linearIssueBindingsFor(current).some(binding => binding.key === source && binding.credentialFile === repository.credentialFile))
    }
    const credential = await linearCredential(repository)
    const glyph = issueReactionEmoji.find(([content]) => content === form.content)![1]
    const read = async () => {
      const data = await linearQuery<LinearViewer & { issue?: LinearIssueIdentity & LinearReactionSubject }>(repository, `
        query HarnessLinearReactionAuthority($id: String!) {
          ${identity} ${viewerIdentity}
          issue(id: $id) { id identifier team { key } ${linearReactionFields} }
        }`, { id: repository.team + '-' + reference.number }, signal, credential)
      const authority = issueAuthority(repository, reference.number, data, 'reaction')
      if (!trusted() || !authority) return null
      const isIssue = form.subject === authority.issueId
      if (linearReactionScope(authority, form.subject, isIssue) !== form.scope) return null
      let target = data.issue
      if (!isIssue) {
        const reply = await linearQuery<LinearViewer & { comment?: LinearReactionSubject & { issue?: { id?: string } } }>(
          repository, `query HarnessLinearCommentReaction($id: String!) {
            ${identity} ${viewerIdentity}
            comment(id: $id) { id issue { id } ${linearReactionFields} }
          }`, { id: form.subject }, signal, credential,
        )
        if (!trusted() || reply.viewer?.id !== authority.viewer || reply.comment?.issue?.id !== authority.issueId) return null
        target = reply.comment
      }
      if (target?.id !== form.subject || !Array.isArray(target.reactions)) return null
      const own = target.reactions.find(reaction => linearReactionMatches(reaction, form.content, glyph) && reaction.user?.id === authority.viewer)
      return { isIssue, own }
    }
    const before = await read()
    if (!before) return finish('changed')
    comment = before.isIssue ? 0 : form.subject
    const key = createHash('sha256').update(JSON.stringify(['linear-issue-reaction', form.intent, form.subject, form.content])).digest('hex')
    const fingerprint = createHash('sha256').update(JSON.stringify([form.scope, form.subject, form.content, form.desired])).digest('hex')
    const previous = receipts.inspect(key, fingerprint)
    if (previous === 'conflict') return finish('changed')
    if (previous === 'confirmed') return finish('updated')
    if (previous === 'pending') {
      if (Boolean(before.own) !== form.desired) return finish('pending')
      receipts.confirm(key, fingerprint)
      return finish('updated')
    }
    const claim = receipts.claim(key, fingerprint, trusted())
    if (claim !== 'claimed') return finish(claim === 'confirmed' ? 'updated' : claim === 'pending' ? 'pending' : 'changed')
    attempted = true
    if (Boolean(before.own) !== form.desired) {
      const result = form.desired
        ? await linearMutation<'reactionCreate', { success?: boolean }>(credential, 'reactionCreate', `
            mutation HarnessLinearReactionCreate($input: ReactionCreateInput!) {
              reactionCreate(input: $input) { success }
            }`, { input: { emoji: glyph, [before.isIssue ? 'issueId' : 'commentId']: form.subject } }, signal)
        : await linearMutation<'reactionDelete', { success?: boolean }>(credential, 'reactionDelete', `
            mutation HarnessLinearReactionDelete($id: String!) {
              reactionDelete(id: $id) { success }
            }`, { id: before.own?.id }, signal)
      if (result.denied) {
        receipts.reject(key, fingerprint)
        return finish('denied')
      }
      const after = await read().catch(() => null)
      if (!after || Boolean(after.own) !== form.desired) {
        if (after && result.mutation?.success === false) {
          receipts.reject(key, fingerprint)
          return finish('refused')
        }
        return finish('pending')
      }
    }
    receipts.confirm(key, fingerprint)
    return finish('updated')
  }
  catch { return finish(attempted ? 'pending' : 'unavailable') }
}

export async function linearIssueCommentWriter(repository: LinearIssueRepository, number: number, signal: AbortSignal) {
  const key = await linearCredential(repository)
  // Keep the credential used for the authority check even if the key file is replaced in flight.
  const verified = await linearQuery<LinearViewer & { issue?: LinearIssueIdentity }>(repository, `
    query HarnessLinearCommentAuthority($id: String!) {
      ${identity}
      ${viewerIdentity}
      issue(id: $id) { id identifier team { key } }
    }`, { id: repository.team + '-' + number }, signal, key)
  const authority = issueAuthority(repository, number, verified, 'comment')
  if (!authority) return null
  const { scope, issueId, viewer } = authority
  const matches = (comment: LinearCommentIdentity | undefined, body: string, intent: string) =>
    comment?.id === intent && comment.body?.replace(/\r\n?/gu, '\n') === body
      && comment.user?.id === viewer && comment.issue?.id === issueId && comment.issue.team?.key === repository.team

  return {
    scope, blocked: '',
    async post(body: string, intent: string) {
      const { mutation, denied } = await linearMutation<'commentCreate', { success?: boolean, comment?: LinearCommentIdentity }>(
        key, 'commentCreate', commentMutation, { input: { id: intent, issueId, body } }, signal,
      )
      if (mutation?.success === true && matches(mutation.comment, body, intent)) return { id: intent }
      if (denied) return 'denied' as const
      // A duplicate identifier can surface as a validation error after a committed write.
      // Check the identifier before deciding an ambiguous failure is a rejection.
      return null
    },
    async find(body: string, trusted: () => boolean, intent: string) {
      if (!trusted()) return null
      const data = await linearQuery<LinearViewer & { comment?: LinearCommentIdentity }>(
        repository, recoverCommentQuery, { id: intent }, signal, key,
      )
      return trusted() && data.viewer?.id === viewer && matches(data.comment, body, intent) ? intent : null
    },
  }
}

type LinearIssueText = LinearIssueIdentity & { title?: string, description?: string | null }

function linearText(issue: LinearIssueText | undefined) {
  if (typeof issue?.title !== 'string' || (issue.description !== null && typeof issue.description !== 'string')) return null
  return { title: issue.title, body: issue.description?.replace(/\r\n?/gu, '\n') ?? '' }
}

export async function linearIssueTextWriter(repository: LinearIssueRepository, number: number, signal: AbortSignal) {
  const key = await linearCredential(repository)
  const read = () => linearQuery<LinearViewer & { issue?: LinearIssueText }>(repository, `
    query HarnessLinearTextAuthority($id: String!) {
      ${identity}
      ${viewerIdentity}
      issue(id: $id) { id identifier team { key } title description }
    }`, { id: repository.team + '-' + number }, signal, key)
  const initial = await read()
  const authority = issueAuthority(repository, number, initial, 'text')
  const text = linearText(initial.issue)
  if (!authority || !text) return null
  return {
    ...authority, text, canEditText: true,
    async write(field: 'title' | 'body', value: string, trusted: () => boolean) {
      const latest = await read().catch(() => null)
      if (!latest) return 'unavailable' as const
      if (!trusted() || issueAuthority(repository, number, latest, 'text')?.scope !== authority.scope
        || linearText(latest.issue)?.[field] !== text[field]) return 'stale' as const
      const { mutation, denied } = await linearMutation<'issueUpdate', { success?: boolean, issue?: LinearIssueText }>(
        key, 'issueUpdate', `
          mutation HarnessLinearIssueUpdate($id: String!, $input: IssueUpdateInput!) {
            issueUpdate(id: $id, input: $input) { success issue { id identifier team { key } title description } }
          }`, { id: authority.issueId, input: { [field === 'body' ? 'description' : 'title']: value } }, signal,
      )
      const saved = mutation?.issue
      if (mutation?.success === true && saved?.id === authority.issueId && saved.team?.key === repository.team
        && saved.identifier === repository.team + '-' + number && linearText(saved)?.[field] === value)
        return 'updated' as const
      return denied ? 'denied' as const : 'pending' as const
    },
  }
}

type LinearIssueStatus = LinearIssueIdentity & Pick<LinearIssue, 'state' | 'team'>

function linearStatusAuthority(repository: LinearIssueRepository, number: number, data: LinearViewer & { issue?: LinearIssueStatus }) {
  const authority = issueAuthority(repository, number, data, 'state')
  const current = data.issue?.state
  const catalog = data.issue?.team?.states
  if (!authority || !current?.id || !uuid.test(current.id) || current.team?.key !== repository.team
    || !Array.isArray(catalog?.nodes) || catalog.pageInfo?.hasNextPage !== false || catalog.nodes.length > 100) return null
  const seen = new Set<string>()
  const ordered = []
  for (const item of catalog.nodes) {
    if (!item?.id || !uuid.test(item.id) || seen.has(item.id) || item.team?.key !== repository.team
      || typeof item.name !== 'string' || !item.name.trim() || item.name.length > 160
      || typeof item.type !== 'string' || !workflowOrder.includes(item.type)
      || typeof item.position !== 'number' || !Number.isFinite(item.position)) return null
    seen.add(item.id)
    ordered.push({ id: item.id, name: item.name, type: item.type, position: item.position })
  }
  const all: IssueStatusPlan['all'] = ordered.sort((a, b) =>
    workflowOrder.indexOf(a.type) - workflowOrder.indexOf(b.type) || a.position - b.position || a.id.localeCompare(b.id),
  ).map(item => ({ key: item.id, name: item.name, state: closedStates.includes(item.type) ? 'closed' : 'open', reason: null }))
  const currentChoice = all.find(choice => choice.key === current.id)
  if (!currentChoice) return null
  const choices = all.filter(choice => choice.key !== current.id)
  const status: IssueStatusPlan = {
    current: currentChoice.name, all, choices, allowed: choices.length > 0,
    scope: JSON.stringify([current.id, all]), matches: choice => current.id === choice.key,
  }
  return { status, statusScope: authority.scope, issueId: authority.issueId }
}

export async function linearIssueStatusWriter(repository: LinearIssueRepository, number: number, signal: AbortSignal) {
  const key = await linearCredential(repository)
  const read = async () => {
    const data = await linearQuery<LinearViewer & { issue?: LinearIssueStatus }>(repository, `
      query HarnessLinearStatusAuthority($id: String!) {
        ${identity}
        ${viewerIdentity}
        issue(id: $id) { id identifier ${workflowSelection} }
      }`, { id: repository.team + '-' + number }, signal, key)
    return linearStatusAuthority(repository, number, data)
  }
  const authority = await read()
  if (!authority) return null
  return {
    ...authority,
    async readStatus() {
      const after = await read()
      return after?.statusScope === authority.statusScope ? after.status : null
    },
    async write(target: IssueStatusPlan['choices'][number], trusted: () => boolean) {
      const latest = await read().catch(() => null)
      if (!trusted() || latest?.statusScope !== authority.statusScope || latest.status.scope !== authority.status.scope
        || !latest.status.choices.some(choice => choice.key === target.key)) return 'changed' as const
      const { denied } = await linearMutation<'issueUpdate', { success?: boolean }>(
        key, 'issueUpdate', `
          mutation HarnessLinearStatusUpdate($id: String!, $input: IssueUpdateInput!) {
            issueUpdate(id: $id, input: $input) { success }
          }`, { id: authority.issueId, input: { stateId: target.key } }, signal,
      )
      return denied ? 'denied' as const : null
    },
  }
}

type LinearLabel = { id?: string, name?: string, team?: { key?: string } | null }
const labelFields = 'id name team { key }'

export function linearEntityKey(value: unknown): value is string {
  return typeof value === 'string' && uuid.test(value)
}

function linearLabelOptions(connection: Connection<LinearLabel> | undefined, team: string, maximum = 100) {
  if (!Array.isArray(connection?.nodes) || typeof connection.pageInfo?.hasNextPage !== 'boolean' || connection.nodes.length > maximum)
    return null
  const seen = new Set<string>()
  const choices = []
  for (const label of connection.nodes) {
    if (!linearEntityKey(label?.id) || seen.has(label.id) || typeof label.name !== 'string'
      || !label.name.trim() || label.name.length > 255 || /\p{Cc}/u.test(label.name)
      || (label.team !== null && label.team?.key !== team)) return null
    seen.add(label.id)
    choices.push({ key: label.id, name: label.name, description: label.team ? team + ' team label' : 'Workspace label' })
  }
  return { choices, more: connection.pageInfo.hasNextPage }
}

export async function linearIssueLabelWriter(repository: LinearIssueRepository, number: number, signal: AbortSignal) {
  const key = await linearCredential(repository)
  const readIssue = async () => {
    const data = await linearQuery<LinearViewer & { issue?: LinearIssueIdentity & { labels?: Connection<LinearLabel> } }>(
      repository, `
        query HarnessLinearLabelAuthority($id: String!) {
          ${identity}
          ${viewerIdentity}
          issue(id: $id) {
            id identifier team { key }
            labels(first: 100, includeArchived: true) {
              nodes { ${labelFields} }
              pageInfo { hasNextPage }
            }
          }
        }`, { id: repository.team + '-' + number }, signal, key,
    )
    const binding = issueAuthority(repository, number, data, 'labels')
    const labels = linearLabelOptions(data.issue?.labels, repository.team)
    return binding && labels && !labels.more ? {
      ...binding, applied: labels.choices, canTriage: true, triageScope: binding.scope, multipleAssignees: null,
    } : null
  }
  const authority = await readIssue()
  if (!authority) return null
  return {
    authority,
    read: readIssue,
    async search(search: string) {
      const filter = {
        or: [{ team: { key: { eq: repository.team } } }, { team: { null: true } }],
        isGroup: { eq: false },
        ...(search ? { name: { containsIgnoreCase: search } } : {}),
      }
      const data = await linearQuery<LinearViewer & { issueLabels?: Connection<LinearLabel> }>(repository, `
        query HarnessLinearLabelCatalog($filter: IssueLabelFilter!) {
          ${identity}
          ${viewerIdentity}
          issueLabels(first: 100, filter: $filter) {
            nodes { ${labelFields} }
            pageInfo { hasNextPage }
          }
        }`, { filter }, signal, key)
      return data.viewer?.id === authority.viewer ? linearLabelOptions(data.issueLabels, repository.team) : null
    },
    async write(added: { key: string }[], removed: { key: string }[]) {
      const { denied, mutation } = await linearMutation<'issueUpdate', { success?: boolean }>(
        key, 'issueUpdate', `
          mutation HarnessLinearLabelUpdate($id: String!, $input: IssueUpdateInput!) {
            issueUpdate(id: $id, input: $input) { success }
          }`, { id: authority.issueId, input: {
            addedLabelIds: added.map(label => label.key),
            removedLabelIds: removed.map(label => label.key),
          } }, signal,
      )
      if (denied) return 'denied' as const
      if (mutation?.success === false) return 'refused' as const
      return 'ambiguous' as const
    },
  }
}

function linearAssignee(user: LinearUser | undefined) {
  if (!linearEntityKey(user?.id)) return null
  const name = [user.displayName, user.name, user.email].find(value =>
    typeof value === 'string' && value.trim() && value.length <= 255 && !/\p{Cc}/u.test(value),
  )
  const email = typeof user.email === 'string' && /^[\w.+-]+@[\w.-]+$/u.test(user.email) ? user.email.slice(0, 160) : ''
  return name ? { key: user.id, name, description: name === email ? '' : email } : null
}

export async function linearIssueAssigneeWriter(repository: LinearIssueRepository, number: number, signal: AbortSignal) {
  const key = await linearCredential(repository)
  const read = async () => {
    const data = await linearQuery<LinearViewer & { issue?: LinearIssueIdentity & { assignee?: LinearUser | null } }>(
      repository, `
        query HarnessLinearAssigneeAuthority($id: String!) {
          ${identity}
          ${viewerIdentity}
          issue(id: $id) { id identifier team { key } assignee { ${assigneeFields} } }
        }`, { id: repository.team + '-' + number }, signal, key,
    )
    const binding = issueAuthority(repository, number, data, 'assignees')
    const user = data.issue?.assignee
    const assignee = linearAssignee(user ?? undefined)
    if (!binding || (!assignee && user !== null)) return null
    return { ...binding, applied: assignee ? [assignee] : [], canTriage: true, triageScope: binding.scope, multipleAssignees: false }
  }
  const authority = await read()
  if (!authority) return null
  const readMembers = async (filter: Record<string, unknown>) => {
    const data = await linearQuery<LinearViewer & { teams?: Connection<{ key?: string, members?: Connection<LinearUser> }> }>(
      repository, `
        query HarnessLinearAssigneeCatalog($team: String!, $filter: UserFilter!) {
          ${identity}
          ${viewerIdentity}
          teams(first: 1, filter: { key: { eq: $team } }) {
            nodes {
              key
              members(first: 100, filter: $filter) {
                nodes { ${assigneeFields} }
                pageInfo { hasNextPage }
              }
            }
          }
        }`, { team: repository.team, filter: { ...filter, active: { eq: true } } }, signal, key,
    )
    const team = data.teams?.nodes?.[0]
    const members = team?.members
    if (data.viewer?.id !== authority.viewer || team?.key !== repository.team || !Array.isArray(members?.nodes)
      || typeof members.pageInfo?.hasNextPage !== 'boolean' || members.nodes.length > 100) return null
    const choices = new Map<string, NonNullable<ReturnType<typeof linearAssignee>>>()
    for (const member of members.nodes) {
      const candidate = linearAssignee(member)
      if (candidate) choices.set(candidate.key, candidate)
    }
    return { choices: [...choices.values()], more: members.pageInfo.hasNextPage }
  }
  return {
    authority,
    read,
    search: (search: string) => readMembers(search
      ? { or: ['displayName', 'name', 'email'].map(field => ({ [field]: { containsIgnoreCase: search } })) } : {}),
    async validateCandidate(choice: { key: string, name: string }) {
      const catalog = await readMembers({ id: { eq: choice.key } })
      return Boolean(catalog && !catalog.more && catalog.choices.some(member => member.key === choice.key && member.name === choice.name))
    },
    async write(_added: { key: string }[], _removed: { key: string }[], target: { key: string }[]) {
      const { denied, mutation } = await linearMutation<'issueUpdate', { success?: boolean }>(
        key, 'issueUpdate', `
          mutation HarnessLinearAssigneeUpdate($id: String!, $input: IssueUpdateInput!) {
            issueUpdate(id: $id, input: $input) { success }
          }`, { id: authority.issueId, input: { assigneeId: target[0]?.key ?? null } }, signal,
      )
      if (denied) return 'denied' as const
      if (mutation?.success === false) return 'refused' as const
      return 'ambiguous' as const
    },
  }
}

type LinearIssueTemplate = {
  id?: string
  type?: string
  name?: string
  description?: string | null
  content?: string | null
  hasFormFields?: boolean
  templateData?: { title?: unknown, description?: unknown, descriptionData?: unknown, labelIds?: unknown, assigneeId?: unknown }
}
type LinearCreatedIssue = LinearIssueIdentity & { number?: number, url?: string, creator?: LinearUser | null }
const createdIssueFields = 'id identifier number url team { key } creator { id }'

export async function bindLinearIssueCreation(repository: LinearIssueRepository, signal: AbortSignal): Promise<IssueCreationAdapter> {
  const key = await linearCredential(repository)
  type Team = { id?: string, key?: string, archivedAt?: string | null, templates?: { nodes?: LinearIssueTemplate[] }, members?: Connection<LinearUser> }
  const readAuthority = async () => {
    const data = await linearQuery<LinearViewer & { teams?: Connection<Team> }>(repository, `
      query HarnessLinearCreateAuthority($team: String!) {
        ${identity}
        ${viewerIdentity}
        teams(first: 1, filter: { key: { eq: $team } }) { nodes { id key archivedAt } }
      }`, { team: repository.team }, signal, key)
    const team = data.teams?.nodes?.[0]
    const viewer = data.viewer?.id
    return team?.key === repository.team && linearEntityKey(team.id) && linearEntityKey(viewer)
      ? { repoId: team.id, viewer, archived: team.archivedAt !== null, issuesEnabled: true, canTriage: true, multipleAssignees: false } : null
  }
  const readChoices = async (requested?: { labels: string[], assignees: string[] }) => {
    const labelFilter = {
      or: [{ team: { key: { eq: repository.team } } }, { team: { null: true } }],
      isGroup: { eq: false },
      ...(requested && { id: { in: requested.labels } }),
    }
    const memberFilter = { active: { eq: true }, ...(requested && { id: { in: requested.assignees } }) }
    const data = await linearQuery<LinearViewer & { teams?: Connection<Team>, issueLabels?: Connection<LinearLabel> }>(repository, `
      query HarnessLinearCreateChoices($team: String!, $labels: IssueLabelFilter!, $members: UserFilter!, $templates: Boolean!) {
        ${identity}
        ${viewerIdentity}
        teams(first: 1, filter: { key: { eq: $team } }) {
          nodes {
            id key
            members(first: 250, filter: $members) { nodes { ${assigneeFields} } pageInfo { hasNextPage } }
            templates @include(if: $templates) { nodes { id type name description content hasFormFields templateData } }
          }
        }
        issueLabels(first: 250, filter: $labels) { nodes { ${labelFields} } pageInfo { hasNextPage } }
      }`, { team: repository.team, labels: labelFilter, members: memberFilter, templates: !requested }, signal, key)
    const team = data.teams?.nodes?.[0]
    const labels = linearLabelOptions(data.issueLabels, repository.team, 250)
    const members = team?.members
    if (team?.key !== repository.team || !linearEntityKey(team.id) || !linearEntityKey(data.viewer?.id) || !labels
      || !Array.isArray(members?.nodes) || typeof members.pageInfo?.hasNextPage !== 'boolean' || members.nodes.length > 250)
      throw new RepositoryPullRequestError('Linear could not read issue creation choices.')
    return {
      team, viewer: data.viewer.id, labels: labels.choices,
      assignees: members.nodes.flatMap(member => {
        const user = linearAssignee(member)
        return user ? [user] : []
      }),
    }
  }
  const result = (issue: LinearCreatedIssue | undefined, id: string) => {
    if (issue?.id !== id || issue.team?.key !== repository.team || !Number.isSafeInteger(issue.number)
      || issue.identifier !== repository.team + '-' + issue.number) return null
    return { id, number: issue.number, html_url: issue.url, user: issue.creator }
  }
  return {
    readAuthority,
    async templates() {
      const { team, labels, assignees } = await readChoices()
      const templates = []
      const externalTemplates = []
      for (const template of (team.templates?.nodes ?? []).slice(0, 100)) {
        if (!linearEntityKey(template?.id) || template.type !== 'issue' || !template.name?.trim() || !template.templateData) continue
        const data = template.templateData
        const name = template.name.slice(0, 255)
        const about = template.description?.slice(0, 1024) ?? ''
        const body = template.content ?? (typeof data.description === 'string' ? data.description : null)
        if (template.hasFormFields || (body === null && data.descriptionData != null)) {
          const url = new URL('https://linear.app/team/' + encodeURIComponent(repository.team) + '/new')
          url.searchParams.set('template', template.id)
          externalTemplates.push({ name, about, url: url.href })
          continue
        }
        const defaults = Array.isArray(data.labelIds) ? data.labelIds : []
        templates.push({
          key: template.id, name, about, title: typeof data.title === 'string' ? data.title.slice(0, 255) : '',
          body: body?.slice(0, 65_536) ?? '',
          labels: labels.filter(label => defaults.includes(label.key)).map(label => label.key),
          assignees: assignees.filter(user => user.key === data.assigneeId).map(user => user.key),
        })
      }
      return { blankIssuesEnabled: true, templates, externalTemplates, labelChoices: labels, assigneeChoices: assignees }
    },
    async prepare(payload, authority, id) {
      if (payload.labels.length || payload.assignees.length) {
        const choices = await readChoices(payload)
        if (choices.team.id !== authority.repoId || choices.viewer !== authority.viewer) return { status: 'denied' }
        if (payload.labels.some(id => !choices.labels.some(label => label.key === id))) return { status: 'unknown-label' }
        if (payload.assignees.some(id => !choices.assignees.some(user => user.key === id))) return { status: 'unknown-assignee' }
      }
      return { body: {
        id, teamId: authority.repoId, title: payload.title, description: payload.body, labelIds: payload.labels,
        ...(payload.assignees[0] && { assigneeId: payload.assignees[0] }),
      } }
    },
    async submit(input) {
      const { denied, mutation } = await linearMutation<'issueCreate', { success?: boolean, issue?: LinearCreatedIssue }>(
        key, 'issueCreate', `
          mutation HarnessLinearIssueCreate($input: IssueCreateInput!) {
            issueCreate(input: $input) { success issue { ${createdIssueFields} } }
          }`, { input }, signal,
      )
      if (denied) throw new RepositoryPullRequestError('Linear denied issue creation.', 403)
      if (mutation?.success === false) throw new RepositoryPullRequestError('Linear refused issue creation.', 422)
      return mutation?.success === true ? result(mutation.issue, (input as { id: string }).id) : null
    },
    async recover(id) {
      const data = await linearQuery<{ issue?: LinearCreatedIssue }>(repository, `
        query HarnessLinearCreatedIssue($id: String!) {
          ${identity}
          issue(id: $id) { ${createdIssueFields} }
        }`, { id }, signal, key)
      return result(data.issue, id)
    },
  }
}

function linearRelatedRequests(attachments: LinearIssue['attachments']): IssueRelatedRequest[] {
  const pulls = new Map<string, IssueRelatedRequest>()
  const nodes = attachments?.nodes
  if (!Array.isArray(nodes)) return []
  for (const attachment of nodes.slice(0, 50)) {
    const raw = attachment?.url
    if (typeof raw !== 'string' || raw.length > 2048 || !raw.startsWith('https://') || /[\\\p{Cc}]/u.test(raw)) continue
    const url = URL.parse(raw)
    if (!url || url.username || url.password || url.port) continue
    const path = pullAttachmentPath.exec(url.pathname)
    if (!path) continue
    const [, name, kind, identifier] = path
    const number = Number(identifier)
    if (!Number.isSafeInteger(number)) continue
    const github = url.hostname === 'github.com' && kind === 'pull' ? parsePullRequest(url.origin + url.pathname) : null
    const gitlab = url.hostname === 'gitlab.com' && kind === '-/merge_requests' ? gitLabProject(url.hostname, name) : null
    if (!github && !gitlab) continue
    const href = github?.url ?? 'https://gitlab.com/' + name + '/-/merge_requests/' + number
    const key = href.toLowerCase()
    if (pulls.has(key)) continue
    const title = typeof attachment.title === 'string' ? attachment.title.trim().slice(0, 240) : ''
    const reference = (github?.repository ?? name) + '#' + number
    const status = attachment.metadata?.status
    pulls.set(key, { href, label: title || reference, reference: title ? reference : undefined, status: status === 'merged' ? 'Merged'
      : status === 'closed' ? 'Closed' : status === 'draft' || attachment.metadata?.draft === true ? 'Draft' : 'Open' })
  }
  return [...pulls.values()]
}

function linearActivityText(value: unknown) {
  return typeof value === 'string' ? value.trim().slice(0, 512) : ''
}

function linearHistoryEvents(entries: LinearHistoryEntry[], oldest: number, before: number) {
  const events = new Map<string, TimedLinearActivity>()
  for (const entry of entries.slice(0, 100)) {
    const at = Date.parse(entry?.createdAt ?? '')
    if (!entry?.id || !uuid.test(entry.id) || !Number.isFinite(at) || at < oldest || at >= before) continue
    const author = linearActivityText(entry.actor?.displayName || entry.actor?.name || entry.actor?.email
      || entry.botActor?.userDisplayName || entry.botActor?.name)
    const add = (suffix: string, action: string, value: unknown) => {
      const detail = linearActivityText(value)
      if (!detail) return
      const id = entry.id + ':' + suffix
      events.set(id, { kind: 'event', id, at, dateLabel: dateLabel.format(at), author, label: action + ' ' + detail })
    }
    const from = entry.fromState
    const to = entry.toState
    if (to?.id && to.type && to.id !== from?.id) {
      const wasClosed = closedStates.includes(from?.type ?? '')
      const isClosed = closedStates.includes(to.type)
      add('state', isClosed && !wasClosed ? 'closed the issue as'
        : wasClosed && !isClosed ? 'reopened the issue as' : 'changed status to', to.name)
    }
    for (const label of Array.isArray(entry.addedLabels) ? entry.addedLabels : [])
      if (label && linearEntityKey(label.id)) add('added-' + label.id, 'added label', label.name)
    for (const label of Array.isArray(entry.removedLabels) ? entry.removedLabels : [])
      if (label && linearEntityKey(label.id)) add('removed-' + label.id, 'removed label', label.name)
    if (entry.fromAssignee?.id !== entry.toAssignee?.id) {
      add('unassigned', 'unassigned', linearAssignee(entry.fromAssignee ?? undefined)?.name)
      add('assigned', 'assigned', linearAssignee(entry.toAssignee ?? undefined)?.name)
    }
    if (entry.toTitle !== entry.fromTitle) add('title', 'renamed the issue to', entry.toTitle)
  }
  return [...events.values()]
}

export async function readLinearIssue(repository: LinearIssueRepository, number: number, before: string, signal: AbortSignal) {
  const window = /^linear1:(\d{1,15}):(.+)$/u.exec(before)
  const id = repository.team + '-' + number
  const key = await linearCredential(repository)
  const [data, historyData] = await Promise.all([
    linearQuery<LinearViewer & { issue?: LinearIssue }>(repository, issueQuery, { id, before: (window?.[2] ?? before) || null }, signal, key),
    !before || window ? linearQuery<{ issue?: LinearIssueIdentity & { history?: Connection<LinearHistoryEntry> } }>(
      repository, issueHistoryQuery, { id }, signal, key,
    ).catch(() => null) : null,
  ])
  signal.throwIfAborted()
  const issue = data.issue
  const row = issue && summary(issue, repository)
  if (!issue || !row || row.number !== number)
    throw new RepositoryPullRequestError('This issue is unavailable to the Linear account on this host.')
  const reactionAuthority = issueAuthority(repository, number, data, 'reaction')
  const nodes = issue.comments?.nodes
  const comments = (Array.isArray(nodes) ? nodes : []).slice(0, 20)
  const activity = comments.flatMap<TimedLinearActivity>(comment => {
    if (!comment || typeof comment.id !== 'string' || !uuid.test(comment.id) || typeof comment.body !== 'string') return []
    const at = Date.parse(comment.createdAt ?? '')
    return [{ kind: 'comment', id: comment.id, body: comment.body.slice(0, 32_768),
      at: Number.isFinite(at) ? at : 0, dateLabel: Number.isFinite(at) ? dateLabel.format(at) : '',
      author: comment.user?.displayName ?? comment.botActor?.name ?? '', url: row.url + '#comment-' + comment.id,
      reactions: linearReactionBar(comment, reactionAuthority, comment.id) }]
  })
  const next = issue.comments?.pageInfo?.hasPreviousPage ? issueActivityCursor(issue.comments.pageInfo.startCursor) : ''
  // The provider cursor still pages comments. The timestamp puts history events
  // on exactly one of those pages, including timestamps shared with comments.
  const times = comments.map(comment => Date.parse(comment?.createdAt ?? '')).filter(Number.isFinite)
  const oldest = times.length ? Math.min(...times) : 0
  const historyIssue = historyData?.issue
  const history = issue.id && historyIssue?.id === issue.id && historyIssue.identifier === id
    && historyIssue.team?.key === repository.team ? historyIssue.history : null
  const historyNodes = history?.nodes
  const historyAvailable = Array.isArray(historyNodes)
  const events = historyAvailable
    ? linearHistoryEvents(historyNodes, next && oldest ? oldest : -Infinity, window ? Number(window[1]) : Infinity)
    : []
  const olderActivity = next && oldest > 0 ? issueActivityCursor('linear1:' + oldest + ':' + next) || next : next
  const text = linearText(issue)
  const textAuthority = issueAuthority(repository, number, data, 'text')
  const assignee = linearAssignee(issue.assignee ?? undefined)
  const labelNames = row.labels.map(label => label.name.toLowerCase())
  const labelScopes = (issue.labels?.nodes ?? []).slice(0, 30).flatMap(label => typeof label?.name === 'string'
    ? [label.team === null ? 'Workspace' : label.team?.key === repository.team ? repository.team : ''] : [])
  return {
    ...row,
    assignees: assignee ? [assignee.name] : row.assignees,
    labels: row.labels.map((label, index) => ({
      ...label, scope: labelNames.indexOf(label.name.toLowerCase()) === labelNames.lastIndexOf(label.name.toLowerCase())
        ? '' : labelScopes[index],
    })),
    dateLabel: row.created ? dateLabel.format(row.created) : '', description: issue.description?.slice(0, 65_536) ?? '',
    commentScope: issueAuthority(repository, number, data, 'comment')?.scope ?? '',
    canEditLabels: Boolean(issueAuthority(repository, number, data, 'labels')),
    canEditAssignees: (Boolean(assignee) || issue.assignee === null) && Boolean(issueAuthority(repository, number, data, 'assignees')),
    statusAuthority: linearStatusAuthority(repository, number, data),
    editableText: text && textAuthority ? { ...text, scope: textAuthority.scope } : null,
    activity: [...activity, ...events].sort((a, b) => a.at - b.at),
    reactions: linearReactionBar(issue, reactionAuthority), activityAvailable: Array.isArray(nodes) || historyAvailable,
    activityDegraded: Boolean((!before || window) && !historyAvailable) || !Array.isArray(nodes),
    activityLimited: history?.pageInfo?.hasPreviousPage === true,
    commentTotal: activity.length, olderActivity,
    newerActivity: '', commentPage: 0, moreComments: false,
    relatedRequests: linearRelatedRequests(issue.attachments), relatedRequestsIncomplete: issue.attachments?.pageInfo?.hasNextPage === true,
  }
}
