import { afterAll, beforeEach, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { issueRepositoryKey, issueUrl, parseIssueUrl } from '@harness/contract'
import type { HarnessState, WorkspaceState } from '@harness/engine'
import { submitIssueComment } from '../src/issue-comment'
import { createIssue, issueTemplates } from '../src/issue-create'
import { readJiraTriageEditor, hostedStatusEditor, updateIssueMetadata } from '../src/issue-metadata'
import { submitIssueText } from '../src/issue-text'
import { IssueTrackerAccounts } from '../src/issue-tracker-accounts'
import { jiraDocument, jiraMarkdown, losesFormatting } from '../src/jira-document'
import { jiraIssueBindingsFor, jiraSite, listJiraIssues, probeJiraAccount, readJiraIssue } from '../src/jira-issues'
import { PullRequestReplyReceipts } from '../src/pull-request-reply-receipts'
import { acceptedByJira, fakeJira } from './support/fake-jira'

const folder = mkdtempSync(join(tmpdir(), 'harness-jira-'))
const realFetch = globalThis.fetch
const signal = AbortSignal.timeout(60_000)
let site = fakeJira()
globalThis.fetch = Object.assign((...input: Parameters<typeof fetch>) => site.fetch(...input), { preconnect: realFetch.preconnect })
const never = async () => { throw new Error('unused') }
const accounts = new IssueTrackerAccounts(join(folder, 'trackers'), { linear: never, jira: probeJiraAccount })
const account = await accounts.connect('jira', { token: 'jira-fixture-token', site: 'https://Acme.atlassian.net/jira/software', email: 'riley@example.test' }, signal)
const workspace: WorkspaceState = { id: 7, profileId: 1, path: folder, trusted: true, issueProjects: [{ account: account.id, project: 'ENG' }] }
const state = { workspaces: new Map([[7, workspace]]), profiles: new Map([[1, {}]]) } as unknown as HarnessState
const [repository] = jiraIssueBindingsFor(workspace)
new Database(join(folder, 'receipts.sqlite')).close()
const receipts = new PullRequestReplyReceipts(join(folder, 'receipts.sqlite'))
const scope = { state: 'open', involvement: '', assignee: '', labels: [], search: '', sort: 'updated', page: 1 } as unknown as Parameters<typeof listJiraIssues>[1]
const detail = (number: number, before = '') => readJiraIssue(repository!, number, before, signal)
const at = (number: number) => new URLSearchParams({ profile: '1', selected: repository!.key, issue: String(number) })
const hash = (text: string) => new Bun.CryptoHasher('sha256').update(text).digest('hex')
const writes = () => site.calls.filter(call => call.method !== 'GET' && !['search/jql', 'comment/list'].includes(call.path))

beforeEach(() => { site = fakeJira() })
afterAll(() => {
  globalThis.fetch = realFetch
  accounts.close()
  rmSync(folder, { recursive: true, force: true })
})

it('sends the account only to Atlassian', async () => {
  expect(account).toMatchObject({ scope: 'acme.atlassian.net', name: 'Riley', projects: [{ key: 'ENG', name: 'Engineering' }] })
  expect(['acme', 'acme.atlassian.net', 'https://acme.atlassian.net/browse/ENG-1'].map(jiraSite)).toEqual(Array(3).fill('acme.atlassian.net'))
  for (const wrong of ['jira.example.com', 'https://acme.atlassian.net.example.com', 'acme.atlassian.net@example.com', '', 'a b'])
    expect(jiraSite(wrong)).toBeNull()
  await expect(probeJiraAccount('jira-wrong-token', { site: 'acme', email: 'riley@example.test' }, signal)).rejects.toThrow('did not accept')
  const reference = parseIssueUrl('https://acme.atlassian.net/browse/ENG-12')!
  expect([issueRepositoryKey(reference), issueUrl(reference)]).toEqual(['jira:acme.atlassian.net/eng', 'https://acme.atlassian.net/browse/ENG-12'])
  expect(parseIssueUrl('https://jira.example.com/browse/ENG-12')).toBeNull()
})

it('lists and searches one project', async () => {
  for (let number = 1; number <= 25; number++) site.add(number, number === 3 ? { status: 'done' } : {})
  const first = await listJiraIssues(repository!, scope, signal)
  expect(first.rows).toHaveLength(21)
  expect(first.rows[0]).toMatchObject({ identifier: 'ENG-25', status: 'To Do', state: 'open', author: 'Sam', url: 'https://acme.atlassian.net/browse/ENG-25' })
  expect((await listJiraIssues(repository!, { ...scope, search: '#7' }, signal)).rows.map(row => row.number)).toEqual([7])
  // Jira refuses a search that names a missing key, so the text is searched alone.
  expect((await listJiraIssues(repository!, { ...scope, search: '999' }, signal)).rows.length).toBeGreaterThan(0)
  await listJiraIssues(repository!, { ...scope, search: 'say "hi" OR project = X', assignee: 'sam@example.test', labels: ['ui'], involvement: 'mentioned' }, signal)
  expect(site.calls.at(-1)!.body.jql).toBe('project = "ENG" AND statusCategory != Done AND watcher = currentUser() AND assignee = "712020:sam-account" AND labels = "ui" AND text ~ "say \\"hi\\" OR project = X" ORDER BY updated DESC')
  expect((await listJiraIssues(repository!, { ...scope, assignee: 'nobody@example.test' }, signal)).rows).toEqual([])
})

it('puts every change on one page of comments', async () => {
  const issue = site.add(1)
  const stamp = (minute: number) => new Date(Date.parse('2026-12-02T09:00:00Z') + minute * 60_000).toISOString().replace('Z', '+0000')
  for (let index = 0; index < 45; index++) {
    issue.comments.push({ id: String(500 + index), author: 'sam', body: jiraDocument('Comment ' + index), properties: [], created: stamp(index * 2) })
    issue.histories.push({ id: String(900 + index), author: { displayName: 'Sam' }, created: stamp(index * 2 + 1), items: [{ field: 'labels', fromString: 'a', toString: 'a l' + index }] })
  }
  const seen: string[] = []
  let before = ''
  for (let page = 0; page < 5; page++) {
    const read = await detail(1, before)
    seen.unshift(...read.activity.map(item => item.body ?? item.label!))
    before = read.olderActivity
    if (!before) break
  }
  expect(seen).toEqual(Array.from({ length: 45 }, (_, index) => ['Comment ' + index, 'added label l' + index]).flat())
})

it('posts a comment once, even when the answer is lost, and never to a customer', async () => {
  site.add(1, { serviceDesk: true })
  const read = await detail(1)
  expect(read.commentNote).toContain('internal note')
  const form = (intent: string, body: string) => new URLSearchParams({ intent, scope: read.commentScope, body })
  const intent = crypto.randomUUID()
  site.lose = '/comment'
  const lost = await submitIssueComment(state, at(1), form(intent, 'On **it**'), signal, receipts)
  expect(lost).toMatchObject({ result: 'posted', id: '500' })
  expect(await submitIssueComment(state, at(1), form(intent, 'On **it**'), signal, receipts)).toMatchObject({ result: 'posted' })
  expect(site.issues.get('ENG-1')!.comments).toHaveLength(1)
  expect(writes()[0]!.body.properties).toContainEqual({ key: 'sd.public.comment', value: { internal: true } })
  expect((await detail(1)).activity[0]).toMatchObject({ body: 'On **it**', internal: true })
  site.denied.add('ADD_COMMENTS')
  expect((await detail(1)).commentScope).toBe('')
  expect(await submitIssueComment(state, at(1), form(crypto.randomUUID(), 'No'), signal, receipts)).toMatchObject({ result: 'denied' })
})

it('edits text Markdown can keep, and leaves the rest to Jira', async () => {
  site.add(1)
  const edit = async (field: 'title' | 'body', text: string, before: string) => submitIssueText(state, at(1), new URLSearchParams({
    field, text, before: hash(before), scope: (await detail(1)).editableText!.scope, intent: crypto.randomUUID() }), signal, receipts)
  expect(await edit('title', 'Better title', 'Issue 1')).toMatchObject({ result: 'updated' })
  expect(await edit('body', '* one\n* two', 'About 1')).toMatchObject({ result: 'updated' })
  expect((await detail(1)).description).toBe('- one\n- two')
  expect(await edit('body', 'Late', 'About 1')).toMatchObject({ result: 'stale' })
  site.issues.get('ENG-1')!.description = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'mention', attrs: { id: 'x', text: '@Sam' } }] }] }
  const locked = await detail(1)
  expect(locked).toMatchObject({ description: '@Sam', bodyLock: expect.stringContaining('Edit it in Jira') })
  const count = writes().length
  expect(await edit('body', 'Gone', '@Sam')).toMatchObject({ result: 'denied' })
  expect(writes()).toHaveLength(count)
})

it('makes the workflow move that was chosen', async () => {
  const issue = site.add(1)
  const { statusAuthority } = await detail(1)
  const editor = hostedStatusEditor(statusAuthority!.status, statusAuthority!.statusScope)!
  expect(editor.options.map(option => [option.key, option.name, option.state])).toEqual([
    ['2:11', 'In Progress', 'open'], ['3:21', 'Done (Resolve)', 'closed'], ['3:31', 'Done (Cancel)', 'closed']])
  const form = new URLSearchParams({ kind: 'state', scope: editor.scope, revision: editor.revision, intent: editor.intent, choice: '3:31' })
  expect(await updateIssueMetadata(state, at(1), form, signal, receipts)).toMatchObject({ result: 'updated' })
  expect(writes().at(-1)!.body).toEqual({ transition: { id: '31' } })
  expect(issue.status).toBe('done')
  expect(await updateIssueMetadata(state, at(1), form, signal, receipts)).not.toMatchObject({ result: 'updated' })
  expect((await detail(1)).activity.at(-1)!.label).toBe('closed the issue as Done')
})

it('changes labels and the one assignee', async () => {
  const issue = site.add(1, { labels: ['bug'] })
  const change = async (kind: 'labels' | 'assignees', choices: string[]) => {
    const editor = (await readJiraTriageEditor(repository!, 1, signal, kind))!
    const form = new URLSearchParams({ kind, scope: editor.scope, revision: editor.revision, intent: editor.intent })
    for (const choice of choices) form.append('choice', choice)
    return updateIssueMetadata(state, at(1), form, signal, receipts)
  }
  expect(await change('labels', ['ui'])).toMatchObject({ result: 'updated' })
  expect(issue.labels).toEqual(['ui'])
  expect(writes().at(-1)!.body).toEqual({ update: { labels: [{ add: 'ui' }, { remove: 'bug' }] } })
  expect(await change('assignees', ['712020:sam-account'])).toMatchObject({ result: 'updated' })
  expect(issue.assignee).toBe('sam')
  expect(await change('assignees', ['712020:sam-account', '5b10a2844c20165700ede21g'])).toMatchObject({ result: 'limit' })
  expect(await change('assignees', [''])).toMatchObject({ result: 'updated' })
  expect(issue.assignee).toBeNull()
})

it('creates an issue once, even when the answer is lost', async () => {
  const where = new URLSearchParams({ profile: '1', workspace: '7', repository: repository!.key })
  const choices = (await issueTemplates(state, where, signal))!
  expect(choices).toMatchObject({ canCreate: true, labelChoices: [{ key: 'bug' }, { key: 'needs-triage' }, { key: 'ui' }] })
  const draft = { intent: crypto.randomUUID(), scope: choices.scope, title: 'New issue', body: '# Why\n\n- [x] done\n- [ ] not yet', labels: ['ui'], assignees: ['712020:sam-account'] }
  site.lose = 'issue'
  const made = await createIssue(state, where, draft, signal, receipts)
  expect(made).toMatchObject({ status: 'created', issue: { key: '1', displayKey: 'ENG-1', url: 'https://acme.atlassian.net/browse/ENG-1' } })
  expect(await createIssue(state, where, draft, signal, receipts)).toMatchObject({ status: 'created', replayed: true })
  expect(site.issues.size).toBe(1)
  expect(writes()[0]!.body.fields.issuetype).toEqual({ id: '6' })
  expect((await detail(1)).description).toBe('# Why\n\n- [x] done\n- [ ] not yet')
  site.denied.add('CREATE_ISSUES')
  expect(await createIssue(state, where, { ...draft, intent: crypto.randomUUID() }, signal, receipts)).toMatchObject({ status: 'denied' })
})

it('stops reading when the project is no longer bound', async () => {
  expect(jiraIssueBindingsFor({ ...workspace, trusted: false })).toEqual([])
  expect(jiraIssueBindingsFor({ ...workspace, issueProjects: [] })).toEqual([])
  site.add(1)
  await expect(detail(2)).rejects.toThrow('cannot read this')
})

it.each([
  'Plain text with *stars*, _under_, snake_case, and a \\*literal\\* one',
  'Line one\nline two\n\nNext paragraph',
  '# Title\n\n## Two\n\ntext with **bold**, *italics*, ~~gone~~, `code`, and [a link](https://example.test/a_\\(b\\))',
  'https://example.test/path',
  '- one\n- two\n  - nested\n  - again\n- three',
  '3. three\n4. four',
  '- [x] done\n- [ ] open',
  '- [x] done\n- plain',
  '> quoted\n> more\n>\n> - item',
  '```ts\nconst a = `x`\n\nb()\n```',
  '| A | B |\n| --- | --- |\n| 1 \\| 2 | **x** |',
  'above\n\n---\n\nbelow',
  '1\\. not a list\n\\- nor this',
  'a `` tick ` `` b',
])('keeps Markdown through Jira: %j', (text) => {
  const document = jiraDocument(text)
  expect(acceptedByJira(document)).toBe(true)
  expect(losesFormatting(document)).toBe(false)
  const once = jiraMarkdown(document)
  expect(jiraDocument(once)).toEqual(document)
  expect(jiraMarkdown(jiraDocument(once))).toBe(once)
})

it('writes only what Jira accepts from Markdown it cannot hold', () => {
  for (const text of ['> # heading\n>\n> | a |\n> | - |\n> | b |', '- # heading\n- ```\n  code\n  ```', '<b>html</b>', '![alt](https://example.test/a.png)', '>', '- ', '[ref]\n\n[ref]: https://example.test'])
    expect(acceptedByJira(jiraDocument(text))).toBe(true)
  const node = (type: string, content?: object[], attrs?: object) => ({ type, content, attrs })
  expect(losesFormatting(node('doc', [node('panel', [node('paragraph')])]))).toBe(true)
  expect(losesFormatting(node('doc', [node('paragraph', [{ type: 'text', text: 'x', marks: [{ type: 'textColor' }] }])]))).toBe(true)
})
