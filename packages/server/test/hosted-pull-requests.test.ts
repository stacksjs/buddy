import { afterAll, beforeAll, beforeEach, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HarnessState } from '@harness/engine'
import { splitDiff } from '../src/hosted-pull-requests'
import { parseHostedRequest } from '../src/prompt-links'
import { PullRequestReplyReceipts } from '../src/pull-request-reply-receipts'
import { pullRequestWorkspace, updateWorkspacePullRequestLifecycle } from '../src/pull-request-workspace'
import { fakeForges } from './support/fake-forges'

const folder = realpathSync(mkdtempSync(join(tmpdir(), 'harness-forges-')))
const path = join(folder, 'project')
const savedPath = process.env.PATH
const forges = fakeForges(join(folder, 'bin'))
const signal = AbortSignal.timeout(120_000)
new Database(join(folder, 'receipts.sqlite')).close()
const receipts = new PullRequestReplyReceipts(join(folder, 'receipts.sqlite'))
const state = { workspaces: new Map([[7, { id: 7, profileId: 1, path, trusted: true }]]), profiles: new Map([[1, { id: 1, name: 'Main' }]]), sessions: new Map() } as unknown as HarnessState
const gitlab = 'https://gitlab.com/acme/app/-/merge_requests/'
const forgejo = 'https://forge.example.test/acme/app/pulls/'

beforeAll(() => {
  process.env.PATH = join(folder, 'bin') + ':' + savedPath
  mkdirSync(path)
  for (const args of [['init', '-q'], ['remote', 'add', 'origin', 'git@gitlab.com:acme/app.git'], ['remote', 'add', 'mirror', 'https://forge.example.test/acme/app.git']])
    if (!Bun.spawnSync(['git', '-C', path, ...args]).success) throw new Error('git ' + args[0])
})
beforeEach(() => {
  forges.requests.gitlab.clear()
  forges.requests.forgejo.clear()
  forges.calls.length = 0
  Object.assign(forges, { viewer: 'riley', loseNext: false, squash: 'default_off', refuse: 0 })
})
afterAll(() => {
  process.env.PATH = savedPath
  forges.close()
  rmSync(folder, { recursive: true, force: true })
})

const view = (values: Record<string, string> = {}) => pullRequestWorkspace(state, new URLSearchParams({ profile: '1', ...values }), signal)
const titles = (result: Awaited<ReturnType<typeof view>>) => result.groups.map(group => [group.key, group.entries.map(entry => entry.title)])
async function detail(url: string, tab = 'summary') {
  const { selected } = await view({ selectedUrl: url, tab })
  if (!selected || !('title' in selected)) throw new Error(selected && 'error' in selected ? selected.error : 'nothing selected')
  return selected
}
function form(selected: Awaited<ReturnType<typeof detail>>, action: string, method?: string) {
  return new URLSearchParams({ action, head: selected.head, base: selected.baseSha, baseBranch: selected.baseRef, viewer: selected.lifecycle!.viewer.id,
    revision: selected.lifecycle!.revision, intent: selected.lifecycle!.token, ...(method && { method }) })
}
const submit = (url: string, body: URLSearchParams) => updateWorkspacePullRequestLifecycle(state, new URLSearchParams({ profile: '1', selectedUrl: url }),
  new Request('http://localhost/', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body }), signal, receipts)
const act = async (url: string, action: string, method?: string) => submit(url, form(await detail(url), action, method))
const writes = () => forges.calls.filter(call => call.method !== 'GET')

it('recognizes only addresses that name one request', () => {
  expect(parseHostedRequest(gitlab.replace('acme/app', 'Acme/team/app') + '12#note_3')).toEqual({ key: 'gitlab:gitlab.com/acme/team/app', number: 12, url: 'https://gitlab.com/Acme/team/app/-/merge_requests/12' })
  expect(parseHostedRequest(forgejo + '4')?.key).toBe('forgejo:forge.example.test/acme/app')
  for (const wrong of [null, '', 'http://gitlab.com/acme/app/-/merge_requests/1', 'https://github.com/acme/app/pulls/1', 'https://a@b.test/acme/app/pulls/1', gitlab + '0', gitlab + '1x'])
    expect(parseHostedRequest(wrong)).toBeNull()
})

it('lists both hosts together and groups them by who is waiting', async () => {
  forges.add('gitlab', 1, { author: 'riley', title: 'Mine' })
  forges.add('gitlab', 2, { reviewers: ['riley'], title: 'Asked of me' })
  forges.add('forgejo', 3, { title: 'WIP: Not ready', labels: ['ui'] })
  forges.add('forgejo', 4, { state: 'merged', title: 'Landed' })
  forges.add('forgejo', 5, { state: 'closed', title: 'Dropped' })
  const all = await view()
  expect(titles(all)).toEqual([['authored', ['Mine']], ['reviewing', ['Asked of me']], ['other', ['WIP: Not ready']]])
  expect(all.groups[2]!.entries[0]).toMatchObject({ status: 'Draft', repository: 'acme/app', additions: 1 })
  expect(all.repositories.map(item => item.label)).toEqual(['acme/app (GitLab)', 'acme/app (Forgejo)'])
  expect(titles(await view({ repository: 'forgejo:forge.example.test/acme/app', state: 'merged' }))).toEqual([['other', ['Landed']]])
  expect(titles(await view({ repository: 'forgejo:forge.example.test/acme/app', state: 'closed' }))).toEqual([['other', ['Dropped']]])
  expect(titles(await view({ q: 'not' }))).toEqual([['other', ['WIP: Not ready']]])
  const failing = await view({ checks: 'failing' })
  expect(failing.failures.map(item => item.reason)).toEqual(['GitLab cannot filter by checks. Clear that filter to see this repository.', 'Forgejo cannot filter by checks. Clear that filter to see this repository.'])
})

it('continues past the first page of each host', async () => {
  for (let number = 1; number <= 25; number++) forges.add('gitlab', number)
  const first = await view()
  expect(first.groups[0]!.entries).toHaveLength(20)
  expect(first.pageNext).toContain('page=2')
  expect((await view({ page: '2' })).groups[0]!.entries).toHaveLength(5)
})

it('shows a GitLab request with its jobs, conversation, and changes', async () => {
  forges.add('gitlab', 1, { jobs: [{ id: 1, name: 'unit', status: 'failed' }, { id: 2, name: 'lint', status: 'failed', allow_failure: true }, { id: 3, name: 'build', status: 'success' }] })
  const selected = await detail(gitlab + 1)
  expect(selected).toMatchObject({ forge: 'GitLab', status: 'Open', reviewDecision: 'Approved', reviewers: [{ name: '@sam' }], changedFiles: 1,
    checks: [{ name: 'unit', status: 'failed' }, { name: 'lint', status: 'neutral' }, { name: 'build', status: 'passed' }] })
  expect(selected.startHref).toContain('repo=gitlab%3Agitlab.com%2Facme%2Fapp')
  expect(await detail(gitlab + 1, 'timeline')).toMatchObject({ items: [{ state: 'added 1 commit', text: '' }, { author: 'riley', state: 'Commented', text: 'Looks *fine*' }] })
  expect(await detail(gitlab + 1, 'code')).toMatchObject({ files: [{ path: 'a.txt', additions: 1, deletions: 1, status: 'modified' }, { path: 'gone.txt', status: 'removed' }] })
  await expect(detail(gitlab + 9)).rejects.toThrow('could not find')
})

it('shows a Forgejo request with its statuses, conversation, and changes', async () => {
  forges.add('forgejo', 1, { jobs: [{ id: 1, name: 'ci', status: 'failure' }] })
  expect(await detail(forgejo + 1)).toMatchObject({ forge: 'Forgejo', reviewDecision: 'Changes requested', checks: [{ name: 'ci', status: 'failed', url: 'https://ci.example.test/1' }] })
  expect(await detail(forgejo + 1, 'timeline')).toMatchObject({ items: [{ author: 'kim', state: 'Commented', text: 'Please **check**' }] })
  const code = await detail(forgejo + 1, 'code')
  expect('files' in code && code.files.map(file => [file.path, file.patch.split('\n').length])).toEqual([['a.txt', 4], ['café.txt', 4]])
})

it('merges only the reviewed commit, with a method the project allows', async () => {
  forges.squash = 'always'
  const row = forges.add('gitlab', 1)
  const reviewed = await detail(gitlab + 1)
  expect(reviewed.lifecycle).toMatchObject({ methods: [{ value: 'SQUASH' }], mergeAction: { action: 'merge', chooseMethod: true } })
  expect(await submit(gitlab + 1, form(reviewed, 'merge', 'MERGE'))).toMatchObject({ result: 'changed' })
  expect(await submit(gitlab + 1, form(reviewed, 'merge'))).toBeNull()
  row.head = 'f'.repeat(40)
  expect(await submit(gitlab + 1, form(reviewed, 'merge', 'SQUASH'))).toMatchObject({ result: 'changed', message: 'The pull request or GitLab account changed. Review its current state before trying again.' })
  expect(writes()).toEqual([])
  expect(await act(gitlab + 1, 'merge', 'SQUASH')).toMatchObject({ result: 'updated' })
  expect([row.state, row.method, writes()[0]!.body]).toEqual(['merged', 'squash', { sha: 'f'.repeat(40), squash: true }])

  const other = forges.add('forgejo', 2)
  expect((await detail(forgejo + 2)).lifecycle!.methods.map(option => option.value)).toEqual(['MERGE', 'SQUASH'])
  expect(await act(forgejo + 2, 'merge', 'SQUASH')).toMatchObject({ result: 'updated' })
  expect(writes()[1]!.body).toEqual({ Do: 'squash', head_commit_id: other.head, delete_branch_after_merge: true })
})

it.each([['gitlab', gitlab], ['forgejo', forgejo]] as const)('waits for checks on %s, and can stop waiting', async (host, base) => {
  const row = forges.add(host, 1, { jobs: [{ id: 1, name: 'ci', status: 'pending' }] })
  expect((await detail(base + 1)).lifecycle!.mergeAction!.action).toBe('enable-auto-merge')
  expect(await act(base + 1, 'enable-auto-merge', 'MERGE')).toMatchObject({ result: 'updated' })
  expect(row.state).toBe('open')
  expect((await detail(base + 1)).lifecycle).toMatchObject({ mergeStatus: 'Auto-merge enabled', mergeAction: { action: 'disable-auto-merge' } })
  expect(await act(base + 1, 'disable-auto-merge')).toMatchObject({ result: 'updated' })
  expect((await detail(base + 1)).lifecycle!.mergeAction!.action).toBe('enable-auto-merge')
})

it.each([['gitlab', gitlab], ['forgejo', forgejo]] as const)('changes the state of a %s request', async (host, base) => {
  const row = forges.add(host, 1)
  for (const [action, expected] of [['draft', 'Draft'], ['ready', 'Open'], ['close', 'Closed'], ['reopen', 'Open']] as const) {
    expect(await act(base + 1, action)).toMatchObject({ result: 'updated' })
    expect((await detail(base + 1)).status).toBe(expected)
  }
  expect(row.title).toBe('Change 1')
})

it('retries only the failed jobs', async () => {
  const row = forges.add('gitlab', 1, { jobs: [{ id: 1, name: 'unit', status: 'failed' }, { id: 2, name: 'lint', status: 'failed', allow_failure: true }, { id: 3, name: 'build', status: 'success' }] })
  expect(await act(gitlab + 1, 'retry-jobs')).toMatchObject({ result: 'updated', message: 'The failed jobs are running again.' })
  expect(writes().map(call => call.path)).toEqual(['projects/5/jobs/1/retry'])
  expect(row.jobs.map(item => [item.name, item.status])).toEqual([['lint', 'failed'], ['build', 'success'], ['unit', 'running']])
  expect((await detail(gitlab + 1)).lifecycle!.actions.map(item => item.action)).not.toContain('retry-jobs')
})

it('confirms a change whose answer was lost, and never sends it twice', async () => {
  forges.add('gitlab', 1)
  const body = form(await detail(gitlab + 1), 'merge', 'MERGE')
  forges.loseNext = true
  expect(await submit(gitlab + 1, body)).toMatchObject({ result: 'updated' })
  expect(await submit(gitlab + 1, body)).toMatchObject({ result: 'updated', message: 'GitLab already confirmed the earlier update.' })
  expect(writes()).toHaveLength(1)
})

it('explains a refusal, and lets the same person try again', async () => {
  forges.add('forgejo', 1)
  forges.refuse = 405
  expect(await act(forgejo + 1, 'merge', 'MERGE')).toMatchObject({ result: 'refused' })
  forges.refuse = 403
  expect(await act(forgejo + 1, 'close')).toMatchObject({ result: 'denied', message: 'This Forgejo account cannot update the pull request.' })
  forges.refuse = 0
  expect(await act(forgejo + 1, 'close')).toMatchObject({ result: 'updated' })
})

it('does nothing for another account or an untrusted project', async () => {
  forges.add('gitlab', 1)
  const body = form(await detail(gitlab + 1), 'close')
  forges.viewer = 'kim'
  expect(await submit(gitlab + 1, body)).toMatchObject({ result: 'changed' })
  forges.viewer = 'riley'
  const workspace = state.workspaces.get(7)!
  state.workspaces.set(7, { ...workspace, trusted: false })
  expect(await submit(gitlab + 1, body)).toMatchObject({ result: 'changed' })
  state.workspaces.set(7, workspace)
  expect(writes()).toEqual([])
})

it('reads quoted paths, deletions, and lines that look like headers', () => {
  const diff = 'diff --git a/x b/x\ndeleted file mode 100644\n--- a/x\n+++ /dev/null\n@@ -1 +0,0 @@\n--- a/y\ndiff --git a/old b/new\nsimilarity index 100%\nrename from old\nrename to new\n'
  expect([...splitDiff(diff)]).toEqual([['x', '@@ -1 +0,0 @@\n--- a/y']])
})
