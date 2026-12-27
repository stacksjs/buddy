import { strict as assert } from 'node:assert'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { Database } from 'bun:sqlite'
import { chromium, webkit } from 'playwright-core'
import { launchBrowser } from './support/browser'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'
import { fixtureGitHubCli } from '../packages/server/test/fixtures/github-cli'

const fixture = mkdtempSync(join(tmpdir(), 'harness-linear-issues-'))
const databasePath = join(fixture, 'workspace.sqlite')
const now = Date.parse('2026-11-27T18:00:00Z')
{
  using db = new Database(databasePath)
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT); CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
}
const linearFolder = join(fixture, 'Field notes')
const forgeFolder = join(fixture, 'Forge notes')
mkdirSync(linearFolder)
mkdirSync(forgeFolder)
for (const args of [['init', '-qb', 'main'], ['remote', 'add', 'origin', 'https://github.com/fixture/notes']]) {
  const result = Bun.spawnSync(['git', ...args], { cwd: forgeFolder })
  assert.ok(result.success, result.stderr.toString())
}
const github = fixtureGitHubCli(fixture, { 'fixture/notes': { bare: join(forgeFolder, '.git') } })
const state = JSON.parse(readFileSync(github.state, 'utf8'))
state.issues = { 'fixture/notes': [{ number: 11, title: 'GitHub marker', state: 'open', html_url: 'https://github.com/fixture/notes/issues/11',
  user: { login: 'fixture-user' }, created_at: '2026-11-20T00:00:00Z', updated_at: '2026-11-22T00:00:00Z' }] }
writeFileSync(github.state, JSON.stringify(state))
const previousPath = process.env.PATH
process.env.PATH = [github.bin, previousPath].join(delimiter)
const secret = 'lin_api_fixtureCredential573'
const credentialFile = join(fixture, 'linear-key')
writeFileSync(credentialFile, secret + '\n', { mode: 0o600 })
const previousFetch = globalThis.fetch
const address = 'https://linear.app/atlas/issue/ENG-42/restore-the-marker'
const source = 'linear:linear.app/atlas/eng'
const viewerId = 'a7c8d3e3-3bbc-41dc-96e4-210ec153fd94'
const alternateViewerId = 'a7c8d3e3-3bbc-41dc-96e4-210ec153fd95'
let viewer = { id: viewerId, displayName: 'Riley' }
const states = [
  { id: '29f26ce1-0b18-4d25-9f4e-588179c7d000', name: 'Shipped', type: 'completed', position: 0 },
  { id: '29f26ce1-0b18-4d25-9f4e-588179c7d001', name: 'In progress', type: 'started', position: 0 },
  { id: '29f26ce1-0b18-4d25-9f4e-588179c7d002', name: 'Ready', type: 'unstarted', position: 10 },
  { id: '29f26ce1-0b18-4d25-9f4e-588179c7d003', name: 'Backlog', type: 'backlog', position: 0 },
  { id: '29f26ce1-0b18-4d25-9f4e-588179c7d004', name: 'Triage', type: 'triage', position: 30 },
  { id: '29f26ce1-0b18-4d25-9f4e-588179c7d005', name: 'Canceled', type: 'canceled', position: 0 },
].map(state => ({ ...state, team: { key: 'ENG' } }))
const labels = [
  { name: 'Trace', team: { key: 'ENG' } },
  { name: 'Field Review', team: { key: 'ENG' } },
  { name: 'Field Review', team: null },
  { name: 'Outside change', team: null },
  { name: 'Race label', team: null },
].map((label, index) => ({ ...label, id: 'c7f26ce1-0b18-4d25-9f4e-588179c7d00' + index, color: '#123456' }))
const [trace, teamReview, workspaceReview, outside, race] = labels as [typeof labels[number], typeof labels[number], typeof labels[number], typeof labels[number], typeof labels[number]]
const originalAssignee = { id: viewerId, displayName: 'Riley', name: 'Riley Field', email: 'riley@example.test' }
const targetAssignee = { id: '9caba813-1ecf-437a-93bb-debbaa1decad', displayName: 'Morgan', name: 'Morgan Vale', email: 'morgan@example.test' }
const secondAssignee = { id: '9caba813-1ecf-437a-93bb-debbaa1decae', displayName: 'Morgan', name: 'Morgan Park', email: 'park@example.test' }
const teamMembers = [originalAssignee, targetAssignee, secondAssignee]
const issue = { id: 'a7c8d3e3-3bbc-41dc-96e4-210ec153fd96', identifier: 'ENG-42', number: 42, title: 'Restore the Linear marker', url: address,
  createdAt: '2026-11-12T00:00:00Z', updatedAt: '2026-11-26T00:00:00Z', state: states[1]!,
  team: { key: 'ENG', states: { nodes: states, pageInfo: { hasNextPage: false } } }, creator: { displayName: 'Kara' }, assignee: originalAssignee as typeof originalAssignee | null,
  labels: { nodes: [trace], pageInfo: { hasNextPage: false } }, description: 'Mirror the **field marker** before publishing.' as string | null }
const attachments = [
  { url: 'https://github.com/fixture/notes/pull/17?notification_referrer_id=private', title: 'Publish the field notes', metadata: { status: 'merged' } },
  { url: 'https://github.com/fixture/notes/pull/17#discussion_r42', title: 'Duplicate pull request', metadata: null },
  { url: 'https://gitlab.com/field/tools/notes/-/merge_requests/22', title: 'Check the restored marker', metadata: { status: 'open', draft: true } },
  { url: 'https://github.com/fixture/notes/pull/19', title: 'Superseded changes', metadata: { status: 'closed' } },
  { url: 'https://gitlab.com/field/tools/notes/-/merge_requests/23', title: 'Compare the published marker', metadata: null },
  { url: 'https://github.com/fixture/notes/issues/17', title: 'Issue attachment', metadata: null },
  { url: 'https://github.com@fixture.invalid/fixture/notes/pull/17', title: 'Wrong host', metadata: null },
]
const history = [
  { createdAt: '2026-11-13T18:00:00Z', actor: originalAssignee, toTitle: 'Restore the Linear marker' },
  { createdAt: '2026-11-14T00:00:00Z', actor: originalAssignee, fromState: states[3], toState: states[1] },
  { createdAt: '2026-11-15T18:00:00Z', actor: null, botActor: { userDisplayName: 'Release bot' },
    fromState: states[1], toState: states[0], addedLabels: [trace], fromAssignee: originalAssignee, toAssignee: targetAssignee },
  { createdAt: '2026-11-16T18:00:00Z', actor: targetAssignee, fromState: states[0], toState: states[1], removedLabels: [trace] },
].map((entry, index) => ({ ...entry, id: 'a7c8d3e3-3bbc-41dc-96e4-210ec153fda' + index }))
let denyHistory = false
let wrongHistoryIssue = false
const teamId = 'a7c8d3e3-3bbc-41dc-96e4-210ec153fd97'
const markdownTemplate = 'a7c8d3e3-3bbc-41dc-96e4-210ec153fd98'
const formTemplate = 'a7c8d3e3-3bbc-41dc-96e4-210ec153fd99'
let createdIssue: (Omit<typeof issue, 'creator'> & { creator: typeof viewer }) | undefined
let createDenied = false
let loseCreateResponse = false
let hideCreated = false
let createAttempts = 0
const queries: Record<string, unknown>[] = []
let rejected = false
let wrongOrganization = false
let denyStatus = false
let loseStatusResponse = false
let statusBeforeLostResponse: typeof issue.state | undefined
let statusChangeOnPreflight: typeof issue.state | undefined
let statusAuthorityReads = 0
let statusAttempts = 0
const statusWrites: string[] = []
let denyLabels = false
let loseLabelResponse = false
let labelSnapshot: typeof labels | null = null
let labelRace: typeof labels[number] | null = null
let labelAttempts = 0
const labelWrites: { addedLabelIds: string[], removedLabelIds: string[] }[] = []
let denyAssignee = false
let inactiveAssigneeId = ''
let loseAssigneeResponse = false
let assigneeSnapshot: typeof issue.assignee | undefined
let assigneeChangeOnPreflight: typeof issue.assignee | undefined
let assigneeAuthorityReads = 0
let assigneeAttempts = 0
const assigneeWrites: (string | null)[] = []
let denyText = false
let loseTextResponse = false
let hideSavedDescription = false
let titleChangeOnPreflight = ''
let textAuthorityReads = 0
let textAttempts = 0
const textWrites: Array<Record<string, string>> = []
const originalDescription = issue.description
let denyComment = false
let loseCommentResponse = false
let partialCommentResponse = false
let hideRecoveredComment = false
let commentWrites = 0
let commentAttempts = 0
const fixtureCommentId = '9caba813-1ecf-437a-93bb-debbaa1decac'
type FakeReaction = { id: string, emoji: string, user: { id: string, displayName?: string } }
const issueReactions: FakeReaction[] = [{ id: '4323a3e3-3bbc-41dc-96e4-210ec153fd96', emoji: '+1', user: { id: targetAssignee.id, displayName: targetAssignee.displayName } }]
const commentReactions: FakeReaction[] = []
let denyReaction = false
let flipCommentSubject = false
let loseReactionResponse = false
let hideCommentReaction = false
let reactionAttempts = 0
const comments = new Map<string, { id: string, body: string, issue: typeof issue, user: typeof viewer, createdAt: string }>()
globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
  if (String(input) !== 'https://api.linear.app/graphql') return previousFetch(input, init)
  assert.equal(new Headers(init?.headers).get('authorization'), secret)
  assert.equal(init?.redirect, 'error')
  const { query, variables } = JSON.parse(String(init?.body))
  queries.push(variables)
  if (rejected) return Response.json({ errors: [{ message: secret }] }, { status: 403 })
  const organization = { urlKey: wrongOrganization ? 'another-workspace' : 'atlas' }
  if (query.includes('HarnessLinearViewer')) return Response.json({ data: { organization, viewer } })
  if (query.includes('query HarnessLinearCreateAuthority(')) {
    assert.equal(variables.team, 'ENG')
    return Response.json({ data: { organization, viewer, teams: { nodes: [{ id: teamId, key: 'ENG', archivedAt: null }] } } })
  }
  if (query.includes('query HarnessLinearCreateChoices(')) {
    assert.equal(variables.team, 'ENG')
    assert.deepEqual(variables.members.active, { eq: true })
    const onlyLabels: string[] | undefined = variables.labels.id?.in
    const onlyMembers: string[] | undefined = variables.members.id?.in
    const pageInfo = { hasNextPage: false }
    const templates = [
      { id: markdownTemplate, type: 'issue', name: 'Field report', content: 'Keep the **field notes**.', hasFormFields: false,
        templateData: { title: 'Reconnect the marker', labelIds: [workspaceReview.id], assigneeId: secondAssignee.id } },
      { id: formTemplate, type: 'issue', name: 'Detailed report', hasFormFields: true, templateData: {} },
    ]
    return Response.json({ data: { organization, viewer, teams: { nodes: [{
      id: teamId, key: 'ENG', templates: { nodes: templates },
      members: { nodes: teamMembers.filter(member => !onlyMembers || onlyMembers.includes(member.id)), pageInfo },
    }] }, issueLabels: { nodes: labels.filter(label => !onlyLabels || onlyLabels.includes(label.id)), pageInfo } } })
  }
  if (query.includes('mutation HarnessLinearIssueCreate')) {
    createAttempts++
    if (createDenied) return Response.json({ errors: [{ path: ['issueCreate'], extensions: { code: 'FORBIDDEN' } }] })
    const { id, title, teamId: submittedTeam, description, assigneeId, labelIds } = variables.input
    assert.equal(submittedTeam, teamId)
    assert.match(id, /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/u)
    assert.equal(createdIssue, undefined, 'one mutation created the issue')
    assert.ok(!description.includes('harness:issue-create'))
    assert.deepEqual(labelIds, [workspaceReview.id])
    assert.equal(assigneeId, secondAssignee.id)
    createdIssue = {
      ...issue, id, title, number: 70, identifier: 'ENG-70', url: 'https://linear.app/atlas/issue/ENG-70/reconnect-the-marker',
      updatedAt: new Date(now).toISOString(), createdAt: new Date(now).toISOString(),
      description, labels: { nodes: [workspaceReview], pageInfo: { hasNextPage: false } }, assignee: secondAssignee, creator: { ...viewer },
    }
    if (loseCreateResponse) throw new Error('fixture lost response after issue creation')
    return Response.json({ data: { issueCreate: { success: true, issue: createdIssue } } })
  }
  if (query.includes('query HarnessLinearCreatedIssue(')) {
    const found = !hideCreated && createdIssue?.id === variables.id ? createdIssue : null
    return Response.json({ data: { organization, issue: found } })
  }
  if (query.includes('query HarnessLinearStatusAuthority(')) {
    assert.equal(variables.id, 'ENG-42')
    if (++statusAuthorityReads === 2 && statusChangeOnPreflight) {
      issue.state = statusChangeOnPreflight
      statusChangeOnPreflight = undefined
    }
    return Response.json({ data: { organization, viewer, issue: { ...issue, state: statusBeforeLostResponse ?? issue.state } } })
  }
  if (query.includes('mutation HarnessLinearStatusUpdate')) {
    statusAttempts++
    assert.equal(variables.id, issue.id)
    assert.deepEqual(Object.keys(variables.input), ['stateId'])
    if (denyStatus) return Response.json({ errors: [{ path: ['issueUpdate'], extensions: { code: 'FORBIDDEN' } }] })
    const target = states.find(state => state.id === variables.input.stateId)
    assert.ok(target)
    if (loseStatusResponse) statusBeforeLostResponse = issue.state
    issue.state = target
    statusWrites.push(target.name)
    if (loseStatusResponse) throw new Error('fixture lost the Linear status response')
    return Response.json({ data: { issueUpdate: { success: true } } })
  }
  if (query.includes('query HarnessLinearLabelAuthority(')) {
    assert.equal(variables.id, 'ENG-42')
    assert.match(query, /includeArchived: true/u)
    return Response.json({ data: { organization, viewer, issue: { ...issue,
      labels: { ...issue.labels, nodes: labelSnapshot ?? issue.labels.nodes },
    } } })
  }
  if (query.includes('query HarnessLinearLabelCatalog(')) {
    assert.deepEqual(variables.filter.or, [{ team: { key: { eq: 'ENG' } } }, { team: { null: true } }])
    assert.deepEqual(variables.filter.isGroup, { eq: false })
    const search = variables.filter.name?.containsIgnoreCase?.toLowerCase() ?? ''
    return Response.json({ data: { organization, viewer, issueLabels: {
      nodes: labels.filter(label => label.name.toLowerCase().includes(search)),
      pageInfo: { hasNextPage: false },
    } } })
  }
  if (query.includes('mutation HarnessLinearLabelUpdate')) {
    labelAttempts++
    assert.equal(variables.id, issue.id)
    assert.deepEqual(Object.keys(variables.input).sort(), ['addedLabelIds', 'removedLabelIds'])
    if (denyLabels) return Response.json({ errors: [{ path: ['issueUpdate'], extensions: { code: 'FORBIDDEN' } }] })
    const input = variables.input as typeof labelWrites[number]
    if (labelRace) issue.labels.nodes.push(labelRace)
    if (loseLabelResponse) labelSnapshot = issue.labels.nodes.slice()
    const current = new Set(issue.labels.nodes.map(label => label.id))
    for (const id of input.removedLabelIds) current.delete(id)
    for (const id of input.addedLabelIds) current.add(id)
    issue.labels.nodes = labels.filter(label => current.has(label.id))
    labelWrites.push(input)
    if (loseLabelResponse) throw new Error('fixture lost the Linear label response')
    return Response.json({ data: { issueUpdate: { success: true } } })
  }
  if (query.includes('query HarnessLinearAssigneeAuthority(')) {
    assert.equal(variables.id, 'ENG-42')
    if (++assigneeAuthorityReads === 2 && assigneeChangeOnPreflight !== undefined) {
      issue.assignee = assigneeChangeOnPreflight
      assigneeChangeOnPreflight = undefined
    }
    return Response.json({ data: { organization, viewer, issue: { ...issue,
      assignee: assigneeSnapshot === undefined ? issue.assignee : assigneeSnapshot,
    } } })
  }
  if (query.includes('query HarnessLinearAssigneeCatalog(')) {
    assert.equal(variables.team, 'ENG')
    assert.match(query, /members\(first: 100, filter: \$filter\)/u)
    assert.deepEqual(variables.filter.active, { eq: true })
    const needle = variables.filter.or?.[0]?.displayName?.containsIgnoreCase?.toLowerCase()
    const candidate = variables.filter.id?.eq
    const members = candidate ? teamMembers.filter(member => member.id === candidate) : needle
      ? teamMembers.filter(member => [member.displayName, member.name, member.email].some(value => value.toLowerCase().includes(needle)))
      : [originalAssignee, targetAssignee]
    return Response.json({ data: { organization, viewer, teams: { nodes: [{
      key: 'ENG', members: {
        nodes: members.filter(member => member.id !== inactiveAssigneeId),
        pageInfo: { hasNextPage: !needle && !candidate },
      },
    }] } } })
  }
  if (query.includes('mutation HarnessLinearAssigneeUpdate')) {
    assigneeAttempts++
    assert.equal(variables.id, issue.id)
    assert.deepEqual(Object.keys(variables.input), ['assigneeId'])
    if (denyAssignee) return Response.json({ errors: [{ path: ['issueUpdate'], extensions: { code: 'FORBIDDEN' } }] })
    const id = variables.input.assigneeId
    const assignee = teamMembers.find(member => member.id === id)
    assert.ok(assignee || id === null)
    if (loseAssigneeResponse) assigneeSnapshot = issue.assignee
    issue.assignee = assignee ?? null
    assigneeWrites.push(id)
    if (loseAssigneeResponse) throw new Error('fixture lost the Linear assignment response')
    return Response.json({ data: { issueUpdate: { success: true } } })
  }
  if (query.includes('mutation HarnessLinearIssueUpdate')) {
    textAttempts++
    assert.equal(variables.id, issue.id)
    assert.equal(Object.keys(variables.input).length, 1)
    if (denyText) return Response.json({ errors: [{ path: ['issueUpdate'], extensions: { code: 'FORBIDDEN' } }] })
    if (typeof variables.input.title === 'string') issue.title = variables.input.title
    else {
      assert.equal(typeof variables.input.description, 'string')
      issue.description = variables.input.description || null
    }
    textWrites.push(variables.input)
    if (loseTextResponse) throw new Error('fixture lost the Linear issue update response')
    return Response.json({ data: { issueUpdate: { success: true, issue } } })
  }
  if (query.includes('query HarnessLinearTextAuthority(')) {
    assert.equal(variables.id, 'ENG-42')
    if (++textAuthorityReads === 2 && titleChangeOnPreflight) {
      issue.title = titleChangeOnPreflight
      titleChangeOnPreflight = ''
    }
    return Response.json({ data: { organization, viewer, issue: {
      ...issue, description: hideSavedDescription ? originalDescription : issue.description,
    } } })
  }
  if (query.includes('mutation HarnessLinearCommentCreate')) {
    commentAttempts++
    if (denyComment) return Response.json({ errors: [{ extensions: { code: 'FORBIDDEN' } }] })
    const { id, issueId, body } = variables.input
    assert.equal(issueId, issue.id)
    assert.match(id, /^[a-f0-9-]{36}$/u)
    assert.ok(!comments.has(id), 'duplicate Linear comment submission')
    assert.ok(!body.includes('harness:issue-comment'))
    const comment = { id, body, issue, user: viewer, createdAt: new Date(now).toISOString() }
    comments.set(id, comment)
    commentWrites++
    if (loseCommentResponse) throw new Error('fixture lost response after Linear committed the comment')
    if (partialCommentResponse) return Response.json({
      data: { commentCreate: { success: true } },
      errors: [{ path: ['commentCreate', 'comment', 'user'], extensions: { code: 'FORBIDDEN' } }],
    })
    return Response.json({ data: { commentCreate: { success: true, comment } } })
  }
  if (query.includes('query HarnessLinearComment(')) {
    const comment = hideRecoveredComment ? undefined : comments.get(variables.id)
    if (!comment) return Response.json({ errors: [{ message: 'Fixture comment is not visible yet' }] })
    return Response.json({ data: { organization, viewer, comment } })
  }
  if (query.includes('query HarnessLinearCommentAuthority(')) {
    assert.equal(variables.id, 'ENG-42')
    return Response.json({ data: { organization, viewer, issue } })
  }
  if (query.includes('query HarnessLinearReactionAuthority(')) {
    assert.equal(variables.id, 'ENG-42')
    return Response.json({ data: { organization, viewer, issue: { ...issue, reactions: issueReactions } } })
  }
  if (query.includes('query HarnessLinearCommentReaction(')) {
    assert.equal(variables.id, fixtureCommentId)
    return Response.json({ data: { organization, viewer, comment: {
      id: fixtureCommentId, issue: { id: flipCommentSubject ? 'different-issue' : issue.id },
      reactions: hideCommentReaction ? [] : commentReactions,
    } } })
  }
  if (query.includes('mutation HarnessLinearReactionCreate(')) {
    reactionAttempts++
    if (denyReaction) return Response.json({ errors: [{ path: ['reactionCreate'], extensions: { code: 'FORBIDDEN' } }] })
    const { emoji, issueId, commentId } = variables.input
    const rows = issueId ? issueReactions : commentReactions
    if (issueId) assert.deepEqual(variables.input, { emoji: '👍', issueId: issue.id })
    else assert.deepEqual(variables.input, { emoji: '🚀', commentId: fixtureCommentId })
    assert.ok(!rows.some(reaction => reaction.user.id === viewer.id), 'the fixture should receive one add')
    rows.push({ id: crypto.randomUUID(), emoji: emoji === '👍' ? '+1' : 'rocket', user: { id: viewer.id } })
    if (loseReactionResponse) throw new Error('fixture lost the Linear reaction response')
    return Response.json({ data: { reactionCreate: { success: true } } })
  }
  if (query.includes('mutation HarnessLinearReactionDelete(')) {
    reactionAttempts++
    const rows = issueReactions.some(reaction => reaction.id === variables.id) ? issueReactions : commentReactions
    const found = rows.findIndex(reaction => reaction.id === variables.id && reaction.user.id === viewer.id)
    assert.ok(found >= 0, 'only the viewer’s reaction can be removed')
    rows.splice(found, 1)
    return Response.json({ data: { reactionDelete: { success: true } } })
  }
  if (query.includes('query HarnessLinearIssueHistory(')) {
    assert.match(query, /history\(last: 100, orderBy: createdAt\)/u)
    if (denyHistory) return Response.json({ errors: [{ path: ['issue', 'history'], message: secret }] })
    if (variables.id === 'ENG-70' && createdIssue)
      return Response.json({ data: { organization, issue: { ...createdIssue, history: { nodes: [] } } } })
    assert.equal(variables.id, 'ENG-42')
    return Response.json({ data: { organization, issue: { ...issue,
      id: wrongHistoryIssue ? 'different-issue' : issue.id,
      history: { nodes: [...history, history[2]], pageInfo: { hasPreviousPage: true } },
    } } })
  }
  if (query.includes('HarnessLinearIssues')) {
    assert.equal(variables.filter.team.key.eq, 'ENG')
    const issueRows = variables.after ? [issue, ...(createdIssue ? [createdIssue] : [])] : [{ ...issue, identifier: 'OPS-42', team: { key: 'OPS' }, url: 'https://linear.app/atlas/issue/OPS-42' }]
    return Response.json({ data: { organization, issues: { nodes: issueRows,
      pageInfo: { hasNextPage: !variables.after, endCursor: 'more' } } } })
  }
  if (variables.id === 'ENG-70' && createdIssue)
    return Response.json({ data: { organization, viewer, issue: { ...createdIssue, comments: { nodes: [], pageInfo: { hasPreviousPage: false } } } } })
  assert.equal(variables.id, 'ENG-42')
  assert.match(query, /attachments\(first: 50\)/u)
  const older = variables.before === 'previous'
  return Response.json({ data: { organization, viewer, issue: { ...issue, reactions: issueReactions, attachments: { nodes: attachments, pageInfo: { hasNextPage: true } }, comments: { nodes: [{
    id: fixtureCommentId, reactions: commentReactions, createdAt: older ? '2026-11-12T00:00:00Z' : '2026-11-14T00:00:00Z',
    body: older ? 'Earlier Linear note.' : 'Latest **Linear note**.', user: { displayName: 'Riley' },
  }, ...(older || hideRecoveredComment ? [] : comments.values())], pageInfo: { hasPreviousPage: !older, startCursor: 'previous' } } } } })
}, { preconnect: previousFetch.preconnect })
const oldBindings = process.env.HARNESS_LINEAR_TEAMS
const startHost = (port = 0) => serve({ port, databasePath, resolveDriver: kind => ({
  kind,
  async probe() { return { status: 'ready' } },
  async create() { return {
    async *startTurn() {
      yield { type: 'assistant-delta', text: 'Linear context reached the fixture provider.' } as const
      yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 } as const
    },
    async stop() {},
    async respondApproval() {},
    async interrupt() {},
  } },
}) })
let host = await startHost()
const engine = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const colorScheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
const browser = await launchBrowser(engine)
try {
  for (const path of [linearFolder, forgeFolder])
    await host.engine.dispatch({ id: path, at: now, command: { type: 'workspace.register', path, trusted: true } })
  const project = host.engine.current.workspaces.get(derivedId(linearFolder))!
  assert.ok(project?.trusted)
  process.env.HARNESS_LINEAR_TEAMS = JSON.stringify([{
    profileId: project.profileId, workspaceId: project.id, organization: 'atlas', team: 'ENG', credentialFile,
  }])
  const url = 'http://127.0.0.1:' + host.server.port
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme, reducedMotion: 'reduce' })
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.clock.setFixedTime(now)
  await page.goto(url + '/issues')
  const rows = page.locator('[data-issue-row]')
  assert.match(await rows.first().innerText(), /Restore the Linear marker/u)
  await page.goto(url + '/issues?sort=created')
  assert.match(await rows.first().innerText(), /GitHub marker/u)
  await page.goto(url + '/issues?' + new URLSearchParams({ repository: source, q: 'ENG-42', involvement: 'assigned', label: 'Trace', assignee: 'riley@example.test' }))
  assert.match(await rows.first().innerText(), /ENG-42/u)
  assert.ok(queries.some(query => String(JSON.stringify(query.filter)).includes(viewerId) && String(JSON.stringify(query.filter)).includes('riley@example.test')))
  await rows.filter({ hasText: 'Restore the Linear marker' }).click()
  await page.getByText('In progress', { exact: true }).waitFor()
  assert.equal(await page.getByRole('link', { name: 'View on Linear' }).getAttribute('href'), address)
  await page.getByText('field marker', { exact: true }).waitFor()
  await page.getByText('Linear note', { exact: true }).waitFor()
  const related = page.getByRole('region', { name: 'Linked pull requests' })
  const merged = related.getByRole('link', { name: /Publish the field notes/u })
  await merged.waitFor()
  assert.equal(await merged.getAttribute('href'), 'https://github.com/fixture/notes/pull/17')
  assert.equal(await merged.getAttribute('rel'), 'noreferrer')
  assert.equal(await related.getByRole('link', { name: /Check the restored marker/u }).getAttribute('href'),
    'https://gitlab.com/field/tools/notes/-/merge_requests/22')
  assert.equal(await related.getByRole('link').count(), 4)
  assert.deepEqual(await related.locator('[data-issue-pull-state]').allTextContents(), ['Merged', 'Draft', 'Closed', 'Open'])
  assert.ok(await related.getByRole('status').isVisible())
  const disclosure = related.locator('summary')
  await disclosure.focus()
  await disclosure.press('Enter')
  assert.equal(await merged.isVisible(), false)
  await disclosure.press('Enter')
  assert.ok(await merged.isVisible())
  const timeline = page.locator('[data-issue-activity-rows]')
  const activityText = async () => (await timeline.innerText()).replace(/\s+/gu, ' ')
  assert.match(await activityText(), /Latest Linear note.*changed status to In progress.*Release bot closed the issue as Shipped.*added label Trace.*unassigned Riley.*assigned Morgan.*reopened the issue as In progress.*removed label Trace/u)
  assert.equal(await timeline.getByText('added label Trace', { exact: true }).count(), 1)
  assert.equal(await timeline.getByText('renamed the issue to Restore the Linear marker', { exact: true }).count(), 0)
  assert.ok(await page.getByText('Open this issue in Linear to see its full change history.').isVisible())
  await page.getByRole('link', { name: 'Older activity' }).click()
  const olderUrl = page.url()
  await page.getByText('Earlier Linear note.', { exact: true }).waitFor()
  assert.match(await activityText(), /Earlier Linear note.*renamed the issue to Restore the Linear marker/u)
  assert.equal(await timeline.getByText('changed status to In progress', { exact: true }).count(), 0)
  const legacy = new URL(olderUrl)
  legacy.searchParams.set('activityBefore', 'previous')
  await page.goto(legacy.href)
  await page.getByText('Earlier Linear note.', { exact: true }).waitFor()
  assert.equal(await timeline.locator('[data-issue-event]').count(), 0)
  await page.getByRole('link', { name: 'Latest activity' }).click()
  await page.getByRole('button', { name: 'Post comment' }).waitFor()
  for (const mode of ['denied', 'wrong-issue']) {
    denyHistory = mode === 'denied'
    wrongHistoryIssue = mode === 'wrong-issue'
    await page.reload()
    await page.getByText('Some Linear activity could not load. Refresh to try again.').waitFor()
    assert.equal(await timeline.locator('[data-issue-event]').count(), 0)
    assert.ok(await timeline.getByText('Linear note', { exact: true }).isVisible())
    assert.ok(!(await page.content()).includes(secret))
  }
  denyHistory = false
  wrongHistoryIssue = false
  await page.reload()
  const issueBar = page.getByRole('form', { name: 'Issue reactions', exact: true })
  const commentBar = page.getByRole('form', { name: 'Comment ' + fixtureCommentId + ' reactions', exact: true })
  const reviewReaction = async (bar: typeof issueBar, reaction: string) => bar.evaluate((element: HTMLFormElement, value) => {
    const form = new URLSearchParams(Array.from(new FormData(element), ([key, item]) => [key, String(item)]))
    form.set('reaction', value)
    return { url: element.action, form: form.toString() }
  }, reaction)
  const postReaction = ({ url: action, form }: { url: string, form: string }) => page.request.post(action, {
    data: form, headers: { Origin: url, 'Content-Type': 'application/x-www-form-urlencoded' }, maxRedirects: 0,
  })
  const issueAdd = await reviewReaction(issueBar, 'add:THUMBS_UP')
  const secondAdd = new URLSearchParams(issueAdd.form)
  secondAdd.set('intent', crypto.randomUUID())
  const concurrent = await Promise.all([postReaction(issueAdd), postReaction({ ...issueAdd, form: secondAdd.toString() })])
  assert.deepEqual(concurrent.map(result => result.status()), [303, 303])
  assert.equal(reactionAttempts, 1)
  await page.reload()
  const removeMine = issueBar.getByRole('button', { name: 'Remove Thumbs up reaction, 2', exact: true })
  await removeMine.waitFor()
  assert.equal(await removeMine.getAttribute('aria-pressed'), 'true')
  assert.equal(await removeMine.getAttribute('title'), 'You, Morgan')
  await removeMine.click()
  await issueBar.getByRole('button', { name: 'Add Thumbs up reaction, 1', exact: true }).waitFor()
  assert.equal(issueReactions.length, 1)
  const rocket = await reviewReaction(commentBar, 'add:ROCKET')
  const invalidSubject = new URLSearchParams(rocket.form)
  invalidSubject.set('subject', issue.id)
  assert.equal((await postReaction({ ...rocket, form: invalidSubject.toString() })).status(), 409)
  flipCommentSubject = true
  assert.equal((await postReaction(rocket)).status(), 409)
  flipCommentSubject = false
  assert.equal(reactionAttempts, 2)
  denyReaction = true
  assert.equal((await postReaction(rocket)).status(), 403)
  denyReaction = false
  loseReactionResponse = true
  hideCommentReaction = true
  await commentBar.getByText('Add reaction', { exact: true }).click()
  const reactionFolder = process.env.HARNESS_SCREENSHOT_DIR
  if (reactionFolder) {
    mkdirSync(reactionFolder, { recursive: true })
    for (const [width, height] of [[1440, 900], [1280, 800], [1024, 768], [820, 1180], [390, 844], [360, 800]]) {
      await page.setViewportSize({ width, height })
      await commentBar.evaluate(element => element.scrollIntoView({ block: 'center' }))
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      await page.screenshot({ path: join(reactionFolder, 'linear-reactions-' + width + 'x' + height + '.png') })
    }
  }
  await commentBar.getByRole('button', { name: 'Add Rocket reaction', exact: true }).click()
  const recovery = page.getByRole('form', { name: 'Check Linear reaction' })
  await recovery.getByRole('button', { name: 'Check Linear', exact: true }).waitFor()
  const retry = await reviewReaction(recovery, 'add:ROCKET')
  const restartPort = host.server.port
  host.stop()
  host = await startHost(restartPort)
  viewer = { ...viewer, id: alternateViewerId }
  assert.equal((await postReaction(retry)).status(), 409)
  viewer = { ...viewer, id: viewerId }
  hideCommentReaction = false
  await recovery.getByRole('button', { name: 'Check Linear', exact: true }).click()
  const removeRocket = commentBar.getByRole('button', { name: 'Remove Rocket reaction, 1', exact: true })
  await removeRocket.waitFor()
  assert.match(new URL(page.url()).hash, new RegExp(fixtureCommentId, 'u'))
  assert.equal((await postReaction(retry)).status(), 303)
  assert.equal(reactionAttempts, 4)
  await removeRocket.click()
  await commentBar.getByText('Add reaction', { exact: true }).waitFor()
  assert.equal(commentReactions.length, 0)
  assert.equal(reactionAttempts, 5)
  loseReactionResponse = false
  await page.goto(page.url().split('#')[0]!)
  const draft = page.getByRole('link', { name: 'Open as draft' })
  const draftLink = new URL((await draft.getAttribute('href'))!, url)
  assert.equal(draftLink.searchParams.get('issue'), address)
  const matched = await page.request.get(url + '/prompt-link/project?' + new URLSearchParams({ repo: source, profile: String(project.profileId) }))
  assert.equal((await matched.json()).project.id, project.id)
  const selectedUrl = page.url()
  const destination = process.env.HARNESS_SCREENSHOT_DIR
  if (destination) mkdirSync(destination, { recursive: true })
  for (const [width, height] of [[1440, 900], [1280, 800], [1024, 768], [820, 1180], [390, 844], [360, 800]]) {
    await page.setViewportSize({ width, height })
    assert.ok(await draft.isVisible())
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    if (destination) {
      await page.screenshot({ path: join(destination, 'linear-' + width + 'x' + height + '.png') })
      await related.evaluate(element => element.scrollIntoView({ block: 'center' }))
      await page.screenshot({ path: join(destination, 'linear-linked-pulls-' + width + 'x' + height + '.png') })
    }
  }
  await host.engine.dispatch({ id: 'linear-duplicate-pull-thread', at: now, command: {
    type: 'session.create', workspaceId: project.id, driverKind: 'codex',
    issue: { tracker: 'linear', host: 'linear.app', repository: 'atlas/eng', number: 42 },
  } })
  await host.engine.dispatchInternal({ id: 'linear-duplicate-pull-link', at: now, command: {
    type: 'thread.pull-request.link', sessionId: derivedId('linear-duplicate-pull-thread'),
    pullRequest: { repository: 'fixture/notes', number: 17, repositoryKey: 'github.com/fixture/notes' },
  } })
  await page.reload()
  await merged.waitFor()
  assert.equal(await related.getByRole('link').count(), 4)
  assert.equal(new URL((await merged.getAttribute('href'))!, url).searchParams.get('selectedUrl'), 'https://github.com/fixture/notes/pull/17')
  assert.equal(await related.getByText('Merged', { exact: true }).count(), 1)
  const form = page.getByRole('form', { name: 'Issue comment' })
  const input = form.getByRole('textbox', { name: 'Add a comment' })
  await input.fill('Review the **field marker** from Linear.')
  denyComment = true
  await form.getByRole('button', { name: 'Post comment' }).click()
  await form.getByText('This Linear account cannot comment on this issue.', { exact: true }).waitFor()
  assert.equal(await input.inputValue(), 'Review the **field marker** from Linear.')
  assert.equal(commentWrites, 0)
  denyComment = false
  await input.press('Control+Enter')
  await form.getByText('Comment posted to Linear.', { exact: true }).waitFor()
  assert.equal(commentWrites, 1)
  assert.match(new URL(page.url()).hash, /^#issue-comment-[a-f0-9-]{36}$/u)
  await page.locator(new URL(page.url()).hash).getByText('field marker', { exact: true }).waitFor()

  const recoveryBody = 'Keep these **recovery notes**.'
  await input.fill(recoveryBody)
  loseCommentResponse = true
  hideRecoveredComment = true
  const original = {
    intent: await form.locator('[name="intent"]').inputValue(),
    scope: await form.locator('[name="scope"]').inputValue(),
    body: recoveryBody,
  }
  await form.getByRole('button', { name: 'Post comment' }).click()
  await form.getByRole('button', { name: 'Check Linear' }).waitFor()
  assert.ok(await input.evaluate(element => (element as HTMLTextAreaElement).readOnly))
  assert.equal(await input.inputValue(), recoveryBody)
  assert.equal(commentWrites, 2)
  if (destination) await page.screenshot({ path: join(destination, 'linear-comment-pending-360x800.png') })
  const commentAction = new URL((await form.getAttribute('action'))!, url).href
  const port = host.server.port
  host.stop()
  host = await startHost(port)
  loseCommentResponse = false
  hideRecoveredComment = false

  viewer = { id: alternateViewerId, displayName: 'Another account' }
  const crossAccount = await page.request.post(commentAction, { form: original, headers: { Origin: url } })
  assert.equal(crossAccount.status(), 409)
  assert.equal(commentWrites, 2)
  viewer = { id: viewerId, displayName: 'Riley' }
  const conflict = await page.request.post(commentAction, { form: { ...original, body: 'Edited after sending' }, headers: { Origin: url } })
  assert.equal(conflict.status(), 409)
  assert.equal(commentWrites, 2)

  await form.getByRole('button', { name: 'Check Linear' }).click()
  await form.getByText('Comment posted to Linear.', { exact: true }).waitFor()
  assert.equal(new URL(page.url()).hash, '#issue-comment-' + original.intent)
  await page.locator('#issue-comment-' + original.intent).getByText('recovery notes', { exact: true }).waitFor()
  const replay = await page.request.post(commentAction, { form: original, headers: { Origin: url }, maxRedirects: 0 })
  assert.equal(replay.status(), 303)
  assert.equal(commentWrites, 2)
  assert.equal(commentAttempts, 3)
  assert.equal(comments.get(original.intent)?.body, recoveryBody)
  if (destination) await page.screenshot({ path: join(destination, 'linear-comment-recovered-360x800.png') })

  partialCommentResponse = true
  await input.fill('Recover a partial GraphQL reply.')
  await form.getByRole('button', { name: 'Post comment' }).click()
  await form.getByText('Comment posted to Linear.', { exact: true }).waitFor()
  assert.equal(commentWrites, 3)
  assert.equal(commentAttempts, 4)
  await page.locator(new URL(page.url()).hash).getByText('Recover a partial GraphQL reply.', { exact: true }).waitFor()
  partialCommentResponse = false

  const textEditor = page.locator('[data-issue-text-editor]')
  const textField = textEditor.locator('[name="text"]')
  const savedTitle = 'Restore the revised Linear marker'
  await page.getByRole('link', { name: 'Edit title' }).click()
  assert.equal(await textField.inputValue(), issue.title)
  await textField.fill(savedTitle)
  textAuthorityReads = 0
  titleChangeOnPreflight = 'Revised from Linear before save'
  await textEditor.getByRole('button', { name: 'Save' }).click()
  await textEditor.getByText('Revised from Linear before save', { exact: true }).waitFor()
  assert.equal(await textField.inputValue(), savedTitle)
  assert.equal(textAttempts, 0)
  if (destination) await page.screenshot({ path: join(destination, 'linear-title-conflict-360x800.png') })
  await textEditor.getByRole('button', { name: 'Keep my draft' }).click()
  assert.equal(await textField.inputValue(), savedTitle)
  await textEditor.getByRole('button', { name: 'Save' }).click()
  await page.getByRole('heading', { name: savedTitle }).waitFor()
  assert.deepEqual(textWrites, [{ title: savedTitle }])
  assert.equal(issue.description, originalDescription)

  const descriptionDraft = 'A **durable description** with a second paragraph.\n\nKeep the report.'
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.getByRole('link', { name: 'Edit description' }).click()
  await textField.fill(descriptionDraft)
  await textEditor.getByRole('button', { name: 'Preview' }).click()
  await textEditor.getByText('durable description', { exact: true }).waitFor()
  if (destination) await page.screenshot({ path: join(destination, 'linear-description-preview-1280x800.png') })
  await textEditor.getByRole('button', { name: 'Write' }).click()
  assert.equal(await textField.inputValue(), descriptionDraft)
  denyText = true
  await textEditor.getByRole('button', { name: 'Save' }).click()
  await textEditor.getByText('This Linear account cannot edit this issue.', { exact: true }).waitFor()
  assert.equal(await textField.inputValue(), descriptionDraft)
  assert.equal(textWrites.length, 1)
  denyText = false
  await textEditor.getByRole('link', { name: 'Cancel' }).click()

  await page.getByRole('link', { name: 'Edit description' }).click()
  await textField.fill(descriptionDraft)
  const textAction = new URL((await textEditor.getAttribute('action'))!, url).href
  const review = {
    field: 'body', text: descriptionDraft,
    scope: await textEditor.locator('[name="scope"]').inputValue(),
    before: await textEditor.locator('[name="before"]').inputValue(),
    intent: await textEditor.locator('[name="intent"]').inputValue(),
  }
  loseTextResponse = true
  hideSavedDescription = true
  await textEditor.getByRole('button', { name: 'Save' }).click()
  await textEditor.getByRole('button', { name: 'Check Linear' }).waitFor()
  assert.ok(await textField.evaluate(element => (element as HTMLTextAreaElement).readOnly))
  assert.equal(textWrites.length, 2)
  assert.equal(issue.title, savedTitle)
  host.stop()
  host = await startHost(port)
  hideSavedDescription = false
  loseTextResponse = false

  viewer = { id: alternateViewerId, displayName: 'Another account' }
  const wrongTextAccount = await page.request.post(textAction, { form: review, headers: { Origin: url } })
  assert.equal(wrongTextAccount.status(), 409)
  assert.equal(textWrites.length, 2)
  viewer = { id: viewerId, displayName: 'Riley' }
  await textEditor.getByRole('button', { name: 'Check Linear' }).click()
  await page.getByText('Issue text saved on Linear.', { exact: true }).waitFor()
  await page.getByText('durable description', { exact: true }).waitFor()
  const repeatedText = await page.request.post(textAction, { form: review, headers: { Origin: url }, maxRedirects: 0 })
  assert.equal(repeatedText.status(), 303)
  assert.deepEqual(textWrites, [{ title: savedTitle }, { description: descriptionDraft }])
  assert.equal(textAttempts, 3)

  await page.getByRole('link', { name: 'Edit description' }).click()
  await textField.fill('')
  await textEditor.getByRole('button', { name: 'Save' }).click()
  await page.getByText('Issue text saved on Linear.', { exact: true }).waitFor()
  await page.getByRole('link', { name: 'Edit description' }).click()
  assert.equal(await textField.inputValue(), '')
  assert.equal(issue.description, null)
  assert.equal((textWrites.at(-1) as Record<string, string> | undefined)?.description, '')
  await textEditor.getByRole('link', { name: 'Cancel' }).click()

  const statusMenu = page.locator('[data-issue-status-menu]')
  const showStates = () => statusMenu.locator('summary').press('Enter')
  const chooseState = (name: string) => statusMenu.getByRole('button', { name, exact: true }).click()
  await showStates()
  assert.deepEqual(await statusMenu.getByRole('button').allTextContents().then(labels => labels.map(label => label.trim())),
    ['Triage', 'Backlog', 'Ready', 'Shipped', 'Canceled'])
  if (destination) await page.screenshot({ path: join(destination, 'linear-status-menu-1280x800.png') })
  await statusMenu.getByRole('button', { name: 'Ready', exact: true }).press('Escape')
  assert.equal(await statusMenu.evaluate(element => (element as HTMLDetailsElement).open), false)
  assert.ok(await statusMenu.locator('summary').evaluate(element => document.activeElement === element))

  await showStates()
  statusChangeOnPreflight = states[3]
  statusAuthorityReads = 0
  await chooseState('Ready')
  await page.getByText('The issue, project, account, or selection changed.', { exact: false }).waitFor()
  assert.equal(issue.state.name, 'Backlog')
  assert.equal(statusAttempts, 0)

  await showStates()
  denyStatus = true
  await chooseState('Ready')
  await page.getByText('Linear does not allow this issue status change.', { exact: true }).waitFor()
  assert.equal(statusWrites.length, 0)
  denyStatus = false
  await showStates()
  await chooseState('Ready')
  await statusMenu.locator('summary[aria-label="Change issue status, Ready"]').waitFor()
  assert.deepEqual(statusWrites, ['Ready'])

  await page.setViewportSize({ width: 360, height: 800 })
  await showStates()
  const statusForm = statusMenu.getByRole('form', { name: 'New issue status' })
  const statusAction = new URL((await statusForm.getAttribute('action'))!, url).href
  const target = statusForm.getByRole('button', { name: 'Shipped', exact: true })
  const reviewStatus = {
    kind: 'state', choice: (await target.getAttribute('value'))!,
    scope: await statusForm.locator('[name="scope"]').inputValue(),
    revision: await statusForm.locator('[name="revision"]').inputValue(),
    intent: await statusForm.locator('[name="intent"]').inputValue(),
  }
  loseStatusResponse = true
  await target.click()
  const checkStatus = page.getByRole('form', { name: 'Check issue status' }).getByRole('button', { name: 'Check Linear' })
  await checkStatus.waitFor()
  assert.equal(issue.state.name, 'Shipped')
  assert.deepEqual(statusWrites, ['Ready', 'Shipped'])
  if (destination) await page.screenshot({ path: join(destination, 'linear-status-pending-360x800.png') })
  host.stop()
  host = await startHost(port)
  loseStatusResponse = false
  statusBeforeLostResponse = undefined

  viewer = { id: alternateViewerId, displayName: 'Another account' }
  const switchedStatus = await page.request.post(statusAction, { form: reviewStatus, headers: { Origin: url } })
  assert.equal(switchedStatus.status(), 409)
  viewer = { id: viewerId, displayName: 'Riley' }
  const tamperedStatus = await page.request.post(statusAction, {
    form: { ...reviewStatus, choice: states[5]!.id }, headers: { Origin: url },
  })
  assert.equal(tamperedStatus.status(), 409)
  await checkStatus.click()
  await statusMenu.locator('summary[aria-label="Change issue status, Shipped"]').waitFor()
  const statusReplay = await page.request.post(statusAction, { form: reviewStatus, headers: { Origin: url }, maxRedirects: 0 })
  assert.equal(statusReplay.status(), 303)
  assert.deepEqual(statusWrites, ['Ready', 'Shipped'])
  assert.equal(statusAttempts, 3)
  if (destination) await page.screenshot({ path: join(destination, 'linear-status-saved-360x800.png') })
  await showStates()
  await chooseState('In progress')
  await statusMenu.locator('summary[aria-label="Change issue status, In progress"]').waitFor()
  assert.deepEqual(statusWrites, ['Ready', 'Shipped', 'In progress'])

  await page.setViewportSize({ width: 390, height: 844 })
  const changeLabels = page.getByRole('link', { name: 'Change labels', exact: true })
  const labelForm = page.getByRole('form', { name: 'Change labels', exact: true })
  const saveLabels = labelForm.getByRole('button', { name: 'Save labels' })
  const searchLabel = labelForm.getByRole('searchbox', { name: 'Search labels' })
  const searchLabels = labelForm.getByRole('button', { name: 'Search Linear' })
  const choice = (label: typeof trace) => labelForm.locator('input[name="choice"][value="' + label.id + '"]')
  await changeLabels.click()
  await choice(trace).uncheck()
  await choice(teamReview).check()
  await searchLabel.fill('Outside change')
  await searchLabels.click()
  assert.equal(await choice(teamReview).isChecked(), true)
  assert.equal(await choice(trace).isChecked(), false)
  assert.equal(await choice(workspaceReview).count(), 0)
  if (destination) await page.screenshot({ path: join(destination, 'linear-labels-search-390x844.png') })
  issue.labels.nodes.push(outside)
  await saveLabels.click()
  await page.getByText(/changed.*reopen|changed.*review/iu).first().waitFor()
  assert.equal(labelAttempts, 0)
  assert.deepEqual(issue.labels.nodes, [trace, outside])

  await page.goto(selectedUrl)
  await changeLabels.click()
  assert.match(await choice(teamReview).locator('..').innerText(), /Field Review\s+ENG team label/u)
  assert.match(await choice(workspaceReview).locator('..').innerText(), /Field Review\s+Workspace label/u)
  await choice(workspaceReview).check()
  denyLabels = true
  await saveLabels.click()
  await page.getByText('This Linear account cannot edit labels.', { exact: true }).waitFor()
  assert.equal(labelAttempts, 1)
  assert.equal(labelWrites.length, 0)
  denyLabels = false

  await page.goto(selectedUrl)
  await changeLabels.click()
  await choice(trace).uncheck()
  await choice(teamReview).check()
  await choice(workspaceReview).check()
  const labelAction = new URL((await labelForm.getAttribute('action'))!, url).href
  const labelFields = new URLSearchParams({
    kind: 'labels',
    scope: await labelForm.locator('[name="scope"]').inputValue(),
    revision: await labelForm.locator('[name="revision"]').inputValue(),
    intent: await labelForm.locator('[name="intent"]').inputValue(),
  })
  for (const label of [teamReview, workspaceReview, outside]) labelFields.append('choice', label.id)
  if (destination) {
    await page.screenshot({ path: join(destination, 'linear-labels-editor-390x844.png') })
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.screenshot({ path: join(destination, 'linear-labels-editor-1440x900.png') })
    await page.setViewportSize({ width: 390, height: 844 })
  }
  loseLabelResponse = true
  labelRace = race
  await saveLabels.click()
  const checkLabels = page.getByRole('form', { name: 'Recover issue changes' }).getByRole('button', { name: 'Check Linear' })
  await checkLabels.waitFor()
  assert.deepEqual(labelWrites, [{ addedLabelIds: [teamReview.id, workspaceReview.id], removedLabelIds: [trace.id] }])
  assert.deepEqual(issue.labels.nodes, [teamReview, workspaceReview, outside, race])
  host.stop()
  host = await startHost(port)
  labelSnapshot = null
  loseLabelResponse = false
  labelRace = null
  viewer = { ...viewer, id: alternateViewerId }
  const wrongLabelAccount = await page.request.post(labelAction, {
    data: labelFields.toString(), headers: { Origin: url, 'Content-Type': 'application/x-www-form-urlencoded' }, maxRedirects: 0,
  })
  assert.equal(wrongLabelAccount.status(), 409)
  viewer = { ...viewer, id: viewerId }
  await checkLabels.click()
  const visibleLabels = page.locator('[data-issue-label]')
  await visibleLabels.filter({ hasText: /^Race label$/u }).waitFor()
  await visibleLabels.filter({ hasText: /^Field Review · ENG$/u }).waitFor()
  await visibleLabels.filter({ hasText: /^Field Review · Workspace$/u }).waitFor()
  assert.equal(await visibleLabels.filter({ hasText: /^Trace$/u }).count(), 0)
  const replayLabels = await page.request.post(labelAction, {
    data: labelFields.toString(), headers: { Origin: url, 'Content-Type': 'application/x-www-form-urlencoded' }, maxRedirects: 0,
  })
  assert.equal(replayLabels.status(), 303)
  assert.equal(labelAttempts, 2)
  if (destination) await page.screenshot({ path: join(destination, 'linear-labels-saved-390x844.png') })

  const changeAssignee = page.getByRole('link', { name: 'Change assignees', exact: true })
  const assigneeForm = page.getByRole('form', { name: 'Change assignees', exact: true })
  const saveAssignee = assigneeForm.getByRole('button', { name: 'Save assignees' })
  const searchAssignee = assigneeForm.getByRole('searchbox', { name: 'Search assignees' })
  const findAssignees = assigneeForm.getByRole('button', { name: 'Search Linear' })
  const person = (id: string) => assigneeForm.locator('input[type="radio"][name="choice"][value="' + id + '"]')
  await changeAssignee.click()
  await assigneeForm.getByText('Search to see more results.', { exact: true }).waitFor()
  await searchAssignee.fill('park@example.test')
  await findAssignees.click()
  await person(secondAssignee.id).check()
  await searchAssignee.fill('morgan@example.test')
  await findAssignees.click()
  assert.equal(await person(secondAssignee.id).isChecked(), true)
  await person(targetAssignee.id).waitFor()
  assert.equal(await assigneeForm.locator('input[name="choice"]:checked').count(), 1)
  if (destination) await page.screenshot({ path: join(destination, 'linear-assignee-search-390x844.png') })

  assigneeAuthorityReads = 0
  assigneeChangeOnPreflight = targetAssignee
  await saveAssignee.click()
  await page.getByText(/changed.*reopen/iu).first().waitFor()
  assert.equal(assigneeAttempts, 0)
  assert.equal(issue.assignee?.id, targetAssignee.id)
  await changeAssignee.click()
  await person('').check()
  denyAssignee = true
  await saveAssignee.click()
  await page.getByText('This Linear account cannot edit assignees.', { exact: true }).waitFor()
  assert.equal(issue.assignee?.id, targetAssignee.id)
  denyAssignee = false

  await changeAssignee.click()
  await searchAssignee.fill('park@example.test')
  await findAssignees.click()
  await person(secondAssignee.id).check()
  inactiveAssigneeId = secondAssignee.id
  await saveAssignee.click()
  await page.getByText(/changed.*reopen/iu).first().waitFor()
  assert.equal(assigneeAttempts, 1)
  inactiveAssigneeId = ''

  await changeAssignee.click()
  await searchAssignee.fill('Morgan')
  await findAssignees.click()
  await person(secondAssignee.id).check()
  const assigneeAction = new URL((await assigneeForm.getAttribute('action'))!, url).href
  const reviewedAssignee = new URLSearchParams({
    kind: 'assignees',
    scope: await assigneeForm.locator('[name="scope"]').inputValue(),
    revision: await assigneeForm.locator('[name="revision"]').inputValue(),
    intent: await assigneeForm.locator('[name="intent"]').inputValue(),
    choice: secondAssignee.id,
  })
  const multiAssignee = new URLSearchParams(reviewedAssignee)
  multiAssignee.append('choice', targetAssignee.id)
  const submitChoices = (form: URLSearchParams) => page.request.post(assigneeAction, {
    data: form.toString(), headers: { Origin: url, 'Content-Type': 'application/x-www-form-urlencoded' }, maxRedirects: 0,
  })
  const multiResult = await submitChoices(multiAssignee)
  assert.equal(multiResult.status(), 409)
  assert.equal(assigneeAttempts, 1)
  if (destination) {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.screenshot({ path: join(destination, 'linear-assignee-editor-1440x900.png') })
    await page.setViewportSize({ width: 390, height: 844 })
  }

  loseAssigneeResponse = true
  await saveAssignee.click()
  const checkAssignee = page.getByRole('form', { name: 'Recover issue changes' }).getByRole('button', { name: 'Check Linear' })
  await checkAssignee.waitFor()
  assert.deepEqual(assigneeWrites, [secondAssignee.id])
  host.stop()
  host = await startHost(port)
  loseAssigneeResponse = false
  assigneeSnapshot = undefined
  viewer = { ...viewer, id: alternateViewerId }
  assert.equal((await submitChoices(reviewedAssignee)).status(), 409)
  viewer = { ...viewer, id: viewerId }
  await checkAssignee.click()
  await changeAssignee.waitFor()
  assert.equal((await submitChoices(reviewedAssignee)).status(), 303)
  assert.deepEqual(assigneeWrites, [secondAssignee.id])
  await changeAssignee.click()
  assert.equal(await person(secondAssignee.id).isChecked(), true)
  await person('').check()
  await searchAssignee.fill('Morgan')
  await findAssignees.click()
  assert.equal(await person('').isChecked(), true)
  await saveAssignee.click()
  await changeAssignee.waitFor()
  assert.deepEqual(assigneeWrites, [secondAssignee.id, null])
  assert.equal(assigneeAttempts, 3)
  if (destination) await page.screenshot({ path: join(destination, 'linear-assignee-cleared-390x844.png') })

  assert.ok(!(await page.content()).includes(secret))
  assert.ok(!(await page.content()).includes(credentialFile))
  await draft.click()
  await page.getByRole('button', { name: 'Open project draft' }).click()
  await page.locator('[data-draft-issue] a').filter({ hasText: /^ENG-42$/u }).waitFor()
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await page.getByText('Linear context reached the fixture provider.').waitFor()
  const session = [...host.engine.current.sessions.values()][0]!
  assert.equal(session.workspaceId, project.id)
  const links = [{ tracker: 'linear', host: 'linear.app', repository: 'atlas/eng', number: 42 }]
  assert.deepEqual(session.linkedIssues, links)
  host.stop()
  host = await startHost(port)
  assert.deepEqual(host.engine.current.sessions.get(session.id)?.linkedIssues, links)
  const createPage = await browser.newPage({ colorScheme, viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' })
  createPage.setDefaultTimeout(60_000)
  createPage.on('pageerror', error => errors.push(error.message))
  await createPage.goto(url + '/issues')
  await createPage.getByRole('link', { name: 'New issue', exact: true }).click()
  await createPage.getByRole('link', { name: 'Detailed report in Linear' }).waitFor()
  assert.match(await createPage.getByRole('link', { name: 'Detailed report in Linear' }).getAttribute('href') ?? '', /^https:\/\/linear\.app\/team\/ENG\/new\?template=/u)
  await createPage.getByLabel('Template', { exact: true }).selectOption(markdownTemplate)
  await createPage.getByRole('button', { name: 'Load template' }).click()
  const newIssue = createPage.getByRole('form', { name: 'New Linear issue' })
  const create = newIssue.getByRole('button', { name: 'Create issue' })
  const issueTitle = newIssue.getByRole('textbox', { name: 'Title' })
  const issueBody = newIssue.getByRole('textbox', { name: 'Description' })
  await create.waitFor()
  assert.equal(await issueTitle.inputValue(), 'Reconnect the marker')
  assert.equal(await issueBody.inputValue(), 'Keep the **field notes**.')
  assert.equal(await newIssue.getByRole('checkbox', { name: 'Field Review Workspace label' }).isChecked(), true)
  assert.equal(await newIssue.getByLabel('Assignee', { exact: true }).inputValue(), secondAssignee.id)
  if (destination) {
    await createPage.screenshot({ path: join(destination, 'linear-create-390x844.png') })
    await createPage.setViewportSize({ width: 1440, height: 900 })
    await createPage.screenshot({ path: join(destination, 'linear-create-1440x900.png') })
    await createPage.setViewportSize({ width: 390, height: 844 })
  }
  const reviewedCreate = () => newIssue.evaluate((form: HTMLFormElement) => ({
    url: form.action, body: new URLSearchParams(Array.from(new FormData(form), ([key, value]) => [key, String(value)])).toString(),
  }))
  const replayCreate = (form: { url: string, body: string }) => createPage.request.post(form.url, {
    data: form.body, headers: { Origin: url, 'Content-Type': 'application/x-www-form-urlencoded' }, maxRedirects: 0,
  })
  const invalid = await reviewedCreate()
  const changedLabel = new URLSearchParams(invalid.body)
  changedLabel.set('labels', '9caba813-1ecf-437a-93bb-debbaa1decaf')
  const invalidLabel = await replayCreate({ ...invalid, body: changedLabel.toString() })
  assert.match(await invalidLabel.text(), /Choose labels from the bound Linear team or workspace/u)
  assert.equal(createAttempts, 0)

  createDenied = true
  await create.click()
  await createPage.getByRole('status').getByText('The Linear account cannot create this issue.').waitFor()
  assert.equal(await issueTitle.inputValue(), 'Reconnect the marker')
  assert.equal(await issueBody.inputValue(), 'Keep the **field notes**.')
  assert.equal(createdIssue, undefined)
  createDenied = false
  loseCreateResponse = true
  hideCreated = true
  await create.click()
  const checkIssue = newIssue.getByRole('button', { name: 'Check Linear' })
  await checkIssue.waitFor()
  const pending = await reviewedCreate()
  assert.equal(await issueTitle.getAttribute('readonly'), '')
  if (destination) await createPage.screenshot({ path: join(destination, 'linear-create-pending-390x844.png') })
  host.stop()
  host = await startHost(port)
  hideCreated = false
  viewer = { ...viewer, id: alternateViewerId }
  assert.match(await (await replayCreate(pending)).text(), /The project, account, or form changed/u)
  viewer = { ...viewer, id: viewerId }
  const changedTitle = new URLSearchParams(pending.body)
  changedTitle.set('title', 'A different issue')
  assert.match(await (await replayCreate({ ...pending, body: changedTitle.toString() })).text(), /The project, account, or form changed/u)
  await checkIssue.click()
  await createPage.getByRole('heading', { name: 'Reconnect the marker', exact: true }).waitFor()
  assert.equal(new URL(createPage.url()).searchParams.get('issue'), '70')
  assert.equal(await createPage.getByRole('region', { name: 'Linked pull requests' }).count(), 0)
  await createPage.locator('[data-issue-markdown=description] strong').getByText('field notes', { exact: true }).waitFor()
  assert.equal((await replayCreate(pending)).status(), 303)
  assert.equal(createAttempts, 2)
  if (destination) await createPage.screenshot({ path: join(destination, 'linear-create-saved-390x844.png') })
  await createPage.getByRole('link', { name: 'Open as draft' }).click()
  await createPage.getByRole('button', { name: 'Open project draft' }).click()
  await createPage.locator('[data-draft-issue] a').filter({ hasText: /^ENG-70$/u }).waitFor()
  await createPage.getByRole('button', { name: 'Send', exact: true }).click()
  await createPage.getByText('Linear context reached the fixture provider.').waitFor()
  const linked = [...host.engine.current.sessions.values()].find(thread => thread.linkedIssues?.some(issue => issue.number === 70))
  assert.equal(linked?.workspaceId, project.id)
  await createPage.close()

  rejected = true
  await page.goto(url + '/issues')
  await page.getByText('The Linear account could not read this team.', { exact: false }).waitFor()
  assert.match(await rows.first().innerText(), /GitHub marker/u)
  rejected = false
  wrongOrganization = true
  await page.goto(selectedUrl)
  await page.locator('[data-issue-detail]').getByText('The Linear account belongs to a different workspace.', { exact: true }).waitFor()
  assert.ok(!(await page.content()).includes('Mirror the'))
  assert.deepEqual(errors, [])
  console.log(`Linear Issues, durable comments, text edits, status changes, labels, assignees, creation, and linked pull requests passed in ${engine.name()} ${colorScheme}`)
}
finally {
  globalThis.fetch = previousFetch
  if (previousPath === undefined) delete process.env.PATH
  else process.env.PATH = previousPath
  if (oldBindings === undefined) delete process.env.HARNESS_LINEAR_TEAMS
  else process.env.HARNESS_LINEAR_TEAMS = oldBindings
  await browser.close()
  host.stop()
  rmSync(fixture, { recursive: true, force: true })
}
