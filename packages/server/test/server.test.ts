import type { CommandEnvelope } from '@harness/contract'
import type { ProviderEvent, StartTurnInput } from '@harness/drivers'
import type { HarnessServer, ServeOptions } from '../src/server'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { hostname, tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Database } from 'bun:sqlite'
import { Terminal } from '@harness/ansi'
import { encode, environmentDescriptorPath } from '@harness/contract'
import { derivedId } from '@harness/engine'
import { listPreviewForwards, openPreviewForward, pairPreviewForward } from '../../../app/Support/preview-forward'
import { openDesktopSshRoute } from '../../../app/Support/desktop-ssh-route'
import { openDesktopSsh, sshDestination } from '../../../app/Support/desktop-ssh'
import * as clientBundle from '../src/client-bundle'
import { describeEnvironment } from '../src/environment-identity'
import { issueWorkspace } from '../src/issue-workspace'
import { ProjectScripts } from '../src/project-scripts'
import { PullRequestReplyReceipts } from '../src/pull-request-reply-receipts'
import { repositoryGitHubRequest } from '../src/repository-pull-request'
import { planRepositoryBranch, startRepositoryBranch } from '../src/repository-feature-branch'
import { serve } from '../src/server'
import { worktreesOfProfile } from '../src/runtime'
import { openReserved, plan } from '../src/worktree'
import { prepareDatabase, TestClient } from './fixtures/host'
import { fixtureForgejoCli } from './fixtures/forgejo-cli'
import { fixtureGitHubCli } from './fixtures/github-cli'
import { fixtureGitLabCli } from './fixtures/gitlab-cli'
import { fixtureGitRepository, fixturePullRequest, serveFixtureGit } from './fixtures/git-http'

let dir: string
let harness: HarnessServer
let port: number

function installRejectingGitHook(hook: string): void {
  mkdirSync(dirname(hook), { recursive: true })
  writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
}

async function pullRequestLifecycleForm(view: string, label = 'Update pull request') {
  const html = await fetch(view).then(response => response.text())
  const forms = [...html.matchAll(/<form method="post" action="([^"]+)" (aria-label|aria-labelledby)="([^"]+)"[^>]*>([\s\S]*?)<\/form>/gu)]
  const form = forms.find(candidate => candidate[3] === label)
  if (!form) throw new Error('Missing pull request lifecycle form')
  const entities: Record<string, string> = { amp: '&', quot: '"', '#34': '"', apos: "'", '#39': "'", lt: '<', gt: '>' }
  const values = Object.fromEntries(
    [...form[4]!.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]+)"/gu)].map(field => [field[1]!,
      field[2]!.replace(/&(amp|quot|#34|apos|#39|lt|gt);/gu, (_, entity: string) => entities[entity]!)]),
  )
  return { endpoint: new URL(form[1]!.replaceAll('&amp;', '&'), view), values, html }
}

function seedPullRequestLifecycle(title: string, draft: boolean) {
  const project = join(dir, 'pr-project')
  mkdirSync(project)
  const repository = 'fixture/notebook'
  const url = 'https://github.com/' + repository + '/pull/1'
  for (const args of [['init', '-qb', 'main'], ['remote', 'add', 'origin', 'https://github.com/' + repository]]) {
    const result = Bun.spawnSync(['git', ...args], { cwd: project })
    if (!result.success) throw new Error(result.stderr.toString())
  }
  const cli = fixtureGitHubCli(dir, { [repository]: { bare: join(project, '.git') } })
  const local = 'a'.repeat(40)
  const base = 'b'.repeat(40)
  const readState = () => JSON.parse(readFileSync(cli.state, 'utf8'))
  const state = readState()
  state.pulls.push({ number: 1, html_url: url, title, state: 'open', draft,
    updated_at: '2026-11-01T17:00:00Z', user: { login: 'fixture-user' },
    head: { sha: local, ref: 'report' }, base: { ref: 'main', sha: base, repo: { full_name: repository } } })
  writeFileSync(cli.state, JSON.stringify(state))
  return { project, cli, local, base, url, readState }
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'harness-server-'))
  const dbPath = join(dir, 'test.sqlite')
  prepareDatabase(dbPath)
  harness = await serve({ port: 0, databasePath: dbPath })
  port = harness.server.port!
})

afterEach(() => {
  harness?.stop()
  rmSync(dir, { recursive: true, force: true })
})

it('builds browser assets once on demand after socket-only startup', async () => {
  const databasePath = join(dir, 'cold-assets.sqlite')
  prepareDatabase(databasePath)
  const filename = 'codec.1234abcd.js'
  const contents = 'export const fixture = true'
  const build = spyOn(clientBundle, 'buildClientCodec').mockResolvedValue({
    filename, contents, contentType: 'text/javascript; charset=utf-8',
  })
  const cold = await serve({ port: 0, databasePath })
  try {
    const base = `http://127.0.0.1:${cold.server.port}`
    expect((await fetch(base + '/health')).status).toBe(200)
    const socket = await TestClient.connect(`ws://127.0.0.1:${cold.server.port}/ws`)
    try {
      socket.send({ t: 'ping' })
      expect(await socket.until('pong')).toMatchObject({ t: 'pong' })
    }
    finally { socket.close() }
    expect(build).not.toHaveBeenCalled()
    // Clients may still have a content-addressed URL from before the restart.
    const assets = await Promise.all([fetch(base + '/_stx/' + filename), fetch(base + '/_stx/' + filename)])
    expect(build).toHaveBeenCalledTimes(1)
    for (const asset of assets) {
      expect(asset.status).toBe(200)
      expect(asset.headers.get('cache-control')).toContain('immutable')
      expect(await asset.text()).toBe(contents)
    }
    expect((await fetch(base + '/_stx/codec.00000000.js')).status).toBe(404)
    expect(build).toHaveBeenCalledTimes(1)
  }
  finally {
    cold.stop()
    build.mockRestore()
  }
}, 60_000)

describe('Issue tracker discovery', () => {
  it.skipIf(process.platform === 'win32')('reports interrupted discovery and preserves the selected issue for retry', async () => {
    const workspace = join(dir, 'tracker-project')
    const bin = join(dir, 'tracker-cli')
    mkdirSync(workspace)
    mkdirSync(bin)
    const path = process.env.PATH
    try {
      process.env.PATH = bin + delimiter + path
      const workspaceId = derivedId('tracker-discovery-project')
      const dispatch = (id: string, command: Parameters<typeof harness.engine.dispatch>[0]['command']) =>
        harness.engine.dispatch({ id, at: 1, command })
      await dispatch('tracker-discovery-project', { type: 'workspace.register', path: realpathSync(workspace), trusted: false })
      const profile = harness.engine.current.workspaces.get(workspaceId)!.profileId
      expect(Bun.spawnSync(['git', 'init', '-q'], { cwd: workspace }).success).toBe(true)
      expect(Bun.spawnSync(['git', 'remote', 'add', 'origin', 'https://tracker.fixture.invalid/team/notes.git'], { cwd: workspace }).success).toBe(true)
      for (const cli of ['glab', 'tea'])
        writeFileSync(join(bin, cli), '#!/bin/sh\nkill -TERM $$\n', { mode: 0o700 })

      const base = `http://127.0.0.1:${port}`
      const repository = 'gitlab:tracker.fixture.invalid/team/notes'
      const query = new URLSearchParams({ profile: String(profile), workspace: String(workspaceId), repository })
      const templates = () => fetch(base + '/issues/templates?' + query)
      expect((await templates()).status).toBe(404)
      await dispatch('tracker-discovery-trust', { type: 'workspace.trust', workspaceId, trusted: true })
      for (const tracker of ['gitlab', 'forgejo']) {
        query.set('repository', tracker + ':tracker.fixture.invalid/team/notes')
        const response = await templates()
        expect(response.status).toBe(503)
        expect(await response.json()).toEqual({ status: 'unavailable' })
        const create = await fetch(base + '/issues/create?' + query, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ intent: '00000000-0000-4000-8000-000000000000', scope: '0'.repeat(64), title: 'Fixture', body: '', labels: [], assignees: [] }),
        })
        expect(create.status).toBe(503)
        expect(await create.json()).toEqual({ status: 'unavailable' })
      }
      const issueQuery = new URLSearchParams({ profile: String(profile), repository, selected: repository, issue: '17' })
      const view = await issueWorkspace(harness.engine.current, issueQuery, AbortSignal.timeout(10_000))
      expect(view.failures).toContainEqual({ repository: 'GitLab', reason: 'connections could not be checked.' })
      expect(view.error).toBe('The issue tracker could not be checked.')
      expect(view.selectionUnavailable).toBe(true)
      const retry = new URL(view.retryHref, base).searchParams
      expect(retry.get('selected')).toBe(repository)
      expect(retry.get('issue')).toBe('17')
      expect(retry.get('repository')).toBe(repository)

      writeFileSync(join(bin, 'glab'), '#!/bin/sh\nexit 1\n', { mode: 0o700 })
      writeFileSync(join(bin, 'tea'), '#!/bin/sh\nprintf "[]\\n"\n', { mode: 0o700 })
      query.set('repository', repository)
      const absent = await templates()
      expect(absent.status).toBe(404)
      expect(await absent.json()).toEqual({ status: 'changed' })
    }
    finally {
      if (path === undefined) delete process.env.PATH
      else process.env.PATH = path
    }
  }, 45_000)
})

describe('GitHub issue workspace', () => {
  it.skipIf(process.platform === 'win32')('combines trusted issue repositories, scopes details, and opens an unsent issue draft', async () => {
    const names = ['fixture/notebook', 'fixture/atlas', 'fixture/private']
    const projects = Object.fromEntries(names.map((name) => {
      const path = join(dir, name.split('/')[1]!)
      mkdirSync(path)
      for (const args of [['init', '-qb', 'main'], ['remote', 'add', 'origin', 'https://github.com/' + name]])
        expect(Bun.spawnSync(['git', ...args], { cwd: path }).success).toBe(true)
      return [name, path]
    }))
    const cli = fixtureGitHubCli(dir, Object.fromEntries(names.map(name => [name, { bare: join(projects[name]!, '.git') }])))
    const archive = join(dir, 'archive', 'notebook')
    mkdirSync(archive, { recursive: true })
    for (const args of [['init', '-qb', 'main'], ['remote', 'add', 'origin', 'https://github.com/fixture/notebook']])
      expect(Bun.spawnSync(['git', ...args], { cwd: archive }).success).toBe(true)
    const issueSearchLog = join(dir, 'issue-search.ndjson')
    const modelIssue = (repo: string, number: number, title: string, created: string, updated = created) => ({
      number, title, state: 'open', created_at: created, updated_at: updated, user: { login: 'fixture-user' },
      html_url: `https://github.com/${repo}/issues/${number}`,
    })
    const notebook = modelIssue(names[0]!, 24, 'Paged offline issue', '2026-10-01T00:00:00Z', '2026-11-27T10:00:00Z')
    const atlas = modelIssue(names[1]!, 1, 'Newest fixture issue', '2026-11-26T12:00:00Z')
    const privateIssue = modelIssue(names[2]!, 1, 'Private profile fixture issue', '2026-11-27T12:00:00Z')
    const comments = Array.from({ length: 21 }, (_, index) => ({
      id: index + 1, issue_url: 'https://api.github.com/repos/fixture/notebook/issues/24',
      body: 'Fixture comment **' + (index + 1) + '**.', user: { login: 'fixture-reviewer' }, created_at: '2026-11-26T00:00:00Z',
    }))
    const fixture = JSON.parse(readFileSync(cli.state, 'utf8'))
    fixture.issueSearchLog = issueSearchLog
    fixture.issues = {
      [names[0]!]: [{ ...notebook, body: 'Read the **offline behavior**. <img src=x onerror=alert(1)>',
        assignees: [{ login: 'fixture-assignee' }, { login: 'fixture-user' }],
        labels: [{ id: 1, name: 'bug', color: 'ff0000' }, { id: 2, name: 'needs "repro"', color: '112233' }],
        mentions: ['fixture-user'], comments },
      ...Array.from({ length: 23 }, (_, index) => modelIssue(names[0]!, index + 25, 'Notebook issue ' + (index + 25),
        new Date(Date.UTC(2026, 10, index + 1)).toISOString())),
      { ...modelIssue(names[0]!, 2, 'Closed fixture issue', '2026-11-27T10:30:00Z'), state: 'closed' }],
      [names[1]!]: [atlas, { ...privateIssue, html_url: 'https://github.com/fixture/private/issues/2' },
        { ...modelIssue(names[1]!, 2, 'Pull request pretending to be an issue', '2026-11-27T11:00:00Z'), pull_request: {} }],
      [names[2]!]: [privateIssue],
    }
    writeFileSync(cli.state, JSON.stringify(fixture))
    const cwd = process.cwd()
    const path = process.env.PATH
    process.env.PATH = cli.bin + delimiter + path
    try {
      process.chdir(join(import.meta.dir, '../../..'))
      const dispatch = (id: string, command: Parameters<typeof harness.engine.dispatch>[0]['command']) =>
        harness.engine.dispatch({ id, at: 1, command })
      await dispatch('issues-profile', { type: 'profile.create', name: 'Issue fixture' })
      await dispatch('other-profile', { type: 'profile.create', name: 'Separate profile' })
      for (const [index, name] of names.entries()) {
        await dispatch('issues-project-' + index, { type: 'workspace.add',
          profileId: derivedId(index === 2 ? 'other-profile' : 'issues-profile'), path: realpathSync(projects[name]!) })
        await dispatch('issues-trust-' + index, { type: 'workspace.trust', workspaceId: derivedId('issues-project-' + index), trusted: true })
      }
      await dispatch('issues-archive', { type: 'workspace.add', profileId: derivedId('issues-profile'), path: realpathSync(archive) })
      await dispatch('issues-archive-trust', { type: 'workspace.trust', workspaceId: derivedId('issues-archive'), trusted: true })
      const host = 'http://127.0.0.1:' + port
      const address = host + '/issues?profile=' + derivedId('issues-profile')
      const initial = await fetch(address)
      expect(initial.status).toBe(200)
      expect(initial.headers.get('cache-control')).toBe('private, no-store')
      const first = await initial.text()
      expect(first.indexOf(notebook.title)).toBeLessThan(first.indexOf(atlas.title))
      expect(first).not.toContain(privateIssue.title)
      expect(first).not.toContain('Pull request pretending')
      writeFileSync(issueSearchLog, '')
      const hidden = '&hideProject=' + derivedId('issues-project-0') + '&hideProject=' + derivedId('issues-project-2')
      const remaining = await (await fetch(address + hidden + '&repository=fixture%2Fnotebook')).text()
      expect(remaining).toContain(notebook.title)
      const requests = readFileSync(issueSearchLog, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      expect(requests).toEqual([{ repository: names[0], cwd: realpathSync(archive) }])
      writeFileSync(issueSearchLog, '')
      const allHidden = await (await fetch(address + hidden + '&hideProject=' + derivedId('issues-archive')
        + '&repository=fixture%2Fnotebook&selected=fixture%2Fnotebook&issue=24')).text()
      expect(allHidden).toContain('Show at least one project or repository in Filters.')
      expect(allHidden).toContain('<strong>offline behavior</strong>')
      expect(readFileSync(issueSearchLog, 'utf8')).toBe('')
      const newest = await (await fetch(address + '&sort=created')).text()
      expect(newest.indexOf(atlas.title)).toBeLessThan(newest.indexOf(notebook.title) === -1 ? newest.length : newest.indexOf(notebook.title))
      const page2 = await (await fetch(address + '&page=2')).text()
      expect(page2).toContain('Notebook issue 25')
      expect(page2).not.toContain(atlas.title)
      expect(page2).not.toContain('Next page')
      const closed = await (await fetch(address + '&state=closed')).text()
      expect(closed).toContain('Closed fixture issue')
      expect(closed).not.toContain(notebook.title)

      const refinements = new URLSearchParams({ involvement: 'mentioned', assignee: '@fixture-assignee', hideRepository: 'fixture/atlas' })
      for (const label of ['BUG', 'needs "repro"', 'bug']) refinements.append('label', label)
      const mentioning = await (await fetch(address + '&' + refinements)).text()
      expect(mentioning).toContain(notebook.title)
      expect(mentioning).not.toContain(atlas.title)
      expect(mentioning).not.toContain(privateIssue.title)
      expect(mentioning).not.toContain('Notebook issue 25')
      const assigned = await (await fetch(address + '&involvement=assigned&assignee=someone-else')).text()
      expect(assigned).not.toContain(notebook.title)
      const authored = await (await fetch(address + '&involvement=authored&hideRepository=fixture/notebook')).text()
      expect(authored).toContain(atlas.title)
      expect(authored).not.toContain(notebook.title)

      const picked = address + '&selected=fixture%2Fnotebook&issue=24'
      const issue = await (await fetch(picked + '&comments=1')).text()
      expect(issue).toContain('<strong>offline behavior</strong>')
      expect(issue).toContain('fixture-assignee')
      expect(issue).toContain('<strong>20</strong>')
      expect(issue).not.toContain('onerror=alert(1)')
      expect(issue).not.toContain('<strong>21</strong>')
      const nextComments = await (await fetch(picked + '&comments=2')).text()
      expect(nextComments).toContain('<strong>21</strong>')
      expect(nextComments).not.toContain('<strong>20</strong>')
      const match = issue.match(/data-issue-primary\s+href="([^"]+)"/u)
      const draft = new URL(match![1]!.replaceAll('&amp;', '&'), host)
      expect(draft.pathname).toBe('/new')
      expect(draft.searchParams.get('repo')).toBe('fixture/notebook')
      expect(draft.searchParams.get('prompt')).toBe(notebook.html_url)
      expect(draft.searchParams.get('issue')).toBe(notebook.html_url)
      expect(draft.searchParams.get('profile')).toBe(String(derivedId('issues-profile')))
      const projectLookup = host + '/prompt-link/project?repo=fixture%2Fnotebook&profile='
      expect(await (await fetch(projectLookup + derivedId('issues-profile'))).json()).toMatchObject({
        project: { id: derivedId('issues-project-0'), profile: derivedId('issues-profile') },
      })
      expect(await (await fetch(projectLookup + derivedId('other-profile'))).json()).toEqual({ project: null })
      expect((await fetch(draft)).status).toBe(200)
      expect(harness.engine.current.sessions.size).toBe(0)

      const reference = { tracker: 'github' as const, repository: 'fixture/notebook', number: 24 }
      const create = { type: 'session.create' as const, workspaceId: derivedId('issues-project-0'), driverKind: 'claude' as const, issue: reference }
      await expect(dispatch('wrong-issue-repo', { ...create, workspaceId: derivedId('issues-project-1') })).rejects.toThrow('different repository')
      await dispatch('issue-thread', create)
      const replay = await dispatch('issue-thread', create)
      expect(replay.replayed).toBe(true)
      const threadId = derivedId('issue-thread')
      expect(harness.engine.current.sessions.get(threadId)?.linkedIssues).toEqual([reference])
      await dispatch('existing-issue-thread', { ...create, issue: undefined })
      await dispatch('other-issue-thread', { ...create, workspaceId: derivedId('issues-project-2'), issue: undefined })
      await harness.engine.dispatchInternal({ id: 'fixture-issue-pr', at: 2, command: {
        type: 'thread.pull-request.link', sessionId: threadId, pullRequest: { repository: 'fixture/notebook', repositoryKey: '', number: 81 },
      } })
      const update = (thread: number, action: string, origin?: string) =>
        fetch(picked.replace('/issues?', '/issues/threads?'), {
          method: 'POST', redirect: 'manual', ...(origin && { headers: { origin } }),
          body: new URLSearchParams({ thread: String(thread), action }),
        })
      const existing = derivedId('existing-issue-thread')
      expect((await update(derivedId('other-issue-thread'), 'link')).status).toBe(409)
      expect((await update(existing, 'link', 'https://outside.invalid')).status).toBe(403)
      expect((await update(existing, 'link')).status).toBe(303)
      expect((await update(existing, 'link')).status).toBe(303)
      expect(harness.engine.current.sessions.get(existing)?.linkedIssues).toEqual([reference])
      let linked = await (await fetch(picked)).text()
      expect(linked).toContain('/s/' + threadId)
      expect(linked).toContain('/s/' + existing)
      expect(linked).toContain('fixture/notebook#81')

      harness.stop()
      harness = await serve({ port, databasePath: join(dir, 'test.sqlite') })
      expect(harness.engine.current.sessions.get(threadId)?.linkedIssues).toEqual([reference])
      expect(harness.engine.current.sessions.get(existing)?.linkedIssues).toEqual([reference])
      expect((await update(threadId, 'unlink')).status).toBe(303)
      expect((await update(threadId, 'unlink')).status).toBe(303)
      expect(harness.engine.current.sessions.get(threadId)?.linkedIssues).toEqual([])
      linked = await (await fetch(picked)).text()
      expect(linked).not.toContain('/s/' + threadId)
      expect(linked).toContain('/s/' + existing)
      expect(linked).not.toContain('fixture/notebook#81')
      expect(harness.engine.current.sessions.get(threadId)?.linkedPullRequests).toHaveLength(1)

      const foreignIssue = await (await fetch(address + '&selected=fixture%2Fprivate&issue=1')).text()
      expect(foreignIssue).toContain('This issue is outside the selected profile.')
      expect(foreignIssue).not.toContain(privateIssue.title)
      fixture.issueFailure = 'fixture/notebook'
      writeFileSync(cli.state, JSON.stringify(fixture))
      const partial = await (await fetch(address)).text()
      expect(partial).toContain(atlas.title)
      expect(partial).toContain('GitHub could not list issues for this repository.')
      expect(partial).not.toContain('Private fixture issue diagnostics')
      expect((await fetch(address, { headers: { origin: 'https://other.invalid' } })).status).toBe(403)
      expect((await fetch(address, { method: 'POST' })).status).toBe(405)
    }
    finally {
      process.chdir(cwd)
      if (path === undefined) delete process.env.PATH
      else process.env.PATH = path
    }
  }, 45_000)
})

describe('GitHub issue creation', () => {
  it.skipIf(process.platform === 'win32')('reads Markdown and YAML templates and reconciles a lost create without a second POST', async () => {
    const repository = 'fixture/issues'
    const project = join(dir, 'github-issues')
    mkdirSync(project)
    for (const args of [['init', '-qb', 'main'], ['remote', 'add', 'origin', 'https://github.com/' + repository + '.git']])
      expect(Bun.spawnSync(['git', ...args], { cwd: project }).success).toBe(true)
    const cli = fixtureGitHubCli(dir, { [repository]: { bare: join(project, '.git') } })
    const entry = (name: string, text: string) => ({ name, object: { __typename: 'Blob', text, isTruncated: false } })
    let state = JSON.parse(readFileSync(cli.state, 'utf8'))
    state.issueCanEditText = true
    state.issueCreate = {
      pageSize: 1, push: true, writes: [],
      templates: {
        templateDirectory: { __typename: 'Tree', entries: [
          entry('config.yml', 'blank_issues_enabled: false'),
          entry('form.yaml', [
            'name: Incident', 'description: Report an incident', 'title: "[Incident]"', 'labels: "incident, triage"',
            'assignees: [reviewer]', 'body:', '  - type: markdown', '    attributes:', '      value: Check existing reports.',
            '  - type: textarea', '    id: report', '    attributes:', '      label: What happened?', '      placeholder: Describe the issue.',
            '    validations:', '      required: true', '  - type: dropdown', '    attributes:', '      label: Severity',
            '      multiple: true', '      options: [High, Low]', '      default: [1]',
          ].join('\n')),
          entry('invalid.yml', 'name: ['),
        ] },
        issueTemplates: [{ filename: '.github/ISSUE_TEMPLATE/bug.md', name: 'Bug report', about: 'Explain a bug',
          title: '[Bug]', body: '  Preserve indent\n', labels: { nodes: [null, { name: 'bug' }] }, assignees: { nodes: [{ login: 'reviewer' }] } }],
      },
    }
    const save = () => writeFileSync(cli.state, JSON.stringify(state))
    const load = () => { state = JSON.parse(readFileSync(cli.state, 'utf8')) }
    save()
    const cwd = process.cwd()
    const path = process.env.PATH
    process.env.PATH = cli.bin + delimiter + path
    try {
      process.chdir(join(import.meta.dir, '../../..'))
      const profile = derivedId('gh-create-profile')
      const workspaceId = derivedId('gh-create-project')
      const dispatch = (id: string, command: Parameters<typeof harness.engine.dispatch>[0]['command']) =>
        harness.engine.dispatch({ id, at: 1, command })
      await dispatch('gh-create-profile', { type: 'profile.create', name: 'GitHub issue fixture' })
      await dispatch('gh-create-project', { type: 'workspace.add', path: realpathSync(project), profileId: profile })
      await dispatch('gh-create-trust', { type: 'workspace.trust', workspaceId, trusted: true })
      const origin = 'http://127.0.0.1:' + port
      const query = new URLSearchParams({ profile: String(profile), workspace: String(workspaceId), repository })
      const templateRequest = () => fetch(origin + '/issues/templates?' + query)
      const response = await templateRequest()
      expect(response.status).toBe(200)
      const { scope, ...choices } = await response.json()
      expect(choices).toEqual({
        canCreate: true, canTriage: true, blankIssuesEnabled: false, templates: [
          { key: '.github/ISSUE_TEMPLATE/bug.md', name: 'Bug report', about: 'Explain a bug',
            title: '[Bug]', body: '  Preserve indent\n', labels: ['bug'], assignees: ['reviewer'] },
          { key: 'form.yaml', name: 'Incident', about: 'Report an incident', title: '[Incident]',
            labels: ['incident', 'triage'], assignees: ['reviewer'],
            body: 'Check existing reports.\n\n### What happened?\n\nRequired.\n\nExample:\n> Describe the issue.\n\n### Severity\n\nChoose one or more:\n\n- High\n- Low (default)' },
        ],
      })
      const config = state.issueCreate.templates.templateDirectory.entries[0]
      config.object.text = 'blank_issues_enabled: ['
      save()
      expect((await templateRequest()).status).toBe(503)
      config.object.text = 'blank_issues_enabled: false'
      const payload = { title: 'Restore GitHub drafts', body: 'Steps:\n\n    reproduce', labels: ['bug'], assignees: ['reviewer'],
        scope, intent: crypto.randomUUID() }
      const send = (value: typeof payload) => fetch(origin + '/issues/create?' + query, {
        method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(value),
      })
      state.issueCreate.push = false
      save()
      expect((await send(payload)).status).toBe(403)
      expect(await (await templateRequest()).json()).toMatchObject({ canCreate: true, canTriage: false })
      state.issueCreate.push = true
      state.issueCreate.viewerId = 42
      save()
      expect((await send(payload)).status).toBe(409)
      state.issueCreate.viewerId = 17
      state.issueCreate.refuse = true
      save()
      const refused = await send(payload)
      expect(refused.status).toBe(422)
      expect(await refused.json()).toEqual({ status: 'refused' })
      load()
      expect(state.issueCreate.writes).toHaveLength(0)
      state.issueCreate.refuse = false
      state.issueCreate.dropReply = true
      save()
      const interrupted = await send(payload)
      expect(interrupted.status).toBe(202)
      expect(await interrupted.json()).toEqual({ status: 'pending' })
      load()
      expect(state.issueCreate.writes).toHaveLength(1)
      expect(state.issueCreate.writes[0]).toMatchObject({ labels: ['bug'], assignees: ['reviewer'] })
      const canonical = state.issues[repository][0]
      state.issues[repository].push({ ...canonical, number: 102, html_url: canonical.html_url.replace(/101$/u, '102'),
        created_at: '2026-11-28T12:00:00Z', pull_request: {} })
      save()
      harness.stop()
      harness = await serve({ port, databasePath: join(dir, 'test.sqlite') })
      const retry = await send(payload)
      expect(retry.status).toBe(200)
      const issue = { key: '101', displayKey: '#101', url: 'https://github.com/' + repository + '/issues/101' }
      expect(await retry.json()).toEqual({ status: 'created', issue, replayed: true })
      const edit = await fetch(origin + '/issues?' + new URLSearchParams({
        profile: String(profile), repository, selected: repository, issue: '101', editText: 'body',
      }))
      expect(edit.status).toBe(200)
      const html = await edit.text()
      expect(html).toContain('data-issue-text-editor')
      expect(html).toContain(payload.body)
      expect(html).not.toContain('harness:issue-create:')
      const plain = await send({ ...payload, intent: crypto.randomUUID(), title: 'Title only', body: '', labels: [], assignees: [] })
      expect(plain.status).toBe(201)
      load()
      expect(state.issueCreate.writes).toHaveLength(2)
    }
    finally {
      process.chdir(cwd)
      process.env.PATH = path
    }
  }, 40_000)
})

describe('Forgejo issue creation', () => {
  it.skipIf(process.platform === 'win32')('scopes templates and confirms a created issue only once across restarts', async () => {
    const base = 'https://forgejo.fixture.invalid/workbench'
    const repository = 'fixture/notes'
    const repositoryKey = 'forgejo:forgejo.fixture.invalid/workbench/' + repository
    const project = join(dir, 'forgejo-notes')
    mkdirSync(project)
    for (const args of [['init', '-qb', 'main'], ['remote', 'add', 'origin', base + '/' + repository + '.git']])
      expect(Bun.spawnSync(['git', ...args], { cwd: project }).success).toBe(true)
    const cli = fixtureGitHubCli(dir, {})
    fixtureForgejoCli(cli.bin)
    const fixture = {
      base, repository, viewer: 'fixture-user', viewerId: 17, selected: 'fixture-default', push: true, archived: false,
      issuesEnabled: true, issueConfigMissing: false, blankIssuesEnabled: false, issuePageSize: 1,
      logins: [{ name: 'fixture-default', url: base, user: 'fixture-user', default: 'true' }],
      issues: [] as Array<Record<string, unknown>>, createWrites: [] as Array<Record<string, unknown>>,
      dropCreateReply: false, refuseCreate: false,
      labels: [{ id: 7, name: 'needs review', color: '#5577aa' }], assignees: [{ id: 19, login: 'fixture-reviewer' }],
      templates: [
        { file_name: ' report.MD ', name: ' Bug report ', about: 'Report a bug', title: '[Bug]', content: '  keep this indentation\n',
          labels: ['needs review'], assignees: ['fixture-reviewer'] },
        { file_name: 'form.yaml', name: 'Structured form' },
      ],
    }
    const read = (): typeof fixture => JSON.parse(readFileSync(cli.state, 'utf8')).forgejo
    const save = (forgejo: typeof fixture) => writeFileSync(cli.state, JSON.stringify({ forgejo }))
    save(fixture)
    const cwd = process.cwd()
    const path = process.env.PATH
    process.env.PATH = cli.bin + delimiter + path
    try {
      process.chdir(join(import.meta.dir, '../../..'))
      const profile = derivedId('create-profile')
      const workspaceId = derivedId('create-project')
      const dispatch = (id: string, command: Parameters<typeof harness.engine.dispatch>[0]['command']) =>
        harness.engine.dispatch({ id, at: 1, command })
      await dispatch('create-profile', { type: 'profile.create', name: 'Issue creation fixture' })
      await dispatch('create-project', { type: 'workspace.add', profileId: profile, path: realpathSync(project) })
      const origin = 'http://127.0.0.1:' + port
      const endpoint = (path: string, workspace = workspaceId) => origin + '/issues/' + path + '?' + new URLSearchParams({
        profile: String(profile), workspace: String(workspace), repository: repositoryKey,
      })
      const templates = () => fetch(endpoint('templates'))
      expect((await templates()).status).toBe(404)
      await dispatch('trust-create-project', { type: 'workspace.trust', workspaceId, trusted: true })
      expect((await fetch(endpoint('templates', workspaceId + 1))).status).toBe(404)
      const list = await templates()
      expect(list.status).toBe(200)
      const { scope, ...choices } = await list.json()
      expect(scope).toMatch(/^[a-f0-9]{64}$/u)
      expect(choices).toEqual({
        canCreate: true, canTriage: true, blankIssuesEnabled: false, templates: [{
          key: 'report.MD', name: 'Bug report', about: 'Report a bug', title: '[Bug]', body: '  keep this indentation\n',
          labels: ['needs review'], assignees: ['fixture-reviewer'],
        }],
      })
      save({ ...read(), issueConfigMissing: true })
      expect(await (await templates()).json()).toMatchObject({ blankIssuesEnabled: true })
      const request = { intent: crypto.randomUUID(), scope, title: 'Reset the draft', body: 'Steps:\n\n- Reopen **Notes**.',
        labels: ['needs review'], assignees: ['fixture-reviewer'] }
      const create = (value: typeof request, headers = { 'content-type': 'application/json', origin }) =>
        fetch(endpoint('create'), { method: 'POST', headers, body: JSON.stringify(value) })
      expect((await fetch(endpoint('create'))).status).toBe(405)
      expect((await create(request, { 'content-type': 'text/plain', origin })).status).toBe(415)
      expect((await create(request, { 'content-type': 'application/json', origin: 'https://outside.invalid' })).status).toBe(403)
      expect((await create({ ...request, title: '' })).status).toBe(400)
      const rejected = await create({ ...request, labels: ['missing'] })
      expect(rejected.status).toBe(422)
      expect(await rejected.json()).toEqual({ status: 'unknown-label' })
      save({ ...read(), viewerId: 29 })
      expect((await create(request)).status).toBe(409)
      save({ ...read(), viewerId: 17, push: false })
      expect((await create(request)).status).toBe(403)
      expect(await (await templates()).json()).toMatchObject({ canCreate: true, canTriage: false })
      save({ ...read(), push: true, refuseCreate: true })
      const refused = await create(request)
      expect(refused.status).toBe(422)
      expect(await refused.json()).toEqual({ status: 'refused' })
      expect(read().createWrites).toEqual([])
      save({ ...read(), refuseCreate: false })
      const result = (number: number, replayed: boolean) => ({
        status: 'created', issue: { key: String(number), displayKey: '#' + number, url: base + '/' + repository + '/issues/' + number }, replayed,
      })
      const concurrent = await Promise.all([create(request), create(request)])
      expect(concurrent.filter(response => response.status === 201)).toHaveLength(1)
      expect([200, 201, 202]).toContain(concurrent[0]!.status)
      expect([200, 201, 202]).toContain(concurrent[1]!.status)
      expect(await concurrent.find(response => response.status === 201)!.json()).toEqual(result(101, false))
      expect((await create({ ...request, title: 'Changed on retry' })).status).toBe(409)
      const writes = read().createWrites
      expect(writes).toHaveLength(1)
      expect(writes[0]).toMatchObject({ number: 101, title: request.title, labels: [7], assignees: ['fixture-reviewer'] })
      expect(String(writes[0]?.body).split('\n\n').slice(1).join('\n\n')).toBe(request.body)
      const detailUrl = origin + '/issues?' + new URLSearchParams({
        profile: String(profile), selected: repositoryKey, repository: repositoryKey, issue: '101',
      })
      const detail = await fetch(detailUrl + '&editText=body')
      expect(detail.status).toBe(200)
      const html = await detail.text()
      expect(html).toContain(request.title)
      expect(html).toContain('data-issue-text-editor')
      expect(html).toContain(request.body)
      expect(html).not.toContain('harness:issue-create:')
      const restart = async () => {
        harness.stop()
        harness = await serve({ port, databasePath: join(dir, 'test.sqlite') })
      }
      const edited = read()
      edited.issues[0]!.body = 'Edited externally'
      save({ ...edited, archived: true })
      await restart()
      const replay = await create(request)
      expect(replay.status).toBe(200)
      expect(await replay.json()).toEqual(result(101, true))
      expect(await (await templates()).json()).toMatchObject({ canCreate: false, canTriage: false })
      save({ ...read(), archived: false, dropCreateReply: true, push: false })
      const sparse = { intent: crypto.randomUUID(), scope, title: 'Issue with only a title', body: '', labels: [], assignees: [] }
      const lost = await create(sparse)
      expect(lost.status).toBe(202)
      expect(await lost.json()).toEqual({ status: 'pending' })
      const decoy = read()
      decoy.issues.push({ ...decoy.issues[1], number: 103, html_url: base + '/' + repository + '/issues/103',
        user: { id: 33, login: 'different-viewer' }, created_at: '2026-11-27T18:00:00Z' })
      save(decoy)
      await restart()
      const recovered = await create(sparse)
      expect(recovered.status).toBe(200)
      expect(await recovered.json()).toEqual(result(102, true))
      expect(read().createWrites).toHaveLength(2)
      save({ ...read(), issuesEnabled: false })
      expect((await templates()).status).toBe(404)
      expect((await create({ ...sparse, intent: crypto.randomUUID() })).status).toBe(403)
      expect(read().createWrites).toHaveLength(2)
    }
    finally {
      process.chdir(cwd)
      process.env.PATH = path
    }
  }, 40_000)
})

describe('GitLab issue creation', () => {
  it.skipIf(process.platform === 'win32')('pins the selected project and recovers one write with numeric assignees and Markdown templates', async () => {
    const gitlabHost = 'gitlab-create.fixture.invalid:8443'
    const repository = 'team/triage/notes'
    const repositoryKey = 'gitlab:' + gitlabHost + '/' + repository
    const project = join(dir, 'gitlab-issues')
    const issueUrl = (iid: number) => 'https://' + gitlabHost + '/' + repository + '/-/issues/' + iid
    mkdirSync(project)
    for (const args of [['init', '-qb', 'main'], ['remote', 'add', 'origin', 'https://' + gitlabHost + '/' + repository + '.git']])
      expect(Bun.spawnSync(['git', ...args], { cwd: project }).success).toBe(true)
    const cli = fixtureGitHubCli(dir, {})
    fixtureGitLabCli(cli.bin)
    let state = {
      host: gitlabHost, repository, viewer: 17, archived: false, multipleAssignees: true, canEditText: true,
      members: [{ id: 34, username: 'fixture-reviewer' }, { id: 35, username: 'fixture-helper' }],
      issue: { iid: 4, web_url: issueUrl(4), title: 'Old issue', description: '', state: 'opened', labels: [],
        assignees: [], author: { id: 17, username: 'fixture-reviewer' }, created_at: '2026-11-27T12:00:00Z', updated_at: '2026-11-27T12:00:00Z' },
      otherIssues: [] as Array<Record<string, unknown>>, labels: [], notes: [], relatedRequests: [],
      creation: { dropReply: false, pageSize: 1, olderHost: false, canCreate: true, canTriage: true, issuesEnabled: true,
        apiHost: '', configuredApiHost: '', writes: [] as Array<Record<string, unknown>>, templates: [
          { key: 'Bug Report', name: ' Bug Report ', content: '  Preserve this indentation.\n' },
          { key: '../unrelated', name: 'Invalid entry', content: 'ignored' },
          { key: 'Plain', content: '' },
        ],
      },
    }
    const save = () => writeFileSync(cli.state, JSON.stringify({ gitlab: state }))
    const load = () => { state = JSON.parse(readFileSync(cli.state, 'utf8')).gitlab }
    save()
    const cwd = process.cwd()
    const path = process.env.PATH
    process.env.PATH = cli.bin + delimiter + path
    try {
      process.chdir(join(import.meta.dir, '../../..'))
      const profile = derivedId('gitlab-create-profile')
      const workspaceId = derivedId('gitlab-create-project')
      const dispatch = (id: string, command: Parameters<typeof harness.engine.dispatch>[0]['command']) =>
        harness.engine.dispatch({ id, at: 1, command })
      await dispatch('gitlab-create-profile', { type: 'profile.create', name: 'GitLab issue fixture' })
      await dispatch('gitlab-create-project', { type: 'workspace.add', path: realpathSync(project), profileId: profile })
      const origin = 'http://127.0.0.1:' + port
      const query = new URLSearchParams({ profile: String(profile), workspace: String(workspaceId), repository: repositoryKey })
      const templates = () => fetch(origin + '/issues/templates?' + query)
      expect((await templates()).status).toBe(404)
      await dispatch('gitlab-create-trust', { type: 'workspace.trust', workspaceId, trusted: true })
      state.creation.apiHost = 'gitlab-api.fixture.invalid'
      save()
      expect((await templates()).status).toBe(503)
      state.creation.configuredApiHost = state.creation.apiHost
      save()
      const listed = await templates()
      expect(listed.status).toBe(200)
      const { scope, ...choices } = await listed.json()
      expect(choices).toEqual({ canCreate: true, canTriage: true, blankIssuesEnabled: true, templates: [
        { key: 'Bug Report', name: 'Bug Report', body: '  Preserve this indentation.\n', about: '', title: '', labels: [], assignees: [] },
        { key: 'Plain', name: 'Plain', body: '', about: '', title: '', labels: [], assignees: [] },
      ] })
      state.creation.olderHost = true
      save()
      expect(await (await templates()).json()).toMatchObject({ scope, canCreate: true })
      state.creation.olderHost = false
      state.creation.canCreate = false
      save()
      expect(await (await templates()).json()).toMatchObject({ canCreate: false, canTriage: false })
      const payload = { intent: crypto.randomUUID(), scope, title: 'Restore GitLab draft', body: 'Steps:\n\n  Open **Notes**.',
        labels: ['needs triage', 'offline'], assignees: ['fixture-reviewer', '35'] }
      const send = (value: typeof payload) => fetch(origin + '/issues/create?' + query, {
        method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(value),
      })
      expect((await send(payload)).status).toBe(403)
      state.creation.canCreate = true
      state.creation.canTriage = false
      save()
      expect((await send(payload)).status).toBe(403)
      state.creation.canTriage = true
      state.viewer = 99
      save()
      expect((await send(payload)).status).toBe(409)
      state.viewer = 17
      save()
      const missing = await send({ ...payload, assignees: ['unknown'] })
      expect(missing.status).toBe(422)
      expect(await missing.json()).toEqual({ status: 'unknown-assignee' })
      expect((await send({ ...payload, labels: ['misleading,comma'] })).status).toBe(422)
      load()
      expect(state.creation.writes).toHaveLength(0)
      state.creation.dropReply = true
      save()
      const pending = await send(payload)
      expect(pending.status).toBe(202)
      expect(await pending.json()).toEqual({ status: 'pending' })
      load()
      expect(state.creation.writes).toHaveLength(1)
      expect(state.creation.writes[0]).toMatchObject({ iid: 101, labels: 'needs triage,offline', assignee_ids: [34, 35], viewer: 17 })
      expect(String(state.creation.writes[0]?.description).split('\n\n').slice(1).join('\n\n')).toBe(payload.body)
      state.otherIssues.push({ ...state.otherIssues[0], iid: 102, web_url: issueUrl(102),
        author: { id: 29, username: 'another-user' }, created_at: '2026-11-28T12:01:00Z' })
      save()
      harness.stop()
      harness = await serve({ port, databasePath: join(dir, 'test.sqlite') })
      const recovered = await send(payload)
      expect(recovered.status).toBe(200)
      expect(await recovered.json()).toEqual({ status: 'created', issue: { key: '101', displayKey: '#101', url: issueUrl(101) }, replayed: true })
      load()
      const created = state.otherIssues.shift()
      state.issue = { ...state.issue, ...created }
      save()
      const detail = await fetch(origin + '/issues?' + new URLSearchParams({
        profile: String(profile), repository: repositoryKey, selected: repositoryKey, issue: '101', editText: 'body',
      }))
      expect(detail.status).toBe(200)
      const html = await detail.text()
      expect(html.includes('data-issue-text-editor')).toBe(true)
      expect(html.includes(payload.body)).toBe(true)
      expect(html.includes('harness:issue-create:')).toBe(false)
      state.multipleAssignees = false
      save()
      expect((await send({ ...payload, intent: crypto.randomUUID() })).status).toBe(422)
      const free = await send({ ...payload, intent: crypto.randomUUID(), body: '', assignees: ['fixture-reviewer'] })
      expect(free.status).toBe(201)
      load()
      expect(state.creation.writes).toHaveLength(2)
      expect(state.creation.writes[1]).toMatchObject({ assignee_id: 34 })
      expect(state.creation.writes[1]).not.toHaveProperty('assignee_ids')
    }
    finally {
      process.chdir(cwd)
      process.env.PATH = path
    }
  }, 40_000)
})

describe('workflow agent steps', () => {
  const profile = derivedId('agent-profile')
  const workspace = derivedId('agent-project')
  const other = derivedId('agent-other')
  const address = (path: string, selected = profile) => 'http://127.0.0.1:' + port + '/workflows/' + path + '?profile=' + selected
  const post = (path: string, value: object) => fetch(address(path), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value),
  })
  const read = (id: string, selected = profile) => fetch(address('run', selected) + '&id=' + id).then(response => response.json())

  function fixtures(answer: (prompt: string, number: number) => string | 'hold' | 'fail') {
    const launched: string[] = []
    const interrupted: string[] = []
    const resolveDriver: NonNullable<ServeOptions['resolveDriver']> = kind => kind === 'codex' ? {
      kind,
      async probe() { return { status: 'ready' } },
      async create() {
        const gate = Promise.withResolvers<void>()
        let active = ''
        return {
          async *startTurn({ text }): AsyncIterable<ProviderEvent> {
            active = text
            launched.push(text)
            const reply = answer(text, launched.length)
            if (reply === 'hold') {
              await gate.promise
              return
            }
            if (reply === 'fail') {
              yield { type: 'error', message: 'Fixture provider disconnected.' }
              return
            }
            yield { type: 'assistant-delta', text: reply }
            yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
          },
          async interrupt() { interrupted.push(active); gate.resolve() },
          async respondApproval() {},
          async stop() { gate.resolve() },
        }
      },
    } : null
    return { launched, interrupted, resolveDriver }
  }

  async function restart(file: string, resolveDriver: ReturnType<typeof fixtures>['resolveDriver']) {
    harness.stop()
    harness = await serve({ port: 0, databasePath: join(dir, 'test.sqlite'), workflowDirectory: file, resolveDriver })
    port = harness.server.port!
  }

  async function setup(source: string, resolveDriver: ReturnType<typeof fixtures>['resolveDriver']) {
    await harness.engine.dispatch({ id: 'agent-profile', at: 1, command: { type: 'profile.create', name: 'Agent profile' } })
    await harness.engine.dispatch({ id: 'agent-other', at: 1, command: { type: 'profile.create', name: 'Other profile' } })
    const project = join(dir, 'agent-project')
    mkdirSync(project)
    await harness.engine.dispatch({ id: 'agent-project', at: 1, command: {
      type: 'workspace.register', profileId: profile, path: project, trusted: true,
    } })
    const file = join(dir, 'agent.ts')
    writeFileSync(file, source)
    await restart(file, resolveDriver)
    return file
  }

  async function start(workflow: string, key: string, payload?: object) {
    const response = await post('start', { workflow, key, payload })
    expect(response.status).toBe(202)
    return (await response.json()).run.runId as string
  }

  async function until(id: string, accept: (result: Awaited<ReturnType<typeof read>>) => boolean) {
    const until = performance.now() + 7500
    while (performance.now() < until) {
      const view = await read(id)
      if (accept(view)) return view
      await Bun.sleep(30)
    }
    throw new Error('Agent workflow did not finish the requested phase: ' + JSON.stringify(await read(id)))
  }

  it('corrects structured output and continues the same thread after a workflow restart', async () => {
    const fake = fixtures(prompt => prompt.startsWith('Inspect') ? 'Not JSON.'
      : prompt.startsWith('Your last reply') ? '{"ok":true}' : 'Prepared the report.')
    const file = await setup(`
      export default { name: 'report', version: 1, async run(input, { agent, ask }) {
        const analysis = await agent('Inspect fixture', {
          brief: 'Inspect the sample.', project: ${workspace}, driver: 'codex',
          returns: { type: 'object', properties: { ok: { const: true } }, required: ['ok'] },
        })
        const decision = await ask('Review output', { title: 'Continue the report?', choices: ['Yes', 'No'] })
        const report = await agent('Write report', { thread: analysis.thread, brief: 'Summarize the approved result.' })
        return { analysis: analysis.value, report: report.value, decision: decision?.choice }
      } }
    `, fake.resolveDriver)
    const id = await start('report', 'report')
    const ready = await until(id, view => view.questions.length === 1 && view.run.status === 'waiting')
    const analysis = ready.steps.find((step: any) => step.kind === 'agent')
    expect(analysis).toMatchObject({ name: 'Inspect fixture', status: 'completed', attempts: 2, turnId: 2, result: { ok: true } })
    const thread = analysis.sessionId
    expect(fake.launched).toHaveLength(2)
    expect(harness.engine.current.sessions.size).toBe(1)
    expect((await post('signal', { runId: id, wait: 'Inspect fixture', value: 'forged' })).status).toBe(409)
    expect((await read(id, other)).error).toBeDefined()
    await restart(file, fake.resolveDriver)
    expect((await post('signal', { runId: id, wait: 'Review output', value: { choice: 'Yes' } })).ok).toBe(true)
    const done = await until(id, view => view.run.status === 'completed')
    expect(done.run.result).toEqual({ analysis: { ok: true }, report: 'Prepared the report.', decision: 'Yes' })
    expect(done.steps.find((step: any) => step.name === 'Write report')).toMatchObject({ kind: 'agent', sessionId: thread, turnId: 3, attempts: 1 })
    expect(fake.launched).toHaveLength(3)
    expect(harness.engine.current.sessions.size).toBe(1)
    const browserView = await fetch(address('view') + '&run=' + id + '&transcript=' + thread + '&transcript=999999').then(response => response.json())
    const source = '/workflows/thread?profile=' + profile + '&run=' + id + '&session=' + thread
    expect(browserView.detail.steps.find((step: any) => step.name === 'Write report')).toMatchObject({
      agentHref: '/s/' + thread + '#turn-3',
      agent: { id: thread, label: 'Write report', href: '/s/' + thread + '#turn-3', source },
    })
    expect(browserView.threadTabs).toEqual([{ id: thread, label: 'Write report', href: '/s/' + thread + '#turn-3', source }])
    expect(browserView.activeThread).toBe(thread)
    expect((await fetch(address('thread', other) + '&run=' + id + '&session=' + thread)).status).toBe(404)
    expect((await fetch(address('thread') + '&run=' + id + '&session=999999')).status).toBe(404)
    expect((await fetch(address('thread') + '&run=' + id + '&session=' + thread, { method: 'POST' })).status).toBe(405)
    expect((await fetch(address('thread') + '&run=' + id + '&session=' + thread, {
      headers: { 'sec-fetch-site': 'cross-site' },
    })).status).toBe(403)
  }, 16000)

  it('recovers an interrupted provider turn with one fresh attempt and retires the original turn', async () => {
    const fake = fixtures((_prompt, count) => count === 1 ? 'hold' : 'Recovered output.')
    const file = await setup(`
      export default { name: 'recover', version: 1, async run(input, { agent }) {
        return (await agent('Run checks', { brief: 'Run fixture checks.', project: ${workspace}, driver: 'codex' })).value
      } }
    `, fake.resolveDriver)
    const id = await start('recover', 'recover')
    const running = await until(id, view => view.run.status === 'waiting' && fake.launched.length === 1)
    const oldThread = running.steps[0].sessionId
    await restart(file, fake.resolveDriver)
    const done = await until(id, view => view.run.status === 'completed')
    expect(done.run.result).toBe('Recovered output.')
    expect(done.steps[0]).toMatchObject({ kind: 'agent', attempts: 2, turnId: 1 })
    expect(done.steps[0].sessionId).not.toBe(oldThread)
    expect(harness.engine.current.sessions.get(oldThread)?.turns[0]?.status).toBe('interrupted')
    expect(fake.launched).toHaveLength(2)
  }, 16000)

  it('pauses after two failed turns and resumes the same run with a fresh budget', async () => {
    const fake = fixtures((_prompt, count) => count < 3 ? 'fail' : 'Ready after resume.')
    await setup(`
      export default { name: 'again', version: 1, resumeAfterMs: [], async run(input, { agent }) {
        return (await agent('Run checks', { brief: 'Run fixture checks.', project: ${workspace}, driver: 'codex' })).value
      } }
    `, fake.resolveDriver)
    const id = await start('again', 'again')
    const paused = await until(id, view => view.run.status === 'paused')
    expect(paused.run.detail).toBe('Fixture provider disconnected.')
    expect(paused.steps[0]).toMatchObject({ status: 'failed', attempts: 2 })
    expect(harness.engine.current.sessions.size).toBe(2)
    expect((await post('resume', { id })).ok).toBe(true)
    const done = await until(id, view => view.run.status === 'completed')
    expect(done.run).toMatchObject({ runId: id, result: 'Ready after resume.' })
    expect(done.steps[0]).toMatchObject({ status: 'completed', attempts: 1, turnId: 1 })
    expect(fake.launched).toHaveLength(3)
    expect(harness.engine.current.sessions.size).toBe(3)
  }, 16000)

  it('drops the worker while agents wait and stops only workflow-owned turns on cancellation or timeout', async () => {
    const fake = fixtures(() => 'hold')
    await setup(`
      export default [
        { name: 'hold', version: 1, async run(input, { agent }) {
          return agent('Working', { brief: 'Hold ' + input.key, project: ${workspace}, driver: 'codex' })
        } },
        { name: 'timeout', version: 1, async run(input, { agent }) {
          return agent.try('Time limited', { brief: 'Time limited fixture.', project: ${workspace}, driver: 'codex', timeout: '1.5 seconds' })
        } },
        { name: 'tick', version: 1, run() { return 'ready' } },
      ]
    `, fake.resolveDriver)
    const holds = await Promise.all([1, 2, 3, 4].map(key => start('hold', String(key), { key })))
    await Promise.all(holds.map((id, index) => until(id, view => view.run.status === 'waiting' && fake.launched.includes('Hold ' + (index + 1)))))
    const tick = await start('tick', 'tick')
    await until(tick, view => view.run.status === 'completed')
    expect((await post('cancel', { id: holds[0] })).ok).toBe(true)
    const timed = await start('timeout', 'timeout')
    const timedOut = await until(timed, view => view.run.status === 'completed')
    expect(timedOut.run.result).toMatchObject({ outcome: 'failed', reason: 'The agent ran out of time.' })
    expect(fake.interrupted.sort()).toEqual(['Hold 1', 'Time limited fixture.'])
    for (const id of holds.slice(1)) {
      const view = await read(id)
      expect(view.run.status).toBe('waiting')
      expect(harness.engine.current.sessions.get(view.steps[0].sessionId)?.turns[0]?.status).toBe('running')
    }
  }, 16000)
})

describe('durable workflow signals', () => {
  const profile = derivedId('wait-profile')
  const other = derivedId('wait-other')
  const endpoint = (path: string, selected = profile) => 'http://127.0.0.1:' + port + '/workflows' + (path ? '/' + path : '') + '?profile=' + selected
  const post = (path: string, value: object, selected = profile) => fetch(endpoint(path, selected), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value),
  })
  const questions = async (selected = profile) => (await fetch(endpoint('questions', selected)).then(response => response.json())).questions
  const details = (id: string) => fetch(endpoint('run') + '&id=' + id).then(response => response.json())

  async function restart(file: string) {
    harness.stop()
    harness = await serve({ port: 0, databasePath: join(dir, 'test.sqlite'), workflowDirectory: file })
    port = harness.server.port!
  }

  async function setup(source: string) {
    const file = join(dir, 'wait.ts')
    await harness.engine.dispatch({ id: 'wait-profile', at: 1, command: { type: 'profile.create', name: 'Wait fixture' } })
    await harness.engine.dispatch({ id: 'wait-other', at: 1, command: { type: 'profile.create', name: 'Other wait fixture' } })
    writeFileSync(file, source)
    await restart(file)
    return file
  }

  async function start(workflow: string, key: string) {
    const response = await post('start', { workflow, key })
    expect(response.status).toBe(202)
    return (await response.json()).run.runId as string
  }

  async function status(id: string, expected: string) {
    const deadline = performance.now() + 7000
    while (performance.now() < deadline) {
      const result = await details(id)
      if (result.run?.status === expected) return result
      await Bun.sleep(25)
    }
    throw new Error('Run did not reach ' + expected)
  }

  it('frees worker slots while questions wait and replays completed steps after restart', async () => {
    const activity = join(dir, 'steps.log')
    const file = await setup(`
      import { appendFileSync } from 'node:fs'
      export default [
        { name: 'approval', version: 1, async run(input, { step, ask }) {
          await step('Prepare', () => { appendFileSync(${JSON.stringify(activity)}, 'prepared\\n'); return 'Review ready' })
          const answer = await ask('approval', { title: 'Review the changes?', choices: ['Confirm', 'Hold'], data: { count: 2 } })
          return step('Decide', () => answer)
        } },
        { name: 'other', version: 1, run: () => 'Finished' },
      ]
    `)
    const ids = await Promise.all(Array.from({ length: 6 }, (_, index) => start('approval', 'request-' + index)))
    await Promise.all(ids.map(id => status(id, 'waiting')))
    const unrelated = await start('other', 'unrelated')
    expect((await status(unrelated, 'completed')).run.result).toBe('Finished')
    expect(await questions(other)).toEqual([])
    expect(await questions()).toHaveLength(6)
    const id = ids[0]!
    const before = (await questions()).find((item: any) => item.runId === id)
    expect(before).toMatchObject({ name: 'approval', request: { title: 'Review the changes?', choices: ['Confirm', 'Hold'], data: { count: 2 } } })
    await restart(file)
    expect((await questions()).find((item: any) => item.runId === id)).toEqual(before)
    expect((await post('signal', { runId: id, wait: 'approval', value: { choice: 'Confirm' } }, other)).status).toBe(404)
    expect((await post('signal', { runId: id, wait: 'approval', value: { choice: 'Unknown' } })).status).toBe(400)
    expect((await post('signal', { runId: id, wait: 'approval', value: { choice: 'Hold', reason: 4 } })).status).toBe(400)
    const signal = { runId: id, wait: 'approval', key: 'reply', value: { choice: 'Confirm', reason: 'Reviewed both.' } }
    const replies = await Promise.all([post('signal', signal), post('signal', signal)])
    expect(replies.map(response => response.status)).toEqual([200, 200])
    expect((await Promise.all(replies.map(response => response.json()))).map(reply => reply.replayed).sort()).toEqual([false, true])
    const done = await status(id, 'completed')
    expect(done.run.result).toEqual(signal.value)
    expect(done.steps.find((step: any) => step.kind === 'ask')).toMatchObject({ name: 'approval', status: 'completed', result: signal.value, attempts: 1 })
    expect(done.steps.find((step: any) => step.name === 'Prepare').attempts).toBe(1)
    expect(readFileSync(activity, 'utf8')).toBe('prepared\n'.repeat(6))
    expect((await post('signal', { ...signal, value: { choice: 'Hold' } })).status).toBe(409)
    expect((await post('signal', { ...signal, key: 'after-closed' })).status).toBe(202)
    expect((await post('cancel', { id: ids[1] })).status).toBe(200)
    expect((await details(ids[1]!)).steps.find((step: any) => step.kind === 'ask').status).toBe('failed')
    expect(await questions()).toHaveLength(4)
  }, 20_000)

  it('delivers queued channel signals to one run each and preserves deadlines and parallel work', async () => {
    let now = Date.parse('2026-11-28T12:00:00Z')
    const clock = spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const file = await setup(`
        export default [
          { name: 'intake', version: 1, async run(input, { wait }) {
            return await wait('input', { channel: 'queue' })
          } },
          { name: 'nested-wait', version: 1, run(input, { wait, step }) {
            return step('Code step', () => wait('nested'))
          } },
          { name: 'review', version: 1, async run(input, { ask, wait, step }) {
            const [answer, signal, work] = await Promise.all([
              ask('approval', { title: 'Continue?', choices: ['Yes', 'No'], timeoutMs: 60_000 }),
              wait('secondary'), step('Parallel work', async () => { await Bun.sleep(50); return 10 }),
            ])
            return { answer: answer ?? 'expired', signal, work }
          } },
        ]
      `)
      const nested = await status(await start('nested-wait', 'nested'), 'paused')
      expect(nested.run.detail).toBe('Call ask or wait from the workflow body, outside code steps.')
      const first = { workflow: 'intake', channel: 'queue', value: null, key: 'first' }
      expect(await (await post('signal', first)).json()).toEqual({ status: 'buffered', replayed: false })
      expect((await post('signal', { ...first, key: 'other', value: 'cross-profile' }, other)).status).toBe(202)
      const a = await start('intake', 'a')
      expect((await status(a, 'completed')).run.result).toBeNull()
      expect(await (await post('signal', first)).json()).toEqual({ status: 'delivered', replayed: true })
      const b = await start('intake', 'b')
      await status(b, 'waiting')
      await restart(file)
      expect((await post('signal', { ...first, key: 'second', value: 'next' })).status).toBe(200)
      expect((await status(b, 'completed')).run.result).toBe('next')

      const c = await start('review', 'c')
      const waiting = await status(c, 'waiting')
      expect(waiting.steps.find((step: any) => step.name === 'Parallel work')).toMatchObject({ status: 'completed', result: 10, attempts: 1 })
      expect(waiting.questions[0].deadline).toBe('2026-11-28T12:01:00.000Z')
      now += 60_000
      await restart(file)
      // This delivery is independent of the first wait's timeout.
      expect((await post('signal', { runId: c, wait: 'secondary', value: { ready: true }, key: 'external' })).status).toBe(200)
      const done = await status(c, 'completed')
      expect(done.run.result).toEqual({ answer: 'expired', signal: { ready: true }, work: 10 })
      expect(done.steps.find((step: any) => step.kind === 'ask')).toMatchObject({ status: 'completed', detail: 'Timed out.' })
      expect(done.steps.find((step: any) => step.name === 'Parallel work').attempts).toBe(1)
      expect(await questions()).toEqual([])

      expect((await post('signal', { ...first, key: 'expires', value: 'stale' })).status).toBe(202)
      now += 7 * 24 * 60 * 60 * 1000
      const [left, right] = await Promise.all([start('intake', 'left'), start('intake', 'right')])
      await Promise.all([status(left!, 'waiting'), status(right!, 'waiting')])
      const concurrent = await Promise.all(['one', 'two'].map(value => post('signal', { ...first, key: value, value })))
      expect(concurrent.map(response => response.status)).toEqual([200, 200])
      const delivered = await Promise.all([status(left!, 'completed'), status(right!, 'completed')])
      expect(delivered.map(item => item.run.result).sort()).toEqual(['one', 'two'])
    }
    finally { clock.mockRestore() }
  }, 22_000)

  it('validates live and early signals using the schema saved with each wait', async () => {
    const file = await setup(`
      export default [{ name: 'typed-intake', version: 1, async run(input, { wait }) {
        if (input.held) await wait('release')
        return await wait('permit', {
          channel: input.channel,
          returns: input.text ? { type: 'string' } : {
            $defs: { change: { type: 'integer', minimum: 1 } },
            type: 'object', required: ['change'], additionalProperties: false,
            properties: { change: { $ref: '#/$defs/change' } },
          },
        })
      } }]
    `)
    const begin = async (key: string, payload: object) => {
      const response = await post('start', { workflow: 'typed-intake', key, payload })
      expect(response.status).toBe(202)
      return (await response.json()).run.runId as string
    }
    const channel = { workflow: 'typed-intake', channel: 'intake' }
    const early = { ...channel, key: 'early-text', value: 'for a later run' }
    const permit = { ...channel, key: 'early-permit', value: { change: 7 } }
    expect((await post('signal', early)).status).toBe(202)
    expect((await post('signal', permit)).status).toBe(202)
    const first = await begin('first', { channel: 'intake' })
    expect((await status(first, 'completed')).run.result).toEqual(permit.value)
    expect(await (await post('signal', early)).json()).toEqual({ status: 'buffered', replayed: true })
    expect(await (await post('signal', permit)).json()).toEqual({ status: 'delivered', replayed: true })
    const later = await begin('later', { channel: 'intake', text: true })
    expect((await status(later, 'completed')).run.result).toBe(early.value)

    const active = await begin('active', { channel: 'live' })
    await status(active, 'waiting')
    await restart(file)
    const send = { runId: active, wait: 'permit', key: 'live-permit' }
    for (const value of [{}, { change: 0 }, { change: '1' }, { change: 1, extra: true }, null]) {
      const response = await post('signal', { ...send, value })
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({ error: 'invalid', detail: 'The value does not match the JSON Schema for permit.' })
    }
    expect((await post('signal', { ...channel, channel: 'live', key: 'wrong-live', value: 'too early' })).status).toBe(400)
    expect((await details(active)).run.status).toBe('waiting')
    expect((await post('signal', { ...send, value: { change: 1 } })).status).toBe(200)
    expect((await status(active, 'completed')).run.result).toEqual({ change: 1 })

    const held = await begin('held', { held: true })
    await status(held, 'waiting')
    const invalid = { runId: held, wait: 'permit', key: 'invalid-early', value: 7 }
    expect((await post('signal', invalid)).status).toBe(202)
    expect((await post('signal', { ...invalid, key: 'valid-early', value: { change: 8 } })).status).toBe(202)
    expect((await post('signal', { runId: held, wait: 'release', value: null })).status).toBe(200)
    expect((await status(held, 'completed')).run.result).toEqual({ change: 8 })
    expect((await post('signal', invalid)).status).toBe(409)
  })

  it('reopens an untyped wait from the old database and pauses on invalid schemas', async () => {
    const file = await setup(`
      export default [
        { name: 'legacy', version: 1, run(input, { wait }) { return wait('payload') } },
        { name: 'broken', version: 1, run(input, { wait }) {
          return wait('payload', { returns: { $ref: '#/$defs/missing' } })
        } },
      ]
    `)
    const legacy = await start('legacy', 'legacy')
    await status(legacy, 'waiting')
    harness.stop()
    using previous = new Database(join(dir, 'test.sqlite'))
    previous.exec('ALTER TABLE harness_workflow_waits DROP COLUMN returns_schema')
    await restart(file)
    const value = ['mixed', 1, null]
    expect((await post('signal', { runId: legacy, wait: 'payload', value })).status).toBe(200)
    expect((await status(legacy, 'completed')).run.result).toEqual(value)
    const broken = await status(await start('broken', 'broken'), 'paused')
    expect(broken.run.detail).toBe('The wait needs a valid, synchronous JSON Schema (Draft 2020-12).')
    expect(broken.steps).toEqual([])
  })

  it('replays one child after restart and gives its result to the original parent', async () => {
    const file = await setup(`
      const child = { name: 'child', version: 1, async run(input, { title, ask }) {
        title('Approve inputs')
        const answer = await ask('choice', { title: 'Continue?', choices: ['Yes', 'No'] })
        return { input, choice: answer.choice }
      } }
      const newer = { ...child, version: 2, run() { throw new Error('Wrong version') } }
      const parent = { name: 'parent', version: 1, async run(input, { step, invoke }) {
        const prepared = await step('Prepare', () => 17)
        return invoke('review', child, prepared)
      } }
      export default [parent, child, newer]
    `)
    const parent = await start('parent', 'parent')
    const waiting = await status(parent, 'waiting')
    expect(waiting.run.detail).toBe('review')
    const invocation = waiting.steps.find((step: any) => step.name === 'review')
    expect(invocation).toMatchObject({ kind: 'invoke', attempts: 1, status: 'running' })
    const child = invocation.childRunId as string
    await status(child, 'waiting')
    expect((await details(child)).run).toMatchObject({ parentRunId: parent, version: 1 })
    expect((await post('signal', { runId: parent, wait: 'review', value: { outcome: 'completed', value: 'wrong' } })).status).toBe(409)
    expect((await post('cancel', { id: child }, other)).status).toBe(404)
    await restart(file)
    const replay = await post('start', { workflow: 'parent', key: 'parent' })
    expect(replay.status).toBe(200)
    expect((await replay.json()).run.runId).toBe(parent)
    expect((await post('signal', { runId: child, wait: 'choice', value: { choice: 'Yes' } })).status).toBe(200)
    const done = await status(parent, 'completed')
    expect(done.run.result).toEqual({ outcome: 'completed', value: { input: 17, choice: 'Yes' } })
    expect(done.steps).toEqual([
      expect.objectContaining({ name: 'Prepare', attempts: 1 }),
      expect.objectContaining({ name: 'review', attempts: 1, status: 'completed', childRunId: child }),
    ])
    const list = await fetch(endpoint('')).then(response => response.json())
    expect(list.runs.filter((run: any) => run.parentRunId === parent).map((run: any) => run.runId)).toEqual([child])
  })

  it('reports terminal child outcomes and cancels descendants atomically', async () => {
    await setup(`
      const leaf = { name: 'leaf', version: 1, async run(input, { wait, stop, skip }) {
        if (input === 'stop') return stop('Already done')
        if (input === 'skip') return skip('Outside this workflow')
        return wait('halt')
      } }
      const child = { name: 'middle', version: 1, run: (input, { invoke }) => invoke('leaf', leaf, input) }
      const parent = { name: 'root', version: 1, run: (input, { invoke }) => invoke('middle', child, input) }
      export default [parent, child, leaf]
    `)
    const begin = async (key: string, payload: string) => {
      const response = await post('start', { workflow: 'root', key, payload })
      expect(response.status).toBe(202)
      return (await response.json()).run.runId as string
    }
    const list = async () => (await fetch(endpoint('')).then(response => response.json())).runs
    for (const [payload, outcome, reason] of [['stop', 'stopped', 'Already done'], ['skip', 'skipped', 'Outside this workflow']]) {
      const root = await begin(payload, payload)
      const done = await status(root, 'completed')
      expect(done.run.result).toEqual({ outcome: 'completed', value: { outcome, reason } })
    }
    expect((await list()).some((run: any) => run.status === 'skipped')).toBe(false)
    const inclusive = await fetch(endpoint('') + '&skipped=1').then(response => response.json())
    expect(inclusive.runs.find((run: any) => run.status === 'skipped')?.detail).toBe('Outside this workflow')
    const descendants = async (root: string) => {
      const waiting = await status(root, 'waiting')
      const child = waiting.steps[0].childRunId as string
      const leaf = (await status(child, 'waiting')).steps[0].childRunId as string
      await status(leaf, 'waiting')
      return [child, leaf] as const
    }
    const root = await begin('cascade', 'hold')
    const [child, leaf] = await descendants(root)
    expect((await post('cancel', { id: root, reason: 'Superseded' })).status).toBe(200)
    for (const runId of [root, child, leaf]) {
      expect((await details(runId)).run).toMatchObject({ status: 'cancelled', detail: 'Superseded' })
    }
    const surviving = await begin('surviving', 'hold')
    const [middle, inner] = await descendants(surviving)
    expect((await post('cancel', { id: middle, reason: 'Skip that branch' })).status).toBe(200)
    expect((await status(surviving, 'completed')).run.result).toEqual({ outcome: 'cancelled', reason: 'Skip that branch' })
    expect((await details(inner)).run.status).toBe('cancelled')
    expect((await list()).filter((run: any) => run.parentRunId === surviving).map((run: any) => run.runId)).toEqual([middle])
  })

  it('leaves its parent waiting while a child is paused and resumes the same invocation', async () => {
    const gate = join(dir, 'ready')
    await setup(`
      import { existsSync } from 'node:fs'
      const leaf = { name: 'leaf', version: 1, run(input, { step }) {
        return step('Check input', () => {
          if (!existsSync(${JSON.stringify(gate)})) throw new Error('Missing input')
          return 3
        })
      } }
      const parent = { name: 'root', version: 1, run(input, { invoke }) { return invoke('child', leaf, null) } }
      const collision = { name: 'collision', version: 1, async run(input, { step, invoke }) {
        await step('child', () => 1)
        return invoke('child', leaf, null)
      } }
      export default [parent, leaf, collision]
    `)
    const parent = await start('root', 'resume-child')
    const pending = await status(parent, 'waiting')
    const child = pending.steps[0].childRunId as string
    await status(child, 'paused')
    expect((await details(parent)).run.status).toBe('waiting')
    writeFileSync(gate, '')
    expect((await post('resume', { id: child })).status).toBe(200)
    expect((await status(parent, 'completed')).run.result).toEqual({ outcome: 'completed', value: 3 })
    expect((await details(child)).steps[0].attempts).toBe(2)
    const duplicate = await status(await start('collision', 'duplicate-name'), 'paused')
    expect(duplicate.run.detail).toBe('Each workflow invocation needs a unique name in this run.')
    const runs = (await fetch(endpoint('')).then(response => response.json())).runs
    expect(runs.filter((run: any) => run.parentRunId === duplicate.run.runId)).toEqual([])
  })

  it('retries cleanup without running the workflow body again and records each terminal outcome', async () => {
    let now = Date.parse('2026-11-28T12:00:00Z')
    const clock = spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const log = join(dir, 'cleanup')
      const gate = join(dir, 'ready')
      const file = await setup(`
        import { appendFileSync, existsSync } from 'node:fs'
        const log = ${JSON.stringify(log)}
        export default [{
          name: 'cleanup', version: 1,
          async run(input, { step, stop, skip }) {
            appendFileSync(log, 'body:' + input + '\\n')
            await step('Prepare', () => 7)
            if (input === 'stop') return stop('Finished early')
            if (input === 'skip') return skip('Outside scope')
            return 9
          },
          onEnd(input, end) {
            appendFileSync(log, 'end:' + input + ':' + end.outcome + ':' + (end.reason ?? '') + '\\n')
            if (!existsSync(${JSON.stringify(gate)})) throw new Error('Fixture failure')
          },
        }]
      `)
      const prepare = async (payload: string) => {
        const response = await post('start', { workflow: 'cleanup', key: payload, payload })
        expect(response.status).toBe(202)
        return (await response.json()).run.runId as string
      }
      const id = await prepare('complete')
      const deadline = performance.now() + 3000
      while (performance.now() < deadline && !(await details(id)).steps.some((step: any) => step.name === 'onEnd' && step.status === 'failed'))
        await Bun.sleep(25)
      const retry = await details(id)
      expect(retry.run.status).toBe('running')
      expect(retry.steps.find((step: any) => step.name === 'onEnd')).toMatchObject({ kind: 'cleanup', status: 'failed', attempts: 1,
        retryAt: '2026-11-28T12:00:02.000Z',
      })
      writeFileSync(gate, '')
      now += 10_000
      await restart(file)
      const done = await status(id, 'completed')
      expect(done.run.result).toBe(9)
      expect(done.steps.find((step: any) => step.name === 'onEnd')).toMatchObject({ status: 'completed', attempts: 2 })
      expect(done.steps.find((step: any) => step.name === 'Prepare').attempts).toBe(1)
      for (const [input, outcome, reason] of [['stop', 'stopped', 'Finished early'], ['skip', 'skipped', 'Outside scope']]) {
        const ended = await status(await prepare(input), outcome!)
        expect(ended.run.detail).toBe(reason!)
        expect(ended.steps.find((step: any) => step.name === 'onEnd')).toMatchObject({ status: 'completed', attempts: 1 })
      }
      expect(readFileSync(log, 'utf8')).toBe('body:complete\nend:complete:completed:\nend:complete:completed:\nbody:stop\nend:stop:stopped:Finished early\nbody:skip\nend:skip:skipped:Outside scope\n')
    }
    finally { clock.mockRestore() }
  }, 15000)

  it('drains an active step before cancellation cleanup and preserves its retry after restart', async () => {
    let now = Date.parse('2026-11-28T12:00:00Z')
    const clock = spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const started = join(dir, 'started')
      const release = join(dir, 'release')
      const log = join(dir, 'cancel-log')
      const gate = join(dir, 'cleanup-ready')
      const file = await setup(`
        import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
        export default [{
          name: 'cleanup', version: 1,
          run(input, { step }) {
            return step('Active work', async () => {
              writeFileSync(${JSON.stringify(started)}, 'started')
              while (!existsSync(${JSON.stringify(release)})) await Bun.sleep(10)
              appendFileSync(${JSON.stringify(log)}, 'drained\\n')
            })
          },
          onEnd(input, end) {
            appendFileSync(${JSON.stringify(log)}, end.outcome + ':' + end.reason + '\\n')
            if (!existsSync(${JSON.stringify(gate)})) throw new Error('Fixture failure')
          },
        }]
      `)
      const id = await start('cleanup', 'cancel')
      const active = await status(id, 'running')
      expect(active.steps.find((step: any) => step.name === 'Active work')?.status).toBe('running')
      expect((await post('cancel', { id, reason: 'Superseded' })).status).toBe(200)
      await Bun.sleep(25)
      expect((await details(id)).steps.find((step: any) => step.name === 'onEnd')?.attempts).toBe(0)
      writeFileSync(release, '')
      const deadline = performance.now() + 3000
      while (performance.now() < deadline && !(await details(id)).steps.some((step: any) => step.name === 'onEnd' && step.status === 'failed'))
        await Bun.sleep(25)
      expect((await details(id)).steps.find((step: any) => step.name === 'onEnd')).toMatchObject({ status: 'failed', attempts: 1,
        retryAt: '2026-11-28T12:05:00.000Z',
      })
      expect(readFileSync(log, 'utf8')).toBe('drained\ncancelled:Superseded\n')
      expect((await post('cancel', { id, reason: 'Duplicate' })).status).toBe(200)
      writeFileSync(gate, '')
      now += 2 * 86_400_000
      await restart(file)
      const restored = performance.now() + 4500
      while (performance.now() < restored && !(await details(id)).steps.some((step: any) => step.name === 'onEnd' && step.status === 'completed'))
        await Bun.sleep(25)
      const done = await details(id)
      expect(done.run).toMatchObject({ status: 'cancelled', detail: 'Superseded' })
      expect(done.steps.find((step: any) => step.name === 'onEnd')).toMatchObject({ status: 'completed', attempts: 2, retryAt: null })
      expect(readFileSync(log, 'utf8')).toBe('drained\ncancelled:Superseded\ncancelled:Superseded\n')
    }
    finally { clock.mockRestore() }
  }, 16000)

  it('pauses exhausted cleanup and retries it without resuming the completed body', async () => {
    let now = Date.parse('2026-11-28T12:00:00Z')
    const clock = spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const gate = join(dir, 'ready')
      const body = join(dir, 'body')
      await setup(`
        import { appendFileSync, existsSync } from 'node:fs'
        export default [
          { name: 'end', version: 1, run() {
            appendFileSync(${JSON.stringify(body)}, 'once')
            return 8
          }, onEnd() {
            if (!existsSync(${JSON.stringify(gate)})) throw new Error('fixture')
          } },
          { name: 'tick', version: 1, run(input, { step }) {
            return step('onEnd', () => 1)
          } },
        ]
      `)
      const id = await start('end', 'end')
      for (const [index, delay] of [2000, 4000, 8000, 0].entries()) {
        const deadline = performance.now() + 3000
        while (performance.now() < deadline) {
          const cleanup = (await details(id)).steps.find((step: any) => step.kind === 'cleanup')
          if (cleanup?.status === 'failed' && cleanup.attempts === index + 1) break
          await Bun.sleep(25)
        }
        const cleanup = (await details(id)).steps.find((step: any) => step.kind === 'cleanup')
        expect(cleanup?.attempts).toBe(index + 1)
        expect(cleanup?.retryAt).toBe(delay ? new Date(now + delay).toISOString() : null)
        if (delay) {
          now += delay
          const legacy = await status(await start('tick', 'tick-' + index), 'completed')
          expect(legacy.steps[0]).toMatchObject({ name: 'onEnd', kind: 'step', status: 'completed' })
        }
      }
      expect((await details(id)).run.status).toBe('paused')
      writeFileSync(gate, '')
      expect((await post('resume', { id })).status).toBe(200)
      const done = await status(id, 'completed')
      expect(done.run.result).toBe(8)
      expect(done.steps.find((step: any) => step.kind === 'cleanup')).toMatchObject({ status: 'completed', attempts: 5 })
      expect(readFileSync(body, 'utf8')).toBe('once')
    }
    finally { clock.mockRestore() }
  }, 16000)

  it('keeps the original cleanup definition pinned across restarts', async () => {
    let now = Date.parse('2026-11-28T12:00:00Z')
    const clock = spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const gate = join(dir, 'success')
      const proof = join(dir, 'cleanup-proof')
      const source = `
        import { existsSync, writeFileSync } from 'node:fs'
        export default {
          name: 'versioned', version: 1, run() { return 31 },
          onEnd() {
            if (!existsSync(${JSON.stringify(gate)})) throw new Error('Retry later')
            writeFileSync(${JSON.stringify(proof)}, 'original')
          },
        }
      `
      const original = await setup(source)
      const id = await start('versioned', 'original')
      const deadline = performance.now() + 3000
      while (performance.now() < deadline && (await details(id)).run.cleanup?.status !== 'failed') await Bun.sleep(25)
      expect((await details(id)).run.cleanup).toMatchObject({ status: 'failed' })
      const changed = join(dir, 'changed.ts')
      writeFileSync(changed, source.replace("'original'", "'wrong version'"))
      writeFileSync(gate, '')
      now += 60_000
      await restart(changed)
      const paused = await status(id, 'paused')
      expect(paused.run.detail).toContain('Restore its original definition')
      expect(paused.steps.find((step: any) => step.kind === 'cleanup')?.attempts).toBe(1)
      expect((await post('resume', { id })).status).toBe(409)
      await restart(original)
      expect((await post('resume', { id })).status).toBe(200)
      const done = await status(id, 'completed')
      expect(done.run.result).toBe(31)
      expect(readFileSync(proof, 'utf8')).toBe('original')
    }
    finally { clock.mockRestore() }
  }, 14000)

  it.skipIf(process.platform === 'win32')('replays a cleanup issue receipt after a cancelled run restarts', async () => {
    let now = Date.parse('2026-11-28T12:00:00Z')
    const clock = spyOn(Date, 'now').mockImplementation(() => now)
    const priorPath = process.env.PATH
    try {
      const project = join(dir, 'workbench')
      mkdirSync(project)
      const repository = 'fixture/cleanup'
      for (const args of [['init', '-qb', 'main'], ['remote', 'add', 'origin', 'https://github.com/' + repository + '.git']])
        expect(Bun.spawnSync(['git', ...args], { cwd: project }).success).toBe(true)
      const cli = fixtureGitHubCli(dir, { [repository]: { bare: join(project, '.git') } })
      const state = JSON.parse(readFileSync(cli.state, 'utf8'))
      state.issueCreate = { push: true, writes: [] }
      writeFileSync(cli.state, JSON.stringify(state))
      process.env.PATH = cli.bin + delimiter + priorPath
      const gate = join(dir, 'cleanup-complete')
      const file = await setup(`
        import { existsSync } from 'node:fs'
        export default {
          name: 'cleanup-issue', version: 1, run(input, { wait }) { return wait('hold') },
          async onEnd(input, end, { issues }) {
            await issues.create({ project: 'workbench', title: 'Record ' + end.outcome })
            if (!existsSync(${JSON.stringify(gate)})) throw new Error('Fixture failure after the write')
          },
        }
      `)
      const workspaceId = derivedId('cleanup-project')
      await harness.engine.dispatch({ id: 'cleanup-project', at: 1, command: {
        type: 'workspace.add', profileId: profile, path: realpathSync(project),
      } })
      await harness.engine.dispatch({ id: 'cleanup-trust', at: 1, command: { type: 'workspace.trust', workspaceId, trusted: true } })
      const id = await start('cleanup-issue', 'cleanup-issue')
      await status(id, 'waiting')
      expect((await post('cancel', { id })).status).toBe(200)
      const readAttempt = async (status: string) => {
        const deadline = performance.now() + 6000
        while (performance.now() < deadline) {
          const view = await details(id)
          if (view.steps.find((step: any) => step.kind === 'cleanup')?.status === status) return view
          await Bun.sleep(30)
        }
        throw new Error('Cleanup did not reach ' + status)
      }
      const failed = await readAttempt('failed')
      expect(failed.references).toEqual([expect.objectContaining({ step: 'onEnd', displayKey: '#101' })])
      writeFileSync(gate, '')
      now += 5 * 60_000
      await restart(file)
      const done = await readAttempt('completed')
      expect(done.run.status).toBe('cancelled')
      expect(done.references).toEqual(failed.references)
      expect(done.steps.find((step: any) => step.kind === 'cleanup')?.attempts).toBe(2)
      expect(JSON.parse(readFileSync(cli.state, 'utf8')).issueCreate.writes).toHaveLength(1)
    }
    finally {
      process.env.PATH = priorPath
      clock.mockRestore()
    }
  }, 17000)
})

describe('automatic workflow recovery', () => {
  const profile = derivedId('recovery-profile')
  const endpoint = (path: string) => 'http://127.0.0.1:' + port + '/workflows/' + path + '?profile=' + profile
  const post = (path: string, body: object) => fetch(endpoint(path), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  const read = (id: string) => fetch(endpoint('run') + '&id=' + id).then(response => response.json())

  async function setup(source: string) {
    await harness.engine.dispatch({ id: 'recovery-profile', at: 1, command: { type: 'profile.create', name: 'Recovery fixture' } })
    const file = join(dir, 'recovery.ts')
    writeFileSync(file, source)
    await restart(file)
    return file
  }

  async function restart(file: string) {
    harness.stop()
    harness = await serve({ port: 0, databasePath: join(dir, 'test.sqlite'), workflowDirectory: file })
    port = harness.server.port!
  }

  async function start(workflow: string, key: string) {
    const response = await post('start', { workflow, key })
    expect(response.status).toBe(202)
    return (await response.json()).run.runId as string
  }

  async function until(id: string, condition: (view: Awaited<ReturnType<typeof read>>) => boolean) {
    const deadline = performance.now() + 4000
    while (performance.now() < deadline) {
      const view = await read(id)
      if (condition(view)) return view
      await Bun.sleep(25)
    }
    throw new Error('Workflow did not reach the expected recovery state.')
  }

  it('wakes durable sleeps in order across restart without accepting signals', async () => {
    let now = Date.parse('2026-11-28T12:00:00Z')
    const clock = spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const log = join(dir, 'sleep-progress')
      const file = await setup(`
        import { appendFileSync } from 'node:fs'
        export default [
          { name: 'nap', version: 1, async run(input, { step, sleep, wait }) {
            await step('Prepare', () => appendFileSync(${JSON.stringify(log)}, 'prepared'))
            await sleep('Now', 0)
            const [, , received] = await Promise.all([
              sleep('Early', [1, 0]).then(() => step('After early', () => appendFileSync(${JSON.stringify(log)}, '-early'))),
              sleep('Late', { seconds: 5 }),
              wait('Answer'),
            ])
            return { received }
          } },
          { name: 'tick', version: 1, run() { return 1 } },
        ]
      `)
      const id = await start('nap', 'first')
      const waiting = await until(id, view => view.run.status === 'waiting')
      const earlyAt = now + 1_000
      const lateAt = now + 5_000
      expect(waiting.steps.find((step: any) => step.name === 'Now')).toMatchObject({ kind: 'sleep', status: 'completed', detail: null })
      expect(waiting.steps.find((step: any) => step.name === 'Early')).toMatchObject({ kind: 'sleep', status: 'running', wakesAt: new Date(earlyAt).toISOString() })
      expect(waiting.steps.find((step: any) => step.name === 'Late')).toMatchObject({ kind: 'sleep', status: 'running', wakesAt: new Date(lateAt).toISOString() })
      const signal = (wait: string) => post('signal', { runId: id, wait, value: 'ready' })
      expect((await signal('Late')).status).toBe(409)
      expect((await signal('\n' + 'sleep:Late')).status).toBe(400)
      expect((await signal('Answer')).status).toBe(200)
      await until(id, view => view.run.status === 'waiting' && view.steps.find((step: any) => step.name === 'Answer')?.status === 'completed')
      now = earlyAt - 1
      await restart(file)
      const beforeWake = await read(id)
      expect(beforeWake.steps.find((step: any) => step.name === 'Early')).toMatchObject({ kind: 'sleep', status: 'running', wakesAt: new Date(earlyAt).toISOString() })
      expect(readFileSync(log, 'utf8')).toBe('prepared')
      now++
      await start('tick', 'early-clock')
      const firstWake = await until(id, view => view.run.status === 'waiting' && view.steps.some((step: any) => step.name === 'After early'))
      expect(firstWake.steps.find((step: any) => step.name === 'Early')).toMatchObject({ status: 'completed', detail: null, endedAt: new Date(earlyAt).toISOString() })
      expect(firstWake.steps.find((step: any) => step.name === 'Late')?.status).toBe('running')
      now = lateAt
      await start('tick', 'late-clock')
      const done = await until(id, view => view.run.status === 'completed')
      expect(done.run).toMatchObject({ result: { received: 'ready' }, pauses: 0 })
      expect(done.steps.find((step: any) => step.name === 'Late')).toMatchObject({ status: 'completed', detail: null, endedAt: new Date(lateAt).toISOString() })
      expect(readFileSync(log, 'utf8')).toBe('prepared-early')
    }
    finally { clock.mockRestore() }
  }, 14000)

  it('wakes a short sleep before the regular scheduler scan', async () => {
    await setup(`
      export default { name: 'short', version: 1, async run(input, { sleep }) {
        await sleep('Brief pause', '250 millis')
        return true
      } }
    `)
    const id = await start('short', 'short')
    const done = await until(id, view => view.run.status === 'completed')
    const step = done.steps[0]
    expect(step).toMatchObject({ kind: 'sleep', status: 'completed', detail: null })
    expect(Date.parse(step.wakesAt) - Date.parse(step.startedAt)).toBe(250)
    expect(Date.parse(step.endedAt) - Date.parse(step.wakesAt)).toBeGreaterThanOrEqual(0)
    expect(Date.parse(step.endedAt) - Date.parse(step.wakesAt)).toBeLessThan(1200)
  }, 5000)

  it('cancels sleeping runs and rejects duplicate, nested, or invalid sleeps', async () => {
    let now = Date.parse('2026-11-28T12:00:00Z')
    const clock = spyOn(Date, 'now').mockImplementation(() => now)
    try {
      await setup(`
        export default [
          { name: 'long-nap', version: 1, async run(input, { sleep, step }) {
            await sleep('Settle', '2 minutes')
            return step('Must not run', () => false)
          } },
          { name: 'duplicate-nap', version: 1, resumeAfterMs: [], async run(input, { sleep, wait }) {
            return Promise.all([sleep('Shared', '2 minutes'), wait('Shared')])
          } },
          { name: 'nested-nap', version: 1, resumeAfterMs: [], async run(input, { sleep, step }) {
            return step('Run', () => sleep('Nested', 10n))
          } },
          { name: 'invalid-nap', version: 1, resumeAfterMs: [], async run(input, { sleep }) {
            return sleep('Wait', { weeks: Infinity })
          } },
          { name: 'tick', version: 1, run() { return null } },
        ]
      `)
      const id = await start('long-nap', 'cancel')
      await until(id, view => view.run.status === 'waiting')
      expect((await post('cancel', { id })).ok).toBe(true)
      now += 125_000
      await start('tick', 'after-cancel')
      const cancelled = await read(id)
      expect(cancelled.run.status).toBe('cancelled')
      expect(cancelled.steps).toHaveLength(1)
      expect(cancelled.steps[0]).toMatchObject({ kind: 'sleep', status: 'failed', detail: 'Run cancelled.' })
      for (const [workflow, problem] of [
        ['invalid-nap', 'finite, nonnegative sleep duration'],
        ['nested-nap', 'outside code steps'],
        ['duplicate-nap', 'unique name'],
      ]) {
        const rejected = await start(workflow, 'rejected')
        const paused = await until(rejected, view => view.run.status === 'paused')
        expect(paused.run.detail).toContain(problem)
        expect(paused.run.resumesAt).toBeNull()
      }
    }
    finally { clock.mockRestore() }
  }, 14000)

  it('continues a stateful retry schedule across restart and stops on a permanent failure', async () => {
    let now = Date.parse('2026-11-28T12:00:00Z')
    const clock = spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const decisions = join(dir, 'schedule-decisions')
      const failures = join(dir, 'step-attempts')
      const file = await setup(`
        import { appendFileSync, existsSync, readFileSync } from 'node:fs'
        export default [
          { name: 'classified', version: 1, async run(input, { step }) {
            return step.try('Read checks', {
              retry: {
                times: 4,
                schedule({ attempt, remaining, failedAt, error, reason, state }) {
                  appendFileSync(${JSON.stringify(decisions)}, JSON.stringify({ attempt, remaining, failedAt, reason, state }) + '\\n')
                  if (error.code === 'PERMANENT') return null
                  if (state) return { after: state.nextDelay }
                  return { after: '1 second', state: { nextDelay: 5000 } }
                },
              },
            }, () => {
              const file = ${JSON.stringify(failures)}
              const attempts = existsSync(file) ? readFileSync(file, 'utf8').length : 0
              appendFileSync(file, 'x')
              throw Object.assign(new Error(attempts === 2 ? 'Access was revoked.' : 'Checks are unavailable.'), {
                code: attempts === 2 ? 'PERMANENT' : 'TRANSIENT',
              })
            })
          } },
          { name: 'tick', version: 1, run() { return true } },
        ]
      `)
      const id = await start('classified', 'retry-policy')
      const first = await until(id, view => view.run.status === 'waiting')
      expect(first.steps[0]).toMatchObject({ attempts: 1, retryAt: new Date(now + 1000).toISOString() })
      expect(JSON.stringify(first)).not.toContain('nextDelay')
      const due = now + 1000
      now = due - 1
      await restart(file)
      expect((await read(id)).steps[0].retryAt).toBe(first.steps[0].retryAt)
      expect(readFileSync(decisions, 'utf8').trim().split('\n')).toHaveLength(1)
      now++
      await start('tick', 'second')
      const second = await until(id, view => view.run.status === 'waiting' && view.steps[0]?.attempts === 2)
      expect(second.steps[0].retryAt).toBe(new Date(now + 5000).toISOString())
      now += 5000
      await start('tick', 'third')
      const done = await until(id, view => view.run.status === 'completed')
      expect(done.run).toMatchObject({ pauses: 0, result: { outcome: 'failed', reason: 'Access was revoked.' } })
      expect(done.steps[0]).toMatchObject({ attempts: 3, retryAt: null, status: 'completed' })
      expect(readFileSync(decisions, 'utf8').trim().split('\n').map(line => JSON.parse(line))).toEqual([
        { attempt: 1, remaining: 4, failedAt: due - 1000, reason: 'Checks are unavailable.', state: null },
        { attempt: 2, remaining: 3, failedAt: due, reason: 'Checks are unavailable.', state: { nextDelay: 5000 } },
        { attempt: 3, remaining: 2, failedAt: now, reason: 'Access was revoked.', state: { nextDelay: 5000 } },
      ])
      expect(readFileSync(failures, 'utf8')).toBe('xxx')
    }
    finally { clock.mockRestore() }
  }, 14000)

  it('bounds programmable schedules and reports invalid decisions without retrying', async () => {
    const file = await setup(`
      const define = (name, options) => ({
        name, version: 1, resumeAfterMs: [],
        run(input, { step }) { return step('Probe', options, () => { throw new Error('Dependency failed.') }) },
      })
      export default [
        define('stop-early', { retry: { times: 4, schedule: () => null } }),
        define('bounded', { retry: { times: 1, schedule: ({ attempt }) => {
          if (attempt > 1) throw new Error('The schedule ran past its budget.')
          return { after: 0 }
        } } }),
        define('invalid', { retry: { times: 1, schedule: () => ({ after: -1 }) } }),
        define('rejects', { retry: { times: 1, schedule: async () => { throw new Error('Invalid asynchronous schedule.') } } }),
        define('invalid-state', { retry: { times: 1, schedule: () => ({ after: 0, state: 10n }) } }),
        define('ambiguous', { retry: { times: 1, delayMs: 0, schedule: () => null } }),
      ]
    `)
    for (const [workflow, attempts, detail] of [
      ['stop-early', 1, 'Dependency failed.'],
      ['bounded', 2, 'Dependency failed.'],
      ['invalid', 1, 'needs a duration in after'],
      ['rejects', 1, 'needs a duration in after'],
      ['invalid-state', 1, 'needs to be JSON under 450 KB'],
      ['ambiguous', 0, 'Choose a synchronous retry schedule or fixed delays.'],
    ] as const) {
      const id = await start(workflow, 'one')
      const paused = await until(id, view => view.run.status === 'paused')
      expect(paused.run.detail).toContain(detail)
      expect(paused.steps[0]?.attempts ?? 0).toBe(attempts)
      expect(paused.run.resumesAt).toBeNull()
    }
    await restart(file)
  }, 14000)

  it('parks step retries across restart without losing the budget or occupying a worker slot', async () => {
    let now = Date.parse('2026-11-28T12:00:00Z')
    const clock = spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const prepare = join(dir, 'prepared')
      const file = await setup(`
        import { appendFileSync } from 'node:fs'
        export default [
          { name: 'retry', version: 1, resumeAfterMs: [], async run(input, { step }) {
            await step('Prepare', () => appendFileSync(${JSON.stringify(prepare)}, 'once'))
            return step('Fetch', { retry: { times: 2, delayMs: [1000, 5000] } }, () => {
              throw new Error('Dependency is unavailable.')
            })
          } },
          { name: 'tick', version: 1, run() { return 'ready' } },
        ]
      `)
      const id = await start('retry', 'durable')
      const first = await until(id, view => view.run.status === 'waiting')
      expect(first.run).toMatchObject({ pauses: 0, resumesAt: null })
      expect(first.steps).toHaveLength(2)
      expect(first.steps[1]).toMatchObject({ status: 'running', attempts: 1, retryAt: new Date(now + 1000).toISOString() })
      const neighbors = await Promise.all([1, 2, 3].map(index => start('retry', 'neighbor-' + index)))
      await Promise.all(neighbors.map(neighbor => until(neighbor, view => view.run.status === 'waiting')))
      const freeWorker = await start('tick', 'free-worker')
      await until(freeWorker, view => view.run.status === 'completed')
      for (const neighbor of neighbors) expect((await post('cancel', { id: neighbor })).status).toBe(200)
      now += 999
      await restart(file)
      expect((await read(id)).steps[1]).toMatchObject({ attempts: 1, retryAt: first.steps[1].retryAt })
      const early = await start('tick', 'early')
      await until(early, view => view.run.status === 'completed')
      now++
      await start('tick', 'first-due')
      const second = await until(id, view => view.run.status === 'waiting' && view.steps[1]?.attempts === 2)
      expect(second.steps[1].retryAt).toBe(new Date(now + 5000).toISOString())
      now += 5000
      await start('tick', 'second-due')
      const exhausted = await until(id, view => view.run.status === 'paused')
      expect(exhausted.run).toMatchObject({ detail: 'Dependency is unavailable.', pauses: 1, resumesAt: null })
      expect(exhausted.steps[1]).toMatchObject({ status: 'failed', attempts: 3, retryAt: null })
      expect((await post('resume', { id })).status).toBe(200)
      const fresh = await until(id, view => view.run.status === 'waiting' && view.steps[1]?.attempts === 4)
      expect(fresh.steps[1].retryAt).toBe(new Date(now + 1000).toISOString())
      expect(fresh.steps[0].attempts).toBe(1)
      expect(readFileSync(prepare, 'utf8')).toBe('once'.repeat(4))
      expect((await post('cancel', { id })).status).toBe(200)
      now += 60_000
      await start('tick', 'cancelled')
      const cancelled = await read(id)
      expect(cancelled.run.status).toBe('cancelled')
      expect(cancelled.steps[1]).toMatchObject({ status: 'failed', attempts: 4, retryAt: null })
    }
    finally { clock.mockRestore() }
  }, 16000)

  it('journals step.try outcomes and retains a sibling signal during retries', async () => {
    let now = Date.parse('2026-11-28T12:00:00Z')
    const clock = spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const log = join(dir, 'attempts')
      const gate = join(dir, 'ready')
      const file = await setup(`
        import { appendFileSync, existsSync } from 'node:fs'
        export default [
          { name: 'decide', version: 1, async run(input, { step, wait }) {
            const first = await step.try('Default', () => { throw new Error('Default stopped.') })
            const [second, answer] = await Promise.all([
              step.try('Probe', { retry: { times: 1, delayMs: 2000 } }, () => {
                appendFileSync(${JSON.stringify(log)}, 'probe')
                throw new Error('Probe unavailable.')
              }),
              wait('answer'),
            ])
            await wait('finish')
            return { first, second, answer, successful: await step.try('Fallback', { retry: { times: 1 } }, () => {
              if (!existsSync(${JSON.stringify(gate)})) {
                appendFileSync(${JSON.stringify(gate)}, '')
                throw new Error('Fallback warming up.')
              }
              return 7
            }) }
          } },
          { name: 'tick', version: 1, run() { return null } },
        ]
      `)
      const id = await start('decide', 'one')
      await until(id, view => view.run.status === 'waiting' && view.steps.length === 3)
      const signal = (wait: string, value: unknown) => post('signal', { runId: id, wait, value })
      expect((await signal('answer', 'yes')).ok).toBe(true)
      const pending = await until(id, view => view.run.status === 'waiting' && view.steps.some((step: any) => step.name === 'answer' && step.status === 'completed'))
      expect(pending.steps.find((step: any) => step.name === 'Probe')?.attempts).toBe(1)
      now += 2000
      await start('tick', 'due')
      const stored = await until(id, view => view.run.status === 'waiting' && view.steps.some((step: any) => step.name === 'finish'))
      expect(stored.steps.find((step: any) => step.name === 'Default')).toMatchObject({ status: 'completed', attempts: 1,
        result: { outcome: 'failed', reason: 'Default stopped.' } })
      expect(stored.steps.find((step: any) => step.name === 'Probe')).toMatchObject({ status: 'completed', attempts: 2, retryAt: null,
        result: { outcome: 'failed', reason: 'Probe unavailable.' }, detail: 'Probe unavailable.' })
      await restart(file)
      expect((await signal('finish', true)).ok).toBe(true)
      const done = await until(id, view => view.run.status === 'completed')
      expect(done.run).toMatchObject({ pauses: 0, result: {
        first: { outcome: 'failed', reason: 'Default stopped.' },
        second: { outcome: 'failed', reason: 'Probe unavailable.' },
        answer: 'yes', successful: { outcome: 'done', value: 7 },
      } })
      expect(done.steps.find((step: any) => step.name === 'Fallback')).toMatchObject({ attempts: 2, status: 'completed' })
      expect(readFileSync(log, 'utf8')).toBe('probeprobe')
    }
    finally { clock.mockRestore() }
  }, 14000)

  it('persists the default backoff through restart and exhausts it without replaying completed steps', async () => {
    let now = Date.parse('2026-11-28T12:00:00Z')
    const clock = spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const gate = join(dir, 'success')
      const log = join(dir, 'prepare')
      const file = await setup(`
        import { appendFileSync, existsSync } from 'node:fs'
        export default [
          { name: 'job', version: 1, async run(input, { step }) {
            await step('Prepare', () => appendFileSync(${JSON.stringify(log)}, 'once'))
            return step('Try', () => {
              if (!existsSync(${JSON.stringify(gate)})) throw new Error('Fixture failure')
              return 23
            })
          } },
          { name: 'tick', version: 1, run() { return null } },
        ]
      `)
      const id = await start('job', 'job')
      for (const [index, minutes] of [5, 20, 80, 0].entries()) {
        const paused = await until(id, view => view.run.status === 'paused' && view.steps[1]?.attempts === index + 1)
        expect(paused.run.pauses).toBe(index + 1)
        const due = minutes ? now + minutes * 60_000 : null
        expect(paused.run.resumesAt).toBe(due === null ? null : new Date(due).toISOString())
        if (due === null) break
        if (index === 0) {
          now = due - 1
          await restart(file)
          expect((await read(id)).run.resumesAt).toBe(paused.run.resumesAt)
          expect((await read(id)).steps[1].attempts).toBe(1)
        }
        now = due
        await start('tick', 'tick-' + index)
      }
      now += 86_400_000
      writeFileSync(gate, '')
      await start('tick', 'exhausted')
      expect((await read(id)).run.status).toBe('paused')
      expect((await post('resume', { id })).status).toBe(200)
      const done = await until(id, view => view.run.status === 'completed')
      expect(done.run).toMatchObject({ pauses: 0, resumesAt: null, result: 23 })
      expect(done.steps.map((step: any) => step.attempts)).toEqual([1, 5])
      expect(readFileSync(log, 'utf8')).toBe('once')
    }
    finally { clock.mockRestore() }
  }, 16000)

  it('resets the schedule only on fresh progress and supports manual-only definitions', async () => {
    let now = Date.parse('2026-11-28T12:00:00Z')
    const clock = spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const gate = join(dir, 'next')
      await setup(`
        import { existsSync } from 'node:fs'
        export default [
          { name: 'custom', version: 1, resumeAfterMs: [2500, 10000], async run(input, { step }) {
            await step('First', () => { if (!existsSync(${JSON.stringify(gate)})) throw new Error('Before progress') })
            return step('Second', () => { throw new Error('After progress') })
          } },
          { name: 'held', version: 1, resumeAfterMs: [], run() { throw new Error('Keep paused') } },
          { name: 'tick', version: 1, run() { return null } },
        ]
      `)
      const id = await start('custom', 'custom')
      const held = await start('held', 'held')
      await until(id, view => view.run.status === 'paused')
      expect((await until(held, view => view.run.status === 'paused')).run.resumesAt).toBeNull()
      writeFileSync(gate, '')
      now += 2500
      await start('tick', 'progress')
      const progressed = await until(id, view => view.run.status === 'paused' && view.steps.length === 2)
      expect(progressed.run).toMatchObject({ pauses: 1, resumesAt: new Date(now + 2500).toISOString() })
      expect(progressed.steps.map((step: any) => step.attempts)).toEqual([2, 1])
      expect((await post('cancel', { id })).status).toBe(200)
      now += 60_000
      await start('tick', 'after-cancel')
      expect((await read(id)).run).toMatchObject({ status: 'cancelled', resumesAt: null })
      expect((await read(held)).run).toMatchObject({ status: 'paused', pauses: 1, resumesAt: null })
    }
    finally { clock.mockRestore() }
  }, 14000)

  it('automatically recovers exhausted cleanup using the original outcome and policy', async () => {
    let now = Date.parse('2026-11-28T12:00:00Z')
    const clock = spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const gate = join(dir, 'ready')
      const body = join(dir, 'body')
      const source = `
        import { appendFileSync, existsSync } from 'node:fs'
        export default [
          { name: 'cleanup', version: 1, resumeAfterMs: [60000], run() {
            appendFileSync(${JSON.stringify(body)}, 'once')
            return 17
          }, onEnd() {
            if (!existsSync(${JSON.stringify(gate)})) throw new Error('Fixture failure')
          } },
          { name: 'tick', version: 1, run() { return null } },
        ]
      `
      const file = await setup(source)
      const id = await start('cleanup', 'cleanup')
      for (const [index, delay] of [2000, 4000, 8000].entries()) {
        await until(id, view => view.steps.some((step: any) => step.kind === 'cleanup' && step.status === 'failed' && step.attempts === index + 1))
        now += delay
        await start('tick', 'cleanup-' + index)
      }
      const paused = await until(id, view => view.run.status === 'paused')
      const due = now + 60_000
      expect(paused.run).toMatchObject({ pauses: 1, resumesAt: new Date(due).toISOString(), result: null })
      const changed = join(dir, 'changed.ts')
      writeFileSync(changed, source.replace('resumeAfterMs: [60000]', 'resumeAfterMs: [20000]'))
      writeFileSync(gate, '')
      now = due
      await restart(changed)
      const unavailable = await read(id)
      expect(unavailable.run).toMatchObject({ status: 'paused', definitionUnavailable: true, resumesAt: null })
      expect(unavailable.steps.find((step: any) => step.kind === 'cleanup')?.attempts).toBe(4)
      expect((await post('resume', { id })).status).toBe(409)
      await restart(file)
      const done = await until(id, view => view.run.status === 'completed')
      expect(done.run).toMatchObject({ pauses: 0, result: 17 })
      expect(done.steps.find((step: any) => step.kind === 'cleanup')).toMatchObject({ status: 'completed', attempts: 5 })
      expect(readFileSync(body, 'utf8')).toBe('once')
    }
    finally { clock.mockRestore() }
  }, 16000)

  it('keeps a signal for the scheduled retry without resuming the failed step early', async () => {
    let now = Date.parse('2026-11-28T12:00:00Z')
    const clock = spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const gate = join(dir, 'available')
      await setup(`
        import { existsSync } from 'node:fs'
        export default [
          { name: 'combine', version: 1, resumeAfterMs: [1000], async run(input, { step, wait }) {
            const [signal, value] = await Promise.all([
              wait('data'),
              step('Check', () => {
                if (!existsSync(${JSON.stringify(gate)})) throw new Error('Unavailable')
                return 17
              }),
            ])
            return { signal, value }
          } },
          { name: 'invalid', version: 1, resumeAfterMs: [], run(input, { wait }) {
            return Promise.all([wait('Open'), wait('Invalid', { timeoutMs: -1 })])
          } },
          { name: 'tick', version: 1, run() { return null } },
        ]
      `)
      const id = await start('combine', 'combine')
      const original = await until(id, view => view.run.status === 'paused')
      writeFileSync(gate, '')
      expect((await post('signal', { runId: id, wait: 'data', key: 'arrived', value: 'kept' })).status).toBe(200)
      let readBack = await read(id)
      expect(readBack.run.resumesAt).toBe(original.run.resumesAt)
      expect(readBack.run.status).toBe('paused')
      expect(readBack.steps.find((step: any) => step.name === 'Check').attempts).toBe(1)
      expect(readBack.steps.find((step: any) => step.name === 'data')).toMatchObject({ status: 'completed', attempts: 1, result: 'kept' })
      now += 1000
      await start('tick', 'time')
      readBack = await until(id, view => view.run.status === 'completed')
      expect(readBack.run.result).toEqual({ signal: 'kept', value: 17 })
      expect(readBack.steps.find((step: any) => step.name === 'Check').attempts).toBe(2)
      const invalid = await until(await start('invalid', 'invalid'), view => view.run.status === 'paused')
      expect(invalid.run.detail).toContain('positive timeout')
    }
    finally { clock.mockRestore() }
  })
})

describe('manual workflows', () => {
  it.skipIf(process.platform === 'win32')('resumes the original issue write across restart and account or version changes', async () => {
    const initialDefinitions = join(dir, 'definitions')
    const changedDefinitions = join(dir, 'changed-definitions')
    const restoredDefinitions = join(dir, 'restored-definitions')
    for (const folder of [initialDefinitions, changedDefinitions, restoredDefinitions]) mkdirSync(folder)
    let definitions = initialDefinitions
    const activity = join(dir, 'prepare.log')
    const version1 = `{
      name: 'report', version: 1,
      async run(input, { step, title }) {
        title(input.title)
        const pending = await step('Prepare', () => {
          appendFileSync(${JSON.stringify(activity)}, 'prepared\\n')
          return { title: input.title, body: input.body }
        })
        const issue = await step('File issue', ({ issues }) =>
          issues.create({ project: input.project, ...pending, labels: ['bug'], assignees: ['reviewer'] }))
        return { key: issue.key }
      },
    }`
    const source = (definition: string, second?: string) => "import { appendFileSync } from 'node:fs'\nexport default [" + definition + (second ? ',' + second : '') + ']\n'
    writeFileSync(join(initialDefinitions, 'report.ts'), source(version1))
    writeFileSync(join(initialDefinitions, 'broken.ts'), 'export default { missing: true }')
    writeFileSync(join(changedDefinitions, 'report.ts'), source(version1.replace('File issue', 'Different step')))
    writeFileSync(join(restoredDefinitions, 'report.ts'), source(version1, "{ name: 'report', version: 2, run: () => ({ version: 2 }) }"))
    const project = join(dir, 'workflow-project')
    mkdirSync(project)
    const repository = 'fixture/workflows'
    for (const args of [['init', '-qb', 'main'], ['remote', 'add', 'origin', 'https://github.com/' + repository + '.git']])
      expect(Bun.spawnSync(['git', ...args], { cwd: project }).success).toBe(true)
    const cli = fixtureGitHubCli(dir, { [repository]: { bare: join(project, '.git') } })
    let state = JSON.parse(readFileSync(cli.state, 'utf8'))
    state.issueCreate = { push: true, writes: [], dropReply: true }
    const save = () => writeFileSync(cli.state, JSON.stringify(state))
    const load = () => { state = JSON.parse(readFileSync(cli.state, 'utf8')) }
    save()
    const priorPath = process.env.PATH
    process.env.PATH = cli.bin + delimiter + priorPath
    try {
      const profile = derivedId('workflow-profile')
      const otherProfile = derivedId('separate-workflow-profile')
      const workspace = derivedId('workflow-project')
      const dispatch = (id: string, command: Parameters<typeof harness.engine.dispatch>[0]['command']) =>
        harness.engine.dispatch({ id, at: 1, command })
      await dispatch('workflow-profile', { type: 'profile.create', name: 'Workflow fixture' })
      await dispatch('separate-workflow-profile', { type: 'profile.create', name: 'Separate profile' })
      await dispatch('workflow-project', { type: 'workspace.add', path: realpathSync(project), profileId: profile })
      await dispatch('workflow-trust', { type: 'workspace.trust', workspaceId: workspace, trusted: true })
      const origin = 'http://127.0.0.1:' + port
      const endpoint = (path = '', extra: Record<string, string> = {}) => origin + '/workflows' + path + '?' + new URLSearchParams({
        profile: String(profile), ...extra,
      })
      const post = (path: string, body: unknown, site = 'same-origin') => fetch(endpoint(path), {
        method: 'POST', headers: { 'content-type': 'application/json', origin, 'sec-fetch-site': site }, body: JSON.stringify(body),
      })
      expect(await (await fetch(endpoint())).json()).toEqual({ error: 'workflows-disabled' })
      const restart = async () => {
        harness.stop()
        harness = await serve({ port, databasePath: join(dir, 'test.sqlite'), workflowDirectory: definitions })
      }
      await restart()
      expect(await (await fetch(endpoint())).json()).toMatchObject({
        workflows: [{ name: 'report', version: 1, triggers: [] }], runs: [], problems: [{ file: 'broken.ts' }],
      })
      const input = { workflow: 'report', key: 'issue-2026-11-28', payload: { project: 'workflow-project', title: 'Workflow issue', body: 'File **one** issue.' } }
      expect((await post('/start', input, 'cross-site')).status).toBe(403)
      expect((await post('/start', { ...input, key: '' })).status).toBe(400)
      const responses = await Promise.all([post('/start', input), post('/start', input)])
      expect(responses.map(response => response.status).sort()).toEqual([200, 202])
      const created = await Promise.all(responses.map(response => response.json()))
      const id = created[0].run.runId
      expect(created[1].run.runId).toBe(id)
      expect((await fetch(endpoint('/run', { id, profile: String(otherProfile) }))).status).toBe(404)
      const wait = async (status: string) => {
        const deadline = Date.now() + 12_000
        while (Date.now() < deadline) {
          const response = await fetch(endpoint('/run', { id }))
          expect(response.status).toBe(200)
          const detail = await response.json()
          if (detail.run.status === status) return detail
          await Bun.sleep(50)
        }
        throw new Error('Workflow did not reach ' + status)
      }
      const pending = await wait('paused')
      expect(pending.run.detail).toContain('yet to confirm')
      expect(pending.steps).toMatchObject([{ name: 'Prepare', status: 'completed', attempts: 1 }, { name: 'File issue', status: 'failed', attempts: 1 }])
      load()
      expect(state.issueCreate.writes).toHaveLength(1)
      definitions = changedDefinitions
      await restart()
      expect((await post('/resume', { id })).status).toBe(409)

      definitions = restoredDefinitions
      await restart()
      expect(await (await fetch(endpoint())).json()).toMatchObject({ workflows: [{ name: 'report', version: 2 }] })
      const replay = await post('/start', { ...input, payload: { title: 'Another input' } })
      expect(replay.status).toBe(200)
      expect(await replay.json()).toMatchObject({ replayed: true, run: { runId: id, version: 1 } })
      state.issueCreate.viewerId = 87
      save()
      expect((await post('/resume', { id })).status).toBe(200)
      expect((await wait('paused')).run.detail).toContain('account changed')
      load()
      expect(state.issueCreate.writes).toHaveLength(1)
      state.issueCreate.viewerId = 17
      save()
      expect((await post('/resume', { id })).status).toBe(200)
      const detail = await wait('completed')
      const createdIssue = { key: '101', displayKey: '#101', url: 'https://github.com/' + repository + '/issues/101' }
      expect(detail).toMatchObject({
        run: { title: 'Workflow issue', result: { key: '101' } },
        steps: [{ name: 'Prepare', status: 'completed', attempts: 1 }, { name: 'File issue', status: 'completed', attempts: 3, result: createdIssue }],
        references: [{ step: 'File issue', ...createdIssue }],
      })
      expect(readFileSync(activity, 'utf8')).toBe('prepared\n')
      load()
      expect(state.issueCreate.writes).toHaveLength(1)
      expect((await post('/cancel', { id })).status).toBe(409)
    }
    finally { process.env.PATH = priorPath }
  }, 40_000)

  it('recovers a running step after a host restart and cancels an active run', async () => {
    const file = join(dir, 'sleep.ts')
    const gate = join(dir, 'allow-finish')
    const activity = join(dir, 'workflow.log')
    writeFileSync(file, `
      import { appendFileSync, existsSync } from 'node:fs'
      export default { name: 'hold', version: 1, async run(input, { step }) {
        await step('Record', () => { appendFileSync(${JSON.stringify(activity)}, input + '\\n'); return null })
        return step('Wait', async ({ signal }) => {
          while (!existsSync(${JSON.stringify(gate)})) {
            signal.throwIfAborted()
            await Bun.sleep(10)
          }
          return { input }
        })
      }}
    `)
    await harness.engine.dispatch({ id: 'hold-profile', at: 1, command: { type: 'profile.create', name: 'Hold profile' } })
    const profile = derivedId('hold-profile')
    const restart = async () => {
      harness.stop()
      harness = await serve({ port, databasePath: join(dir, 'test.sqlite'), workflowDirectory: file })
    }
    await restart()
    const endpoint = (path: string, query: Record<string, string> = {}) =>
      'http://127.0.0.1:' + port + '/workflows' + path + '?' + new URLSearchParams({ profile: String(profile), ...query })
    const post = (path: string, body: object) => fetch(endpoint(path), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    const start = async (key: string) => (await (await post('/start', { workflow: 'hold', key, payload: key })).json()).run.runId as string
    const wait = async (id: string, accept: (value: { run: { status: string }, steps: { status: string, attempts: number }[] }) => boolean) => {
      const deadline = Date.now() + 5_000
      while (Date.now() < deadline) {
        const value = await (await fetch(endpoint('/run', { id }))).json()
        if (accept(value)) return value
        await Bun.sleep(25)
      }
      throw new Error('Workflow did not checkpoint in time')
    }
    const id = await start('survives-restart')
    await wait(id, detail => detail.steps[1]?.status === 'running')
    await restart()
    await wait(id, detail => detail.steps[1]?.attempts === 2)
    const cancelled = await start('cancelled')
    await wait(cancelled, detail => detail.steps[1]?.status === 'running')
    expect((await post('/cancel', { id: cancelled })).status).toBe(200)
    writeFileSync(gate, '')
    const complete = await wait(id, detail => detail.run.status === 'completed')
    expect(complete.run.result).toEqual({ input: 'survives-restart' })
    const terminal = await wait(cancelled, detail => detail.run.status === 'cancelled')
    expect(terminal.steps[1].status).toBe('failed')
    expect((await post('/resume', { id: cancelled })).status).toBe(409)
    expect(readFileSync(activity, 'utf8')).toBe('survives-restart\ncancelled\n')
  }, 15_000)
})

describe('workflow webhooks', () => {
  const profile = derivedId('hooks-profile')
  const other = derivedId('hooks-other')
  const workflow = 'build.report'
  const api = (route = '/workflows/hooks', selected = profile) => 'http://127.0.0.1:' + port + route + '?profile=' + selected
  const owner = () => ({ authorization: 'Bearer ' + harness.access!.localToken })
  const hooks = async (selected = profile) => {
    const response = await fetch(api('/workflows/hooks', selected), { headers: owner() })
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toContain('no-store')
    return (await response.json()).hooks as { name: string, path: string, workflow: string }[]
  }
  async function start(file: string, workflowWebhooks = true, remote = true) {
    harness.stop()
    harness = await serve({ port: 0, databasePath: join(dir, 'test.sqlite'), resolveDriver: () => null,
      remote, localTokenPath: join(dir, 'host-token'), workflowDirectory: file, workflowWebhooks,
    })
    port = harness.server.port!
  }
  async function seed() {
    await harness.engine.dispatch({ id: 'hooks-profile', at: 1, command: { type: 'profile.create', name: 'Hook target' } })
    await harness.engine.dispatch({ id: 'hooks-other', at: 1, command: { type: 'profile.create', name: 'Other hook target' } })
    const file = join(dir, 'hooks.ts')
    const update = join(dir, 'hooks-update.ts')
    const source = (version: number, primary = true) => `export default {
      name: ${JSON.stringify(workflow)}, version: ${version},
      webhooks: [
        ${primary ? "{ name: 'intake', profile: " + profile + " }," : ''}
        { name: 'other', profile: ${other} },
        { name: 'custom', profile: ${profile}, key(request) {
          const query = new URLSearchParams(request.query)
          if (query.has('error')) throw new Error('private script failure')
          return query.get('key') ?? undefined
        } },
      ],
      run(input) {
        return { method: input.method, query: input.query, bodyLength: new TextEncoder().encode(input.body).length,
          body: input.body.length < 100 ? input.body : undefined, headers: input.headers }
      },
    }`
    writeFileSync(file, source(1))
    writeFileSync(update, source(2, false))
    await start(file)
    return { file, update }
  }

  const deliver = (path: string, init: RequestInit = { method: 'POST' }) => fetch('http://127.0.0.1:' + port + path, init)

  async function completed(runId: string, selected = profile) {
    const deadline = performance.now() + 3000
    while (performance.now() < deadline) {
      const response = await fetch(api('/workflows/run', selected) + '&id=' + runId, { headers: owner() })
      expect(response.status).toBe(200)
      const detail = await response.json()
      if (detail.run.status === 'completed') return detail.run
      await Bun.sleep(15)
    }
    throw new Error('Webhook-triggered run did not finish')
  }

  it('authenticates a workflow-only URL, caps input, and deduplicates concurrent and restarted delivery', async () => {
    const { file, update } = await seed()
    const published = await hooks()
    const intake = published.find(hook => hook.name === 'intake')!
    const custom = published.find(hook => hook.name === 'custom')!
    expect(published.map(hook => hook.name)).toEqual(['intake', 'custom'])
    expect((await hooks(other)).map(hook => hook.name)).toEqual(['other'])
    expect((await fetch(api())).status).toBe(401)
    const hookToken = intake.path.split('/').at(-1)!
    expect((await fetch(api('/workflows') + '&token=' + hookToken, { redirect: 'manual' })).status).toBe(401)
    const pair = await fetch('http://127.0.0.1:' + port + '/pair', { method: 'POST', redirect: 'manual',
      body: new URLSearchParams({ code: harness.access!.openPairing().code, name: 'Hook fixture device' }),
    })
    const cookie = pair.headers.get('set-cookie')?.split(';')[0]
    expect(cookie).toBeTruthy()
    expect((await fetch(api(), { headers: { cookie: cookie! } })).status).toBe(403)

    const masked = intake.path.slice(0, -1) + (intake.path.endsWith('A') ? 'B' : 'A')
    const wrong = await deliver(masked, { method: 'POST', headers: { accept: 'text/html' }, redirect: 'manual' })
    expect(wrong.status).toBe(404)
    expect(wrong.headers.get('location')).toBeNull()
    expect(await wrong.json()).toEqual({ error: 'hook_not_found' })
    expect((await deliver(intake.path, { method: 'POST', headers: { origin: 'https://other.example', 'sec-fetch-site': 'cross-site' } })).status).toBe(404)
    const head = await deliver(intake.path, { method: 'HEAD' })
    expect(head.status).toBe(405)
    expect(head.headers.get('allow')).toBe('GET, POST, PUT, PATCH')
    expect((await deliver(intake.path, { method: 'POST', body: 'x'.repeat(1_048_577) })).status).toBe(413)
    const streamed = await new Promise<{ status?: number, response: string }>((resolve, reject) => {
      const request = httpRequest('http://127.0.0.1:' + port + intake.path, {
        method: 'POST', agent: false, headers: { 'transfer-encoding': 'chunked' },
      }, (response) => {
        response.setEncoding('utf8')
        let body = ''
        response.on('data', chunk => { body += chunk })
        response.once('error', reject)
        response.once('end', () => resolve({ status: response.statusCode, response: body }))
      })
      request.once('error', reject)
      const chunk = Buffer.alloc(65_536, 97)
      for (let i = 0; i < 17; i++) request.write(chunk)
      request.end()
    })
    expect(streamed.status).toBe(413)
    expect(JSON.parse(streamed.response)).toEqual({ error: 'body_too_large_or_unreadable' })

    const request = () => deliver(intake.path + '?kind=build%20report&kind=done', { method: 'PUT',
      headers: { 'X-GitHub-Delivery': 'run-with-retry', authorization: 'Bearer synthetic', cookie: 'secret=fixture',
        'X-Api-Key': 'test-key', 'Content-Type': 'text/plain',
      },
      body: 'hello ☀',
    })
    const duplicates = await Promise.all([request(), request()])
    expect(duplicates.map(result => result.status)).toEqual([202, 202])
    const [{ runId }, replay] = await Promise.all(duplicates.map(result => result.json()))
    expect(replay).toEqual({ runId })
    const run = await completed(runId)
    expect(run).toMatchObject({ workflow, webhook: { name: 'intake' }, result: {
      method: 'PUT', query: 'kind=build%20report&kind=done', body: 'hello ☀', bodyLength: 9,
      headers: { 'x-github-delivery': 'run-with-retry', 'content-type': 'text/plain' },
    } })
    for (const name of ['authorization', 'cookie', 'x-api-key']) expect(run.result.headers[name]).toBeUndefined()
    expect((await fetch(api('/workflows/run', other) + '&id=' + runId, { headers: owner() })).status).toBe(404)
    const workspace = await fetch(api('/workflows') + '&view=workspace', { headers: owner() }).then(result => result.text())
    expect(workspace).not.toContain(intake.path)
    expect(workspace).not.toContain(custom.path)

    const boundary = await deliver(intake.path, { method: 'PATCH', body: 'é'.repeat(524_288) })
    expect(boundary.status).toBe(202)
    const sized = await completed((await boundary.json()).runId)
    expect(sized.result.bodyLength).toBe(1_048_576)
    const customised = await deliver(custom.path + '?key=explicit', { method: 'GET', headers: { 'webhook-id': 'one' } })
    expect(customised.status).toBe(202)
    const chosen = await customised.json()
    expect(await (await deliver(custom.path + '?key=explicit', { method: 'POST', headers: { 'webhook-id': 'two' } })).json()).toEqual(chosen)
    const invalid = await deliver(custom.path + '?error')
    expect(invalid.status).toBe(400)
    expect(await invalid.json()).toEqual({ error: 'invalid_request' })
    expect((await completed(chosen.runId)).result.method).toBe('GET')

    await start(file)
    expect(await hooks()).toEqual(published)
    expect(await (await request()).json()).toEqual({ runId })
    await start(file, false)
    const policy = await request()
    expect(policy.status).toBe(403)
    expect(await policy.json()).toEqual({ error: 'blocked_by_policy' })
    expect((await deliver(masked)).status).toBe(404)
    expect((await fetch(api(), { headers: owner() })).status).toBe(403)

    await start(update)
    expect(await hooks()).toEqual([custom])
    expect((await request()).status).toBe(404)
    const latest = await deliver(custom.path + '?key=version-two')
    expect((await completed((await latest.json()).runId)).version).toBe(2)

    await start(file, true, false)
    expect((await deliver(custom.path, { method: 'GET', headers: { host: 'untrusted.example' } })).status).toBe(403)
    expect((await deliver(custom.path, { method: 'GET' })).status).toBe(202)
  }, 30_000)

  it('shares the rolling webhook quota with a restarted host and leaves other hooks available', async () => {
    const { file } = await seed()
    const [first, second] = await hooks()
    const time = Date.parse('2026-11-28T12:00:00Z')
    let now = time
    const clock = spyOn(Date, 'now').mockImplementation(() => now)
    const submit = (id: number, path = first!.path) => deliver(path, { method: 'POST', headers: { 'webhook-id': String(id) } })
    try {
      const accepted = await Promise.all(Array.from({ length: 60 }, (_, index) => submit(index)))
      expect(accepted.map(response => response.status)).toEqual(Array.from({ length: 60 }, () => 202))
      const run = await accepted[0]!.json()
      await start(file)
      expect(await (await submit(0)).json()).toEqual(run)
      const limited = await submit(60)
      expect(limited.status).toBe(429)
      expect(limited.headers.get('retry-after')).toBe('60')
      expect((await submit(60, second!.path)).status).toBe(202)
      now += 59_999
      expect((await submit(60)).status).toBe(429)
      now = time + 60_000
      expect((await submit(60)).status).toBe(202)
    }
    finally { clock.mockRestore() }
  }, 25_000)
})

describe('repository cloning', () => {
  const cloneId = 'web_clone_1'
  const cloneUrl = (suffix = '') => `http://127.0.0.1:${port}/projects/clone${suffix}`
  const start = (input: { id?: string, remote: string, destination: string }) => fetch(cloneUrl(), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: cloneId, ...input }),
  })
  async function jobAfter(id = cloneId) {
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      const result = await fetch(cloneUrl('?id=' + id))
      const job = await result.json()
      if (['done', 'failed', 'cancelled'].includes(job.phase)) return job
      await Bun.sleep(50)
    }
    throw new Error('Clone did not finish.')
  }

  it('uses real Git, replays one intent and registers an untrusted checkout', async () => {
    const fixture = fixtureGitRepository(dir)
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const git = serveFixtureGit(fixture.remote, () => { entered.resolve(); return resume.promise })
    const destination = join(dir, 'working-copy')
    const remote = `http://127.0.0.1:${git.port}/notebook.git`
    try {
      expect((await start({ remote: 'ext::anything', destination })).status).toBe(400)
      expect((await start({ remote, destination })).status).toBe(202)
      await entered.promise
      expect((await start({ remote, destination })).status).toBe(200)
      expect((await start({ id: 'web_clone_2', remote, destination })).status).toBe(409)
      expect(existsSync(destination)).toBe(false)
      resume.resolve()
      const job = await jobAfter()
      expect(job).toMatchObject({ phase: 'done', destination: realpathSync(destination) })
      expect(typeof job.workspace).toBe('number')
      expect(typeof job.profile).toBe('number')
      expect(readFileSync(join(destination, 'README.md'), 'utf8')).toBe('Clone fixture notebook\n')
      expect(harness.engine.current.workspaces.get(job.workspace)).toMatchObject({ path: realpathSync(destination), trusted: false })
      expect(harness.engine.current.sessions.size).toBe(0)
      expect(await (await start({ remote, destination })).json()).toMatchObject({ workspace: job.workspace, phase: 'done' })
    }
    finally { resume.resolve(); git.stop(true) }
  }, 20_000)

  it('stops Git or preserves a folder that arrives during a clone', async () => {
    const fixture = fixtureGitRepository(dir)
    for (const cancel of [true, false]) {
      const entered = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      const git = serveFixtureGit(fixture.remote, () => { entered.resolve(); return resume.promise })
      const id = cancel ? 'web_clone_3' : 'web_clone_4'
      const destination = join(dir, id)
      const remote = `http://127.0.0.1:${git.port}/notebook.git`
      try {
        expect((await start({ id, remote, destination })).status).toBe(202)
        await entered.promise
        if (cancel) {
          expect((await fetch(cloneUrl('?id=' + id), { method: 'DELETE' })).status).toBe(200)
          expect(await jobAfter(id)).toMatchObject({ phase: 'cancelled' })
          expect(existsSync(destination)).toBe(false)
        }
        else {
          mkdirSync(destination)
          writeFileSync(join(destination, 'keep.txt'), 'existing data')
          resume.resolve()
          expect(await jobAfter(id)).toMatchObject({ phase: 'failed', error: 'The destination folder already exists. Choose a new folder.' })
          expect(readFileSync(join(destination, 'keep.txt'), 'utf8')).toBe('existing data')
          expect(existsSync(join(destination, '.git'))).toBe(false)
        }
      }
      finally { resume.resolve(); git.stop(true) }
    }
    expect(harness.engine.current.workspaces.size).toBe(0)
  }, 25_000)

  it('finishes publishing an owned checkout after restart', async () => {
    const fixture = fixtureGitRepository(dir)
    const stage = join(dir, '.harness-clone-fixture')
    const checkout = join(stage, 'checkout')
    const destination = join(dir, 'interrupted-checkout')
    mkdirSync(checkout, { recursive: true })
    mkdirSync(destination)
    cpSync(fixture.bare, join(checkout, '.git'), { recursive: true })
    copyFileSync(join(dir, 'seed', 'README.md'), join(destination, 'README.md'))
    writeFileSync(join(destination, '.harness-clone-fixture'), cloneId)
    harness.stop()
    const databasePath = join(dir, 'test.sqlite')
    {
      using db = new Database(databasePath)
      db.run("INSERT INTO harness_project_clones (id, remote, destination, stage, phase) VALUES (?, ?, ?, ?, 'publishing')",
        [cloneId, 'https://github.com/fixture/notebook.git', realpathSync(destination), realpathSync(stage)])
    }
    harness = await serve({ port, databasePath })
    const job = await jobAfter()
    expect(job.phase).toBe('done')
    expect(harness.engine.current.workspaces.get(job.workspace)).toMatchObject({ trusted: false })
    expect(existsSync(join(destination, '.git'))).toBe(true)
    expect(readFileSync(join(destination, 'README.md'), 'utf8')).toBe('Clone fixture notebook\n')
  }, 20_000)

  it('blocks clone requests from another web origin and from a paired device', async () => {
    const foreign = await fetch(cloneUrl('?remote=fixture/notebook'), { headers: { origin: 'https://example.org' } })
    expect(foreign.status).toBe(403)
    const databasePath = join(dir, 'paired-clone.sqlite')
    prepareDatabase(databasePath)
    const remote = await serve({ port: 0, remote: true, databasePath, localTokenPath: join(dir, 'clone-token') })
    try {
      const base = `http://127.0.0.1:${remote.server.port}`
      const pair = await fetch(base + '/pair', {
        method: 'POST', redirect: 'manual',
        body: new URLSearchParams({ code: remote.access!.openPairing().code, name: 'Clone fixture' }),
      })
      const cookie = pair.headers.get('set-cookie')!.split(';')[0]!
      expect((await fetch(base + '/projects/clone?remote=fixture/notebook', { headers: { cookie } })).status).toBe(403)
    }
    finally { remote.stop() }
  })
})

describe('recent native project history', () => {
  it.each([
    ['Claude Code thread', 'claude', false],
    ['Codex thread', 'codex', false],
    ['Pi thread', 'pi', false],
    ['Codex linked worktree thread', 'codex', true],
  ] as const)('resumes an imported %s in its original account and checkout', async (label, kind, linked) => {
    const databasePath = join(dir, 'resume-import.sqlite')
    prepareDatabase(databasePath)
    const project = join(realpathSync(dir), 'project')
    const checkout = linked ? join(realpathSync(dir), 'linked-checkout') : project
    const home = join(realpathSync(dir), 'provider-home')
    const shifted = join(realpathSync(dir), 'different-home')
    const compressed = kind === 'codex' && !linked
    const history = join(home, kind === 'claude' ? 'projects' : compressed ? 'archived_sessions' : 'sessions')
    const nativeId = '19812f41-0516-4a87-a34a-02944483af7d'
    const transcript = join(history, nativeId + (compressed ? '.jsonl.zst' : '.jsonl'))
    mkdirSync(project)
    const git = (...args: string[]) => Bun.spawnSync(['git', ...args], { cwd: project, stderr: 'pipe' })
    let originalHead = ''
    if (linked) {
      expect(git('init', '-qb', 'main').success).toBe(true)
      expect(git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false',
        'commit', '--allow-empty', '-qm', 'Fixture').success).toBe(true)
      expect(git('worktree', 'add', '-qb', 'linked-fixture', checkout).success).toBe(true)
      originalHead = git('rev-parse', 'HEAD').stdout.toString().trim()
      writeFileSync(join(project, 'primary-only.md'), 'Main checkout fixture\n')
      writeFileSync(join(checkout, 'linked-only.md'), 'Linked checkout fixture\n')
    }
    mkdirSync(history, { recursive: true })
    mkdirSync(shifted)
    const rows = kind === 'claude' ? [
      { type: 'user', cwd: checkout, sessionId: nativeId, message: { content: 'Original user prompt' } },
      { type: 'assistant', cwd: checkout, sessionId: nativeId, message: { content: 'Original response' } },
    ] : kind === 'codex' ? [
      { type: 'session_meta', payload: { id: nativeId, cwd: checkout } },
      { type: 'event_msg', payload: { type: 'user_message', message: 'Original user prompt' } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: 'Original response' } },
    ] : [
      { type: 'session', id: nativeId, cwd: checkout },
      { type: 'message', id: 'user', parentId: null, message: { role: 'user', content: 'Original user prompt' } },
      { type: 'message', id: 'assistant', parentId: 'user', message: { role: 'assistant', content: 'Original response' } },
    ]
    const jsonl = rows.map(row => JSON.stringify(row)).join('\n') + '\n'
    writeFileSync(transcript, compressed ? Bun.zstdCompressSync(new TextEncoder().encode(jsonl)) : jsonl)
    const target = kind === 'pi' ? transcript : nativeId
    const inputs: StartTurnInput[] = []
    const homes: Array<string | undefined> = []
    const checkouts: string[] = []
    const options: NonNullable<Parameters<typeof serve>[0]> = {
      port: 0, databasePath, usageHistoryHomes: { claude: join(dir, 'no-claude'), codex: join(dir, 'no-codex') },
      resolveDriver: driver => driver === kind ? {
        kind,
        probe: async () => ({ status: 'ready' }),
        create: async (config) => {
          homes.push(config.home)
          checkouts.push(config.workspacePath)
          return {
            async *startTurn(input) {
              inputs.push(input)
              if (input.text === 'Check provider refusal') {
                yield { type: 'resume-unavailable' }
                return
              }
              yield { type: 'session-bound', providerSessionId: target }
              yield { type: 'assistant-delta', text: 'Resumed response' }
              yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
            },
            interrupt: async () => {},
            respondApproval: async () => {},
            stop: async () => {},
          }
        },
      } : null,
    }
    const workspaceId = derivedId('import-native-project')
    const db = new Database(databasePath)
    db.exec('CREATE TABLE provider_instances (id INTEGER PRIMARY KEY, profile_id INTEGER, driver_kind TEXT, binary_path TEXT, resolved_home TEXT, config TEXT)')
    db.query('INSERT INTO provider_instances (id, profile_id, driver_kind, resolved_home) VALUES (17, ?, ?, ?)').run(workspaceId, kind, home)
    let host = await serve(options)
    let client: TestClient | undefined
    try {
      await host.engine.dispatch({ id: 'import-native-project', at: 42, command: { type: 'workspace.register', path: project, trusted: true } })
      const response = await fetch(`http://127.0.0.1:${host.server.port}/projects/import-history?workspace=${workspaceId}`, { method: 'POST' })
      expect(response.status).toBe(200)
      const { sessions } = await response.json() as { sessions: number[] }
      expect(sessions).toHaveLength(1)
      const sessionId = sessions[0]!
      const imported = host.engine.current.sessions.get(sessionId)
      expect(imported).toMatchObject({ driverKind: kind, providerInstanceId: 17, providerSessionId: target, state: 'idle' })
      if (linked) expect(imported).toMatchObject({ importedCheckoutPath: checkout, worktreePath: '', isolate: false })
      expect(inputs).toEqual([])
      host.stop()
      host = await serve(options)
      client = await TestClient.connect(`ws://127.0.0.1:${host.server.port}/ws`)
      await client.until('ready')
      async function followUp(id: string, message: string) {
        client!.send({
          t: 'dispatch', envelope: { id, at: 100, command: { type: 'session.turn.start', sessionId, text: message } },
        })
        expect(await client!.until('dispatched')).toMatchObject({ id })
        const deadline = Date.now() + 3_000
        while (Date.now() < deadline) {
          const thread = host.engine.current.sessions.get(sessionId)!
          const turn = thread.turns.at(-1)
          if (turn?.prompt === message && (turn.status === 'complete' || turn.status === 'failed')) return thread
          await Bun.sleep(15)
        }
        throw new Error('The imported ' + label + ' follow-up did not finish.')
      }
      db.query('UPDATE provider_instances SET resolved_home = ? WHERE id = 17').run(shifted)
      const denied = await followUp('native-wrong-home', 'Do not send on a different account')
      expect(denied.lastError).toContain('selected provider home')
      expect(inputs).toEqual([])
      expect(homes).toEqual([])
      db.query('UPDATE provider_instances SET resolved_home = ? WHERE id = 17').run(home)
      const unavailable = await followUp('native-refused', 'Check provider refusal')
      expect(unavailable.lastError).toContain('could not reopen the imported conversation')
      expect(unavailable.providerSessionId).toBe(target)
      expect(inputs).toHaveLength(1)
      const resumed = await followUp('native-right-home', 'Follow up in the original conversation')
      expect(resumed.turns.at(-1)).toMatchObject({ status: 'complete', response: 'Resumed response' })
      expect(inputs).toHaveLength(2)
      expect(inputs[1]).toMatchObject({ text: 'Follow up in the original conversation', providerSessionId: target, requireResume: true })
      expect(inputs[1]?.historicalContext).toBeUndefined()
      expect(homes).toEqual([home])
      expect(checkouts).toEqual([checkout])
      if (linked) {
        const base = `http://127.0.0.1:${host.server.port}`
        const files = `${base}/workspace-files/preview?session=${sessionId}`
        expect(await (await fetch(files + '&path=linked-only.md')).json()).toMatchObject({ text: 'Linked checkout fixture\n' })
        expect((await fetch(files + '&path=primary-only.md')).status).toBe(404)
        const diff = await fetch(`${base}/s/${sessionId}/diff?comparison=uncommitted`).then(result => result.text())
        expect(diff).toContain('linked-only.md')
        expect(diff).not.toContain('primary-only.md')
        expect(git('-C', checkout, 'rev-parse', 'HEAD').stdout.toString().trim()).toBe(originalHead)

        const moved = checkout + '-moved'
        expect(git('worktree', 'move', checkout, moved).success).toBe(true)
        mkdirSync(checkout)
        writeFileSync(join(checkout, 'linked-only.md'), 'Unrelated replacement folder\n')
        const lost = await followUp('native-moved-checkout', 'Do not send in the replacement folder')
        expect(lost.lastError).toContain('linked checkout is no longer available')
        expect(inputs).toHaveLength(2)
        expect((await fetch(files + '&path=linked-only.md')).status).toBe(404)
        client.send({ t: 'term-open', workspaceId, sessionId })
        expect(await client.until('term-error')).toMatchObject({ message: 'The thread checkout is unavailable.' })
        rmSync(checkout, { recursive: true })
        expect(git('worktree', 'move', moved, checkout).success).toBe(true)

        expect(worktreesOfProfile(host.engine.current, workspaceId)).toEqual([])
        client.send({ t: 'dispatch', envelope: { id: 'forget-borrowed-worktree', at: 101, command: { type: 'profile.delete', profileId: workspaceId } } })
        expect(await client.until('dispatched')).toMatchObject({ id: 'forget-borrowed-worktree' })
        expect(readFileSync(join(checkout, 'linked-only.md'), 'utf8')).toBe('Linked checkout fixture\n')
      }
    }
    finally {
      client?.close()
      host.stop()
      db.close()
    }
  }, 20_000)

  it('imports one durable conversation into a trusted project and resists duplicate requests', async () => {
    const databasePath = join(dir, 'import-history.sqlite')
    const claude = join(dir, 'native-claude')
    const project = realpathSync(dir)
    const url = (host: HarnessServer) => `http://127.0.0.1:${host.server.port}/projects/import-history?workspace=${derivedId('history-project')}`
    const request = (host: HarnessServer) => fetch(url(host), { method: 'POST' })
    prepareDatabase(databasePath)
    mkdirSync(join(claude, 'projects'), { recursive: true })
    writeFileSync(join(claude, 'projects', 'history.jsonl'), [
      { type: 'user', cwd: project, sessionId: 'history-fixture', message: { content: 'What did we decide?' } },
      { type: 'assistant', cwd: project, sessionId: 'history-fixture', message: { content: [{ type: 'text', text: 'Use a separate fixture.' }] } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n')
    const options = { port: 0, databasePath, usageHistoryHomes: { claude, codex: join(dir, 'no-codex') } }
    let host = await serve(options)
    try {
      const workspaceId = derivedId('history-project')
      await host.engine.dispatch({ id: 'history-project', at: 42, command: { type: 'workspace.register', path: project, trusted: false } })
      expect((await request(host)).status).toBe(409)
      await host.engine.dispatch({ id: 'trust-history-project', at: 43, command: { type: 'workspace.trust', workspaceId, trusted: true } })
      expect((await fetch(url(host), { method: 'POST', headers: { origin: 'https://untrusted.example', 'sec-fetch-site': 'cross-site' } })).status).toBe(403)
      const db = new Database(databasePath)
      try {
        db.exec(`
          CREATE TRIGGER fail_history_receipt BEFORE INSERT ON command_receipts
          WHEN NEW.command_id LIKE 'history_import_%'
          BEGIN SELECT RAISE(ABORT, 'import receipt interrupted'); END;
        `)
        expect((await request(host)).status).toBe(503)
        expect(host.engine.current.sessions.size).toBe(0)
        db.exec('DROP TRIGGER fail_history_receipt')
      }
      finally { db.close() }
      const results = await Promise.all([request(host), request(host)])
      expect(results.map(result => result.status)).toEqual([200, 200])
      const reopened = await Promise.all(results.map(result => result.json() as Promise<{ sessions: number[] }>))
      expect(reopened[0]?.sessions).toHaveLength(1)
      expect(reopened[1]).toEqual(reopened[0])
      expect(host.engine.current.sessions.size).toBe(1)

      await host.stop()
      host = await serve(options)
      const retry = await request(host)
      expect(await retry.json()).toEqual(reopened[0])
      const [thread] = host.engine.current.sessions.values()
      expect(thread?.turns).toMatchObject([{ prompt: 'What did we decide?', response: 'Use a separate fixture.', status: 'complete' }])
      expect(thread?.state).toBe('idle')
      expect(thread?.navigation?.settledAt).toBeGreaterThan(0)
      expect(thread?.providerSessionId).toBe('')
    }
    finally { await host.stop() }
  }, 30_000)

  it('keeps the host history endpoint unavailable to paired devices and accepts only reads', async () => {
    const databasePath = join(dir, 'recent-projects.sqlite')
    prepareDatabase(databasePath)
    const remote = await serve({ port: 0, remote: true, databasePath, localTokenPath: join(dir, 'recent-token') })
    try {
      const base = 'http://127.0.0.1:' + remote.server.port
      const pair = await fetch(base + '/pair', {
        method: 'POST', redirect: 'manual',
        body: new URLSearchParams({ code: remote.access!.openPairing().code, name: 'Recent folder fixture' }),
      })
      const cookie = pair.headers.get('set-cookie')!.split(';')[0]!
      const path = base + '/projects/recent'
      expect((await fetch(path, { headers: { cookie } })).status).toBe(403)
      expect((await fetch(base + '/projects/import-history', { method: 'POST', headers: { cookie } })).status).toBe(403)
      const headers = { authorization: 'Bearer ' + remote.access!.localToken }
      expect((await fetch(path, { headers: { ...headers, 'sec-fetch-site': 'same-site' } })).status).toBe(403)
      expect((await fetch(path, { method: 'POST', headers })).status).toBe(405)
    }
    finally { remote.stop() }
  })
})

describe('pull request links', () => {
  it.skipIf(process.platform === 'win32')('fetches a pinned PR after confirmation and reopens it after restart', async () => {
    const fixture = fixtureGitRepository(dir)
    const commit = fixturePullRequest(dir, 7)
    const project = join(dir, 'project')
    const repository = join(project, 'api')
    mkdirSync(project)
    const runGit = (cwd: string, ...args: string[]) => {
      const result = Bun.spawnSync(['git', ...args], { cwd })
      if (!result.success) throw new Error(result.stderr.toString())
      return result.stdout.toString().trim()
    }
    runGit(dir, 'clone', '-q', '--', fixture.bare, repository)
    runGit(repository, 'remote', 'add', 'upstream', 'https://github.com/fixture/notebook.git')
    const sourceHead = runGit(repository, 'rev-parse', 'HEAD')
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    let reads = 0
    const git = serveFixtureGit(fixture.remote, () => { reads++; entered.resolve(); return resume.promise })
    const cli = fixtureGitHubCli(dir, { 'fixture/notebook': { bare: fixture.bare } })
    const forge = JSON.parse(readFileSync(cli.state, 'utf8'))
    forge.pulls = [{
      number: 7, html_url: 'https://github.com/fixture/notebook/pull/7', title: 'Forecast resilient caches',
      base: { repo: { full_name: 'fixture/notebook' } }, head: { sha: commit },
    }]
    writeFileSync(cli.state, JSON.stringify(forge))
    const restore = new Map<string, string | undefined>()
    function gitEnv(key: string, value: string) {
      restore.set(key, process.env[key])
      process.env[key] = value
    }
    const index = Number(process.env.GIT_CONFIG_COUNT) || 0
    gitEnv('PATH', cli.bin + delimiter + (process.env.PATH ?? ''))
    gitEnv('GIT_CONFIG_COUNT', String(index + 1))
    gitEnv('GIT_CONFIG_KEY_' + index, 'url.http://127.0.0.1:' + git.port + '/notebook.git.insteadOf')
    gitEnv('GIT_CONFIG_VALUE_' + index, 'https://github.com/fixture/notebook.git')
    const dispatch = (id: string, command: Parameters<typeof harness.engine.dispatch>[0]['command']) =>
      harness.engine.dispatch({ id, at: Date.now(), command })
    const endpoint = (number = 7, workspace?: number) => {
      const params = new URLSearchParams({ pr: 'Fixture/Notebook/' + number })
      if (workspace) params.set('workspace', String(workspace))
      return 'http://127.0.0.1:' + port + '/prompt-link/pull-request?' + params
    }
    const post = (workspace: number, number?: number) => fetch(endpoint(number, workspace), {
      method: 'POST', headers: { 'content-type': 'application/json' },
    })
    let pending: Promise<Response> | undefined
    try {
      await dispatch('pr-profile', { type: 'profile.create', name: 'PR fixture' })
      await dispatch('pr-project', { type: 'workspace.add', profileId: derivedId('pr-profile'), path: realpathSync(project) })
      const workspace = derivedId('pr-project')
      expect(await (await fetch(endpoint())).json()).toMatchObject({ project: null })
      expect((await post(workspace)).status).toBe(409)
      await dispatch('pr-project-trust', { type: 'workspace.trust', workspaceId: workspace, trusted: true })
      const scripts = new ProjectScripts(join(dir, 'test.sqlite'))
      try {
        scripts.save(workspace, {
          name: 'PR fixture setup', command: "printf 'configured setup\\n' >> setup.txt",
          runOnWorktreeCreate: true, waitForSetup: true, previewUrl: '', stopOnSettle: false, autoOpenPreview: false,
        })
      }
      finally { scripts.close() }
      expect(await (await fetch(endpoint())).json()).toMatchObject({ project: { id: workspace }, canCheckOut: true })
      expect(reads).toBe(0)
      expect(harness.engine.current.sessions.size).toBe(0)
      const stale = await fetch(endpoint(7, workspace) + '&session=1234', {
        method: 'POST', headers: { 'content-type': 'application/json' },
      })
      expect(stale.status).toBe(409)
      expect(reads).toBe(0)
      const foreign = await fetch(endpoint(7, workspace), {
        method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://example.invalid' },
      })
      expect(foreign.status).toBe(403)
      pending = post(workspace)
      expect(await Promise.race([entered.promise.then(() => true), Bun.sleep(3000).then(() => false)])).toBe(true)
      expect((await post(workspace)).status).toBe(409)
      resume.resolve()
      const response = await pending
      expect(response.status).toBe(201)
      const { sessionId } = await response.json()
      const deadline = Date.now() + 8000
      while (!harness.engine.current.sessions.get(sessionId)?.worktreePath && Date.now() < deadline) await Bun.sleep(20)
      const thread = harness.engine.current.sessions.get(sessionId)!
      expect(thread).toMatchObject({
        workspaceId: workspace, isolate: true, providerSessionId: '', turns: [],
        pullRequest: { repository: 'Fixture/Notebook', repositoryKey: 'api', commit, number: 7, title: 'Forecast resilient caches' },
      })
      expect(runGit(join(thread.worktreePath, 'api'), 'rev-parse', 'HEAD')).toBe(commit)
      expect(readFileSync(join(thread.worktreePath, 'api', 'review.txt'), 'utf8')).toBe('Only in the pull request\n')
      const setupUrl = 'http://127.0.0.1:' + port + '/s/' + sessionId + '/project-setup'
      let setup
      do {
        setup = await (await fetch(setupUrl)).json()
        if (setup?.status === 'completed') break
        await Bun.sleep(25)
      } while (Date.now() < deadline)
      expect(setup).toMatchObject({ status: 'completed' })
      expect(readFileSync(join(thread.worktreePath, 'setup.txt'), 'utf8')).toBe('configured setup\n')
      expect(runGit(repository, 'rev-parse', 'HEAD')).toBe(sourceHead)
      expect(existsSync(join(repository, 'review.txt'))).toBe(false)
      const fetched = reads
      expect(await (await post(workspace)).json()).toEqual({ sessionId })
      expect(reads).toBe(fetched)
      expect((await post(workspace, 8)).status).toBe(502)
      expect(harness.engine.current.sessions.size).toBe(1)
      harness.stop()
      harness = await serve({ port, databasePath: join(dir, 'test.sqlite') })
      expect(await (await fetch(endpoint())).json()).toEqual({ sessionId })
      expect(harness.engine.current.sessions.get(sessionId)?.pullRequest?.commit).toBe(commit)
      const query = new URLSearchParams({ profile: String(derivedId('pr-profile')), q: 'resilient caches' })
      const search = await fetch('http://127.0.0.1:' + port + '/threads/search?' + query)
      expect(await search.json()).toMatchObject({ results: [{
        id: sessionId, pullRequest: 'Fixture/Notebook#7', detail: { label: 'Pull request' },
      }] })
      const observedAt = Date.now()
      const updateTitle = (id: string, at: number, title: string) => harness.engine.dispatchInternal({
        id, at, command: { type: 'thread.pull-request.title', sessionId, repository: 'fixture/notebook', number: 7, title },
      })
      expect((await updateTitle('pr-latest-title', observedAt, 'Forecast faster caches')).events).toHaveLength(1)
      expect((await updateTitle('pr-stale-title', observedAt - 1, 'Old cache title')).events).toHaveLength(0)
      harness.stop()
      harness = await serve({ port, databasePath: join(dir, 'test.sqlite'), remote: true, localTokenPath: join(dir, 'pr-token') })
      expect(harness.engine.current.sessions.get(sessionId)?.pullRequest).toMatchObject({
        title: 'Forecast faster caches', commit,
      })
      const pair = await fetch('http://127.0.0.1:' + port + '/pair', {
        method: 'POST', redirect: 'manual',
        body: new URLSearchParams({ code: harness.access!.openPairing().code, name: 'PR fixture device' }),
      })
      const cookie = pair.headers.get('set-cookie')!.split(';')[0]!
      expect(await (await fetch(endpoint(), { headers: { cookie } })).json()).toEqual({ sessionId })
      expect((await fetch(endpoint(8, workspace), { method: 'POST', headers: { 'content-type': 'application/json', cookie } })).status).toBe(403)
    }
    finally {
      resume.resolve()
      git.stop(true)
      await pending?.catch(() => {})
      for (const [key, value] of restore) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  }, 20_000)
})

describe('shared workspace addresses', () => {
  it('serves prompt routes without caching or embedding the prompt in HTML', async () => {
    const previousCwd = process.cwd()
    process.chdir(join(import.meta.dir, '../../..'))
    try {
      const marker = 'UNIQUE_PRIVATE_PROMPT_FOR_SHARE'
      const response = await fetch(`http://127.0.0.1:${port}/new?prompt=${marker}`)
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(response.headers.get('referrer-policy')).toBe('no-referrer')
      expect(await response.text()).not.toContain(marker)
      const missing = await fetch(`http://127.0.0.1:${port}/s/999992`)
      expect(missing.status).toBe(404)
      expect(await missing.text()).toContain('Thread unavailable')
    }
    finally { process.chdir(previousCwd) }
  }, 15_000)

  it('preserves only a safe destination while pairing a new device', async () => {
    const databasePath = join(dir, 'link-pairing.sqlite')
    prepareDatabase(databasePath)
    const remote = await serve({ port: 0, remote: true, databasePath, localTokenPath: join(dir, 'link-pairing-token') })
    try {
      const base = `http://127.0.0.1:${remote.server.port}`
      const pending = await fetch(base + '/s/112?prompt=Open+draft&model=fixture&token=ignore-me', { headers: { accept: 'text/html' } })
      expect(pending.status).toBe(401)
      const html = await pending.text()
      expect(html).toContain('/s/112?prompt=Open+draft&amp;model=fixture')
      expect(html).not.toContain('ignore-me')
      const redeem = (next: string) => fetch(base + '/pair', {
        method: 'POST', redirect: 'manual',
        body: new URLSearchParams({ code: remote.access!.openPairing().code, next, name: 'Shared link fixture' }),
      })
      const onThread = await redeem('/s/112?prompt=Open+draft&branch=foreign#turn-56')
      expect(onThread.status).toBe(303)
      expect(onThread.headers.get('location')).toBe('/s/112?prompt=Open+draft#turn-56')
      expect(onThread.headers.get('set-cookie')).toContain('HttpOnly')
      expect((await redeem('/\\evil.invalid/new?prompt=x')).headers.get('location')).toBe('/')
    }
    finally { remote.stop() }
  })
})

function url(): string {
  return `ws://127.0.0.1:${port}/ws`
}

describe('environment identity and device administration', () => {
  it('publishes one environment identity for concurrent readers and keeps invalid identities intact', async () => {
    const database = join(dir, 'identity-race.sqlite')
    const [first, second] = await Promise.all([describeEnvironment(database, false), describeEnvironment(database, false)])
    expect(first).toEqual(second)
    expect(first.environmentId).toMatch(/^[0-9a-f-]{36}$/u)
    const different = await describeEnvironment(join(dir, 'different.sqlite'), false)
    expect(different.environmentId).not.toBe(first.environmentId)
    const identityPath = database + '.harness-environment-id'
    writeFileSync(identityPath, 'invalid fixture identity')
    await expect(describeEnvironment(database, false)).rejects.toThrow('identity file is invalid')
    expect(readFileSync(identityPath, 'utf8')).toBe('invalid fixture identity')
  })

  it('treats a Tailscale Serve proxy as HTTPS while keeping paired access scoped', async () => {
    const databasePath = join(dir, 'tailnet.sqlite')
    prepareDatabase(databasePath)
    const remote = await serve({ port: 0, remote: true, databasePath, localTokenPath: join(dir, 'tailnet-token') })
    try {
      const base = `http://127.0.0.1:${remote.server.port}`
      const authority = 'workstation.example.ts.net:8443'
      const forwarded = { host: authority, 'x-forwarded-host': authority, 'x-forwarded-proto': 'https' }
      const redeem = (headers: Record<string, string>) => fetch(base + '/pair', {
        method: 'POST', redirect: 'manual', headers,
        body: new URLSearchParams({ code: remote.access!.openPairing().code, name: 'Tailnet phone' }),
      })
      expect((await fetch(base + environmentDescriptorPath, { headers: forwarded })).status).toBe(401)
      const paired = await redeem(forwarded)
      expect(paired.status).toBe(303)
      const session = paired.headers.get('set-cookie')!
      expect(session).toContain('; Secure')
      const headers = { ...forwarded, origin: `https://${authority}`, cookie: session.split(';')[0]! }
      expect((await fetch(base + environmentDescriptorPath, { headers })).status).toBe(200)
      expect((await fetch(base + '/pair/new', { method: 'POST', headers })).status).toBe(403)
      const mismatched = await redeem({ ...forwarded, 'x-forwarded-host': 'other.example.ts.net:8443' })
      expect(mismatched.status).toBe(303)
      expect(mismatched.headers.get('set-cookie')).not.toContain('; Secure')
    }
    finally { remote.stop() }
  })

  it('changes the desktop Tailscale route only for the local owner', async () => {
    const databasePath = join(dir, 'desktop-tailnet.sqlite')
    prepareDatabase(databasePath)
    const changes: Array<number | undefined> = []
    const remote = await serve({
      port: 0, remote: true, databasePath, localTokenPath: join(dir, 'desktop-tailnet-token'),
      desktopTailnet: { status: () => ({}), configure: async (port) => { changes.push(port) } },
    })
    try {
      const url = `http://127.0.0.1:${remote.server.port}`
      const paired = await fetch(url + '/pair', {
        method: 'POST', redirect: 'manual',
        body: new URLSearchParams({ code: remote.access!.openPairing().code, name: 'Paired phone' }),
      })
      const cookie = paired.headers.get('set-cookie')!.split(';')[0]!
      const request = (headers: Record<string, string>, body: unknown) => fetch(url + '/desktop/tailscale', {
        method: 'POST', headers: { origin: url, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
      })
      const owner = { authorization: `Bearer ${remote.access!.localToken}` }
      expect((await request({ cookie }, { port: 443 })).status).toBe(403)
      expect((await request({ ...owner, origin: 'https://elsewhere.example' }, { port: 443 })).status).toBe(403)
      expect((await request(owner, { port: '443' })).status).toBe(400)
      expect((await request(owner, {})).status).toBe(400)
      expect((await request(owner, { port: 8443 })).status).toBe(204)
      expect((await request(owner, { port: null })).status).toBe(204)
      expect(changes).toEqual([8443, undefined])
    }
    finally { remote.stop() }
  })

  it('only switches the desktop environment from the same-origin local owner', async () => {
    const databasePath = join(dir, 'desktop-switch.sqlite')
    prepareDatabase(databasePath)
    const destinations: string[] = []
    const sshConnections: unknown[] = []
    const remote = await serve({
      port: 0,
      remote: true,
      databasePath,
      localTokenPath: join(dir, 'desktop-switch-token'),
      switchDesktopEnvironment: async (target) => { destinations.push(target) },
      switchDesktopSsh: async (input, signal) => {
        expect(signal.aborted).toBe(false)
        sshConnections.push(input)
      },
    })
    try {
      const base = `http://127.0.0.1:${remote.server.port}`
      const paired = await fetch(base + '/pair', {
        method: 'POST',
        redirect: 'manual',
        body: new URLSearchParams({ code: remote.access!.openPairing().code }),
      })
      const pairedCookie = paired.headers.get('set-cookie')!.split(';')[0]!
      const send = (origin: string, credentials: Record<string, string>, from = base) => fetch(base + '/desktop/environment', {
        method: 'POST',
        headers: { ...credentials, origin: from, 'content-type': 'application/json' },
        body: JSON.stringify({ origin }),
      })
      const owner = { authorization: `Bearer ${remote.access!.localToken}` }
      expect((await send('https://other.example', { cookie: pairedCookie })).status).toBe(403)
      expect((await send('https://other.example', owner, 'https://foreign.example')).status).toBe(403)
      expect((await send('https://other.example', owner, '')).status).toBe(403)
      expect((await send('https://other.example/#code=secret', owner)).status).toBe(400)
      expect((await send(`http://localhost:${remote.server.port}`, owner)).status).toBe(400)
      expect(destinations).toEqual([])
      expect((await send('https://other.example/', owner)).status).toBe(204)
      expect(destinations).toEqual(['https://other.example'])
      const ssh = { host: 'fixture', port: '3789' }
      const requestSsh = (credentials: Record<string, string>, from = base) => fetch(base + '/desktop/environment/ssh', {
        method: 'POST',
        headers: { ...credentials, origin: from, 'content-type': 'application/json' },
        body: JSON.stringify(ssh),
      })
      expect((await requestSsh({ cookie: pairedCookie })).status).toBe(403)
      expect((await requestSsh(owner, 'https://foreign.example')).status).toBe(403)
      expect(sshConnections).toEqual([])
      expect((await requestSsh(owner)).status).toBe(204)
      expect(sshConnections).toEqual([ssh])
    }
    finally { remote.stop() }
  })

  it('mints a one-time direct pairing link bound to the issuing environment', async () => {
    const databasePath = join(dir, 'pairing-link.sqlite')
    prepareDatabase(databasePath)
    const remote = await serve({ port: 0, remote: true, databasePath, localTokenPath: join(dir, 'pairing-link-token') })
    try {
      const base = `http://127.0.0.1:${remote.server.port}`
      const headers = { authorization: `Bearer ${remote.access!.localToken}`, 'content-type': 'application/json' }
      const mint = (address: string) => fetch(base + '/pair/new', { method: 'POST', headers, body: JSON.stringify({ address }) })
      const response = await mint('https://fixture.example:8443')
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toBe('private, no-store')
      const { code, link, qr, expiresAt } = await response.json()
      expect(expiresAt).toBeGreaterThan(Date.now())
      const url = new URL(link)
      expect(url.origin + url.pathname).toBe('https://fixture.example:8443/pair')
      expect(url.search).toBe('')
      const fields = new URLSearchParams(url.hash.slice(1))
      const descriptor = await describeEnvironment(databasePath, true)
      expect(fields.get('code')).toBe(code)
      expect(fields.get('environment')).toBe(descriptor.environmentId)
      expect(decodeURIComponent(qr)).toStartWith('data:image/svg+xml,<svg')

      for (const address of ['javascript:alert(1)', 'https://me:secret@fixture.example', 'https://fixture.example/path', 'https://fixture.example/?code=secret', 'https://fixture.example/#secret']) {
        expect((await mint(address)).status).toBe(400)
      }
      const page = await fetch(base + '/pair' + url.hash)
      expect(page.headers.get('referrer-policy')).toBe('no-referrer')
      expect(await page.text()).not.toContain(code)

      const redeem = (environment: string) => fetch(base + '/pair', {
        method: 'POST', redirect: 'manual', body: new URLSearchParams({ code, environment, name: 'Phone', next: '/' }),
      })
      for (let i = 0; i < 6; i++) {
        const wrong = await redeem('00000000-0000-4000-8000-000000000000')
        expect(wrong.status).toBe(400)
        expect(await wrong.text()).toContain('different Harness environment')
      }
      const invalidReturn = await fetch(base + '/pair', {
        method: 'POST', redirect: 'manual', body: new URLSearchParams({
          code, environment: descriptor.environmentId, returnOrigin: 'javascript:alert(1)', returnState: crypto.randomUUID(),
        }),
      })
      expect(invalidReturn.status).toBe(400)
      expect(invalidReturn.headers.get('location')).toBeNull()
      expect(invalidReturn.headers.get('set-cookie')).toBeNull()
      expect(remote.access!.pairingOpen).toBe(true)
      const paired = await redeem(descriptor.environmentId)
      expect(paired.status).toBe(303)
      expect(paired.headers.get('set-cookie')).toStartWith('harness_token=')
      expect((await redeem(descriptor.environmentId)).status).toBe(401)
    }
    finally {
      remote.stop()
    }
  })

  it('renews a paired browser without creating another device and closes its old socket', async () => {
    const databasePath = join(dir, 'pairing-renewal.sqlite')
    const localTokenPath = join(dir, 'pairing-renewal-token')
    prepareDatabase(databasePath)
    let host = await serve({ port: 0, remote: true, databasePath, localTokenPath })
    let previousSocket: TestClient | undefined
    let renewedSocket: TestClient | undefined
    try {
      const origin = `http://127.0.0.1:${host.server.port}`
      const socket = origin.replace('http:', 'ws:') + '/ws'
      const paired = await host.access!.redeem(host.access!.openPairing().code, 'Existing phone')
      if (!paired.ok) throw new Error('Fixture pairing failed')
      const initial = [...host.engine.current.devices.values()][0]!
      const deviceId = initial.id
      const pairedAt = initial.pairedAt
      const initialHash = initial.tokenHash
      const oldCookie = 'harness_token=' + paired.token
      previousSocket = await TestClient.connect(socket, paired.token)
      const disconnected = previousSocket.whenClosed()

      const mint = host.access!.openPairing()
      const confirm = (cookie: string) => fetch(origin + '/pair', {
        method: 'POST',
        redirect: 'manual',
        headers: { cookie },
        body: new URLSearchParams({ code: mint.code, name: 'Another name', renewal: '1' }),
      })
      const page = await fetch(origin + '/pair', { headers: { cookie: oldCookie } })
      expect(await page.text()).toContain('Renew this device')
      const stale = await confirm('harness_token=stale')
      expect(stale.status).toBe(401)
      expect(host.access!.pairingOpen).toBe(true)
      const concurrent = await Promise.all([confirm(oldCookie), confirm(oldCookie)])
      expect(concurrent.map(response => response.status).sort()).toEqual([303, 401])
      const renewed = concurrent.find(response => response.status === 303)!
      const newCookie = renewed.headers.get('set-cookie')!.split(';')[0]!
      const newToken = newCookie.slice('harness_token='.length)
      expect(newCookie !== oldCookie).toBe(true)
      expect(await disconnected).toMatchObject({ code: 4001, reason: 'access renewed' })

      const read = (base: string, cookie: string) => fetch(base + environmentDescriptorPath, { headers: { cookie } })
      expect((await read(origin, oldCookie)).status).toBe(401)
      expect((await read(origin, newCookie)).status).toBe(200)
      expect(host.engine.current.devices.size).toBe(1)
      expect(host.engine.current.devices.get(deviceId)).toMatchObject({ id: deviceId, name: 'Existing phone', pairedAt })
      renewedSocket = await TestClient.connect(socket, newToken)
      renewedSocket.send({
        t: 'dispatch', envelope: {
          id: 'client-forged-renewal', at: Date.now(),
          command: { type: 'device.renew', deviceId, previousTokenHash: initialHash, tokenHash: 'client value' },
        },
      })
      expect(await renewedSocket.until('rejected')).toMatchObject({ id: 'client-forged-renewal' })
      await expect(host.engine.dispatchInternal({
        id: 'late-renewal', at: Date.now(),
        command: { type: 'device.renew', deviceId, previousTokenHash: initialHash, tokenHash: 'stale value' },
      })).rejects.toThrow('credential changed')

      host.stop()
      host = await serve({ port: 0, remote: true, databasePath, localTokenPath })
      const restarted = `http://127.0.0.1:${host.server.port}`
      expect(host.engine.current.devices.size).toBe(1)
      expect(host.engine.current.devices.get(deviceId)?.pairedAt).toBe(pairedAt)
      expect((await read(restarted, oldCookie)).status).toBe(401)
      expect((await read(restarted, newCookie)).status).toBe(200)
    }
    finally {
      previousSocket?.close()
      renewedSocket?.close()
      host.stop()
    }
  })

  it('serves a stable authenticated descriptor while reserving pairing and revocation for the host', async () => {
    const databasePath = join(dir, 'environment.sqlite')
    const localTokenPath = join(dir, 'environment-token')
    prepareDatabase(databasePath)
    let remote = await serve({ port: 0, remote: true, databasePath, localTokenPath })
    let pairedClient: TestClient | undefined
    let admin: TestClient | undefined
    try {
      let base = `http://127.0.0.1:${remote.server.port}`
      const hostHeaders = { authorization: `Bearer ${remote.access!.localToken}` }
      const readDescriptor = (headers?: HeadersInit) => fetch(base + environmentDescriptorPath, { headers })
      expect((await readDescriptor()).status).toBe(401)
      const descriptor = await readDescriptor(hostHeaders)
      expect(descriptor.status).toBe(200)
      expect(descriptor.headers.get('cache-control')).toBe('private, no-store')
      const initial = await descriptor.json()
      expect(initial).toEqual({
        environmentId: expect.any(String), label: expect.any(String),
        platform: { os: process.platform, arch: process.arch },
        serverVersion: expect.any(String), capabilities: { directPairing: true, threadSearch: true },
      })
      expect((await readDescriptor({ ...hostHeaders, origin: 'https://outside.invalid' })).status).toBe(403)
      const rename = (id: string, hostName: string | null) => remote.engine.dispatch({ id, at: 1, command: { type: 'settings.update', changes: { hostName } } })
      await rename('host-name', '  Big Box ')
      expect(await (await readDescriptor(hostHeaders)).json()).toEqual({ ...initial, label: 'Big Box' })
      await expect(rename('host-name-control', 'Big\nBox')).rejects.toThrow('changes nothing')
      await expect(rename('host-name-long', 'x'.repeat(65))).rejects.toThrow('changes nothing')
      await rename('host-name-reset', ' ')
      expect(await (await readDescriptor(hostHeaders)).json()).toEqual(initial)
      expect((await fetch(base + environmentDescriptorPath, { method: 'POST', headers: hostHeaders })).status).toBe(405)

      const mint = (headers?: HeadersInit) => fetch(base + '/pair/new', { method: 'POST', headers })
      expect((await mint()).status).toBe(401)
      expect((await mint({ ...hostHeaders, origin: 'https://outside.invalid' })).status).toBe(403)
      const minted = await mint(hostHeaders)
      expect(minted.status).toBe(200)
      expect(minted.headers.get('cache-control')).toBe('private, no-store')
      const { code } = await minted.json()
      const paired = await remote.access!.redeem(code, 'Paired environment fixture')
      if (!paired.ok) throw new Error('Fixture pairing failed')
      const deviceId = [...remote.engine.current.devices.keys()][0]!
      const pairedHeaders = { authorization: `Bearer ${paired.token}` }
      expect(await (await readDescriptor(pairedHeaders)).json()).toEqual(initial)

      const readiness = await fetch(base + '/environment/ready', { headers: { origin: 'https://directory.example' } })
      expect(readiness.status).toBe(204)
      expect(readiness.headers.get('access-control-allow-origin')).toBe('*')
      expect(readiness.headers.get('access-control-allow-credentials')).toBeNull()
      expect(readiness.headers.get('x-harness-route-ready')).toBe('1')
      expect(readiness.headers.get('cache-control')).toBe('no-store')
      expect(await readiness.text()).toBe('')
      expect((await readDescriptor({ origin: 'https://directory.example' })).status).toBe(401)

      const verify = (environment: string, headers?: HeadersInit) => fetch(
        base + '/environment/open/verified?' + new URLSearchParams({ environment }),
        { headers, redirect: 'manual' },
      )
      expect((await verify(initial.environmentId)).status).toBe(401)
      const replacement = await verify(crypto.randomUUID(), pairedHeaders)
      expect(replacement.status).toBe(409)
      expect(await replacement.text()).toContain('different Harness environment')
      const verified = await verify(initial.environmentId, pairedHeaders)
      expect(verified.status).toBe(303)
      expect(verified.headers.get('location')).toBe('/')
      const resume = base + '/environment/open/verified?' + new URLSearchParams({ environment: initial.environmentId, resume: '1' })
      const refused = await fetch(resume, { redirect: 'manual' })
      expect(refused.status).toBe(401)
      expect(refused.headers.get('location')).toBeNull()
      expect(await refused.text()).toContain('Try other routes')
      const accepted = await fetch(resume, { headers: pairedHeaders, redirect: 'manual' })
      expect(accepted.status).toBe(200)
      expect(await accepted.text()).toContain("location.replace('/')")
      expect((await mint(pairedHeaders)).status).toBe(403)

      const socket = base.replace('http:', 'ws:') + '/ws'
      pairedClient = await TestClient.connect(socket, paired.token)
      const revoke = (client: TestClient, id: string) => client.send({
        t: 'dispatch', envelope: { id, at: Date.now(), command: { type: 'device.revoke', deviceId } },
      })
      revoke(pairedClient, 'paired-revoke')
      expect(await pairedClient.until('rejected')).toMatchObject({ id: 'paired-revoke', message: 'Manage paired devices on the Harness host.' })
      expect(remote.engine.current.devices.has(deviceId)).toBe(true)
      admin = await TestClient.connect(socket, remote.access!.localToken)
      const closed = pairedClient.whenClosed()
      revoke(admin, 'host-revoke')
      expect(await admin.until('dispatched')).toMatchObject({ id: 'host-revoke' })
      expect((await closed).code).toBe(4001)
      expect((await readDescriptor(pairedHeaders)).status).toBe(401)

      remote.stop()
      remote = await serve({ port: 0, remote: false, databasePath, localTokenPath })
      base = `http://127.0.0.1:${remote.server.port}`
      expect(await (await readDescriptor()).json()).toEqual({
        ...initial, capabilities: { ...initial.capabilities, directPairing: false },
      })
    }
    finally {
      pairedClient?.close()
      admin?.close()
      remote.stop()
    }
  })
})

it.skipIf(process.platform !== 'darwin' && process.platform !== 'linux')('forwards a paired thread preview and disconnects it on revocation', async () => {
  const databasePath = join(dir, 'preview-forward.sqlite')
  prepareDatabase(databasePath)
  const remote = await serve({ port: 0, remote: true, databasePath, localTokenPath: join(dir, 'preview-forward-token') })
  const desktop = await openDesktopSshRoute()
  const external = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('Unrelated listener') })
  let admin: TestClient | undefined
  let local: Awaited<ReturnType<typeof openPreviewForward>> | undefined
  let hotReload: WebSocket | undefined
  let ssh: Awaited<ReturnType<typeof openDesktopSsh>> | undefined
  const fixtureAlias = process.env.HARNESS_TEST_PREVIEW_SSH_ALIAS
  const origin = `http://127.0.0.1:${remote.server.port}`
  async function connectDesktop() {
    if (fixtureAlias !== undefined) {
      const alias = sshDestination(fixtureAlias)
      if (!alias) throw new Error('HARNESS_TEST_PREVIEW_SSH_ALIAS must name the local OpenSSH fixture.')
      ssh = await openDesktopSsh(alias, remote.server.port!, AbortSignal.timeout(15_000))
    }
    desktop.setTunnel(ssh?.origin ?? origin)
  }

  try {
    await connectDesktop()
    const token = remote.access!.localToken
    const code = await fetch(origin + '/pair/new', { method: 'POST', headers: { authorization: `Bearer ${token}` } })
      .then(response => response.json()).then(result => result.code)
    const paired = await pairPreviewForward(desktop.origin, code)
    const deviceId = [...remote.engine.current.devices.keys()][0]!
    const workspaceId = derivedId('forward-project')
    const sessionId = derivedId('forward-thread')
    const siblingId = derivedId('forward-sibling')
    const dispatch = (id: string, command: CommandEnvelope['command']) => remote.engine.dispatch({ id, at: Date.now(), command })
    await dispatch('forward-project', { type: 'workspace.register', path: realpathSync(dir), trusted: true })
    await dispatch('forward-thread', { type: 'session.create', workspaceId, driverKind: 'codex' })
    await dispatch('forward-sibling', { type: 'session.create', workspaceId, driverKind: 'codex' })
    const script = join(dir, 'forward-fixture.ts')
    const portFile = join(dir, 'forward-port')
    writeFileSync(script, `
      const dev = Bun.serve({
        hostname: '127.0.0.1', port: 0,
        fetch(request, server) {
          if (new URL(request.url).pathname === '/reload') {
            if (server.upgrade(request)) return
          }
          return new Response('Dev service from the paired thread')
        },
        websocket: { message(socket, message) { socket.send(message) } },
      })
      await Bun.write(${JSON.stringify(portFile)}, String(dev.port))
    `)
    admin = await TestClient.connect(origin.replace('http:', 'ws:') + '/ws', token)
    admin.send({ t: 'term-open', workspaceId, sessionId })
    const terminal = await admin.until('term-opened', 'term-error')
    expect(terminal.t).toBe('term-opened')
    admin.send({ t: 'term-input', termId: terminal.termId, data: `${JSON.stringify(process.execPath)} --config=/dev/null ${JSON.stringify(script)}\n` })
    const deadline = Date.now() + 12_000
    while (!existsSync(portFile) && Date.now() < deadline) await Bun.sleep(100)
    const port = Number(readFileSync(portFile, 'utf8'))
    const tunnelRoute = (thread: number) => `${origin}/s/${thread}/preview-tunnel`
    const endpoint = (thread: number, target: number) => `${tunnelRoute(thread)}?port=${target}`
    const headers = { authorization: `Bearer ${paired}` }
    const inventory = (thread: number) => listPreviewForwards({ origin, sessionId: thread, token: paired })
    expect(await inventory(sessionId)).toEqual({ status: 'ready', ports: [{ port, label: expect.any(String) }] })
    expect(await inventory(siblingId)).toEqual({ status: 'ready', ports: [] })
    expect((await fetch(tunnelRoute(sessionId), { headers: { cookie: `harness_token=${paired}` } })).status).toBe(403)
    expect((await fetch(tunnelRoute(sessionId) + '?port=', { headers })).status).toBe(400)
    expect((await fetch(endpoint(sessionId, port))).status).toBe(401)
    expect((await fetch(endpoint(sessionId, port), { headers: { cookie: `harness_token=${paired}` } })).status).toBe(403)
    expect((await fetch(endpoint(sessionId, port), { headers: { ...headers, origin: 'https://outside.invalid' } })).status).toBe(403)
    expect((await fetch(endpoint(siblingId, port), { headers })).status).toBe(404)
    expect((await fetch(endpoint(sessionId, external.port!), { headers })).status).toBe(404)
    const desktopUrl = `${desktop.origin}/__harness/preview-forwards?session=${sessionId}`
    const desktopHeaders = { 'x-harness-desktop-preview': '1', cookie: `harness_token=${paired}`, origin: desktop.origin }
    const managed = (method: string) => fetch(desktopUrl + '&port=' + port, { method, headers: desktopHeaders })
    expect((await fetch(desktopUrl, { headers: { ...desktopHeaders, origin: 'https://outside.invalid' } })).status).toBe(403)
    expect((await fetch(desktopUrl)).status).toBe(403)
    const started = await managed('POST')
    expect(started.status).toBe(201)
    const forwarded = await started.json() as { url: string }
    const managedOrigin = 'http://127.0.0.1:' + new URL(forwarded.url).port
    expect(await (await fetch(managedOrigin)).text()).toBe('Dev service from the paired thread')
    expect(await (await managed('GET')).json()).toMatchObject({ ports: [{ port, url: forwarded.url }] })
    const otherDevice = await pairPreviewForward(desktop.origin, remote.access!.openPairing().code)
    const otherHeaders = { ...desktopHeaders, cookie: `harness_token=${otherDevice}` }
    expect(await (await fetch(desktopUrl, { headers: otherHeaders })).json()).toMatchObject({ ports: [{ port, url: null }] })
    expect((await fetch(desktopUrl + '&port=' + port, { method: 'DELETE', headers: otherHeaders })).status).toBe(204)
    expect(await (await fetch(managedOrigin)).text()).toBe('Dev service from the paired thread')
    expect((await managed('DELETE')).status).toBe(204)
    expect(await fetch(managedOrigin).then(() => true, () => false)).toBe(false)
    const reconnected = await (await managed('POST')).json() as { url: string }
    desktop.setTunnel()
    await ssh?.close()
    expect(await fetch('http://127.0.0.1:' + new URL(reconnected.url).port).then(() => true, () => false)).toBe(false)
    await connectDesktop()
    const activeDesktop = await (await managed('POST')).json() as { url: string }
    local = await openPreviewForward({ origin, sessionId, port, token: paired })
    expect(new URL(local.url).hostname.endsWith('.localhost')).toBe(true)
    const localOrigin = `http://127.0.0.1:${local.port}`
    expect(await fetch(localOrigin).then(response => response.text())).toBe('Dev service from the paired thread')
    hotReload = new WebSocket(localOrigin.replace('http:', 'ws:') + '/reload')
    const socket = hotReload
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve(), { once: true })
      socket.addEventListener('error', () => reject(new Error('Preview reload socket did not open.')), { once: true })
    })
    const echo = new Promise(resolve => socket.addEventListener('message', event => resolve(event.data), { once: true }))
    socket.send('reload:css')
    expect(await echo).toBe('reload:css')
    const disconnected = new Promise(resolve => socket.addEventListener('close', resolve, { once: true }))
    admin.send({ t: 'dispatch', envelope: { id: 'forward-revoke', at: Date.now(), command: { type: 'device.revoke', deviceId } } })
    expect(await admin.until('dispatched')).toMatchObject({ id: 'forward-revoke' })
    expect(await disconnected).toBeDefined()
    expect((await fetch(endpoint(sessionId, port), { headers })).status).toBe(401)
    await expect(inventory(sessionId)).rejects.toThrow('Pair with the Harness host')
    expect((await managed('GET')).status).toBe(401)
    expect(await fetch('http://127.0.0.1:' + new URL(activeDesktop.url).port).then(() => true, () => false)).toBe(false)
    expect(await fetch(localOrigin).then(() => true, () => false)).toBe(false)
    await local.close()
    expect(await fetch(localOrigin).then(() => true, () => false)).toBe(false)
  }
  finally {
    await local?.close()
    await desktop.close()
    await ssh?.close()
    hotReload?.close()
    admin?.close()
    external.stop(true)
    remote.stop()
  }
}, process.env.HARNESS_TEST_PREVIEW_SSH_ALIAS ? 90_000 : 40_000)

describe('harness serve — HTTP', () => {
  it('exports an allowlisted, host-only diagnostics report', async () => {
    const databasePath = join(dir, 'diagnostics.sqlite')
    prepareDatabase(databasePath)
    const localTokenPath = join(dir, 'diagnostics-token')
    const remote = await serve({ port: 0, remote: true, databasePath, localTokenPath })
    try {
      const base = `http://127.0.0.1:${remote.server.port}`
      const endpoint = base + '/settings/about/diagnostics'
      const localToken = readFileSync(localTokenPath, 'utf8').trim()
      const headers = { authorization: `Bearer ${localToken}` }
      expect((await fetch(endpoint)).status).toBe(401)
      const paired = await fetch(base + '/pair', {
        method: 'POST',
        redirect: 'manual',
        body: new URLSearchParams({ code: remote.access!.openPairing().code, name: 'Private device name' }),
      })
      expect(paired.status).toBe(303)
      const cookie = paired.headers.get('set-cookie')!.split(';')[0]!
      expect((await fetch(endpoint, { headers: { cookie } })).status).toBe(403)
      expect((await fetch(endpoint, { headers: { ...headers, origin: 'https://outside.example' } })).status).toBe(403)
      expect((await fetch(endpoint, { method: 'POST', headers })).status).toBe(405)

      const response = await fetch(endpoint + '?ignored=private-query', { headers })
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toBe('private, no-store')
      expect(response.headers.get('content-disposition')).toBe('attachment; filename="harness-diagnostics.json"')
      expect(await response.json()).toEqual({
        schemaVersion: 1,
        host: { platform: process.platform, architecture: process.arch, bunVersion: Bun.version },
        connection: { mode: 'pairing', clients: 0 },
        workspace: { profiles: remote.engine.current.profiles.size, threads: 0 },
      })
      const local = await fetch(`http://127.0.0.1:${port}/settings/about/diagnostics`)
      expect(local.status).toBe(200)
      expect((await local.json()).connection.mode).toBe('local')
    }
    finally { remote.stop() }
  })

  it('reports native cold start once per window launch across page navigations', async () => {
    const endpoint = `http://127.0.0.1:${port}/native-probe`
    const read = () => fetch(endpoint).then(response => response.json())
    async function report(payload: Record<string, unknown>) {
      const response = await fetch(endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      })
      expect(response.status).toBe(200)
      return read()
    }

    harness.markWindowSpawned()
    expect(await read()).toEqual({ seen: false })
    expect(await report({ seen: true, craft: false, coldStartMs: 500 })).toEqual({ seen: true, craft: false })
    expect(await report({ seen: true, craft: true, phase: 'mounted' })).not.toHaveProperty('coldStartMs')

    const first = await report({ seen: true, craft: true })
    expect(first.coldStartMs).toBeGreaterThanOrEqual(0)
    expect(await report({ seen: true, craft: true, phase: 'mounted' })).toMatchObject({ coldStartMs: first.coldStartMs })
    await Bun.sleep(12)
    expect(await report({ seen: true, craft: true, coldStartMs: -1 })).toMatchObject({ coldStartMs: first.coldStartMs })

    harness.markWindowSpawned()
    expect(await read()).toEqual({ seen: false })
    expect(await report({ seen: true, craft: true })).toMatchObject({ coldStartMs: expect.any(Number) })
  })

  it.skipIf(process.platform === 'win32')('shows people, bots, and teams requested to review a GitHub pull request', async () => {
    const { project, cli, url, readState } = seedPullRequestLifecycle('Review the monthly report', false)
    const fixture = readState()
    fixture.pulls[0].requested_reviewers = [{ login: 'requested-reviewer' }, { login: 'requested-reviewer' }, { login: 'quality-check[bot]' }, null]
    fixture.pulls[0].requested_teams = [{ slug: 'release-review' }, { slug: '<img src=x>' }]
    writeFileSync(cli.state, JSON.stringify(fixture))
    const path = process.env.PATH
    const cwd = process.cwd()
    process.env.PATH = cli.bin + delimiter + path
    try {
      process.chdir(join(import.meta.dir, '../../..'))
      await harness.engine.dispatch({ id: 'pr-reviewers-project', at: Date.now(),
        command: { type: 'workspace.register', path: realpathSync(project), trusted: true } })
      const detail = 'http://127.0.0.1:' + port + '/pull-requests?' + new URLSearchParams({ selectedUrl: url })
      const summary = await fetch(detail).then(response => response.text())
      expect(summary).toContain('id="pr-reviewers-title">Reviewers')
      expect(summary.match(/@requested-reviewer/gu)).toHaveLength(1)
      expect(summary).toContain('@quality-check[bot]')
      expect(summary).toContain('@fixture/release-review')
      expect(summary).not.toContain('<img src=x>')
      fixture.pulls[0].requested_reviewers = []
      fixture.pulls[0].requested_teams = []
      writeFileSync(cli.state, JSON.stringify(fixture))
      expect(await fetch(detail).then(response => response.text())).not.toContain('id="pr-reviewers-title">Reviewers')
    }
    finally {
      process.chdir(cwd)
      if (path === undefined) delete process.env.PATH
      else process.env.PATH = path
      rmSync(project, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === 'win32')('shows latest GitHub review outcomes for the displayed head and retains pending reviewers during read failures', async () => {
    const { project, cli, local, base, url, readState } = seedPullRequestLifecycle('Review the monthly report', false)
    const fixture = readState()
    const verdict = (id: number, login: string | null, state: string, timestamp: string, commit: string | null = local) =>
      ({ id, user: login && { login }, state, submitted_at: timestamp, commit_id: commit })
    fixture.pulls[0].requested_reviewers = [{ login: 'Release-Reviewer' }]
    fixture.pulls[0].requested_teams = [{ slug: 'shipping-team' }]
    fixture.pulls[0].reviewDecision = 'CHANGES_REQUESTED'
    fixture.pulls[0].latestReviews = [
      { state: 'COMMENTED', author: { __typename: 'Bot', login: 'quality-bot' } },
      { state: 'COMMENTED', isMinimized: true, author: { login: 'minimized-reviewer' } },
      { state: 'DISMISSED', author: { login: 'dismissed-approver' } },
    ]
    fixture.reviewOutcomePages = [[
      verdict(1, 'dismissed-approver', 'APPROVED', '2026-11-01T12:00:00Z'),
      verdict(2, 'release-reviewer', 'APPROVED', '2026-11-01T13:00:00Z'),
      verdict(3, 'older-approval', 'APPROVED', '2026-11-01T13:00:00Z', base),
      verdict(4, 'waiting-user', 'PENDING', '2026-11-01T13:00:00Z'),
    ], [
      verdict(5, 'dismissed-approver', 'DISMISSED', '2026-11-01T14:00:00Z'),
      verdict(6, 'Release-Reviewer', 'COMMENTED', '2026-11-01T14:00:00Z'),
      verdict(8, 'requested-corrections', 'CHANGES_REQUESTED', '2026-11-01T09:00:00-05:00'),
      verdict(7, 'requested-corrections', 'APPROVED', '2026-11-01T14:00:00Z'),
      verdict(9, null, 'APPROVED', '2026-11-01T14:01:00Z', null),
    ]]
    fixture.reviewDismissed = [{ event: 'review_dismissed', actor: { login: 'maintainer' }, created_at: '2026-11-01T14:02:00Z' }]
    writeFileSync(cli.state, JSON.stringify(fixture))
    const path = process.env.PATH
    const cwd = process.cwd()
    process.env.PATH = cli.bin + delimiter + path
    try {
      process.chdir(join(import.meta.dir, '../../..'))
      await harness.engine.dispatch({ id: 'review-outcomes-project', at: Date.now(),
        command: { type: 'workspace.register', path: realpathSync(project), trusted: true } })
      const detail = 'http://127.0.0.1:' + port + '/pull-requests?' + new URLSearchParams({ selectedUrl: url })
      const section = async () => (await fetch(detail).then(response => response.text())).match(/<section id="pr-reviewers"[\s\S]*?<\/section>/u)?.[0] ?? ''
      const summary = await section()
      expect(summary).toContain('GitHub review status <strong>Changes requested</strong>')
      expect(summary.match(/@Release-Reviewer/gu)).toHaveLength(1)
      expect(summary).toContain('Review requested again')
      expect(summary).toContain('Approved on an earlier commit')
      expect(summary).toMatch(/@requested-corrections[\s\S]*?data-pr-review-outcome="changes-requested"/u)
      expect(summary).toContain('Unknown reviewer')
      expect(summary).toContain('Commit unavailable')
      expect(summary).toMatch(/@dismissed-approver\s*<\/span>\s*<small>Review dismissed<\/small>/u)
      expect(summary).toMatch(/@quality-bot\[bot\]\s*<\/span>\s*<small>Commented<\/small>/u)
      expect(summary).not.toMatch(/minimized-reviewer|waiting-user/u)
      expect(await fetch(detail + '&tab=timeline').then(response => response.text())).toContain('Dismissed a review')

      fixture.pulls[0].head.sha = 'd'.repeat(40)
      fixture.pulls[0].reviewDecision = 'REVIEW_REQUIRED'
      writeFileSync(cli.state, JSON.stringify(fixture))
      const afterPush = await section()
      expect(afterPush).toContain('GitHub review status <strong>Review required</strong>')
      expect(afterPush).toContain('Changes requested on an earlier commit')

      fixture.reviewOutcomeReadFailure = 2
      writeFileSync(cli.state, JSON.stringify(fixture))
      const failed = await section()
      expect(failed).toContain('Could not load review outcomes from GitHub.')
      expect(failed).toContain('@Release-Reviewer')
      expect(failed).toContain('@fixture/shipping-team')
      expect(failed).not.toMatch(/older-approval|Private review history diagnostics/u)
      delete fixture.reviewOutcomeReadFailure
      fixture.reviewOutcomePages = [...fixture.reviewOutcomePages, ...Array.from({ length: 9 }, () => [])]
      writeFileSync(cli.state, JSON.stringify(fixture))
      const truncated = await section()
      expect(truncated).toContain('Open the pull request on GitHub to see its full review history.')
      expect(truncated).not.toContain('@older-approval')
    }
    finally {
      process.chdir(cwd)
      if (path === undefined) delete process.env.PATH
      else process.env.PATH = path
      rmSync(project, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === 'win32')('searches and changes reviewed GitHub reviewers with durable recovery', async () => {
    const { project, cli, url, readState } = seedPullRequestLifecycle('Review the monthly report', false)
    const team = { id: 'team:release', __typename: 'Team', slug: 'release', name: 'Release review' }
    const bot = { id: 'bot:checks', __typename: 'Bot', login: 'checks[bot]' }
    const person = { id: 'user:1', __typename: 'User', login: 'alix', name: 'Alix Example' }
    const next = { id: 'user:2', __typename: 'User', login: 'dorian', name: 'Dorian Reviewer' }
    const other = { id: 'user:3', __typename: 'User', login: 'sam' }
    const fixture = readState()
    fixture.labelPermission = 'WRITE'
    fixture.reviewerPeople = [{ ...person, id: 'user:author', login: 'fixture-user' }, person, next, other]
    fixture.reviewerPageSize = 2
    fixture.pulls[0].reviewerNodes = [team, bot]
    fixture.pulls[0].requested_reviewers = [bot]
    fixture.pulls[0].requested_teams = [team]
    fixture.pulls.push({ ...fixture.pulls[0], number: 2, html_url: url.replace(/1$/u, '2'), reviewerNodes: [], requested_reviewers: [], requested_teams: [] })
    writeFileSync(cli.state, JSON.stringify(fixture))
    const path = process.env.PATH
    const cwd = process.cwd()
    process.env.PATH = cli.bin + delimiter + path
    try {
      process.chdir(join(import.meta.dir, '../../..'))
      await harness.engine.dispatch({ id: 'reviewer-picker-project', at: Date.now(),
        command: { type: 'workspace.register', path: realpathSync(project), trusted: true } })
      let host = 'http://127.0.0.1:' + port
      const address = () => host + '/pull-requests?' + new URLSearchParams({ selectedUrl: url, reviewers: 'edit' })
      const first = await pullRequestLifecycleForm(address(), 'pr-reviewer-editor-title')
      expect(first.html).toContain('More people match on GitHub.')
      expect(first.html).toContain('Alix Example')
      expect(first.html).not.toContain('Dorian Reviewer')
      const values = first.values
      expect(JSON.parse(values.scope!)).toHaveLength(3)
      const post = (fields: Record<string, string>, ids: string[], options: { search?: string, origin?: string, target?: string, accept?: string } = {}) => {
        const endpoint = new URL(first.endpoint.pathname + first.endpoint.search, host)
        if (options.target) endpoint.searchParams.set('selectedUrl', options.target)
        const body = new URLSearchParams(fields)
        for (const id of ids) body.append('reviewer', id)
        if (options.search) {
          body.set('operation', 'search')
          body.set('query', options.search)
        }
        return fetch(endpoint, { method: 'POST', redirect: 'manual', headers: {
          accept: options.accept ?? 'application/json', origin: options.origin ?? host, 'content-type': 'application/x-www-form-urlencoded',
        }, body })
      }
      const staged = [person.id, bot.id]
      expect((await post(values, staged, { origin: 'https://elsewhere.invalid' })).status).toBe(403)
      expect((await post(values, [...staged, 'unknown'])).status).toBe(400)
      expect((await post(values, staged, { target: url.replace(/1$/u, '2') })).status).toBe(409)
      fixture.labelPermission = 'TRIAGE'
      writeFileSync(cli.state, JSON.stringify(fixture))
      expect((await post(values, staged)).status).toBe(403)
      expect(await fetch(address()).then(response => response.text())).not.toContain('Save reviewers')

      fixture.labelPermission = 'WRITE'
      fixture.reviewerSearchFailure = true
      writeFileSync(cli.state, JSON.stringify(fixture))
      const failedSearch = await post(values, staged, { search: next.login })
      expect(failedSearch.status).toBe(503)
      expect(await failedSearch.json()).toMatchObject({ editor: { search: next.login,
        options: expect.arrayContaining([expect.objectContaining({ id: person.id, checked: true, display: '@alix' })]) } })
      fixture.reviewerSearchFailure = false
      writeFileSync(cli.state, JSON.stringify(fixture))
      const searched = await post(values, staged, { search: next.login })
      expect(searched.status).toBe(200)
      const found = await searched.json() as { editor: Record<string, string> & { options: { id: string, checked: boolean }[] } }
      expect(found.editor.options.map(({ id, checked }) => [id, checked])).toEqual([[bot.id, true], [team.id, false], [person.id, true], [next.id, false]])
      const { head, viewer, intent, scope, revision } = found.editor
      const revised = { head, viewer, intent, scope, revision }
      expect(readState().reviewerWrites).toBeUndefined()

      fixture.reviewerPeople[2] = { ...next, login: 'new-login' }
      writeFileSync(cli.state, JSON.stringify(fixture))
      expect((await post(revised, [...staged, next.id])).status).toBe(409)
      expect(readState().reviewerWrites).toBeUndefined()
      fixture.reviewerPeople[2] = next
      fixture.pulls[0].reviewerNodes.push(other)
      fixture.pulls[0].requested_reviewers.push(other)
      fixture.reviewerDropResponse = person.id
      writeFileSync(cli.state, JSON.stringify(fixture))

      const partial = await post(revised, [...staged, next.id], { accept: 'text/html' })
      expect(partial.status).toBe(202)
      expect(await partial.text()).toContain('Check GitHub and finish')
      expect(readState().reviewerWrites).toEqual([[1, 'DELETE', team.id], [1, 'POST', person.id]])
      harness.stop()
      harness = await serve({ port: 0, databasePath: join(dir, 'test.sqlite') })
      host = 'http://127.0.0.1:' + harness.server.port
      const resumed = await post(revised, [...staged, next.id], { accept: 'text/html' })
      expect(resumed.status).toBe(303)
      const saved = await fetch(new URL(resumed.headers.get('location')!, host)).then(response => response.text())
      expect(saved).toContain('Review requests updated on GitHub.')
      expect(saved).toContain('@sam')
      expect(saved).not.toContain('@fixture/release')
      const done = readState()
      expect(done.pulls[0].reviewerNodes.map(({ id }: { id: string }) => id)).toEqual([bot.id, other.id, person.id, next.id])
      done.pulls[0].reviewerNodes = [bot, other]
      writeFileSync(cli.state, JSON.stringify(done))
      expect(await (await post(revised, [...staged, next.id])).json()).toMatchObject({ result: 'confirmed' })
      expect(readState().reviewerWrites).toEqual([[1, 'DELETE', team.id], [1, 'POST', person.id], [1, 'POST', next.id]])
    }
    finally {
      process.chdir(cwd)
      if (path === undefined) delete process.env.PATH
      else process.env.PATH = path
    }
  }, 60_000)

  it.skipIf(process.platform === 'win32')('applies the reviewed pull request label changes and recovers a partial save across restarts', async () => {
    const { project, cli, url, readState } = seedPullRequestLifecycle('Review the monthly report', false)
    const old = { id: 11, name: 'legacy/needs review', color: 'aa2222', archived_at: '2026-11-10T15:00:00Z' }
    const inactive = { ...old, id: 12, name: 'Unused archived' }
    const add = { id: 31, name: 'Report & analysis', color: '298265', description: 'Review the CSV export' }
    const concurrent = { id: 41, name: 'Accessibility', color: 'cc5599' }
    const fixture = readState()
    fixture.pulls[0].state = 'closed'
    fixture.pulls[0].labels = [old]
    fixture.pulls.push({ ...fixture.pulls[0], number: 2, html_url: url.replace(/1$/u, '2'), labels: [] })
    fixture.labelPermission = 'TRIAGE'
    fixture.labelPages = [[old, inactive], [add, concurrent]]
    writeFileSync(cli.state, JSON.stringify(fixture))
    const path = process.env.PATH
    const cwd = process.cwd()
    process.env.PATH = cli.bin + delimiter + path
    try {
      process.chdir(join(import.meta.dir, '../../..'))
      await harness.engine.dispatch({ id: 'pr-labels-project', at: Date.now(),
        command: { type: 'workspace.register', path: realpathSync(project), trusted: true } })
      let host = 'http://127.0.0.1:' + port
      const editor = () => host + '/pull-requests?' + new URLSearchParams({ selectedUrl: url, state: 'closed', labels: 'edit' })
      const original = await pullRequestLifecycleForm(editor(), 'pr-label-editor-title')
      expect(original.html).toContain('legacy/needs review')
      expect(original.html).toContain('Review the CSV export')
      expect(original.html).not.toContain('Unused archived')
      expect(JSON.parse(original.values.scope)).toHaveLength(3)
      const save = (form: typeof original, selected: string[], overrides: Record<string, string> = {}, accept = 'application/json') => {
        const endpoint = new URL(form.endpoint.pathname + form.endpoint.search, host)
        if (overrides.selectedUrl) endpoint.searchParams.set('selectedUrl', overrides.selectedUrl)
        const body = new URLSearchParams(form.values)
        for (const id of selected) body.append('label', id)
        return fetch(endpoint, { method: 'POST', redirect: 'manual', headers: {
          origin: overrides.origin ?? host, accept, 'content-type': 'application/x-www-form-urlencoded',
        }, body })
      }
      expect((await save(original, ['31'], { origin: 'https://elsewhere.invalid' })).status).toBe(403)
      expect((await save(original, ['99'])).status).toBe(400)
      expect((await save(original, ['31'], { selectedUrl: url.replace(/1$/u, '2') })).status).toBe(409)
      fixture.labelPermission = 'READ'
      writeFileSync(cli.state, JSON.stringify(fixture))
      expect((await save(original, ['31'])).status).toBe(403)
      expect(await fetch(editor()).then(response => response.text())).not.toContain('Save labels')

      fixture.labelPermission = 'TRIAGE'
      fixture.labelPages[1][0] = { ...add, name: 'Renamed since review' }
      writeFileSync(cli.state, JSON.stringify(fixture))
      expect((await save(original, ['31'])).status).toBe(409)
      expect(readState().labelWrites).toBeUndefined()
      fixture.labelPages[1][0] = add
      fixture.pulls[0].labels.push(concurrent)
      fixture.labelDropResponse = add.id
      writeFileSync(cli.state, JSON.stringify(fixture))

      const partial = await save(original, ['31'], {}, 'text/html')
      expect(partial.status).toBe(202)
      expect(await partial.text()).toContain('Check GitHub and finish labels')
      expect(readState().labelWrites).toEqual([[1, 'POST', 31, add.name]])
      harness.stop()
      harness = await serve({ port: 0, databasePath: join(dir, 'test.sqlite') })
      host = 'http://127.0.0.1:' + harness.server.port
      const resumed = await save(original, ['31'], {}, 'text/html')
      expect(resumed.status).toBe(303)
      const result = await fetch(new URL(resumed.headers.get('location')!, host)).then(response => response.text())
      expect(result).toContain('Labels updated on GitHub.')
      expect(result).toContain('Accessibility')
      expect(result).not.toContain('legacy/needs review')
      const done = readState()
      expect(done.labelWrites).toEqual([[1, 'POST', 31, add.name], [1, 'DELETE', 11, old.name]])
      expect(done.pulls[0].labels.map((label: { id: number }) => label.id)).toEqual([41, 31])
      expect(done.pulls[1].labels).toEqual([])
      // An older confirmed form cannot reapply a label removed by a subsequent editor.
      done.pulls[0].labels = [concurrent]
      done.pulls[0].state = 'open'
      writeFileSync(cli.state, JSON.stringify(done))
      expect(await (await save(original, ['31'])).json()).toMatchObject({ result: 'confirmed' })
      expect(readState().labelWrites).toEqual(done.labelWrites)

      const fresh = await pullRequestLifecycleForm(editor(), 'pr-label-editor-title')
      done.labelDenied = true
      writeFileSync(cli.state, JSON.stringify(done))
      const denied = await save(fresh, ['31', '41'])
      expect(denied.status).toBe(403)
      expect(await denied.json()).toMatchObject({ message: 'This GitHub account cannot change these labels.' })
      done.labelDenied = false
      writeFileSync(cli.state, JSON.stringify(done))
      expect((await save(fresh, ['31', '41'])).status).toBe(200)
      expect(readState().labelWrites).toEqual([...done.labelWrites, [1, 'POST', 31, add.name]])
    }
    finally {
      process.chdir(cwd)
      if (path === undefined) delete process.env.PATH
      else process.env.PATH = path
    }
  }, 60_000)

  it.skipIf(process.platform === 'win32')('combines GitHub pull request filters, discovers choices, and preserves the query through review navigation', async () => {
    const { project, cli, url, readState } = seedPullRequestLifecycle('Small report with checks', false)
    const fixture = readState()
    const original = fixture.pulls[0]
    const compliance = { id: 41, node_id: 'LA_fixture_41', name: 'Release / Lång, phase 2', color: '224488', description: 'Validate the staged export' }
    const report = { id: 31, node_id: 'LA_fixture_31', name: 'Report & analysis', color: '298265' }
    Object.assign(original, {
      labels: [compliance, report], filterReview: 'approved', filterChecks: 'success',
      requested_reviewers: [{ login: 'fixture-user' }],
      additions: 73, deletions: 12,
    })
    fixture.pulls.push(
      { ...original, number: 2, html_url: url.replace(/1$/u, '2'), title: 'Draft report with checks', draft: true },
      { ...original, number: 3, html_url: url.replace(/1$/u, '3'), title: 'External report with checks', user: { login: 'alix' },
        filterReview: 'changes_requested', filterChecks: 'failure', listConflict: true },
      { ...original, number: 4, html_url: url.replace(/1$/u, '4'), title: 'Another report with checks', labels: [report],
        user: { login: 'casey' }, requested_reviewers: [], filterChecks: 'pending', listCheckHead: 'f'.repeat(40) },
    )
    fixture.labelPages = [[report], [compliance]]
    fixture.filterAuthors = [{ login: 'alix', name: 'Alix Coder' }]
    fixture.filterListIncomplete = 'fixture/notebook'
    writeFileSync(cli.state, JSON.stringify(fixture))
    const path = process.env.PATH
    const cwd = process.cwd()
    process.env.PATH = cli.bin + delimiter + path
    try {
      process.chdir(join(import.meta.dir, '../../..'))
      await harness.engine.dispatch({ id: 'pull-request-filters-project', at: Date.now(),
        command: { type: 'workspace.register', path: realpathSync(project), trusted: true } })
      const host = 'http://127.0.0.1:' + port
      const list = (params: URLSearchParams | Record<string, string>) => fetch(host + '/pull-requests?' + new URLSearchParams(params))
      const grouped = await (await list({})).text()
      expect([...grouped.matchAll(/data-pr-group="([^"]+)"/gu)].map(match => match[1])).toEqual(['authored', 'reviewing', 'other'])
      expect(grouped.indexOf('External report with checks')).toBeGreaterThan(grouped.indexOf('Small report with checks'))
      expect(grouped.indexOf('Another report with checks')).toBeGreaterThan(grouped.indexOf('External report with checks'))
      expect(grouped).toContain('Passing checks')
      expect(grouped).toContain('Failing checks')
      expect(grouped).not.toContain('Pending checks')
      expect(grouped).toContain('Merge conflicts')
      expect(grouped).toContain('73 additions')
      expect(grouped).toContain('12 deletions')
      expect(grouped).toContain('More labels include Report &amp; analysis')
      expect(grouped).not.toContain('Some pull request details are unavailable.')
      fixture.privateRepository = 'fixture/notebook'
      fixture.listMetadataMode = 'partial'
      writeFileSync(cli.state, JSON.stringify(fixture))
      const partialDetails = await (await list({})).text()
      expect(partialDetails).toContain('Private repository')
      expect(partialDetails).toContain('External report with checks')
      expect(partialDetails).toContain('Some pull request details are unavailable.')
      expect(partialDetails).toContain('Passing checks')
      expect(partialDetails).not.toContain('Failing checks')
      fixture.listMetadataMode = 'head-changed'
      writeFileSync(cli.state, JSON.stringify(fixture))
      const movedHead = await (await list({ q: 'Small report' })).text()
      expect(movedHead).toContain('Small report with checks')
      expect(movedHead).not.toContain('Passing checks')
      fixture.listMetadataMode = 'wrong-repo'
      writeFileSync(cli.state, JSON.stringify(fixture))
      const withoutDetails = await (await list({})).text()
      expect(withoutDetails).toContain('External report with checks')
      expect(withoutDetails).toContain('Some pull request details are unavailable.')
      expect(withoutDetails).not.toContain('Failing checks')
      expect(withoutDetails).not.toContain('data-pr-group="authored"')
      fixture.listMetadataMode = 'unavailable'
      writeFileSync(cli.state, JSON.stringify(fixture))
      const failedDetails = await (await list({})).text()
      expect(failedDetails).toContain('Small report with checks')
      expect(failedDetails).toContain('Some pull request details are unavailable.')
      expect(failedDetails).not.toContain('Private metadata diagnostics')
      delete fixture.privateRepository
      delete fixture.listMetadataMode
      writeFileSync(cli.state, JSON.stringify(fixture))
      const filters = new URLSearchParams({ draft: 'hide', involvement: 'reviewing', review: 'approved', checks: 'passing', author: '@me', q: 'report' })
      for (const name of [compliance.name, report.name, report.name.toUpperCase()]) filters.append('label', name)
      const response = await list(filters)
      expect(response.status).toBe(200)
      const page = await response.text()
      expect(page).toContain('Small report with checks')
      expect(page).not.toContain('Draft report with checks')
      expect(page).not.toContain('External report with checks')
      expect(page).not.toContain('Another report with checks')
      expect(page).toContain('GitHub returned partial results.')
      expect(page).toContain('data-pr-group="filtered"')
      expect(page).not.toContain('data-pr-group-heading')
      const selection = [...page.matchAll(/href="([^"]*selectedUrl=[^"]+)"/gu)][0]?.[1]
      expect(selection).toBeDefined()
      const selected = new URL(selection!.replaceAll('&amp;', '&'), host)
      expect(selected.searchParams.getAll('label')).toEqual([compliance.name, report.name])
      for (const name of ['draft', 'involvement', 'review', 'checks', 'author']) expect(selected.searchParams.get(name)).toBe(filters.get(name))
      const detail = await (await fetch(selected)).text()
      const timeline = [...detail.matchAll(/href="([^"]*tab=timeline[^"]+)"/gu)][0]?.[1]
      expect(timeline).toBeDefined()
      expect(new URL(timeline!.replaceAll('&amp;', '&'), host).searchParams.getAll('label')).toEqual([compliance.name, report.name])
      const profile = selected.searchParams.get('profile')!
      expect(detail).toContain(`name="selectionProfile" value="${profile}"`)
      const formScope = { selectedUrl: url, tab: 'timeline', selectionProfile: profile }
      const withSelection = await (await list({ ...formScope, profile, q: 'unmatched search', draft: 'hide' })).text()
      expect(withSelection).toContain('data-detail="true"')
      expect(withSelection).toContain('No pull requests match these filters.')
      const clearLink = /href="([^"]+)" data-pr-button data-pr-clear-filters>Clear additional filters<\/a>/u.exec(withSelection)?.[1]
      expect(clearLink).toBeDefined()
      const clearParams = new URL(clearLink!.replaceAll('&amp;', '&'), host).searchParams
      expect(clearParams.get('selectedUrl')).toBe(url)
      expect(clearParams.get('tab')).toBe('timeline')
      expect(clearParams.has('draft')).toBe(false)
      await harness.engine.dispatch({ id: 'pull-request-filters-other-profile', at: Date.now(),
        command: { type: 'profile.create', name: 'Other reviews' } })
      const otherProfile = [...harness.engine.current.profiles.values()].find(item => item.name === 'Other reviews')!
      const switched = await (await list({ ...formScope, profile: String(otherProfile.id) })).text()
      expect(switched).toContain('data-detail="false"')
      expect(switched).not.toContain('Choose a pull request in a trusted project in this profile.')
      const liveResults = (params: Record<string, string>, init?: RequestInit) =>
        fetch(host + '/pull-requests/results?' + new URLSearchParams(params), init)
      const liveQuery = 'draft:false "Small report"'
      const liveResponse = await liveResults({ ...formScope, profile, q: liveQuery })
      expect(liveResponse.status).toBe(200)
      expect(liveResponse.headers.get('cache-control')).toBe('private, no-store')
      const live = await liveResponse.json()
      expect(live).toMatchObject({ search: liveQuery, draft: 'hide', filterCount: 1 })
      expect(new URLSearchParams(live.scope).get('q')).toBe(liveQuery)
      expect(new URLSearchParams(live.scope).has('selectedUrl')).toBe(false)
      expect(live.html).toContain('data-pr-results-fragment')
      expect(live.html).toContain('Small report with checks')
      expect(live.html).toContain('aria-current="page"')
      expect(live.html).not.toContain('Draft report with checks')
      expect(live.html).not.toMatch(/<script|<html|data-pr-workspace-detail/u)
      const otherResults = await (await liveResults({ ...formScope, profile: String(otherProfile.id), q: liveQuery })).json()
      expect(otherResults.html).not.toContain('Small report with checks')
      expect((await liveResults({}, { headers: { 'sec-fetch-site': 'cross-site' } })).status).toBe(403)
      expect((await liveResults({}, { method: 'POST' })).status).toBe(405)

      const labels = await (await list({ find: 'labels', findQuery: 'phase 2', draft: 'hide' })).text()
      expect(labels).toContain('Validate the staged export')
      expect(labels).toMatch(/value="hide"\s+selected/u)
      const authors = await (await list({ find: 'authors', findQuery: 'alix' })).text()
      expect(authors).toContain('Alix Coder')
      expect(authors).toContain('<strong>@alix</strong>')
      const chosen = await (await list({ chooseAuthor: 'alix', author: 'fixture-user', review: 'changes-requested', checks: 'failing' })).text()
      expect(chosen).toContain('External report with checks')
      expect(chosen).not.toContain('Small report with checks')
      expect(await (await list({ involvement: 'authored', author: 'alix' })).text()).toContain('No pull requests match these filters.')

      for (let number = 10; number < 32; number++) fixture.pulls.push({ ...original, number, html_url: url.replace(/1$/u, String(number)),
        title: 'Paged report ' + number, labels: [report] })
      writeFileSync(cli.state, JSON.stringify(fixture))
      const firstPage = await (await list({ addLabel: report.name, author: 'fixture-user' })).text()
      expect([...firstPage.matchAll(/<a\b[^>]*\bdata-pr-row\b/gu)]).toHaveLength(20)
      const next = /<a href="([^"]+)" data-pr-next[^>]*>Load more pull requests<\/a>/u.exec(firstPage)?.[1]
      expect(next).toBeDefined()
      const nextPage = new URL(next!.replaceAll('&amp;', '&'), host)
      expect(nextPage.searchParams.get('page')).toBe('2')
      expect(nextPage.searchParams.getAll('label')).toEqual([report.name])
      expect(nextPage.searchParams.get('author')).toBe('fixture-user')

      original.labels.push({ id: 51, name: 'size:S' })
      original.body = 'The ledger needs a checksum.'
      original.searchComments = ['An earlier result was redacted.']
      fixture.pulls[1].labels = [compliance, report, { id: 52, name: 'size:XS' }]
      fixture.pulls.push({ ...original, number: 5, html_url: url.replace(/1$/u, '5'), title: 'Ignored report with checks',
        labels: [...original.labels, { id: 53, name: 'wip' }] })
      fixture.filterListTotal = 1001
      writeFileSync(cli.state, JSON.stringify(fixture))
      const typed = 'repo:fixture/elsewhere is:closed label:"Release / Lång, phase 2",unused size:S,XS -label:wip draft:false author:me review:approved checks:success "report with checks"'
      const typedPage = await (await list({ q: typed, label: 'incompatible menu label', draft: 'only', author: 'alix',
        review: 'changes-requested', checks: 'failing' })).text()
      expect(typedPage).toContain('Small report with checks')
      expect(typedPage).not.toContain('Draft report with checks')
      expect(typedPage).not.toContain('Ignored report with checks')
      expect(typedPage).toMatch(/value="hide"\s+selected/u)
      expect(typedPage).toContain('GitHub search shows up to 1,000 results')
      const typedOnly = await (await list({ q: 'draft:false "Small report"' })).text()
      expect(typedOnly).toContain('aria-label="Filters (1)"')
      expect(typedOnly).not.toContain('Clear additional filters')
      for (const text of ['ledger needs a checksum', 'earlier result was redacted']) {
        const contentSearch = await (await list({ q: 'size:S -label:wip "' + text + '"' })).text()
        expect(contentSearch).toContain('Small report with checks')
        expect(contentSearch).not.toContain('Ignored report with checks')
      }
      const typedHref = /href="([^"]*selectedUrl=[^"]+)"/u.exec(typedPage)?.[1]
      expect(new URL(typedHref!.replaceAll('&amp;', '&'), host).searchParams.get('q')).toBe(typed)
      const changedDraft = await (await list({ q: typed, chooseDraft: 'only', shownDraft: 'hide' })).text()
      expect(changedDraft).toContain('Draft report with checks')
      expect(changedDraft).not.toContain('Small report with checks')
      const changedHref = /href="([^"]*selectedUrl=[^"]+)"/u.exec(changedDraft)?.[1]
      const changedParams = new URL(changedHref!.replaceAll('&amp;', '&'), host).searchParams
      expect(changedParams.get('q')).toBe(typed.replace(' draft:false', ''))
      expect(changedParams.get('draft')).toBe('only')

      fixture.filterListFailure = 'fixture/notebook'
      writeFileSync(cli.state, JSON.stringify(fixture))
      expect((await liveResults({ q: 'report' })).status).toBe(503)
      const beyondIndex = await (await list({ q: 'label:bug', page: '51' })).text()
      expect(beyondIndex).toContain('GitHub search shows up to 1,000 results')
      expect(beyondIndex).not.toContain('GitHub could not list this repository.')

      const appendix = join(dir, 'filter-appendix')
      mkdirSync(appendix)
      for (const args of [['init', '-qb', 'main'], ['remote', 'add', 'origin', 'https://github.com/fixture/appendix']])
        expect(Bun.spawnSync(['git', ...args], { cwd: appendix }).success).toBe(true)
      await harness.engine.dispatch({ id: 'pull-request-filters-appendix', at: Date.now(),
        command: { type: 'workspace.register', path: realpathSync(appendix), trusted: true } })
      fixture.repositories['fixture/appendix'] = { bare: join(appendix, '.git') }
      fixture.filterListFailure = 'fixture/appendix'
      fixture.filterAuthorFailure = 'fixture/appendix'
      writeFileSync(cli.state, JSON.stringify(fixture))
      const partialList = await (await list({ author: '@me', label: compliance.name, q: 'Small report' })).text()
      expect(partialList).toContain('Small report with checks')
      expect(partialList).toContain('fixture/appendix')
      expect(partialList).not.toContain('Private list search diagnostics')
      const partialChoices = await (await list({ find: 'authors', findQuery: 'alix' })).text()
      expect(partialChoices).toContain('Alix Coder')
      expect(partialChoices).toContain('Could not search all selected repositories.')
    }
    finally {
      process.chdir(cwd)
      if (path === undefined) delete process.env.PATH
      else process.env.PATH = path
    }
  }, 30_000)

  it.skipIf(process.platform === 'win32')('ranks the loaded pull requests by readiness, by what blocks the reader, and by diff size', async () => {
    const { project, cli, url, readState } = seedPullRequestLifecycle('Ready to merge', false)
    const fixture = readState()
    const original = fixture.pulls[0]
    const at = (day: number) => '2026-11-' + String(day).padStart(2, '0') + 'T12:00:00Z'
    Object.assign(original, { filterReview: 'approved', filterChecks: 'success', additions: 5, deletions: 1, updated_at: at(20) })
    const authored = (number: number, title: string, day: number, fields: Record<string, unknown>) =>
      ({ ...original, number, html_url: url.replace(/1$/u, String(number)), title, updated_at: at(day),
        filterReview: undefined, filterChecks: undefined, ...fields })
    fixture.pulls.push(
      authored(2, 'Conflicting work', 19, { listConflict: true, additions: 200, deletions: 10 }),
      authored(3, 'Failing checks', 18, { filterChecks: 'failure', additions: 30, deletions: 0 }),
      authored(4, 'Draft work', 17, { draft: true, additions: 3, deletions: 0 }),
      authored(5, 'Changes requested', 16, { filterReview: 'changes_requested', additions: 70, deletions: 5 }),
      authored(6, 'Waiting on review', 15, { filterChecks: 'pending', additions: 12, deletions: 2 }),
      // Someone else's work, with and without this reader's review requested.
      authored(7, 'Review the ledger', 10, { user: { login: 'alix' }, requested_reviewers: [{ login: 'fixture-user' }], filterChecks: 'failure' }),
      authored(8, 'Review the index', 11, { user: { login: 'alix' }, requested_reviewers: [{ login: 'fixture-user' }], listConflict: true }),
      authored(9, 'Someone else work', 8, { user: { login: 'casey' }, requested_reviewers: [], filterChecks: 'success', filterReview: 'approved',
        additions: 400, deletions: 0 }),
      authored(10, 'Another else work', 9, { user: { login: 'casey' }, requested_reviewers: [], listConflict: true }),
    )
    writeFileSync(cli.state, JSON.stringify(fixture))
    const path = process.env.PATH
    const cwd = process.cwd()
    process.env.PATH = cli.bin + delimiter + path
    try {
      process.chdir(join(import.meta.dir, '../../..'))
      await harness.engine.dispatch({ id: 'pull-request-sort-project', at: Date.now(),
        command: { type: 'workspace.register', path: realpathSync(project), trusted: true } })
      const host = 'http://127.0.0.1:' + port
      const list = (params: Record<string, string>) => fetch(host + '/pull-requests?' + new URLSearchParams(params))
      const numbers = (page: string) => [...page.matchAll(/data-pr-entry="[^"]*\/pull\/(\d+)"/gu)].map(match => Number(match[1]))
      const read = async (params: Record<string, string>) => {
        const response = await list(params)
        expect(response.status).toBe(200)
        return await response.text()
      }
      const groups = (page: string) => page.split(/data-pr-group="/u).slice(1)
        .map(section => [section.slice(0, section.indexOf('"')), numbers(section)] as const)

      // Every option the reader can choose is in the control, and the three
      // GitHub answers itself stay first.
      const control = await read({})
      expect([...control.matchAll(/<option value="(\w+)"[^>]*>([^<]+)<\/option>/gu)]
        .filter(match => ['updated', 'newest', 'oldest', 'ready', 'blocked', 'largest', 'smallest'].includes(match[1]!))
        .map(match => match[1] + ':' + match[2])).toEqual(['updated:Updated', 'newest:Newest', 'oldest:Oldest',
        'ready:Merge readiness', 'blocked:Blocked on me', 'largest:Largest shown', 'smallest:Smallest shown'])
      expect(groups(control)).toEqual([['authored', [1, 2, 3, 4, 5, 6]], ['reviewing', [8, 7]], ['other', [10, 9]]])

      // Readiness is a fact about the request, so it ranks every group the
      // same way: approved and passing first, conflicts last, and a tie inside
      // a tier goes to the smaller review.
      expect(groups(await read({ sort: 'ready' })))
        .toEqual([['authored', [1, 4, 6, 3, 5, 2]], ['reviewing', [7, 8]], ['other', [9, 10]]])

      // What blocks the reader depends on which group they are reading. In
      // their own work it is the next thing they have to do.
      expect(groups(await read({ sort: 'blocked', involvement: 'authored' })))
        .toEqual([['filtered', [2, 5, 3, 4, 6, 1]]])
      // In someone else's, only whether the request is still open: its failing
      // checks and its conflicts are the author's work, not the reviewer's.
      expect(groups(await read({ sort: 'blocked', involvement: 'reviewing' }))).toEqual([['filtered', [8, 7]]])
      // Requests the reader is neither author nor reviewer of keep the listing
      // order, because there is nothing there that blocks them.
      expect(groups(await read({ sort: 'blocked' })))
        .toEqual([['authored', [2, 5, 3, 4, 6, 1]], ['reviewing', [8, 7]], ['other', [10, 9]]])

      expect(groups(await read({ sort: 'largest', involvement: 'authored' }))).toEqual([['filtered', [2, 5, 3, 6, 1, 4]]])
      expect(groups(await read({ sort: 'smallest', involvement: 'authored' }))).toEqual([['filtered', [4, 1, 6, 3, 5, 2]]])

      // A typed search is answered by GitHub's own ranking. Size still sorts
      // what came back, but readiness and blocking would bury the best match
      // under whatever happens to be nearest to merging.
      const searched = { q: 'work' }
      expect(numbers(await read({ ...searched, sort: 'updated' }))).toEqual([2, 4, 10, 9])
      expect(numbers(await read({ ...searched, sort: 'ready' }))).toEqual([2, 4, 10, 9])
      expect(numbers(await read({ ...searched, sort: 'blocked' }))).toEqual([2, 4, 10, 9])
      // Size reorders what the search returned: the 400-line request now leads
      // its group where recency had put the newer one first.
      expect(numbers(await read({ ...searched, sort: 'largest' }))).toEqual([2, 4, 9, 10])

      // A merged request is no longer a readiness question, so it ranks after
      // the open work rather than above it.
      fixture.pulls[5].state = 'closed'
      fixture.pulls[5].merged_at = at(15)
      writeFileSync(cli.state, JSON.stringify(fixture))
      const everything = groups(await read({ sort: 'ready', state: 'all', involvement: 'authored' }))
      expect(everything).toEqual([['filtered', [1, 4, 3, 5, 6, 2]]])

      // A sort the reader cannot have chosen falls back to the listing order.
      expect(numbers(await read({ sort: 'constructor' }))).toEqual(numbers(await read({})))
    }
    finally {
      process.chdir(cwd)
      if (path === undefined) delete process.env.PATH
      else process.env.PATH = path
    }
  }, 30_000)

  it.skipIf(process.platform === 'win32')('commits and pushes reviewed changes, recovering a rejected publication without repeating Git commit', async () => {
    const fixture = fixtureGitRepository(dir)
    const project = realpathSync(join(dir, 'seed'))
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(['git', '-C', project, ...args])
      if (!result.success) throw new Error(result.stderr.toString())
      return result.stdout.toString().trim()
    }
    const publishing = join(dir, 'publish.git')
    const workspace = derivedId('publish-repository')
    const thread = derivedId('publish-thread')
    const main = git('rev-parse', 'HEAD')
    git('config', 'user.name', 'Fixture')
    git('config', 'user.email', 'fixture@example.invalid')
    git('clone', '-qb', 'main', '--bare', '--', project, publishing)
    git('remote', 'add', 'origin', fixture.bare)
    git('remote', 'add', 'publish', publishing)
    git('fetch', '--all', '--quiet')
    git('remote', 'set-head', 'origin', 'main')
    git('branch', '--set-upstream-to=origin/main')
    git('config', 'branch.main.pushRemote', 'origin')
    git('config', 'remote.pushDefault', 'publish')
    await harness.engine.dispatch({ id: 'publish-repository', at: 1, command: { type: 'workspace.register', path: project, trusted: true } })
    await harness.engine.dispatch({ id: 'publish-thread', at: 2, command: { type: 'session.create', workspaceId: workspace, driverKind: 'claude' } })
    writeFileSync(join(project, 'README.md'), 'Reviewed for publication\n')
    writeFileSync(join(project, 'excluded.txt'), 'Keep staged\n')
    git('add', '--', 'excluded.txt')

    const route = (action: string) => `http://127.0.0.1:${port}/s/${thread}/git/${action}`
    const open = (action: string) => fetch(route(action)).then(response => response.json())
    const send = (action: string, body: object) => fetch(route(action), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    const action = 'commit?scope=working&publish=1'
    const preview = await open(action)
    expect(preview.publish).toMatchObject({
      current: { remote: 'origin', ref: 'refs/heads/main', defaultTarget: true }, feature: { remote: 'publish' },
    })
    const id = crypto.randomUUID()
    const input = { message: 'Publish reviewed change', newBranch: true, excluded: [preview.files.indexOf('excluded.txt')],
      revision: preview.revision, publication: { id, revision: preview.publish.feature.revision } }
    git('remote', 'set-url', '--push', 'publish', fixture.bare)
    expect((await send(action, input)).status).toBe(409)
    expect(git('rev-parse', 'HEAD')).toBe(main)
    git('remote', 'set-url', '--push', 'publish', publishing)
    const hook = join(publishing, 'hooks', 'pre-receive')
    installRejectingGitHook(hook)
    const first = await send(action, input)
    expect(first.status).toBe(201)
    const branch = 'feature/publish-reviewed-change'
    const ref = 'refs/heads/' + branch
    const local = git('rev-parse', 'HEAD')
    expect(await first.json()).toMatchObject({ branch, commit: local, publication: { id, pushed: false } })
    expect(local).not.toBe(main)
    expect(git('branch', '--show-current')).toBe(branch)
    expect(git('show', 'HEAD:README.md')).toBe('Reviewed for publication')
    expect(git('diff', '--cached', '--name-only')).toBe('excluded.txt')
    expect(git('--git-dir', publishing, 'for-each-ref', '--format=%(refname)', ref)).toBe('')

    const databasePath = join(dir, 'test.sqlite')
    harness.stop()
    // Recreate the crash boundary after Git recorded the commit but before the receipt was updated.
    using db = new Database(databasePath)
    db.query("UPDATE harness_repository_publications SET receipt = json_remove(receipt, '$.commit') WHERE id = ?").run(id)
    harness = await serve({ port: 0, databasePath })
    port = harness.server.port!
    expect(await open('push')).toMatchObject({ head: local, remote: 'publish', publication: id })
    expect(await open(action)).toMatchObject({ pendingPublication: { id, commit: local } })
    rmSync(hook)
    expect(await (await send(action, input)).json()).toMatchObject({ commit: local, publication: { id, pushed: false } })
    expect(git('--git-dir', publishing, 'for-each-ref', '--format=%(refname)', ref)).toBe('')

    const push = 'push?publication=' + id
    const retryInput = { revision: (await open(push)).revision }
    git('remote', 'set-url', '--push', 'publish', fixture.bare)
    expect((await send(push, retryInput)).status).toBe(409)
    git('remote', 'set-url', '--push', 'publish', publishing)
    const retried = await send(push, retryInput)
    expect(retried.status).toBe(200)
    const result = { message: 'Pushed to publish/' + branch + '.' }
    expect(await retried.json()).toEqual(result)
    expect(await (await send(push, retryInput)).json()).toEqual(result)
    expect(await (await send(action, input)).json()).toMatchObject({ commit: local, publication: { id, pushed: true } })
    expect(git('rev-parse', 'HEAD')).toBe(local)
    expect(git('rev-parse', '--abbrev-ref', '@{upstream}')).toBe('publish/' + branch)
    expect(git('--git-dir', publishing, 'rev-parse', ref)).toBe(local)
    expect(git('--git-dir', fixture.bare, 'for-each-ref', '--format=%(refname)', ref)).toBe('')
    expect(git('--git-dir', fixture.bare, 'rev-parse', 'main')).toBe(main)
    expect(git('--git-dir', publishing, 'rev-parse', 'main')).toBe(main)

    writeFileSync(join(project, 'README.md'), 'Reviewed for direct publication\n')
    const direct = await open(action)
    const directResponse = await send(action, { message: 'Publish on the current branch', revision: direct.revision,
      excluded: [direct.files.indexOf('excluded.txt')], publication: { id: crypto.randomUUID(), revision: direct.publish.current.revision } })
    expect(directResponse.status).toBe(201)
    const directHead = git('rev-parse', 'HEAD')
    expect(await directResponse.json()).toMatchObject({ commit: directHead, publication: { pushed: true } })
    expect(git('--git-dir', publishing, 'rev-parse', ref)).toBe(directHead)

    git('--git-dir', publishing, 'branch', 'feature/claimed-sandbox-branch', directHead)
    writeFileSync(join(project, 'README.md'), 'A new branch with a name already in use upstream\n')
    const collision = await open(action)
    const collisionResponse = await send(action, { message: 'Claimed sandbox branch', newBranch: true, revision: collision.revision,
      excluded: [collision.files.indexOf('excluded.txt')], publication: { id: crypto.randomUUID(), revision: collision.publish.feature.revision } })
    expect(collisionResponse.status).toBe(201)
    expect(await collisionResponse.json()).toMatchObject({ publication: { pushed: false, message: expect.stringContaining('already has that branch') } })
    expect(git('branch', '--show-current')).toBe('feature/claimed-sandbox-branch')
    expect(git('--git-dir', publishing, 'rev-parse', 'refs/heads/feature/claimed-sandbox-branch')).toBe(directHead)
  }, 50_000)

  it.skipIf(process.platform === 'win32')('resumes commit, push and pull request from the same head after rejection and restart', async () => {
    const fixture = fixtureGitRepository(dir)
    const project = realpathSync(join(dir, 'seed'))
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(['git', '-C', project, ...args])
      if (!result.success) throw new Error(result.stderr.toString())
      return result.stdout.toString().trim()
    }
    const url = 'https://github.com/fixture/notebook.git'
    git('remote', 'add', 'origin', url)
    git('config', 'url.' + fixture.bare + '.insteadOf', url)
    git('config', 'user.name', 'Fixture')
    git('config', 'user.email', 'fixture@example.invalid')
    const base = git('rev-parse', 'HEAD')
    const workspaceId = derivedId('stacked-pr-project')
    const sessionId = derivedId('stacked-pr-thread')
    const cli = fixtureGitHubCli(dir, { 'fixture/notebook': { bare: fixture.bare } })
    const readForge = () => JSON.parse(readFileSync(cli.state, 'utf8'))
    const setActor = (actor: string) => writeFileSync(cli.state, JSON.stringify({ ...readForge(), actor }))
    const databasePath = join(dir, 'test.sqlite')
    const patches: string[] = []
    let rejectGeneration = true
    const resolveDriver: NonNullable<ServeOptions['resolveDriver']> = kind => ({
      kind, async probe() { return { status: 'ready' } }, async create() { throw new Error('Unused provider session') },
      async generatePullRequestText(_config: any, input: any) {
        patches.push(input.patch)
        expect(input.base).toBe('main')
        expect(input.head).toBe('review/export')
        if (rejectGeneration) throw new Error('Fixture driver disconnected')
        return { title: 'Review the published export', body: 'Validate the committed report.' }
      },
    })
    harness.stop()
    harness = await serve({ port: 0, databasePath, resolveDriver })
    port = harness.server.port!
    const previousPath = process.env.PATH
    process.env.PATH = cli.bin + delimiter + previousPath
    try {
      await harness.engine.dispatch({ id: 'stacked-pr-project', at: 1, command: { type: 'workspace.register', path: project, trusted: true } })
      await harness.engine.dispatch({ id: 'stacked-pr-thread', at: 2, command: { type: 'session.create', workspaceId, driverKind: 'claude' } })
      writeFileSync(join(project, 'README.md'), 'Compose a reviewed report\n')
      const route = (action: string) => 'http://127.0.0.1:' + port + '/s/' + sessionId + '/' + action
      const get = (action: string) => fetch(route(action)).then(response => response.json())
      const post = async (action: string, body: object) => {
        const response = await fetch(route(action), {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        })
        return { status: response.status, body: await response.json() }
      }
      const action = 'git/commit?scope=working&publish=pr'
      expect((await get(action)).pullRequest.problem).toContain('feature branch')
      git('switch', '-qc', 'review/export')
      writeFileSync(join(project, 'excluded.txt'), 'Keep staged locally\n')
      git('add', 'excluded.txt')
      const preview = await get(action)
      expect(preview.pullRequest).toMatchObject({ actor: 'fixture-user', repository: 'fixture/notebook',
        headRef: 'review/export', baseRef: 'main', problem: null })
      const id = crypto.randomUUID()
      const input = { message: 'Review the exported report', revision: preview.revision,
        excluded: [preview.files.indexOf('excluded.txt')], publication: { id, revision: preview.publish.current.revision },
        pullRequest: { revision: preview.pullRequest.revision, baseRef: 'main', title: '', body: '', draft: true,
          generate: preview.pullRequest.generation } }
      setActor('different-fixture-user')
      expect((await post(action, input)).status).toBe(409)
      expect(git('rev-parse', 'HEAD')).toBe(base)
      setActor('fixture-user')
      const hook = join(fixture.bare, 'hooks', 'pre-receive')
      installRejectingGitHook(hook)
      const first = await post(action, input)
      const committed = git('rev-parse', 'HEAD')
      expect(first).toMatchObject({ status: 201, body: { commit: committed, publication: { id, pushed: false, retryPullRequest: true } } })
      expect(committed).not.toBe(base)
      expect(git('diff', '--cached', '--name-only')).toBe('excluded.txt')
      expect(readForge().posts).toBe(0)
      expect(git('--git-dir', fixture.bare, 'for-each-ref', 'refs/heads/review/export')).toBe('')
      rmSync(hook)

      const retry = 'git/pull-request?publication=' + id
      const details = await get(retry)
      expect(details).toMatchObject({ title: '', body: '', draft: true, publish: true, canGenerate: true })
      expect(patches).toEqual([])
      const unavailable = await post(retry, details)
      expect(unavailable.status).toBe(409)
      expect(unavailable.body.error).toContain('Could not generate pull request text')
      expect(readForge().posts).toBe(0)
      expect(patches).toHaveLength(1)
      rejectGeneration = false
      cli.configure('denied')
      expect((await post(retry, await get(retry))).status).toBe(409)
      expect(readForge().posts).toBe(1)
      expect(patches).toHaveLength(2)
      expect(patches.every(patch => patch.includes('Compose a reviewed report') && !patch.includes('Keep staged locally'))).toBe(true)
      expect(git('--git-dir', fixture.bare, 'rev-parse', 'refs/heads/review/export')).toBe(committed)
      expect((await get('diff/status')).status.pendingPullRequest).toBe(id)

      harness.stop()
      harness = await serve({ port: 0, databasePath, resolveDriver })
      port = harness.server.port!
      expect((await get('diff/status')).status.pendingPullRequest).toBe(id)
      setActor('different-fixture-user')
      expect((await get(retry)).error).toContain('account changed')
      expect((await post(retry, details)).status).toBe(409)
      expect(readForge().posts).toBe(1)
      setActor('fixture-user')

      const ready = await get(retry)
      expect(ready).toMatchObject({ publish: false, title: 'Review the published export', body: 'Validate the committed report.', canGenerate: false })
      cli.configure('lost-response')
      const completed = await post(retry, ready)
      expect(completed).toMatchObject({ status: 200, body: { linked: true, pullRequest: { number: 1, headCommit: committed, draft: true } } })
      expect(await post(action, input)).toMatchObject({ status: 201, body: { commit: committed,
        publication: { id, pushed: true, retryPullRequest: false, pullRequest: { linked: true } } } })
      expect((await get('diff/status')).status.pendingPullRequest).toBeUndefined()
      expect((await post(retry, await get(retry))).body).toEqual(completed.body)
      expect(readForge().posts).toBe(2)
      expect(patches).toHaveLength(2)
      expect(readForge().pulls).toMatchObject([{ title: 'Review the published export', body: 'Validate the committed report.', head: { sha: committed } }])
      expect(harness.engine.current.sessions.get(sessionId)?.linkedPullRequests)
        .toEqual([{ repository: 'fixture/notebook', repositoryKey: '', number: 1,
          title: 'Review the published export', titleUpdatedAt: expect.any(Number) }])
      expect(git('rev-parse', 'HEAD')).toBe(committed)
      expect(git('--git-dir', fixture.bare, 'rev-parse', 'refs/heads/main')).toBe(base)
    }
    finally { process.env.PATH = previousPath }
  }, 60_000)

  it.skipIf(process.platform === 'win32')('searches a large GitHub label catalog and verifies the selected identities before saving', async () => {
    const { project, cli, local, url, readState } = seedPullRequestLifecycle('Review the monthly report', false)
    const tag = (id: number, name: string) => ({ id: 13_000_000_000 + id, node_id: 'LA_fixture_' + id, name, color: '336611', description: '' })
    const old = { ...tag(1, 'legacy/needs review'), archived_at: '2026-11-10T15:00:00Z' }
    const staged = { ...tag(2, 'Reports & QA'), description: 'For "monthly" reviews' }
    const outside = tag(1201, 'Release / Lång, phase 2')
    const other = tag(1202, 'Concurrent approval')
    const fixture = readState()
    fixture.labelPermission = 'TRIAGE'
    fixture.pulls[0].labels = [old]
    fixture.labelPages = [[old, staged, ...Array.from({ length: 98 }, (_, i) => tag(i + 3, 'Queue ' + (i + 3)))],
      ...Array.from({ length: 11 }, (_, page) => Array.from({ length: 100 }, (_, i) => {
        const id = 101 + page * 100 + i
        return tag(id, 'Queue ' + id)
      })), [outside, other]]
    writeFileSync(cli.state, JSON.stringify(fixture))
    const path = process.env.PATH
    const cwd = process.cwd()
    process.env.PATH = cli.bin + delimiter + path
    try {
      process.chdir(join(import.meta.dir, '../../..'))
      const projectCommand = 'large-label-catalog-project'
      await harness.engine.dispatch({ id: projectCommand, at: Date.now(),
        command: { type: 'workspace.register', path: realpathSync(project), trusted: true } })
      const host = 'http://127.0.0.1:' + port
      const editor = host + '/pull-requests?' + new URLSearchParams({ selectedUrl: url, labels: 'edit' })
      const original = await pullRequestLifecycleForm(editor, 'pr-label-editor-title')
      expect(original.html).toContain('More labels are available on GitHub.')
      expect(original.html).toContain('Search GitHub')
      expect(original.html).not.toContain(outside.node_id)
      expect(JSON.parse(original.values.scope)).toHaveLength(200)

      const post = (fields: Record<string, string>, selected: string[], search?: string) => {
        const body = new URLSearchParams(fields)
        for (const id of selected) body.append('label', id)
        if (search !== undefined) {
          body.set('operation', 'search')
          body.set('query', search)
        }
        return fetch(original.endpoint, { method: 'POST', redirect: 'manual', headers: {
          origin: host, accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded',
        }, body })
      }
      const checked = [staged.node_id]
      fixture.labelSearchFailure = true
      writeFileSync(cli.state, JSON.stringify(fixture))
      const unavailable = await post(original.values, checked, 'phase 2')
      expect(unavailable.status).toBe(503)
      expect(await unavailable.json()).toMatchObject({ editor: { search: 'phase 2', labels: expect.arrayContaining([
        expect.objectContaining({ key: old.node_id, checked: false }), expect.objectContaining({ key: staged.node_id, checked: true }),
      ]) } })
      fixture.labelSearchFailure = false
      writeFileSync(cli.state, JSON.stringify(fixture))
      const broad = await post(original.values, checked, 'queue')
      expect(broad.status).toBe(200)
      expect(await broad.json()).toMatchObject({ editor: { more: true, matches: 100 } })
      const narrow = await post(original.values, checked, 'phase 2')
      expect(narrow.status).toBe(200)
      const { editor: found } = await narrow.json() as { editor: Record<string, string> & { labels: { key: string, checked: boolean }[] } }
      expect(found.labels.map(({ key, checked }) => [key, checked])).toEqual([[outside.node_id, false], [old.node_id, false], [staged.node_id, true]])
      const { head, viewer, intent, scope, revision } = found
      const reviewed = { head, viewer, intent, scope, revision }

      fixture.labelPages[12][0] = { ...outside, node_id: 'LA_recreated', id: outside.id + 1_000 }
      writeFileSync(cli.state, JSON.stringify(fixture))
      expect((await post(reviewed, [...checked, outside.node_id])).status).toBe(409)
      fixture.labelPages[12][0] = { ...outside, archived_at: '2026-11-11T15:00:00Z' }
      writeFileSync(cli.state, JSON.stringify(fixture))
      expect((await post(reviewed, [...checked, outside.node_id])).status).toBe(409)
      expect(readState().labelWrites).toBeUndefined()
      fixture.labelPages[12][0] = outside
      fixture.pulls[0].labels.push(other)
      writeFileSync(cli.state, JSON.stringify(fixture))
      expect((await post(reviewed, [...checked, outside.node_id])).status).toBe(200)
      const saved = readState()
      expect(saved.pulls[0].labels.map(({ id }: { id: number }) => id)).toEqual([other.id, outside.id, staged.id])
      expect(saved.labelWrites).toHaveLength(3)

      const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
      const legacyScope = [outside, old].map(label => `${label.id}:${label === old ? 1 : 0}:${createHash('sha256').update(label.name).digest('hex').slice(0, 24)}`).join(',')
      const profile = Number(original.endpoint.searchParams.get('profile'))
      const legacyRevision = hash(['pr-label-review', profile, derivedId(projectCommand), 'fixture/notebook', 'fixture-pull-1', viewer, legacyScope])
      const legacyIntent = crypto.randomUUID()
      const fingerprint = hash(['pr-label-changes', legacyRevision, [String(outside.id)]])
      const receipts = new PullRequestReplyReceipts(join(dir, 'test.sqlite'))
      receipts.claim(legacyIntent, fingerprint, true)
      const priorItem = hash(['pr-label', legacyIntent, outside.id])
      receipts.claim(priorItem, fingerprint, true)
      receipts.confirm(priorItem, fingerprint)
      saved.pulls[0].labels = [...saved.pulls[0].labels.filter((label: { id: number }) => label.id !== outside.id), old]
      writeFileSync(cli.state, JSON.stringify(saved))
      const legacy = await post({ head: local, viewer, intent: legacyIntent, scope: legacyScope, revision: legacyRevision }, [String(outside.id)])
      expect(legacy.status).toBe(200)
      expect(readState().labelWrites).toEqual([...saved.labelWrites, [1, 'DELETE', old.id, old.name]])
    }
    finally {
      process.chdir(cwd)
      if (path === undefined) delete process.env.PATH
      else process.env.PATH = path
    }
  }, 60_000)

  it.skipIf(process.platform === 'win32')('paginates the three GitHub priority groups independently across the same review scope', async () => {
    const { project, cli, url, readState } = seedPullRequestLifecycle('Older authored request', false)
    const fixture = readState()
    const original = fixture.pulls[0]
    const makePull = (number: number, title: string, fields: Record<string, unknown>) => ({
      ...original, number, title, html_url: url.replace(/1$/u, String(number)), ...fields,
    })
    original.updated_at = '2026-10-01T00:00:00Z'
    fixture.pulls.push(
      makePull(2, 'Older team review request', { user: { login: 'teammate' }, teamReviewerLogins: ['fixture-user'],
        requested_teams: [{ slug: 'maintainers' }], updated_at: '2026-10-02T00:00:00Z' }),
      makePull(3, 'Authored and requested', { requested_reviewers: [{ login: 'fixture-user' }], updated_at: '2026-10-03T00:00:00Z' }),
      ...Array.from({ length: 23 }, (_, offset) => makePull(offset + 10, 'Recent change ' + offset, {
        user: { login: 'another-author' }, updated_at: new Date(Date.UTC(2026, 10, offset + 1)).toISOString(),
      })),
    )
    writeFileSync(cli.state, JSON.stringify(fixture))
    const path = process.env.PATH
    const cwd = process.cwd()
    process.env.PATH = cli.bin + delimiter + path
    try {
      process.chdir(join(import.meta.dir, '../../..'))
      await harness.engine.dispatch({ id: 'pull-request-priority-project', at: Date.now(),
        command: { type: 'workspace.register', path: realpathSync(project), trusted: true } })
      const host = 'http://127.0.0.1:' + port
      const scope = new URLSearchParams({ selectedUrl: url, tab: 'timeline' })
      const full = await (await fetch(host + '/pull-requests?' + scope)).text()
      const keys = (html: string) => Array.from(html.matchAll(/data-pr-entry="([^"]+)"/gu), match => match[1])
      expect(keys(full)).toHaveLength(23)
      expect(new Set(keys(full)).size).toBe(23)
      expect(/data-pr-group="reviewing"[^>]*>([\s\S]*?)<\/ul>/u.exec(full)?.[1]).toContain('Older team review request')
      expect(/data-pr-group="authored"[^>]*>([\s\S]*?)<\/ul>/u.exec(full)?.[1]).toContain('Authored and requested')
      expect(full).not.toContain('Recent change 0')
      const next = /href="([^"]+)" data-pr-next/u.exec(full)?.[1]?.replaceAll('&amp;', '&')
      expect(next).toBeDefined()
      const nextUrl = new URL(next!, host)
      expect(nextUrl.searchParams.get('page')).toBe('2')
      expect(nextUrl.searchParams.get('selectedUrl')).toBe(url)
      expect(nextUrl.searchParams.get('tab')).toBe('timeline')
      const page = await (await fetch(nextUrl)).text()
      expect(keys(page)).toHaveLength(3)
      expect(page).toContain('Recent change 0')
      expect(page).not.toContain('data-pr-next')
      expect(keys(page).some(key => keys(full).includes(key))).toBe(false)
      const restoredUrl = new URL(host + '/pull-requests?' + scope)
      restoredUrl.searchParams.set('selectedUrl', url.replace(/1$/u, '10'))
      restoredUrl.searchParams.set('through', '2')
      const restored = await (await fetch(restoredUrl)).text()
      expect(keys(restored)).toHaveLength(26)
      expect(keys(restored).sort()).toEqual([...keys(full), ...keys(page)].sort())
      expect(restored).toMatch(/data-detail="true"/u)
      expect(/<a\b[^>]*data-pr-entry="[^"]+\/10"[^>]*>/u.exec(restored)?.[0]).toContain('aria-current="page"')
      expect(restored).not.toContain('data-pr-next')
      expect(restored).toMatch(/href="[^"]*through=2[^"]*tab=timeline/u)
      nextUrl.pathname = '/pull-requests/results'
      expect(await (await fetch(nextUrl)).json()).toMatchObject({ partial: false })
      fixture.filterPriorityFailure = 'fixture/notebook'
      writeFileSync(cli.state, JSON.stringify(fixture))
      const fallback = await (await fetch(nextUrl)).json()
      expect(fallback.partial).toBe(true)
      expect(fallback.html).toContain('Could not load the priority groups.')
      expect(fallback.html).not.toContain('Private list search diagnostics')
      const incompleteRestoration = await (await fetch(restoredUrl)).text()
      expect(incompleteRestoration).toContain('Retry loaded pages')
      expect(incompleteRestoration).not.toContain('data-pr-next')
      const typed = await (await fetch(host + '/pull-requests/results?q=Older+team')).json()
      expect(typed.partial).toBe(false)
      expect(typed.html).toContain('Older team review request')
      expect(typed.html).not.toContain('Recent change')
      delete fixture.filterPriorityFailure
      const unreadable = join(dir, 'priority-unreadable')
      mkdirSync(unreadable)
      for (const args of [['init', '-qb', 'main'], ['remote', 'add', 'origin', 'https://github.com/fixture/unreadable']])
        expect(Bun.spawnSync(['git', ...args], { cwd: unreadable }).success).toBe(true)
      await harness.engine.dispatch({ id: 'pull-request-priority-unreadable', at: Date.now(),
        command: { type: 'workspace.register', path: realpathSync(unreadable), trusted: true } })
      nextUrl.searchParams.set('continuation', '1')
      writeFileSync(cli.state, JSON.stringify(fixture))
      const partialPage = await (await fetch(nextUrl)).json()
      expect(partialPage.partial).toBe(true)
      expect(keys(partialPage.html)).toHaveLength(3)
      expect(partialPage.html).toContain('Recent change 0')
      expect(partialPage.html).toContain('fixture/unreadable')
      fixture.repositories['fixture/unreadable'] = { bare: join(unreadable, '.git') }
      fixture.pulls.push(makePull(51, 'Other repository request', { user: { login: 'outside' },
        html_url: 'https://github.com/fixture/unreadable/pull/51', updated_at: '2026-09-01T00:00:00Z',
        base: { ...original.base, repo: { full_name: 'fixture/unreadable' } } }))
      writeFileSync(cli.state, JSON.stringify(fixture))
      const multiFirst = await (await fetch(host + '/pull-requests?' + scope)).text()
      const multiSecond = await (await fetch(nextUrl)).json()
      const multiRestored = await (await fetch(restoredUrl)).text()
      expect(keys(multiRestored)).toEqual([...keys(multiFirst), ...keys(multiSecond.html)])

      fixture.pulls.push(...Array.from({ length: 125 }, (_, index) => makePull(index + 101, 'Window row ' + index, {
        created_at: new Date(Date.UTC(2026, 10, index + 1)).toISOString(),
      })))
      writeFileSync(cli.state, JSON.stringify(fixture))
      const range = await (await fetch(host + '/pull-requests/results?' + new URLSearchParams({
        repository: 'fixture/notebook', q: 'Window row', sort: 'oldest', page: '5', through: '6',
      }))).json()
      expect(keys(range.html)).toEqual(Array.from({ length: 40 }, (_, index) => url.replace(/1$/u, String(index + 181))))
      expect(range.html).toContain('page=7')
    }
    finally {
      process.chdir(cwd)
      if (path === undefined) delete process.env.PATH
      else process.env.PATH = path
    }
  }, 60_000)

  it.skipIf(process.platform === 'win32')('accepts an empty response after GitHub approves a workflow run', async () => {
    const { project, cli, readState } = seedPullRequestLifecycle('Check the report workflow', false)
    const fixture = readState()
    fixture.workflowRuns = [{ id: 41, status: 'completed', conclusion: 'action_required' }]
    writeFileSync(cli.state, JSON.stringify(fixture))
    const path = process.env.PATH
    process.env.PATH = cli.bin + delimiter + path
    try {
      const approve = () => repositoryGitHubRequest(project, 'repos/fixture/notebook/actions/runs/41/approve', {})
      expect(await approve()).toEqual({ status: 204, body: null, hasNextPage: false })
      expect(readState().workflowRuns).toEqual([{ id: 41, status: 'queued', conclusion: null }])
      expect((await approve()).status).toBe(409)
    }
    finally {
      if (path === undefined) delete process.env.PATH
      else process.env.PATH = path
    }
  })

  it.skipIf(process.platform === 'win32')('shows only GitHub workflows awaiting approval for the exact fork head', async () => {
    const { project, cli, local, url, readState } = seedPullRequestLifecycle('Check the report workflow', false)
    const fixture = readState()
    const fork = { full_name: 'contributor/notebook', node_id: 'fixture-repo:contributor/notebook' }
    fixture.pulls[0].head.repo = fork
    const run = { id: 41, run_attempt: 1, name: 'Check report on Linux', event: 'pull_request',
      status: 'completed', conclusion: 'action_required', head_branch: 'report', head_sha: local,
      repository: { full_name: 'fixture/notebook' }, head_repository: fork, pull_requests: [] }
    fixture.workflowRuns = [
      run,
      { ...run, id: 42, name: 'Wrong fork', head_repository: { full_name: 'other/notebook' } },
      { ...run, id: 43, name: 'Wrong commit', head_sha: 'e'.repeat(40) },
      { ...run, id: 44, name: 'Different pull request', pull_requests: [{ number: 2 }] },
      { ...run, id: 45, name: 'Wrong event', event: 'push' },
      { ...run, id: 46, name: 'Already running', status: 'in_progress', conclusion: null },
      { ...run, id: 47, name: 'Replaced fork', head_repository: { ...fork, node_id: 'replaced-fork-id' } },
    ]
    writeFileSync(cli.state, JSON.stringify(fixture))
    const path = process.env.PATH
    const cwd = process.cwd()
    process.env.PATH = cli.bin + delimiter + path
    try {
      process.chdir(join(import.meta.dir, '../../..'))
      await harness.engine.dispatch({ id: 'pr-workflow-approval-project', at: Date.now(),
        command: { type: 'workspace.register', path: realpathSync(project), trusted: true } })
      const summary = 'http://127.0.0.1:' + port + '/pull-requests?' + new URLSearchParams({ selectedUrl: url })
      const read = () => fetch(summary).then(response => response.text())
      const html = await read()
      expect(html).toContain('1 workflow awaiting approval')
      expect(html).toContain('Check report on Linux')
      expect(html).toContain('https://github.com/fixture/notebook/actions/runs/41')
      expect(html).not.toMatch(/Wrong fork|Wrong commit|Different pull request|Wrong event|Already running|Replaced fork|No checks reported/u)

      fixture.pulls.push({ ...fixture.pulls[0], number: 2, html_url: url.replace(/1$/u, '2') })
      writeFileSync(cli.state, JSON.stringify(fixture))
      const ambiguous = await read()
      expect(ambiguous).toContain('GitHub could not confirm which workflows are awaiting approval')
      expect(ambiguous).not.toContain('Check report on Linux')

      fixture.pulls[0].head = { ...fixture.pulls[0].head, repo: { full_name: 'fixture/notebook' } }
      writeFileSync(cli.state, JSON.stringify(fixture))
      const sameRepository = await read()
      expect(sameRepository).not.toMatch(/workflow awaiting approval|workflows are awaiting approval/u)
    }
    finally {
      process.chdir(cwd)
      if (path === undefined) delete process.env.PATH
      else process.env.PATH = path
    }
  }, 30_000)

  it.skipIf(process.platform === 'win32')('approves the reviewed GitHub runs and recovers partial approval across restarts', async () => {
    const { project, cli, local, url, readState } = seedPullRequestLifecycle('Check the report workflow', false)
    const fixture = readState()
    const fork = { full_name: 'contributor/notebook', node_id: 'fixture-repo:contributor/notebook' }
    fixture.pulls[0].head.repo = fork
    const run = (id: number) => ({ id, run_attempt: 1, name: 'Check report ' + id, event: 'pull_request',
      status: 'completed', conclusion: 'action_required', head_branch: 'report', head_sha: local,
      repository: { full_name: 'fixture/notebook' }, head_repository: fork, pull_requests: [] })
    fixture.workflowRuns = [run(41), run(42), run(43)]
    fixture.workflowApprovalStatus = 201
    fixture.mergeMode = 'ready'
    writeFileSync(cli.state, JSON.stringify(fixture))
    const path = process.env.PATH
    const cwd = process.cwd()
    process.env.PATH = cli.bin + delimiter + path
    try {
      process.chdir(join(import.meta.dir, '../../..'))
      await harness.engine.dispatch({ id: 'pr-approve-runs-project', at: Date.now(),
        command: { type: 'workspace.register', path: realpathSync(project), trusted: true } })
      let host = 'http://127.0.0.1:' + port
      const summary = () => host + '/pull-requests?' + new URLSearchParams({ selectedUrl: url })
      const form = await pullRequestLifecycleForm(summary(), 'pr-workflow-approval-title')
      const approve = (overrides: Record<string, string> = {}, accept = 'application/json') =>
        fetch(new URL(form.endpoint.pathname + form.endpoint.search, host), {
          method: 'POST', redirect: 'manual', headers: { accept, origin: host, 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ ...form.values, action: 'approve-workflows', ...overrides }),
        })
      expect(form.values.approvalRuns).toBe('41:1,42:1,43:1')
      expect((await approve({ approvalRuns: '41:1,41:1' })).status).toBe(400)
      expect((await approve({ approvalRuns: '41:1,42:1' })).status).toBe(409)
      expect((await approve({ approvalRevision: 'e'.repeat(64) })).status).toBe(409)
      cli.configureMerge('readonly')
      expect((await approve()).status).toBe(403)
      expect(await fetch(summary()).then(response => response.text())).not.toContain('Confirm approval')
      fixture.pulls[0].head.sha = 'e'.repeat(40)
      writeFileSync(cli.state, JSON.stringify(fixture))
      expect((await approve()).status).toBe(409)
      fixture.pulls[0].head.sha = local
      fixture.workflowRuns.push(run(44))
      writeFileSync(cli.state, JSON.stringify(fixture))
      expect((await approve()).status).toBe(409)
      fixture.workflowRuns.pop()
      fixture.workflowAttemptChanged = 41
      writeFileSync(cli.state, JSON.stringify(fixture))
      expect((await approve()).status).toBe(409)
      expect(readState().workflowApprovalPosts).toBeUndefined()

      delete fixture.workflowAttemptChanged
      fixture.workflowDropReply = 42
      writeFileSync(cli.state, JSON.stringify(fixture))
      const pending = await approve({}, 'text/html')
      expect(pending.status).toBe(202)
      const pendingHtml = await pending.text()
      expect(pendingHtml).toContain('Check GitHub and finish approval')
      expect(pendingHtml).toContain('name="approvalRuns" value="41:1,42:1,43:1"')
      expect(pendingHtml).not.toContain('Confirm approval')
      expect(readState().workflowApprovalPosts).toEqual([41, 42])

      const next = readState()
      next.workflowRuns.push(run(44))
      next.workflowStaleRead = 42
      writeFileSync(cli.state, JSON.stringify(next))
      harness.stop()
      harness = await serve({ port: 0, databasePath: join(dir, 'test.sqlite') })
      host = 'http://127.0.0.1:' + harness.server.port
      expect((await approve()).status).toBe(202)
      expect(readState().workflowApprovalPosts).toEqual([41, 42])
      delete next.workflowStaleRead
      writeFileSync(cli.state, JSON.stringify(next))
      const recovered = await approve({}, 'text/html')
      expect(recovered.status).toBe(303)
      const html = await fetch(new URL(recovered.headers.get('location')!, host)).then(response => response.text())
      expect(html).toContain('Reviewed workflows are no longer awaiting approval.')
      expect(html).toContain('1 workflow awaiting approval')
      expect(html).toContain('Check report 44')
      expect((await approve()).status).toBe(200)
      expect(readState().workflowApprovalPosts).toEqual([41, 42, 43])
      expect(readState().workflowRuns.map((item: { status: string }) => item.status)).toEqual(['queued', 'queued', 'queued', 'completed'])

      const last = readState()
      last.workflowDenied = 44
      writeFileSync(cli.state, JSON.stringify(last))
      const remaining = await pullRequestLifecycleForm(summary(), 'pr-workflow-approval-title')
      const denied = await fetch(remaining.endpoint, { method: 'POST', headers: {
        accept: 'application/json', origin: host, 'content-type': 'application/x-www-form-urlencoded',
      }, body: new URLSearchParams({ ...remaining.values, action: 'approve-workflows' }) })
      expect(denied.status).toBe(403)
      expect(await denied.json()).toMatchObject({ message: 'This GitHub account cannot approve these workflow runs.' })
      expect(readState().workflowRuns.at(-1)?.conclusion).toBe('action_required')
    }
    finally {
      process.chdir(cwd)
      if (path === undefined) delete process.env.PATH
      else process.env.PATH = path
    }
  }, 60_000)

  it('reports health with the hydrated projection', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/health`)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ ok: true, profiles: 0, sessions: 0 })
  })

  it.skipIf(process.platform === 'win32')('imports and runs a private project script once in its thread checkout', async () => {
    const project = join(dir, 'script project')
    mkdirSync(project)
    const configuration = join(project, 't3.json')
    const command = "printf '%s\\n' \"$PWD\" >> launched.txt\nprintf 'fixture complete\\n'\nexit 7"
    const previewUrl = 'https://localhost:7443/dev/status?mode=fixture'
    const writeProjectScript = (name: string) => writeFileSync(configuration, JSON.stringify({
      scripts: [{ name, command, previewUrl, autoOpenPreview: true }],
    }))
    writeProjectScript('Fixture action')
    const dispatch = (id: string, command: Parameters<typeof harness.engine.dispatch>[0]['command']) =>
      harness.engine.dispatch({ id, at: Date.now(), command })
    await dispatch('script-profile', { type: 'profile.create', name: 'Script fixture' })
    const profileId = derivedId('script-profile')
    const workspaceId = derivedId('script-workspace')
    await dispatch('script-workspace', { type: 'workspace.add', profileId, path: project })
    await dispatch('script-initial-trust', { type: 'workspace.trust', workspaceId, trusted: true })
    await dispatch('script-thread', { type: 'session.create', workspaceId, driverKind: 'claude' })
    await dispatch('script-withdraw-trust', { type: 'workspace.trust', workspaceId, trusted: false })
    const sessionId = derivedId('script-thread')
    const endpoint = `http://127.0.0.1:${port}/s/${sessionId}/project-scripts`
    const marker = join(project, 'launched.txt')
    const post = (operation: unknown) => fetch(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(operation),
    })
    expect((await fetch(endpoint)).status).toBe(403)
    await dispatch('script-trust', { type: 'workspace.trust', workspaceId, trusted: true })
    expect((await fetch(endpoint, { headers: { 'sec-fetch-site': 'cross-site' } })).status).toBe(403)
    const available = await (await fetch(endpoint)).json()
    expect(available).toMatchObject({ scripts: [], imports: [{ name: 'Fixture action', command, previewUrl }], importError: '' })
    const key = available.imports[0].key
    writeProjectScript('Changed action')
    expect((await post({ action: 'import', key })).status).toBe(409)
    writeProjectScript('Fixture action')
    const saved = await post({ action: 'import', key })
    expect(saved.status).toBe(201)
    const { script } = await saved.json()
    expect(script).toMatchObject({ name: 'Fixture action', previewUrl, autoOpenPreview: true })
    expect((await post({ action: 'import', key })).status).toBe(400)
    expect(existsSync(marker)).toBe(false)

    const openScript = { t: 'term-open', workspaceId, sessionId, resumeKey: crypto.randomUUID(), projectScriptId: script.id }
    const client = await TestClient.connect(url())
    const terminalOverride = process.env.HARNESS_TERMINAL_SHELL
    const interactiveShell = join(dir, 'interactive only')
    writeFileSync(interactiveShell, '#!/bin/sh\nexit 42\n', { mode: 0o700 })
    try {
      process.env.HARNESS_TERMINAL_SHELL = interactiveShell
      client.send(openScript)
      const opened = await client.until('term-opened', 'term-error')
      expect(opened).toMatchObject({ t: 'term-opened', openPreview: previewUrl })
      expect(await client.until('term-exit')).toMatchObject({ code: 7 })
      client.send(openScript)
      const resumed = await client.until('term-opened')
      expect(resumed).toMatchObject({ termId: opened.termId, exit: { code: 7 } })
      expect(resumed.openPreview).toBeUndefined()
      expect(readFileSync(marker, 'utf8')).toBe(realpathSync(project) + '\n')

      const live = await post({ action: 'save', script: { name: 'Long action', command: "printf 'started\n'; exec sleep 30", stopOnSettle: true } })
      expect(live.status).toBe(201)
      const liveScript = (await live.json()).script
      client.send({ ...openScript, resumeKey: crypto.randomUUID(), projectScriptId: liveScript.id })
      const running = await client.until('term-opened')
      expect(await client.until('term-data')).toMatchObject({ termId: running.termId, data: expect.stringContaining('started') })
      client.send({ t: 'dispatch', envelope: { id: 'settle-script-thread', at: Date.now(), command: { type: 'session.organize', sessionId, action: 'settle' } } })
      expect(await client.until('term-exit')).toMatchObject({ termId: running.termId, code: null })
      expect((await post({ action: 'remove', id: liveScript.id })).status).toBe(204)
    }
    finally {
      if (terminalOverride === undefined) delete process.env.HARNESS_TERMINAL_SHELL
      else process.env.HARNESS_TERMINAL_SHELL = terminalOverride
      client.close()
    }

    harness.stop()
    harness = await serve({ port, databasePath: join(dir, 'test.sqlite') })
    expect(await (await fetch(endpoint)).json()).toMatchObject({ scripts: [{ id: script.id, command }], imports: [] })
    const restored = await TestClient.connect(url())
    try {
      restored.send(openScript)
      expect(await restored.until('term-opened')).not.toHaveProperty('openPreview')
      expect(readFileSync(marker, 'utf8')).toBe(realpathSync(project) + '\n')
    }
    finally { restored.close() }
  })

  it('initializes a trusted project root once without staging files or moving the thread', async () => {
    const root = realpathSync(dir)
    const project = join(root, 'plain project')
    mkdirSync(project)
    await Bun.write(join(project, 'kept.txt'), 'Existing file\n')
    expect(Bun.spawnSync(['git', 'init', '--quiet'], { cwd: root }).exitCode).toBe(0)
    const dispatch = (id: string, command: Parameters<typeof harness.engine.dispatch>[0]['command']) =>
      harness.engine.dispatch({ id, at: Date.now(), command })
    await dispatch('init-profile', { type: 'profile.create', name: 'Git init fixture' })
    const workspaceId = derivedId('init-workspace')
    const sessionId = derivedId('init-session')
    await dispatch('init-workspace', { type: 'workspace.add', profileId: derivedId('init-profile'), path: project })
    await dispatch('init-trust', { type: 'workspace.trust', workspaceId, trusted: true })
    await dispatch('init-session', { type: 'session.create', workspaceId, driverKind: 'claude' })
    const base = `http://127.0.0.1:${port}/s/${sessionId}`
    const endpoint = base + '/git/init'
    const initialize = () => fetch(endpoint, { method: 'POST' })

    expect((await fetch(endpoint)).status).toBe(405)
    await dispatch('init-untrust', { type: 'workspace.trust', workspaceId, trusted: false })
    expect((await initialize()).status).toBe(404)
    await dispatch('init-retrust', { type: 'workspace.trust', workspaceId, trusted: true })
    expect((await fetch(endpoint, { method: 'POST', headers: { origin: 'https://example.invalid' } })).status).toBe(403)
    symlinkSync(join(root, '.git'), join(project, '.git'))
    expect((await initialize()).status).toBe(409)
    rmSync(join(project, '.git'))

    const first = await initialize()
    expect(first.status).toBe(201)
    expect(await first.json()).toEqual({ created: true })
    expect(harness.engine.current.sessions.get(sessionId)?.workspaceId).toBe(workspaceId)
    expect(await Bun.file(join(project, 'kept.txt')).text()).toBe('Existing file\n')
    expect(Bun.spawnSync(['git', 'status', '--porcelain'], { cwd: project }).stdout.toString().trim()).toBe('?? kept.txt')
    expect(Bun.spawnSync(['git', 'rev-parse', '--verify', 'HEAD'], { cwd: project, stderr: 'ignore' }).exitCode).not.toBe(0)

    expect(Bun.spawnSync(['git', 'add', 'kept.txt'], { cwd: project }).exitCode).toBe(0)
    const retry = await initialize()
    expect(retry.status).toBe(200)
    expect(await retry.json()).toEqual({ created: false })
    expect(Bun.spawnSync(['git', 'status', '--porcelain'], { cwd: project }).stdout.toString().trim()).toBe('A  kept.txt')
  }, 15000)

  it('initializes a project before it has a thread', async () => {
    const project = join(realpathSync(dir), 'draft project')
    mkdirSync(project)
    const dispatch = (id: string, command: Parameters<typeof harness.engine.dispatch>[0]['command']) =>
      harness.engine.dispatch({ id, at: Date.now(), command })
    await dispatch('draft-init-profile', { type: 'profile.create', name: 'Project fixture' })
    const workspaceId = derivedId('draft-init-project')
    await dispatch('draft-init-project', { type: 'workspace.add', profileId: derivedId('draft-init-profile'), path: project })
    const endpoint = `http://127.0.0.1:${port}/projects/${workspaceId}/git/init`

    expect((await fetch(endpoint, { method: 'POST' })).status).toBe(404)
    await dispatch('draft-init-trust', { type: 'workspace.trust', workspaceId, trusted: true })
    expect((await fetch(endpoint, { method: 'POST', headers: { 'sec-fetch-site': 'same-site' } })).status).toBe(403)
    const first = await fetch(endpoint, { method: 'POST' })
    expect(first.status).toBe(201)
    expect(harness.engine.current.sessions.size).toBe(0)
    expect(existsSync(join(project, '.git', 'HEAD'))).toBe(true)
    const retry = await fetch(endpoint, { method: 'POST' })
    expect(await retry.json()).toEqual({ created: false })
  })

  it('reviews only repositories discovered inside a trusted project', async () => {
    const project = join(dir, 'project repos')
    const outside = join(dir, 'outside')
    const runGit = (cwd: string, ...args: string[]) => {
      const result = Bun.spawnSync(['git', ...args], { cwd })
      expect(result.exitCode).toBe(0)
      return result.stdout.toString().trim()
    }
    const repo = async (path: string, label: string) => {
      mkdirSync(path, { recursive: true })
      runGit(path, 'init', '-qb', 'main')
      await Bun.write(join(path, 'fixture.txt'), 'Original\n')
      runGit(path, 'add', 'fixture.txt')
      runGit(path, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Initial')
      await Bun.write(join(path, 'fixture.txt'), `Original\n${label}\n`)
    }
    await repo(join(project, 'api'), 'API change')
    await repo(join(project, 'packages', 'web'), 'Web change')
    await repo(join(project, 'deep', 'tools', 'composer'), 'Listed change')
    await repo(join(project, 'vendor', 'ignored'), 'Ignored change')
    await repo(outside, 'Outside change')
    runGit(join(project, 'api'), 'worktree', 'add', '-qb', 'scratch', join(project, 'checkout'))
    symlinkSync(outside, join(project, 'link'))
    await Bun.write(join(project, 'fixture.code-workspace'), `{
      // Folder names can come from a workspace file.
      "folders": [
        { "path": "api", "name": "API" },
        { "path": "deep/tools/composer", "name": "Composer" },
        { "path": "../outside", "name": "Outside" },
        { "path": "checkout", "name": "Linked checkout" },
      ],
    }`)
    await Bun.write(join(project, 't3.json'), '{"ignoreRepositories":["vendor"]}')

    const dispatch = (id: string, command: Parameters<typeof harness.engine.dispatch>[0]['command']) =>
      harness.engine.dispatch({ id, at: Date.now(), command })
    await dispatch('repo-profile', { type: 'profile.create', name: 'Project fixture' })
    const workspaceId = derivedId('repo-workspace')
    await dispatch('repo-workspace', { type: 'workspace.add', profileId: derivedId('repo-profile'), path: project })
    await dispatch('repo-trust', { type: 'workspace.trust', workspaceId, trusted: true })
    await dispatch('repo-session', { type: 'session.create', workspaceId, driverKind: 'claude' })
    const route = `http://127.0.0.1:${port}/s/${derivedId('repo-session')}/diff`
    const review = (key: string, mode = 'uncommitted') =>
      fetch(route + '?' + new URLSearchParams({ repository: key, comparison: mode }))
    await dispatch('repo-untrust', { type: 'workspace.trust', workspaceId, trusted: false })
    expect((await review('api')).status).toBe(404)
    expect((await fetch(route + '/options')).status).toBe(404)
    await dispatch('repo-trust-again', { type: 'workspace.trust', workspaceId, trusted: true })

    const getOptions = async () => (await fetch(route + '/options')).json()
    expect(await getOptions()).toMatchObject({
      hasProjectRepository: false,
      repositories: [
        { key: 'api', label: 'API' },
        { key: 'deep/tools/composer', label: 'Composer' },
        { key: 'packages/web', label: 'web' },
      ],
    })
    for (const [key, label] of [['api', 'API change'], ['packages/web', 'Web change'], ['deep/tools/composer', 'Listed change']]) {
      const response = await review(key!)
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ scope: 'working-tree', patch: expect.stringContaining(`+${label}`) })
    }
    const api = join(project, 'api')
    runGit(api, 'add', 'fixture.txt')
    await Bun.write(join(api, 'fixture.txt'), 'Unstaged on top of staged\n')
    await Bun.write(join(api, 'draft.txt'), 'Untracked\n')
    expect(await (await fetch(route + '/status?repository=api')).json()).toMatchObject({
      status: { branch: 'main', upstream: null, staged: 1, unstaged: 1, untracked: 1, conflicted: 0 },
    })
    const web = join(project, 'packages', 'web')
    runGit(web, 'switch', '-qc', 'review/web')
    runGit(web, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qam', 'Web review')
    runGit(web, 'branch', '--set-upstream-to=main', 'review/web')
    const branches = await (await fetch(route + '/options?repository=packages%2Fweb')).json()
    expect(branches).toMatchObject({
      hasProjectRepository: false,
      branches: [{ ref: 'refs/heads/main' }, { ref: 'refs/heads/review/web' }],
      commits: [{ subject: 'Web review' }],
    })
    expect(await (await fetch(route + '/status?repository=packages%2Fweb')).json()).toMatchObject({
      status: { branch: 'review/web', upstream: 'main', ahead: 1, behind: 0, staged: 0, unstaged: 0, untracked: 0 },
    })
    expect(await (await review('packages/web', 'branch')).json()).toMatchObject({
      scope: 'branch', comparisonTarget: 'refs/heads/main', patch: expect.stringContaining('+Web change'),
    })
    expect(await (await review('api', 'branch')).json()).toMatchObject({
      scope: 'branch', patch: expect.not.stringContaining('Web change'),
    })

    const statuses = async () => (await (await fetch(route + '/repositories')).json()).repositories
    expect(await statuses()).toEqual([
      { key: 'api', label: 'API', status: expect.objectContaining({ branch: 'main', staged: 1, unstaged: 1, untracked: 1 }) },
      { key: 'deep/tools/composer', label: 'Composer', status: expect.objectContaining({ branch: 'main', staged: 0, unstaged: 1 }) },
      { key: 'packages/web', label: 'web', status: expect.objectContaining({ branch: 'review/web', ahead: 1, behind: 0, unstaged: 0 }) },
    ])
    // Once the project folder is a repository, it is listed with the others.
    runGit(project, 'init', '-qb', 'main')
    expect((await statuses())[0]).toMatchObject({ key: '', label: 'Project root', status: { branch: 'main', head: null } })
    rmSync(join(project, '.git'), { recursive: true })
    await dispatch('repo-untrust-status', { type: 'workspace.trust', workspaceId, trusted: false })
    expect((await fetch(route + '/repositories')).status).toBe(404)
    await dispatch('repo-trust-status', { type: 'workspace.trust', workspaceId, trusted: true })

    for (const invalid of ['../outside', outside, 'link', 'checkout', 'vendor/ignored', 'packages/../api', 'api/.git'])
      expect((await review(invalid)).status).toBe(404)
    expect((await review('api', 'turn')).status).toBe(404)

    rmSync(join(project, 'packages', 'web'), { recursive: true })
    expect((await review('packages/web')).status).toBe(404)
    expect((await getOptions()).repositories.map((item: { key: string }) => item.key)).toEqual(['api', 'deep/tools/composer'])
  })

  it.skipIf(process.platform === 'win32')('commits only the reviewed index and preserves unstaged files on success and failure', async () => {
    const project = join(dir, 'worktree')
    mkdirSync(project)
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(['git', ...args], { cwd: project })
      if (!result.success) throw new Error(result.stderr.toString())
      return result.stdout.toString().trim()
    }
    git('init', '-qb', 'main')
    git('config', 'user.name', 'Fixture Author')
    git('config', 'user.email', 'fixture@example.invalid')
    writeFileSync(join(project, 'a.txt'), 'Baseline\n')
    writeFileSync(join(project, 'b.txt'), 'Other baseline\n')
    git('add', '--', 'a.txt', 'b.txt')
    git('commit', '-qm', 'Initial')
    const initial = git('rev-parse', 'HEAD')
    writeFileSync(join(project, 'a.txt'), 'Staged snapshot\n')
    git('add', '--', 'a.txt')
    writeFileSync(join(project, 'a.txt'), 'Newer worktree content\n')
    writeFileSync(join(project, 'draft.txt'), 'Untracked draft\n')
    const dispatch = (id: string, command: Parameters<typeof harness.engine.dispatch>[0]['command']) =>
      harness.engine.dispatch({ id, at: Date.now(), command })
    const workspace = derivedId('commit-project')
    const session = derivedId('commit-thread')
    await dispatch('commit-project', { type: 'workspace.register', path: realpathSync(project), trusted: true })
    await dispatch('commit-thread', { type: 'session.create', workspaceId: workspace, driverKind: 'claude' })
    const route = 'http://127.0.0.1:' + port + '/s/' + session + '/git/commit'
    const post = (revision: string, message: string, origin?: string) => fetch(route, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(origin && { origin }) },
      body: JSON.stringify({ revision, message }),
    })
    expect((await fetch(route + '?repository=../outside')).status).toBe(404)
    const preview = await (await fetch(route)).json()
    expect(preview).toMatchObject({ branch: 'main', files: ['a.txt'], problem: null })
    expect(git('rev-parse', 'HEAD')).toBe(initial)
    expect((await post(preview.revision, 'Foreign write', 'https://example.invalid')).status).toBe(403)
    writeFileSync(join(project, 'b.txt'), 'New staged selection\n')
    git('add', '--', 'b.txt')
    expect((await post(preview.revision, 'Stale selection')).status).toBe(409)
    expect(git('rev-parse', 'HEAD')).toBe(initial)
    const refreshed = await (await fetch(route)).json()
    expect(refreshed.files).toEqual(['a.txt', 'b.txt'])
    const hook = join(project, '.git', 'hooks', 'pre-commit')
    installRejectingGitHook(hook)
    expect((await post(refreshed.revision, 'Hook will reject')).status).toBe(503)
    expect(git('rev-parse', 'HEAD')).toBe(initial)
    expect(git('diff', '--cached', '--name-only')).toBe('a.txt\nb.txt')
    writeFileSync(hook, '#!/bin/sh\nexit 0\n')
    const accepted = await post(refreshed.revision, 'Review staged changes')
    expect(accepted.status).toBe(201)
    expect(await accepted.json()).toEqual({ commit: git('rev-parse', 'HEAD') })
    expect(git('log', '-1', '--format=%an%n%s')).toBe('Fixture Author\nReview staged changes')
    expect(git('show', 'HEAD:a.txt')).toBe('Staged snapshot')
    expect(readFileSync(join(project, 'a.txt'), 'utf8')).toBe('Newer worktree content\n')
    expect(readFileSync(join(project, 'draft.txt'), 'utf8')).toBe('Untracked draft\n')
    expect((await post(refreshed.revision, 'Replay after survival')).status).toBe(409)
    await dispatch('commit-untrust', { type: 'workspace.trust', workspaceId: workspace, trusted: false })
    expect((await fetch(route)).status).toBe(404)
  }, 20_000)

  it('commits only selected staged blobs and keeps excluded entries and newer working edits', async () => {
    const project = join(dir, 'selected-commit')
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(['git', '--literal-pathspecs', '-C', project, ...args])
      if (!result.success) throw new Error(result.stderr.toString())
      return result.stdout.toString().trim()
    }
    mkdirSync(project)
    git('init', '-qb', 'main')
    git('config', 'user.email', 'fixture@example.invalid')
    git('config', 'user.name', 'Fixture Author')
    const selected = '[selected] notes.txt'
    for (const path of [selected, 'excluded.txt', 'removed.txt']) writeFileSync(join(project, path), 'Original\n')
    git('add', '--', '.')
    git('commit', '-qm', 'base')
    const original = git('rev-parse', 'HEAD')
    writeFileSync(join(project, selected), 'Reviewed blob\n')
    writeFileSync(join(project, 'excluded.txt'), 'Keep this staged\n')
    git('add', '--', selected, 'excluded.txt')
    git('rm', '-q', '--', 'removed.txt')
    writeFileSync(join(project, selected), 'Later edit\n')
    writeFileSync(join(project, 'untracked.txt'), 'Keep this untracked\n')
    const dispatch = (id: string, command: Parameters<typeof harness.engine.dispatch>[0]['command']) =>
      harness.engine.dispatch({ id, at: Date.now(), command })
    await dispatch('selected-commit-project', { type: 'workspace.register', path: realpathSync(project), trusted: true })
    const workspaceId = derivedId('selected-commit-project')
    await dispatch('selected-commit-thread', { type: 'session.create', workspaceId, driverKind: 'claude' })
    const route = `http://127.0.0.1:${port}/s/${derivedId('selected-commit-thread')}/git/commit`
    const read = () => fetch(route).then(response => response.json())
    const send = (revision: string, excluded: number[]) => fetch(route, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revision, message: 'Include only the reviewed files', excluded }),
    })
    const preview = await read()
    expect(preview.files).toEqual([selected, 'excluded.txt', 'removed.txt'])
    expect(preview.fileStats).toEqual([
      { insertions: 1, deletions: 1 }, { insertions: 1, deletions: 1 }, { insertions: 0, deletions: 1 },
    ])
    expect((await send(preview.revision, [0, 1, 2])).status).toBe(409)
    expect((await send(preview.revision, [3])).status).toBe(409)
    const hook = join(project, '.git', 'hooks', 'pre-commit')
    installRejectingGitHook(hook)
    const index = readFileSync(join(project, '.git', 'index'))
    expect((await send(preview.revision, [1])).status).toBe(503)
    expect(git('rev-parse', 'HEAD')).toBe(original)
    expect(readFileSync(join(project, '.git', 'index'))).toEqual(index)
    rmSync(hook)
    writeFileSync(join(project, 'excluded.txt'), 'Revised staged exclusion\n')
    git('add', '--', 'excluded.txt')
    expect((await send(preview.revision, [1])).status).toBe(409)
    const refreshed = await read()
    const response = await send(refreshed.revision, [1])
    expect(response.status).toBe(201)
    expect((await response.json()).commit).toBe(git('rev-parse', 'HEAD'))
    expect(git('show', `HEAD:${selected}`)).toBe('Reviewed blob')
    expect(git('diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD')).toBe(`${selected}\nremoved.txt`)
    expect(git('diff', '--cached', '--name-only')).toBe('excluded.txt')
    expect(git('show', ':excluded.txt')).toBe('Revised staged exclusion')
    expect(readFileSync(join(project, selected), 'utf8')).toBe('Later edit\n')
    expect(git('ls-files', '--others', '--exclude-standard')).toBe('untracked.txt')
    expect((await send(refreshed.revision, [1])).status).toBe(409)
  }, 20_000)

  it('commits reviewed working files without replacing unrelated staged content', async () => {
    const project = join(dir, 'working-commit')
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(['git', '--literal-pathspecs', '-C', project, ...args])
      if (!result.success) throw new Error(result.stderr.toString())
      return result.stdout.toString().trim()
    }
    mkdirSync(project)
    git('init', '-qb', 'main')
    git('config', 'user.email', 'fixture@example.invalid')
    git('config', 'user.name', 'Fixture Author')
    const picked = 'notes [draft].txt'
    writeFileSync(join(project, '.gitignore'), 'ignored.txt\n')
    writeFileSync(join(project, 'ignored.txt'), 'Ignored throughout\n')
    writeFileSync(join(project, picked), 'Original\n')
    writeFileSync(join(project, 'staged.txt'), 'Original staged companion\n')
    const dispatch = (id: string, command: Parameters<typeof harness.engine.dispatch>[0]['command']) =>
      harness.engine.dispatch({ id, at: Date.now(), command })
    await dispatch('working-commit-project', { type: 'workspace.register', path: realpathSync(project), trusted: true })
    const workspaceId = derivedId('working-commit-project')
    await dispatch('working-commit-thread', { type: 'session.create', workspaceId, driverKind: 'claude' })
    const staged = `http://127.0.0.1:${port}/s/${derivedId('working-commit-thread')}/git/commit`
    const route = staged + '?scope=working'
    const read = () => fetch(route).then(response => response.json())
    const send = (revision: string, message: string, excluded: number[] = [], address = route, newBranch = false) => fetch(address, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ revision, message, excluded, newBranch }),
    })
    const ambientIndex = join(dir, 'unrelated-index')
    writeFileSync(ambientIndex, 'Unrelated index marker')
    const inheritedIndex = process.env.GIT_INDEX_FILE
    process.env.GIT_INDEX_FILE = ambientIndex
    try {
      const first = await read()
      expect(first).toMatchObject({ branch: 'main', problem: null, files: ['.gitignore', picked, 'staged.txt'] })
      expect(first.canCreateBranch).toBe(false)
      expect((await send(first.revision, 'Needs a parent', [], route, true)).status).toBe(409)
      expect((await send(first.revision, 'First commit')).status).toBe(201)
      expect(readFileSync(ambientIndex, 'utf8')).toBe('Unrelated index marker')
    }
    finally {
      if (inheritedIndex === undefined) delete process.env.GIT_INDEX_FILE
      else process.env.GIT_INDEX_FILE = inheritedIndex
    }
    expect(git('status', '--short')).toBe('')
    const original = git('rev-parse', 'HEAD')

    writeFileSync(join(project, picked), 'Old staged version\n')
    writeFileSync(join(project, 'staged.txt'), 'Keep staged\n')
    git('add', '--', picked, 'staged.txt')
    writeFileSync(join(project, picked), 'Initial working version\n')
    writeFileSync(join(project, 'new.txt'), 'Selected untracked file\n')
    const realIndex = join(project, '.git', 'index')
    const before = readFileSync(realIndex)
    const preview = await read()
    expect(preview.files).toEqual(['new.txt', picked, 'staged.txt'])
    expect(readFileSync(realIndex)).toEqual(before)
    expect((await send(preview.revision, 'Wrong scope', [2], staged)).status).toBe(409)
    writeFileSync(join(project, picked), 'Updated working version\n')
    expect((await send(preview.revision, 'Stale working content', [2])).status).toBe(409)
    const refreshed = await read()
    const hook = join(project, '.git', 'hooks', 'pre-commit')
    installRejectingGitHook(hook)
    expect((await send(refreshed.revision, 'Hook will reject', [2])).status).toBe(503)
    expect(readFileSync(realIndex)).toEqual(before)
    expect(git('rev-parse', 'HEAD')).toBe(original)
    rmSync(hook)

    const accepted = await send(refreshed.revision, 'Reviewed working version', [2])
    expect(accepted.status).toBe(201)
    expect(await accepted.json()).toEqual({ commit: git('rev-parse', 'HEAD') })
    expect(git('show', `HEAD:${picked}`)).toBe('Updated working version')
    expect(git('show', 'HEAD:new.txt')).toBe('Selected untracked file')
    expect(git('diff', '--cached', '--name-only')).toBe('staged.txt')
    expect(git('show', ':staged.txt')).toBe('Keep staged')
    expect(git('diff', '--name-only')).toBe('')
    expect((await send(refreshed.revision, 'Replay', [2])).status).toBe(409)

    writeFileSync(join(project, picked), 'Another working update\n')
    const concurrent = await read()
    writeFileSync(hook, '#!/bin/sh\nunset GIT_INDEX_FILE\nprintf "Concurrent stage\\n" > other.txt\ngit add -- other.txt\n', { mode: 0o755 })
    const committed = await send(concurrent.revision, 'A concurrent stage', [concurrent.files.indexOf('staged.txt')])
    expect(committed.status).toBe(201)
    expect(await committed.json()).toMatchObject({ commit: git('rev-parse', 'HEAD'), warning: expect.stringContaining('Review the Git index') })
    expect(git('show', ':other.txt')).toBe('Concurrent stage')
    expect(git('show', ':staged.txt')).toBe('Keep staged')

    const source = git('rev-parse', 'HEAD')
    writeFileSync(join(project, picked), 'Working change for the feature branch\n')
    installRejectingGitHook(hook)
    const stagedTree = git('write-tree')
    const branchReview = await read()
    const omit = branchReview.files.flatMap((file: string, index: number) => file === picked ? [] : [index])
    expect((await send(branchReview.revision, 'Reject this branch', omit, route, true)).status).toBe(503)
    expect(git('branch', '--show-current')).toBe('main')
    expect(git('branch', '--list', 'feature/reject-this-branch')).toBe('')
    expect(git('write-tree')).toBe(stagedTree)
    expect(git('rev-parse', 'HEAD')).toBe(source)
    rmSync(hook)
    git('branch', 'feature/review-feature')
    const message = 'Review feature\n\nTest the feature description.'
    const result = await send(branchReview.revision, message, omit, route, true)
    expect(result.status).toBe(201)
    expect(await result.json()).toEqual({ commit: git('rev-parse', 'HEAD'), branch: 'feature/review-feature-2' })
    expect(git('branch', '--show-current')).toBe('feature/review-feature-2')
    expect(git('rev-parse', 'main')).toBe(source)
    expect(git('rev-parse', 'feature/review-feature')).toBe(source)
    expect(git('log', '-1', '--format=%B')).toBe(message)
    expect(git('show', `HEAD:${picked}`)).toBe('Working change for the feature branch')
    expect(git('diff', '--cached', '--name-only')).toBe('other.txt\nstaged.txt')
    expect((await send(branchReview.revision, message, omit, route, true)).status).toBe(409)
  }, 45_000)

  it('recovers feature branch ownership on startup before and after a Git commit', async () => {
    fixtureGitRepository(dir)
    const project = realpathSync(join(dir, 'seed'))
    const git = (cwd: string, ...args: string[]) => {
      const result = Bun.spawnSync(['git', ...args], { cwd })
      if (!result.success) throw new Error(result.stderr.toString())
      return result.stdout.toString().trim()
    }
    const workspaceId = derivedId('recover-branch-project')
    const sessionId = derivedId('recover-branch-thread')
    await harness.engine.dispatch({ id: 'recover-branch-project', at: 1, command: { type: 'workspace.register', path: project, trusted: true } })
    await harness.engine.dispatch({ id: 'recover-branch-thread', at: 2, command: { type: 'session.create', workspaceId, driverKind: 'claude', isolate: true } })
    const intent = await plan(project, sessionId)
    if ('reason' in intent) throw new Error(intent.reason)
    await harness.engine.dispatchInternal({ id: 'recover-branch-reserve', at: 3, command: { type: 'thread.worktree.reserve', sessionId, intent } })
    expect((await openReserved(intent, true)).path).toBe(intent.path)
    await harness.engine.dispatchInternal({ id: 'recover-branch-set', at: 4, command: {
      type: 'thread.worktree.set', sessionId, worktreePath: intent.path, branch: intent.branch,
    } })
    const begin = async (name: string, activate = true) => {
      const attempt = await planRepositoryBranch(intent.path, '', intent.branch, intent.base, name)
      await harness.engine.dispatchInternal({ id: attempt.id, at: 5, command: { type: 'thread.git-branch.begin', sessionId, attempt } })
      if (activate) await startRepositoryBranch(attempt, () => true)
      return attempt
    }
    const restart = async () => {
      harness.stop()
      harness = await serve({ port: 0, databasePath: join(dir, 'test.sqlite') })
      port = harness.server.port!
    }
    const pending = await begin('Pending branch')
    await expect(harness.engine.dispatch({ id: 'in-flight-turn', at: 6, command: {
      type: 'session.turn.start', sessionId, text: 'Would race the switched branch',
    } })).rejects.toThrow('Wait for the Git branch action to finish.')
    await restart()
    expect(git(intent.path, 'branch', '--show-current')).toBe(intent.branch)
    expect(git(intent.path, 'branch', '--list', pending.to)).toBe('')
    expect(harness.engine.current.sessions.get(sessionId)?.gitBranchAttempt).toBeUndefined()

    const foreign = await begin('Externally created branch', false)
    git(intent.path, 'switch', '-qc', foreign.to)
    await restart()
    expect(git(intent.path, 'branch', '--show-current')).toBe(foreign.to)
    expect(harness.engine.current.sessions.get(sessionId)).toMatchObject({ worktreePath: intent.path, branch: intent.branch })
    expect(harness.engine.current.sessions.get(sessionId)?.gitBranchAttempt).toBeUndefined()
    git(intent.path, 'switch', '--quiet', intent.branch)

    const advanced = await begin('Committed branch')
    git(intent.path, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'Completed before restart')
    await restart()
    expect(harness.engine.current.sessions.get(sessionId)).toMatchObject({ worktreePath: intent.path, branch: advanced.to })
    expect(harness.engine.current.sessions.get(sessionId)?.gitBranchAttempt).toBeUndefined()
    const review = await fetch(`http://127.0.0.1:${port}/s/${sessionId}/git/commit?scope=working`)
    expect(review.status).toBe(200)
    expect(await review.json()).toMatchObject({ branch: advanced.to })
    expect(git(project, 'rev-parse', 'HEAD')).toBe(intent.base)
  }, 30_000)

  it('generates a commit from the reviewed patch and preserves Git on provider failure or stale files', async () => {
    fixtureGitRepository(dir)
    const project = realpathSync(join(dir, 'seed'))
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(['git', '-C', project, ...args])
      if (!result.success) throw new Error(result.stderr.toString())
      return result.stdout.toString().trim()
    }
    git('config', 'user.name', 'Fixture')
    git('config', 'user.email', 'fixture@example.invalid')
    const main = git('rev-parse', 'HEAD')
    const databasePath = join(dir, 'test.sqlite')
    let generation: 'fail' | 'stale' | 'ok' = 'fail'
    const patches: string[] = []
    harness.stop()
    harness = await serve({ port: 0, databasePath, resolveDriver: kind => kind === 'codex' ? {
      kind,
      async probe() { return { status: 'ready' } },
      async create() { throw new Error('Generation must not start a conversation.') },
      async generateCommitMessage(config, input) {
        patches.push(input.patch)
        expect(config.model).toBe('fixture-model')
        expect(config.home).toBe(join(project, 'account'))
        expect(config.binaryPath).toBe('fixture-codex')
        expect(input.includeBranch).toBe(true)
        if (generation === 'fail') throw new Error('Internal provider output must not reach the client.')
        if (generation === 'stale') writeFileSync(join(project, 'README.md'), 'Newer working content\n')
        return { subject: 'Generated commit', body: 'Generated body', branch: 'feature/suggested-name' }
      },
    } : null })
    port = harness.server.port!
    const workspace = derivedId('generate-commit-workspace')
    const thread = derivedId('generate-commit-thread')
    await harness.engine.dispatch({ id: 'generate-commit-workspace', at: 1, command: { type: 'workspace.register', path: project, trusted: true } })
    const profile = harness.engine.current.workspaces.get(workspace)!.profileId
    using db = new Database(databasePath)
    db.exec('CREATE TABLE provider_instances (id INTEGER, profile_id INTEGER, driver_kind TEXT, binary_path TEXT, resolved_home TEXT, config TEXT)')
    db.query("INSERT INTO provider_instances VALUES (42, ?, 'codex', 'fixture-codex', 'account', '{}')").run(profile)
    await harness.engine.dispatch({ id: 'generate-commit-thread', at: 2, command: {
      type: 'session.create', workspaceId: workspace, driverKind: 'codex', providerInstanceId: 42, model: 'fixture-model',
    } })
    const route = `http://127.0.0.1:${port}/s/${thread}/git/commit?scope=working`
    writeFileSync(join(project, 'README.md'), 'Reviewed working content\n')
    writeFileSync(join(project, 'excluded.txt'), 'EXCLUDED_FIXTURE_CONTENT\n')
    git('add', '--', 'excluded.txt')
    const read = () => fetch(route).then(response => response.json())
    const send = (review: { revision: string, generation: string, files: string[] }, key = review.generation) => fetch(route, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revision: review.revision, generate: key, newBranch: true, excluded: [review.files.indexOf('excluded.txt')] }),
    })
    const review = await read()
    expect((await send(review, '0'.repeat(64))).status).toBe(409)
    expect(patches).toHaveLength(0)
    const failed = await send(review)
    expect(failed.status).toBe(503)
    expect(await failed.json()).toEqual({
      error: 'Could not generate a commit message. Check the thread’s provider connection, try again, or enter a message.',
      generationFailed: true,
    })
    expect(git('rev-parse', 'HEAD')).toBe(main)
    expect(git('branch', '--list')).toBe('* main')
    generation = 'stale'
    expect((await send(review)).status).toBe(409)
    expect(git('branch', '--list')).toBe('* main')
    generation = 'ok'
    const committed = await send(await read())
    expect(committed.status).toBe(201)
    expect(await committed.json()).toMatchObject({ branch: 'feature/suggested-name', commit: git('rev-parse', 'HEAD') })
    expect(git('log', '-1', '--format=%B')).toBe('Generated commit\n\nGenerated body')
    expect(git('rev-parse', 'main')).toBe(main)
    expect(git('show', 'HEAD:README.md')).toBe('Newer working content')
    expect(git('diff', '--cached', '--name-only')).toBe('excluded.txt')
    expect(patches).toHaveLength(3)
    expect(patches.every(patch => patch.includes('README.md') && !patch.includes('excluded.txt') && !patch.includes('EXCLUDED_FIXTURE_CONTENT'))).toBe(true)
  }, 30_000)

  it('publishes and fast-forwards the selected branch through its configured remote', async () => {
    const remote = join(dir, 'remote.git')
    const project = join(dir, 'project')
    const other = join(dir, 'other')
    const git = (cwd: string, ...args: string[]) => {
      const result = Bun.spawnSync(['git', ...args], { cwd })
      if (!result.success) throw new Error(result.stderr.toString())
      return result.stdout.toString().trim()
    }
    const setIdentity = (path: string) => {
      git(path, 'config', 'user.name', 'Fixture')
      git(path, 'config', 'user.email', 'fixture@example.invalid')
    }
    git(dir, 'init', '--bare', '-qb', 'main', remote)
    git(dir, 'clone', '-q', '--', remote, project)
    setIdentity(project)
    git(project, 'switch', '-qc', 'review/topic')
    writeFileSync(join(project, 'note.txt'), 'First note\n')
    git(project, 'add', '--', 'note.txt')
    git(project, 'commit', '-qm', 'First note')
    const initial = git(project, 'rev-parse', 'HEAD')
    git(project, 'branch', 'private')
    git(project, 'tag', '-am', 'Private tag', 'private-tag')
    git(project, 'config', 'push.followTags', 'true')
    git(project, 'config', 'remote.origin.mirror', 'true')
    const workspace = derivedId('sync-workspace')
    const session = derivedId('sync-thread')
    const dispatch = (id: string, command: Parameters<typeof harness.engine.dispatch>[0]['command']) =>
      harness.engine.dispatch({ id, at: Date.now(), command })
    await dispatch('sync-workspace', { type: 'workspace.register', path: realpathSync(project), trusted: true })
    await dispatch('sync-thread', { type: 'session.create', workspaceId: workspace, driverKind: 'claude' })
    const base = 'http://127.0.0.1:' + port + '/s/' + session + '/git/'
    const read = (action: string) => fetch(base + action).then(result => result.json())
    const send = async (action: string, revision: string, origin?: string) => {
      const response = await fetch(base + action, {
        method: 'POST', headers: { 'content-type': 'application/json', ...(origin && { origin }) },
        body: JSON.stringify({ revision }),
      })
      return { status: response.status, body: await response.json().catch(() => null) }
    }

    const publish = await read('push')
    expect(publish).toMatchObject({ branch: 'review/topic', remote: 'origin', ref: 'refs/heads/review/topic', firstPush: true, problem: null })
    expect(git(remote, 'for-each-ref', '--format=%(refname)')).toBe('')
    expect((await send('push', publish.revision, 'https://example.invalid')).status).toBe(403)
    git(project, 'remote', 'set-url', '--push', 'origin', join(dir, 'missing.git'))
    expect(await send('push', publish.revision)).toMatchObject({ status: 409, body: { error: expect.stringContaining('remote changed') } })
    git(project, 'remote', 'set-url', '--push', 'origin', remote)
    expect(await send('push', publish.revision)).toEqual({ status: 200, body: { message: 'Pushed to origin/review/topic.' } })
    expect(git(remote, 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/review/topic')
    expect(git(project, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('origin/review/topic')
    git(project, 'remote', 'set-head', 'origin', 'review/topic')
    expect(await read('push')).toMatchObject({ defaultTarget: true })

    git(dir, 'clone', '-qb', 'review/topic', '--', remote, other)
    setIdentity(other)
    writeFileSync(join(other, 'note.txt'), 'Upstream note\n')
    git(other, 'commit', '-qam', 'Upstream note')
    git(other, 'push', '-q')
    const upstream = git(other, 'rev-parse', 'HEAD')
    const pull = await read('pull')
    expect(pull).toMatchObject({ firstPush: false, problem: null })
    writeFileSync(join(project, 'draft.txt'), 'Keep this draft\n')
    expect(await send('pull', pull.revision)).toMatchObject({ status: 409, body: { error: expect.stringContaining('Commit or stash') } })
    expect(git(project, 'rev-parse', 'HEAD')).toBe(initial)
    rmSync(join(project, 'draft.txt'))
    expect(await send('pull', pull.revision)).toEqual({ status: 200, body: { message: 'Pulled from origin/review/topic.' } })
    expect(git(project, 'rev-parse', 'HEAD')).toBe(upstream)
    expect(git(project, 'rev-parse', '@{upstream}')).toBe(upstream)
    expect(readFileSync(join(project, 'note.txt'), 'utf8')).toBe('Upstream note\n')
    expect(git(project, 'for-each-ref', 'refs/harness/sync')).toBe('')
    expect((await send('pull', pull.revision)).status).toBe(409)

    writeFileSync(join(project, 'note.txt'), 'Local note\n')
    git(project, 'commit', '-qam', 'Local note')
    const local = git(project, 'rev-parse', 'HEAD')
    writeFileSync(join(other, 'note.txt'), 'Concurrent note\n')
    git(other, 'commit', '-qam', 'Concurrent note')
    git(other, 'push', '-q')
    const concurrent = git(other, 'rev-parse', 'HEAD')
    const push = await read('push')
    expect(await send('push', push.revision)).toMatchObject({ status: 409, body: { error: expect.stringContaining('remote branch moved') } })
    expect(await send('pull', (await read('pull')).revision)).toMatchObject({ status: 409, body: { error: expect.stringContaining('diverged') } })
    expect(git(project, 'rev-parse', 'HEAD')).toBe(local)
    expect(git(remote, 'rev-parse', 'refs/heads/review/topic')).toBe(concurrent)
    expect(git(project, 'for-each-ref', 'refs/harness/sync')).toBe('')
    expect(readFileSync(join(project, 'note.txt'), 'utf8')).toBe('Local note\n')

    // The branch can publish to its own repository even while its pull history has diverged.
    const publishDefault = join(dir, 'publishing.git')
    const companion = join(dir, 'companion.git')
    git(dir, 'init', '--bare', '-qb', 'main', publishDefault)
    git(dir, 'init', '--bare', '-qb', 'main', companion)
    git(project, 'remote', 'add', 'publishing', publishDefault)
    git(project, 'remote', 'add', 'companion', companion)
    git(project, 'config', 'remote.pushDefault', 'publishing')
    const sharedDefault = await read('push')
    expect(sharedDefault).toMatchObject({ remote: 'publishing', ref: 'refs/heads/review/topic', firstPush: false, problem: null })
    git(project, 'config', 'branch.review/topic.pushRemote', 'companion')
    expect(await send('push', sharedDefault.revision)).toMatchObject({ status: 409, body: { error: expect.stringContaining('remote changed') } })
    const privatePush = await read('push')
    expect(privatePush).toMatchObject({ remote: 'companion', ref: 'refs/heads/review/topic', firstPush: false, problem: null })
    expect(await send('push', privatePush.revision)).toEqual({ status: 200, body: { message: 'Pushed to companion/review/topic.' } })
    expect(git(companion, 'rev-parse', 'refs/heads/review/topic')).toBe(local)
    expect(git(publishDefault, 'for-each-ref')).toBe('')
    expect(git(remote, 'rev-parse', 'refs/heads/review/topic')).toBe(concurrent)
    expect(git(project, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('origin/review/topic')
    expect(await read('pull')).toMatchObject({ remote: 'origin', ref: 'refs/heads/review/topic' })

    git(project, 'config', 'branch.review/topic.pushRemote', companion)
    expect(await read('push')).toMatchObject({ remote: '', ref: '', problem: expect.stringContaining('named Git remote') })
    expect((await send('push', privatePush.revision)).status).toBe(409)

    // Tracking a base branch does not make it the destination of a feature push.
    git(project, 'config', '--unset', 'remote.pushDefault')
    git(remote, 'update-ref', 'refs/heads/main', concurrent)
    git(project, 'fetch', '-q', 'origin', 'refs/heads/main:refs/remotes/origin/main')
    git(project, 'switch', '-qc', 'from-base')
    git(project, 'branch', '--set-upstream-to=origin/main')
    const based = await read('push')
    expect(based).toMatchObject({ remote: 'origin', ref: 'refs/heads/from-base', trackingRef: '', defaultTarget: false, problem: null })
    expect(await send('push', based.revision)).toEqual({ status: 200, body: { message: 'Pushed to origin/from-base.' } })
    expect(git(remote, 'rev-parse', 'refs/heads/from-base')).toBe(local)
    expect(git(remote, 'rev-parse', 'refs/heads/main')).toBe(concurrent)
    expect(git(project, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('origin/main')
  }, 45_000)

  it.skipIf(process.platform === 'win32')('creates a reviewed GitHub fork pull request and recovers the link after a lost reply', async () => {
    const fixture = fixtureGitRepository(dir)
    const project = join(dir, 'project')
    const fork = join(dir, 'fork.git')
    const git = (cwd: string, ...args: string[]) => {
      const result = Bun.spawnSync(['git', ...args], { cwd })
      if (!result.success) throw new Error(result.stderr.toString())
      return result.stdout.toString().trim()
    }
    git(dir, 'clone', '-q', '--', fixture.bare, project)
    git(dir, 'clone', '-q', '--bare', '--', fixture.bare, fork)
    const base = git(project, 'rev-parse', 'HEAD')
    git(project, 'remote', 'set-url', 'origin', 'https://github.com/fixture/notebook.git')
    git(project, 'remote', 'add', 'publish', 'https://github.com/fixture/notebook-fork.git')
    git(project, 'config', 'url.' + fixture.bare + '.insteadOf', 'https://github.com/fixture/notebook.git')
    git(project, 'config', 'url.' + fork + '.insteadOf', 'https://github.com/fixture/notebook-fork.git')
    git(project, 'switch', '-qc', 'review/export')
    git(project, 'branch', '--set-upstream-to=origin/main')
    git(project, 'config', 'branch.review/export.pushRemote', 'publish')
    writeFileSync(join(project, 'report.txt'), 'Report fixture\n')
    git(project, 'add', 'report.txt')
    git(project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Add a report')
    const local = git(project, 'rev-parse', 'HEAD')
    const cli = fixtureGitHubCli(dir, {
      'fixture/notebook': { bare: fixture.bare },
      'fixture/notebook-fork': { bare: fork, parent: 'fixture/notebook' },
    })
    const path = process.env.PATH
    const previousCwd = process.cwd()
    process.env.PATH = cli.bin + delimiter + path
    try {
      const workspaceId = derivedId('pr-create-project')
      const sessionId = derivedId('pr-create-thread')
      const dispatch = (id: string, command: Parameters<typeof harness.engine.dispatch>[0]['command']) =>
        harness.engine.dispatch({ id, at: Date.now(), command })
      await dispatch('pr-create-project', { type: 'workspace.register', path: realpathSync(project), trusted: true })
      await dispatch('pr-create-thread', { type: 'session.create', workspaceId, driverKind: 'claude' })
      const host = 'http://127.0.0.1:' + port
      const route = host + '/s/' + sessionId + '/git/pull-request'
      const get = (suffix = '') => fetch(route + suffix).then(response => response.json())
      const post = async (revision: string, origin?: string) => {
        const response = await fetch(route, {
          method: 'POST', headers: { 'content-type': 'application/json', ...(origin && { origin }) },
          body: JSON.stringify({ revision, baseRef: 'main', title: 'Review the report', body: 'Verify the export.', draft: true }),
        })
        return { status: response.status, body: await response.json().catch(() => null) }
      }
      const readState = () => JSON.parse(readFileSync(cli.state, 'utf8'))
      const preview = await get()
      expect(preview).toMatchObject({ actor: 'fixture-user', repository: 'fixture/notebook',
        headRepository: 'fixture/notebook-fork', headRef: 'review/export', baseRef: 'main',
        publish: true, problem: null, existing: null, title: 'Add a report' })
      expect(await get('?base=missing')).toMatchObject({ problem: 'GitHub could not find the selected base branch.' })
      const checksRoute = route + '-checks'
      expect((await fetch(checksRoute)).status).toBe(404)
      expect(readState().posts).toBe(0)
      expect(git(fork, 'for-each-ref', 'refs/heads/review/export')).toBe('')
      expect((await post(preview.revision, 'https://other.example')).status).toBe(403)
      git(project, 'reset', '--soft', 'HEAD^')
      expect((await post(preview.revision)).status).toBe(409)
      expect(readState().posts).toBe(0)
      git(project, 'reset', '--soft', local)

      cli.configure('denied')
      const denied = await post(preview.revision)
      expect(denied.status).toBe(409)
      expect(denied.body.error).toContain('repository permissions')
      expect(denied.body.error).not.toContain('Private forge diagnostics')
      expect(git(fixture.bare, 'rev-parse', 'refs/heads/main')).toBe(base)
      expect(git(fork, 'rev-parse', 'refs/heads/review/export')).toBe(local)
      expect(git(project, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('origin/main')
      expect(readState().pulls).toEqual([])
      expect((await get()).publish).toBe(false)

      cli.configure('lost-response')
      const confirmed = await post((await get()).revision)
      const url = 'https://github.com/fixture/notebook/pull/1'
      expect(confirmed).toMatchObject({ status: 200, body: { linked: true, existing: true, headChanged: false,
        pullRequest: { url, number: 1, draft: true } } })
      expect(readState().posts).toBe(2)
      expect(readState().pulls).toMatchObject([{ head_repo: 'notebook-fork', draft: true,
        title: 'Review the report', body: 'Verify the export.', head: { sha: local } }])
      const reopen = await post((await get()).revision)
      expect(reopen).toMatchObject({ status: 200, body: { linked: true, existing: true } })
      expect(readState().posts).toBe(2)
      const links = [{ repository: 'fixture/notebook', repositoryKey: '', number: 1,
        title: 'Review the report', titleUpdatedAt: expect.any(Number) }]
      expect(harness.engine.current.sessions.get(sessionId)?.linkedPullRequests).toEqual(links)
      expect(harness.engine.current.sessions.get(sessionId)?.pullRequest).toBeUndefined()
      const pages = [[
        { __typename: 'CheckRun', id: '1', name: 'Integration', status: 'COMPLETED', conclusion: 'TIMED_OUT', detailsUrl: 'https://ci.example.com/build' },
        { __typename: 'StatusContext', id: '2', context: 'Upload', state: 'PENDING', description: 'Upload queued', targetUrl: 'https://user:secret@ci.example.com/build' },
      ], [
        { __typename: 'CheckRun', id: '3', name: 'Lint', status: 'COMPLETED', conclusion: 'SUCCESS' },
        { __typename: 'StatusContext', id: '4', context: 'Policy', state: 'EXPECTED', targetUrl: 'javascript:alert(0)' },
      ]]
      cli.configureChecks(pages)
      const checks = await fetch(checksRoute + '?number=999&owner=attacker')
      expect(checks.status).toBe(200)
      expect(checks.headers.get('cache-control')).toBe('private, no-store')
      expect(await checks.json()).toEqual({ title: 'Review the report', state: 'OPEN', draft: true, head: local, truncated: false, watching: false, checks: [
        { id: '1', name: 'Integration', status: 'failed', url: 'https://ci.example.com/build' },
        { id: '2', name: 'Upload', status: 'pending', description: 'Upload queued' },
        { id: '3', name: 'Lint', status: 'passed' },
        { id: '4', name: 'Policy', status: 'pending' },
      ] })
      expect((await fetch(checksRoute, { method: 'POST' })).status).toBe(405)
      expect((await fetch(checksRoute, { headers: { origin: 'https://other.example' } })).status).toBe(403)
      expect((await fetch(checksRoute + '?repository=..')).status).toBe(404)
      cli.configureChecks(pages, 'head-changed')
      const stale = await fetch(checksRoute)
      expect(stale.status).toBe(409)
      expect(await stale.json()).toEqual({ error: 'The pull request head could not be confirmed. Refresh checks and try again.' })
      cli.configureChecks(pages, 'unreadable')
      const unreadable = await fetch(checksRoute)
      expect(unreadable.status).toBe(409)
      expect(await unreadable.text()).not.toContain('Private forge diagnostics')
      cli.configureChecks([])
      expect(await fetch(checksRoute).then(response => response.json())).toMatchObject({ checks: [], head: local })
      expect(readState().posts).toBe(2)
      expect(git(project, 'status', '--porcelain')).toBe('')

      process.chdir(join(import.meta.dir, '../../..'))
      cli.configureChecks(pages)
      const review = host + '/pull-requests'
      const view = await fetch(review)
      expect(view.status).toBe(200)
      expect(view.headers.get('cache-control')).toBe('private, no-store')
      expect(await view.text()).toContain('Review the report')
      expect((await fetch(review, { headers: { origin: 'https://other.example' } })).status).toBe(403)
      expect((await fetch(review, { method: 'POST' })).status).toBe(405)
      const detail = review + '?' + new URLSearchParams({ selectedUrl: url })
      const summary = await fetch(detail).then(response => response.text())
      expect(summary).toContain('Details')
      expect(summary).toMatch(/href="#pr-detail-checks" data-pr-check-rollup data-check-status="failed">1 of 4 failing<\/a>/u)
      expect(summary).toContain('id="pr-detail-checks" tabindex="-1"')
      expect(summary).toContain('Verify the export.')
      expect(summary).toContain('href="/s/' + sessionId + '"')
      const timeline = await fetch(detail + '&tab=timeline').then(response => response.text())
      expect(timeline).toContain('Opened the request')
      expect(timeline).toContain('fixture-reviewer')
      expect(timeline).toContain('<strong>export</strong>')
      expect(timeline).not.toContain('<script>globalThis.__pr_html')
      expect(timeline.indexOf('fixture-reviewer')).toBeLessThan(timeline.indexOf('fixture-approver'))
      const code = await fetch(detail + '&tab=code').then(response => response.text())
      expect(code).toContain('Patch for report.txt')
      expect(code).toContain('+Report fixture')
      expect(code).toContain('0 of 1 viewed on this page')
      expect(code).toContain('aria-label="Viewed report.txt" aria-pressed="false"')
      const lineAnchor = code.match(/id="(file-[a-f0-9]+-R2)"/u)?.[1]
      expect(lineAnchor).toBeDefined()
      const lineLink = new URL(detail + '&tab=code')
      lineLink.searchParams.set('reviewHead', local)
      lineLink.searchParams.set('reviewBase', base)
      lineLink.searchParams.set('reviewLine', lineAnchor!)
      lineLink.searchParams.set('reviewStart', lineAnchor!.replace(/R2$/u, 'L1'))
      const linePage = await fetch(lineLink).then(response => response.text())
      expect(linePage).toMatch(/data-pr-file-patch\s+open/u)
      expect(linePage.match(/data-selected>/gu)).toHaveLength(3)
      expect(linePage).toMatch(/aria-label="After line 2"\s+autofocus aria-current="location"/u)
      const nativeViewedAction = linePage.match(/<form method="post" action="([^"]+)" data-pr-viewed-form/u)?.[1]
      expect(nativeViewedAction).toBeDefined()
      const nativeViewed = await fetch(new URL(nativeViewedAction!.replaceAll('&amp;', '&'), host), {
        method: 'POST', redirect: 'manual',
        headers: { origin: host, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ path: 'report.txt', head: local, viewer: 'fixture-viewer', viewed: 'false' }),
      })
      expect(nativeViewed.status).toBe(303)
      const afterViewed = new URL(nativeViewed.headers.get('location')!, host)
      expect(afterViewed.searchParams.get('reviewLine')).toBe<unknown>(lineAnchor)
      expect(afterViewed.searchParams.get('reviewBase')).toBe(base)
      const restoredRange = await fetch(afterViewed).then(response => response.text())
      expect(restoredRange.match(/data-selected>/gu)).toHaveLength(3)
      expect(restoredRange.match(/\sautofocus(?=[\s>])/gu)).toHaveLength(1)
      lineLink.searchParams.set('reviewHead', '3'.repeat(40))
      const staleLine = await fetch(lineLink).then(response => response.text())
      expect(staleLine).toContain('The pull request comparison changed. Select a line in the current diff.')
      expect(staleLine).not.toContain('aria-current="location"')
      lineLink.searchParams.set('reviewHead', local)
      lineLink.searchParams.set('reviewBase', '3'.repeat(40))
      expect(await fetch(lineLink).then(response => response.text())).toContain('The pull request comparison changed.')
      const profileId = harness.engine.current.workspaces.get(workspaceId)!.profileId
      const viewed = host + '/pull-requests/viewed?' + new URLSearchParams({ selectedUrl: url, profile: String(profileId), sort: 'oldest' })
      const mark = (overrides: Record<string, string> = {}, origin = host) => fetch(viewed, {
        method: 'POST', redirect: 'manual', headers: { origin, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ path: 'report.txt', head: local, viewer: 'fixture-viewer', viewed: 'true', ...overrides }),
      })
      const resultOf = (reply: Response) => new URL(reply.headers.get('location')!, host).searchParams.get('viewedResult')
      expect((await mark({}, 'https://hostile.example')).status).toBe(403)
      expect((await fetch(viewed)).status).toBe(405)
      expect(resultOf(await mark({ head: 'f'.repeat(40) }))).toBe('changed')
      expect(resultOf(await mark({ path: 'not-in-the-request.txt' }))).toBe('changed')
      cli.configureViewed('normal', 'different-viewer')
      expect(resultOf(await mark())).toBe('changed')
      expect(readState().viewedWrites).toBeUndefined()
      cli.configureViewed('denied')
      expect(resultOf(await mark())).toBe('unavailable')
      expect(readState().viewedWrites).toBeUndefined()
      cli.configureViewed('lost-response')
      const updated = await mark()
      expect(updated.status).toBe(303)
      expect(resultOf(updated)).toBe('viewed')
      const location = new URL(updated.headers.get('location')!, host)
      expect(location.searchParams.get('sort')).toBe('oldest')
      expect(location.hash).toStartWith('#file-')
      expect(await fetch(location).then(response => response.text())).toContain('aria-label="Viewed report.txt" aria-pressed="true"')
      expect(resultOf(await mark())).toBe('viewed')
      expect(readState().viewedWrites).toBe(1)
      cli.configureViewed('normal')
      expect(resultOf(await mark({ viewed: 'false' }))).toBe('unviewed')
      expect(readState().fileViewed).toBe(false)
      expect(readState().viewedWrites).toBe(2)
      cli.configureViewed('revised')
      const revisedCode = await fetch(detail + '&tab=code').then(response => response.text())
      expect(revisedCode).toContain('aria-label="Viewed report.txt" aria-pressed="false"')
      expect(revisedCode).toContain('Changed since viewed')
      cli.configureViewed('unreadable')
      const offlineCode = await fetch(detail + '&tab=code').then(response => response.text())
      expect(offlineCode).toContain('Viewed state is unavailable')
      expect(offlineCode).toContain('+Report fixture')
      expect(offlineCode).not.toContain('Private viewed diagnostics')

      cli.configureViewed('normal')
      cli.configureConversations('normal')
      cli.configureCommentPages('normal')
      const inlineCode = await fetch(detail + '&tab=code').then(response => response.text())
      expect(inlineCode.indexOf('+Report fixture')).toBeLessThan(inlineCode.indexOf('Verify the <strong>inline report</strong>'))
      expect(inlineCode).toContain('Line 1 after changes')
      expect(inlineCode).toContain('Line 12 before changes')
      expect(inlineCode).toContain('Previous review location')
      expect(inlineCode).toContain('Conversations outside this file page')
      expect(inlineCode).toContain('removed-earlier.txt')
      expect(inlineCode).toContain('Earlier file discussion')
      expect(inlineCode).toContain(url + '#discussion_r4')
      expect(inlineCode).toContain('Comment minimized on GitHub.')
      expect(inlineCode).toContain('Load more comments')
      expect(inlineCode).not.toContain('<img src=x')
      expect(inlineCode).not.toContain('hidden inline marker')
      expect(inlineCode).not.toContain('Hidden by GitHub')
      expect(inlineCode).not.toContain('https://other.example/unsafe')
      expect(inlineCode).not.toContain('History comment <strong>19</strong>')
      const commentAddress = new URL(viewed.replace('/viewed?', '/comments?'))
      for (const [key, value] of Object.entries({ head: local, viewer: 'fixture-viewer', thread: 'fixture-conversation', after: 'comments:+19' }))
        commentAddress.searchParams.set(key, value)
      const readComments = (values: Record<string, string> = {}, options?: RequestInit) => {
        const target = new URL(commentAddress)
        for (const [key, value] of Object.entries(values)) target.searchParams.set(key, value)
        return fetch(target, options)
      }
      expect((await readComments({ after: '' })).status).toBe(400)
      expect((await readComments({}, { method: 'POST' })).status).toBe(405)
      expect((await readComments({}, { headers: { origin: 'https://other.example' } })).status).toBe(403)
      expect((await readComments({ thread: 'other-conversation' })).status).toBe(409)
      expect((await readComments({ viewer: 'different-viewer' })).status).toBe(409)
      expect((await readComments({ head: '3'.repeat(40) })).status).toBe(409)
      const middleResponse = await readComments()
      expect(middleResponse.status).toBe(200)
      expect(middleResponse.headers.get('cache-control')).toBe('private, no-store')
      const middle = await middleResponse.json()
      expect(middle.comments).toHaveLength(20)
      expect(middle.comments[0].html).toContain('History comment <strong>19</strong>')
      expect(middle.comments[0].html).not.toContain('<script')
      expect(middle.nextComments).toBe('comments:+39')
      const last = await readComments({ after: middle.nextComments }).then(response => response.json())
      expect(last.comments).toHaveLength(5)
      expect(last.comments[4].html).toContain('History comment <strong>43</strong>')
      expect(last.nextComments).toBeNull()
      const hrefWith = (html: string, key: string) => new URL(html.match(new RegExp('href="([^"]*' + key + '=([^"]*))"'))![1]!.replaceAll('&amp;', '&'), host)
      const nextPage = hrefWith(inlineCode, 'commentsAfter')
      const nextPageHtml = await fetch(nextPage).then(response => response.text())
      expect(nextPage.hash).toStartWith('#review-')
      expect(nextPageHtml).toContain('History comment <strong>19</strong>')
      expect(nextPageHtml).not.toContain('Verify the <strong>inline report</strong>')
      expect(nextPageHtml).toContain('Previous comments')
      const previousPage = hrefWith(nextPageHtml, 'commentsBefore')
      const previousPageHtml = await fetch(previousPage).then(response => response.text())
      expect(previousPageHtml).toContain('Verify the <strong>inline report</strong>')
      expect(hrefWith(previousPageHtml, 'commentsAfter').searchParams.get('commentsAfter')).toBe('comments:+19')
      const wrongScope = new URL(nextPage)
      wrongScope.searchParams.set('commentScope', 'different')
      expect(await fetch(wrongScope).then(response => response.text())).toContain('The comment page belongs to a different review.')
      const ambiguous = new URL(nextPage)
      ambiguous.searchParams.set('commentsBefore', '')
      expect(await fetch(ambiguous).then(response => response.text())).toContain('The comment page belongs to a different review.')
      cli.configureCommentPages('stalled')
      expect((await readComments()).status).toBe(503)
      cli.configureCommentPages('unavailable')
      const failedPage = await readComments()
      expect(failedPage.status).toBe(503)
      expect(await failedPage.text()).not.toContain('Private comment page diagnostics')
      cli.configureCommentPages('normal')
      const inlineRoute = viewed.replace('/viewed?', '/conversation?')
      const changeConversation = (overrides: Record<string, string> = {}, accept = 'application/json', origin = host) => fetch(inlineRoute, {
        method: 'POST', redirect: 'manual', headers: { accept, origin, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ thread: 'fixture-conversation', head: local, viewer: 'fixture-viewer', resolved: 'true', ...overrides }),
      })
      expect((await changeConversation({}, 'application/json', 'https://other.example')).status).toBe(403)
      expect((await changeConversation({ thread: 'other-conversation' })).status).toBe(409)
      expect((await changeConversation({ viewer: 'someone-else' })).status).toBe(409)
      expect((await changeConversation({ head: '3'.repeat(40) })).status).toBe(409)
      expect((await changeConversation({ resolved: 'maybe' })).status).toBe(400)
      cli.configureConversations('readonly')
      const cannotResolve = await changeConversation()
      expect(cannotResolve.status).toBe(403)
      expect(await cannotResolve.json()).toMatchObject({ result: 'denied', conversation: { isResolved: false, viewerCanResolve: false } })
      expect(readState().conversationWrites).toBeUndefined()
      cli.configureConversations('lost-response')
      const resolvedThread = await changeConversation()
      expect(resolvedThread.status).toBe(200)
      expect(await resolvedThread.json()).toMatchObject({ result: 'resolved',
        conversation: { isResolved: true, viewerCanResolve: false, viewerCanUnresolve: true } })
      expect((await changeConversation()).status).toBe(200)
      expect(readState().conversationWrites).toBe(1)
      cli.configureConversations('normal')
      const reopenedThread = await changeConversation({ resolved: 'false' }, 'text/html')
      expect(reopenedThread.status).toBe(303)
      const updatedThreadUrl = new URL(reopenedThread.headers.get('location')!, host)
      expect(updatedThreadUrl.searchParams.get('sort')).toBe('oldest')
      expect(updatedThreadUrl.searchParams.get('conversationResult')).toBe('reopened')
      expect(updatedThreadUrl.hash).toStartWith('#review-')
      const reopenedPage = await fetch(updatedThreadUrl).then(response => response.text())
      expect(reopenedPage).toContain('Conversation reopened.')
      expect(reopenedPage).toContain('id="' + updatedThreadUrl.hash.slice(1) + '"')
      expect(readState().conversationWrites).toBe(2)
      expect(readState().conversationResolved).toBe(false)
      cli.configureConversations('unreadable')
      const noDiscussion = await fetch(detail + '&tab=code').then(response => response.text())
      expect(noDiscussion).toContain('Review conversations are unavailable')
      expect(noDiscussion).toContain('+Report fixture')
      expect(noDiscussion).not.toContain('Private conversation diagnostics')
      cli.configureConversations('head-changed')
      expect(await fetch(detail + '&tab=code').then(response => response.text())).toContain('Refresh to load the current files.')
      cli.configureConversations('normal')

      expect(await fetch(review + '?q=missing-title').then(response => response.text())).toContain('No pull requests match these filters.')
      expect(await fetch(review + '?q=the+report').then(response => response.text())).toContain('Review the report')
      expect(await fetch(review + '?selectedUrl=example%2Fprivate%238').then(response => response.text()))
        .toContain('Choose a pull request in a trusted project in this profile.')
      await dispatch('pr-review-other-profile', { type: 'profile.create', name: 'Other profile' })
      const other = derivedId('pr-review-other-profile')
      const otherView = await fetch(detail + '&profile=' + other).then(response => response.text())
      expect(otherView).toContain('Choose a pull request in a trusted project in this profile.')
      expect(otherView).not.toContain('Review the report')
      const crossProfile = host + '/prompt-link/pull-request?' + new URLSearchParams({ pr: url, profile: String(other) })
      expect(await fetch(crossProfile).then(response => response.json())).toEqual({ project: null, canCheckOut: true })
      expect((await fetch(crossProfile + '&workspace=' + workspaceId, { method: 'POST', headers: { 'content-type': 'application/json' } })).status).toBe(409)
      git(project, 'remote', 'add', 'unavailable', 'https://github.com/fixture/unavailable.git')
      const partialList = await fetch(review).then(response => response.text())
      expect(partialList).toContain('Some repositories could not be loaded')
      expect(partialList).toContain('fixture/unavailable')
      expect(partialList).toContain('Review the report')
      git(project, 'remote', 'remove', 'unavailable')

      let replyHost = host
      const replyPath = viewed.replace(host, '').replace('/viewed?', '/reply?')
      const intent = crypto.randomUUID()
      const sendReply = (values: Record<string, string> = {}, accept = 'application/json', origin = replyHost) => fetch(replyHost + replyPath, {
        method: 'POST', redirect: 'manual', headers: { accept, origin, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ thread: 'fixture-conversation', head: local, viewer: 'fixture-viewer',
          intent, body: 'Please check the **new report**.', ...values }),
      })
      expect((await sendReply({}, 'application/json', 'https://other.example')).status).toBe(403)
      expect((await sendReply({ thread: 'other-conversation' })).status).toBe(409)
      expect((await sendReply({ viewer: 'other-viewer' })).status).toBe(409)
      expect((await sendReply({ head: 'e'.repeat(40) })).status).toBe(409)
      expect((await sendReply({ intent: 'not-a-uuid' })).status).toBe(400)
      expect((await sendReply({ body: '   ' })).status).toBe(422)
      cli.configureReplies('denied')
      const deniedReply = await sendReply({ body: 'Keep <strong>my draft</strong>.' }, 'text/html')
      expect(deniedReply.status).toBe(403)
      const deniedDraft = await deniedReply.text()
      expect(deniedDraft).toContain('This GitHub account cannot reply to the conversation.')
      expect(deniedDraft).toContain('Keep &lt;strong&gt;my draft&lt;/strong&gt;.')
      expect(readState().replyRequests).toBeUndefined()
      cli.configureReplies('unconfirmed')
      const unknownReply = await sendReply()
      expect(unknownReply.status).toBe(202)
      expect(await unknownReply.json()).toMatchObject({ result: 'pending' })
      expect(readState().replyRequests).toBe(1)
      expect((await sendReply({ body: 'Different text under the same receipt.' })).status).toBe(409)
      expect((await sendReply()).status).toBe(202)
      expect(readState().replyRequests).toBe(1)

      const reviewPath = viewed.replace(host, '').replace('/viewed?', '/review?')
      const start = lineAnchor!.replace(/R2$/u, 'R1')
      const rangedComment = { path: 'report.txt', page: 1, line: lineAnchor!, start, body: 'Check this **report range**.' }
      const removedLine = lineAnchor!.replace(/R2$/u, 'L20')
      const removedComment = { path: 'report.txt', page: 1, line: removedLine, start: removedLine, body: 'The removal is intentional.' }
      const reviewInput = { intent: crypto.randomUUID(), head: local, base, viewer: 'fixture-viewer', verdict: 'COMMENT',
        summary: 'Review **summary**.', drafts: JSON.stringify([rangedComment, removedComment]) }
      const sendReview = (values: Record<string, string> = {}, origin = replyHost) => fetch(replyHost + reviewPath, {
        method: 'POST', headers: { origin, 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({ ...reviewInput, ...values }),
      })
      expect((await fetch(replyHost + reviewPath)).status).toBe(405)
      expect((await sendReview({}, 'https://other.example')).status).toBe(403)
      expect((await sendReview({ verdict: 'APPROVE' })).status).toBe(403)
      expect((await sendReview({ viewer: 'other-account' })).status).toBe(409)
      expect((await sendReview({ head: 'a'.repeat(40) })).status).toBe(409)
      expect((await sendReview({ base: 'a'.repeat(40) })).status).toBe(409)
      expect((await sendReview({ drafts: JSON.stringify([{ ...rangedComment, start: removedLine }]) })).status).toBe(409)
      expect((await sendReview({ drafts: JSON.stringify([{ ...rangedComment, path: 'outside.txt' }]) })).status).toBe(409)
      expect((await sendReview({ summary: '', drafts: '[]' })).status).toBe(400)
      expect(readState().reviewRequests ?? 0).toBe(0)
      cli.configureInlineReviews('unconfirmed')
      const pendingReview = await sendReview()
      expect(pendingReview.status).toBe(202)
      expect(await pendingReview.json()).toMatchObject({ result: 'pending' })
      expect((await sendReview({ summary: 'Edit a submitted intent.' })).status).toBe(409)
      expect((await sendReview()).status).toBe(202)
      expect(readState().reviewRequests).toBe(1)

      harness.stop()
      harness = await serve({ port: 0, databasePath: join(dir, 'test.sqlite') })
      replyHost = 'http://127.0.0.1:' + harness.server.port
      expect(harness.engine.current.sessions.get(sessionId)?.linkedPullRequests).toEqual(links)
      const result = await fetch(replyHost + '/prompt-link/pull-request?pr=fixture/notebook/1')
      expect(await result.json()).toEqual({ sessionId })
      cli.configureReplies('normal')
      expect((await sendReply()).status).toBe(202)
      expect(readState().replyRequests).toBe(1)
      cli.revealReply()
      const recovered = await sendReply()
      expect(recovered.status).toBe(200)
      expect(await recovered.json()).toMatchObject({ result: 'posted', comment: { html: '<p>Please check the <strong>new report</strong>.</p>\n' } })
      expect(readState().replyRequests).toBe(1)
      cli.configureReplies('lost-response')
      const secondIntent = crypto.randomUUID()
      const nativeReply = await sendReply({ intent: secondIntent, body: 'Check the appendix.' }, 'text/html')
      expect(nativeReply.status).toBe(303)
      const replyLocation = new URL(nativeReply.headers.get('location')!, replyHost)
      expect(replyLocation.hash).toStartWith('#review-')
      expect(replyLocation.searchParams.get('sort')).toBe('oldest')
      expect(replyLocation.searchParams.get('replyResult')).toBe('posted')
      expect(replyLocation.searchParams.get('commentsLatest')).toBe('1')
      const nativePage = await fetch(replyLocation).then(response => response.text())
      expect(nativePage).toContain('Check the appendix.')
      expect(nativePage).toContain('Reply posted.')
      expect(nativePage).toContain('Previous comments')
      expect(nativePage).not.toContain('harness:review-reply:')
      expect(readState().replyRequests).toBe(2)
      cli.configureReplies('normal')
      const sharedReply = { intent: crypto.randomUUID(), body: 'One reply from simultaneous clients.' }
      const simultaneous = await Promise.all([sendReply(sharedReply), sendReply(sharedReply)])
      expect(simultaneous.every(response => [200, 202].includes(response.status))).toBe(true)
      expect((await sendReply(sharedReply)).status).toBe(200)
      expect(readState().replyRequests).toBe(3)
      expect((await sendReview()).status).toBe(202)
      expect(readState().reviewRequests).toBe(1)
      cli.revealInlineReview()
      const confirmedReview = await sendReview()
      expect(confirmedReview.status).toBe(200)
      const confirmedLocation = new URL((await confirmedReview.json()).location, replyHost)
      expect(confirmedLocation.searchParams.get('reviewResult')).toBe('posted')
      const postedReview = await fetch(confirmedLocation).then(response => response.text())
      expect(postedReview).toContain('Review submitted to GitHub.')
      expect(postedReview).toContain('Check this <strong>report range</strong>.')
      expect(postedReview).toContain('The removal is intentional.')
      const reviewedTimeline = new URL(confirmedLocation)
      reviewedTimeline.searchParams.set('tab', 'timeline')
      const postedTimeline = await fetch(reviewedTimeline).then(response => response.text())
      expect(postedTimeline).toContain('Review <strong>summary</strong>.')
      expect(postedTimeline).not.toContain('harness:pr-review:')
      expect(readState().inlineReviews).toMatchObject([{ commit_id: local, event: 'COMMENT', comments: [
        { path: 'report.txt', body: rangedComment.body, line: 2, side: 'RIGHT', start_line: 1, start_side: 'RIGHT' },
        { path: 'report.txt', body: removedComment.body, line: 20, side: 'LEFT' },
      ] }])
      expect(readState().inlineReviews[0].comments[1].start_line).toBeUndefined()
      expect(readState().reviewRequests).toBe(1)
      const approved = { intent: crypto.randomUUID(), verdict: 'APPROVE', summary: '', drafts: '[]' }
      cli.configureInlineReviews('denied', false)
      const deniedReview = await sendReview(approved)
      expect(deniedReview.status).toBe(403)
      expect(await deniedReview.text()).not.toContain('Private review diagnostics')
      cli.configureInlineReviews('invalid', false)
      expect((await sendReview(approved)).status).toBe(422)
      cli.configureInlineReviews('lost-response', false)
      const reviewRequests = await Promise.all([sendReview(approved), sendReview(approved)])
      expect(reviewRequests.every(response => [200, 202].includes(response.status))).toBe(true)
      expect((await sendReview(approved)).status).toBe(200)
      expect(readState().reviewRequests).toBe(4)
      expect(readState().inlineReviews[1].state).toBe('APPROVED')

      const lifecycleView = () => replyHost + '/pull-requests?' + new URLSearchParams({
        selectedUrl: url, profile: String(profileId), sort: 'oldest', tab: 'code', detailPage: '1',
        reviewHead: local, reviewBase: base, reviewLine: lineAnchor!,
      })
      const lifecycleForm = () => pullRequestLifecycleForm(lifecycleView())
      const changeLifecycle = (form: Awaited<ReturnType<typeof lifecycleForm>>, action: string, overrides: Record<string, string> = {},
        accept = 'application/json', origin = replyHost) => fetch(new URL(form.endpoint.pathname + form.endpoint.search, replyHost), {
        method: 'POST', redirect: 'manual', headers: { accept, origin, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ ...form.values, action, ...overrides }),
      })
      const draftForm = await lifecycleForm()
      expect(draftForm.html).toContain('Ready for review')
      expect(draftForm.html).toContain('Confirm close')
      expect((await fetch(draftForm.endpoint)).status).toBe(405)
      expect((await changeLifecycle(draftForm, 'ready', {}, 'application/json', 'https://other.example')).status).toBe(403)
      expect((await changeLifecycle(draftForm, 'destroy')).status).toBe(400)
      expect((await changeLifecycle(draftForm, 'ready', { base: 'd'.repeat(40) })).status).toBe(409)
      expect((await changeLifecycle(draftForm, 'ready', { viewer: 'other-account' })).status).toBe(409)
      expect((await changeLifecycle(draftForm, 'draft')).status).toBe(409)
      cli.configureLifecycle('readonly')
      expect((await fetch(lifecycleView()).then(response => response.text()))).not.toContain('aria-label="Pull request actions"')
      expect((await changeLifecycle(draftForm, 'ready')).status).toBe(403)
      cli.configureLifecycle('archived')
      expect((await changeLifecycle(draftForm, 'ready')).status).toBe(403)
      cli.configureLifecycle('denied')
      const deniedLifecycle = await changeLifecycle(draftForm, 'ready')
      expect(deniedLifecycle.status).toBe(403)
      expect(await deniedLifecycle.text()).not.toContain('Private lifecycle diagnostics')
      expect(readState().lifecycleWrites ?? 0).toBe(0)
      cli.configureLifecycle('lost-response')
      const ready = await changeLifecycle(draftForm, 'ready', {}, 'text/html')
      expect(ready.status).toBe(303)
      const readyLocation = new URL(ready.headers.get('location')!, replyHost)
      expect(readyLocation.searchParams.get('tab')).toBe('code')
      expect(readyLocation.searchParams.get('reviewLine')).toBe<unknown>(lineAnchor)
      expect(readyLocation.searchParams.get('sort')).toBe('oldest')
      expect(await fetch(readyLocation).then(response => response.text())).toContain('Pull request is ready for review.')
      expect((await changeLifecycle(draftForm, 'ready', { intent: crypto.randomUUID() })).status).toBe(409)
      expect((await changeLifecycle(draftForm, 'ready')).status).toBe(200)
      expect(readState().lifecycleWrites).toBe(1)
      const openForm = await lifecycleForm()
      expect(openForm.html).toContain('Convert to draft')
      cli.configureLifecycle('refused')
      expect((await changeLifecycle(openForm, 'draft')).status).toBe(422)
      cli.configureLifecycle('normal')
      expect((await changeLifecycle(openForm, 'draft')).status).toBe(200)
      const closeForm = await lifecycleForm()
      cli.configureLifecycle('unconfirmed')
      const delayedClose = await changeLifecycle(closeForm, 'close', {}, 'text/html')
      expect(delayedClose.status).toBe(202)
      expect(await delayedClose.text()).toContain('Check GitHub again')
      expect(readState().lifecycleWrites).toBe(3)
      harness.stop()
      harness = await serve({ port: 0, databasePath: join(dir, 'test.sqlite') })
      replyHost = 'http://127.0.0.1:' + harness.server.port
      expect((await changeLifecycle(closeForm, 'close')).status).toBe(202)
      cli.revealLifecycle()
      expect((await changeLifecycle(closeForm, 'close')).status).toBe(200)
      const closedForm = await lifecycleForm()
      expect(closedForm.html).toContain('Reopen pull request')
      expect(closedForm.html).not.toContain('Confirm close')
      cli.configureLifecycle('normal')
      const reopened = await Promise.all([changeLifecycle(closedForm, 'reopen'), changeLifecycle(closedForm, 'reopen')])
      expect(reopened.every(response => [200, 409].includes(response.status))).toBe(true)
      expect((await changeLifecycle(closedForm, 'reopen')).status).toBe(200)
      const earlierClose = await changeLifecycle(closeForm, 'close')
      expect(earlierClose.status).toBe(200)
      expect(await earlierClose.json()).toMatchObject({ message: 'GitHub already confirmed the earlier update.' })
      expect(readState().lifecycleWrites).toBe(4)
      expect(readState().pulls[0].state).toBe('open')
    }
    finally {
      process.chdir(previousCwd)
      if (path === undefined) delete process.env.PATH
      else process.env.PATH = path
    }
  }, 60_000)

  it.skipIf(process.platform === 'win32')('confirms authorized GitHub merges, queue changes, and interrupted writes', async () => {
    const { project, cli, local, url, readState } = seedPullRequestLifecycle('Merge the reviewed report', true)
    const path = process.env.PATH
    const previousCwd = process.cwd()
    process.env.PATH = cli.bin + delimiter + path
    try {
      process.chdir(join(import.meta.dir, '../../..'))
      await harness.engine.dispatch({ id: 'pr-merge-project', at: Date.now(),
        command: { type: 'workspace.register', path: realpathSync(project), trusted: true } })
      let replyHost = 'http://127.0.0.1:' + port
      const lifecycleView = () => replyHost + '/pull-requests?' + new URLSearchParams({ selectedUrl: url })
      const lifecycleForm = () => pullRequestLifecycleForm(lifecycleView())
      const changeLifecycle = (form: Awaited<ReturnType<typeof lifecycleForm>>, action: string, overrides: Record<string, string> = {},
        accept = 'application/json') => fetch(new URL(form.endpoint.pathname + form.endpoint.search, replyHost), {
        method: 'POST', redirect: 'manual', headers: { accept, origin: replyHost, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ ...form.values, action, ...overrides }),
      })
      cli.configureMerge('ready')
      const readyToMerge = await lifecycleForm()
      expect(readyToMerge.html).not.toContain('data-pr-merge-trigger')
      expect((await changeLifecycle(readyToMerge, 'merge', { method: 'SQUASH' })).status).toBe(409)
      expect((await changeLifecycle(readyToMerge, 'ready')).status).toBe(200)
      cli.configureMerge('readonly')
      const reader = await lifecycleForm()
      expect(reader.html).not.toContain('data-pr-merge-trigger')
      expect((await changeLifecycle(reader, 'merge', { method: 'SQUASH' })).status).toBe(403)
      cli.configureMerge('blocked', ['SQUASH'])
      const blocked = await lifecycleForm()
      expect(blocked.html).toContain('Enable auto-merge')
      expect(blocked.html).not.toContain('Rebase and merge')
      expect((await changeLifecycle(blocked, 'merge', { method: 'SQUASH' })).status).toBe(409)
      expect((await changeLifecycle(blocked, 'enable-auto-merge', { method: 'REBASE' })).status).toBe(409)
      expect((await changeLifecycle(blocked, 'enable-auto-merge', { method: 'SQUASH' })).status).toBe(200)
      const auto = await lifecycleForm()
      expect(auto.html).toContain('Auto-merge enabled')
      expect((await changeLifecycle(auto, 'disable-auto-merge')).status).toBe(200)
      cli.configureMerge('queue')
      const queue = await lifecycleForm()
      expect(queue.html).toContain('Join merge queue')
      expect((await changeLifecycle(queue, 'merge', { method: 'SQUASH' })).status).toBe(409)
      expect((await changeLifecycle(queue, 'enqueue')).status).toBe(200)
      const queued = await lifecycleForm()
      expect(queued.html).toContain('In merge queue')
      expect((await changeLifecycle(queued, 'dequeue')).status).toBe(200)
      cli.configureMerge('ready')
      const merge = await lifecycleForm()
      expect(merge.html).toContain('Squash and merge')
      expect((await changeLifecycle(merge, 'merge')).status).toBe(400)
      expect((await changeLifecycle(merge, 'merge', { method: 'SQUASH', baseBranch: 'other-branch' })).status).toBe(409)
      expect((await changeLifecycle(merge, 'merge', { method: 'SQUASH', base: 'd'.repeat(40) })).status).toBe(409)
      expect((await changeLifecycle(merge, 'merge', { method: 'SQUASH', head: 'd'.repeat(40) })).status).toBe(409)
      cli.configureLifecycle('unconfirmed')
      const delayedMerge = await changeLifecycle(merge, 'merge', { method: 'SQUASH' }, 'text/html')
      expect(delayedMerge.status).toBe(202)
      expect(await delayedMerge.text()).toContain('name="method" value="SQUASH"')
      harness.stop()
      harness = await serve({ port: 0, databasePath: join(dir, 'test.sqlite') })
      replyHost = 'http://127.0.0.1:' + harness.server.port
      expect((await changeLifecycle(merge, 'merge', { method: 'REBASE' })).status).toBe(409)
      cli.revealLifecycle()
      const merged = await changeLifecycle(merge, 'merge', { method: 'SQUASH' })
      expect(merged.status).toBe(200)
      expect(await merged.json()).toMatchObject({ message: 'Pull request merged.' })
      expect((await changeLifecycle(merge, 'merge', { method: 'SQUASH' })).status).toBe(200)
      const mergedView = await fetch(lifecycleView()).then(response => response.text())
      expect(mergedView).toContain('data-pr-state="Merged"')
      expect(mergedView).not.toContain('aria-label="Pull request actions"')
      expect(readState().mergeWrites).toEqual([
        { mutation: 'enablePullRequestAutoMerge', input: { pullRequestId: 'fixture-pull-1', expectedHeadOid: local, mergeMethod: 'SQUASH' } },
        { mutation: 'disablePullRequestAutoMerge', input: { pullRequestId: 'fixture-pull-1' } },
        { mutation: 'enqueuePullRequest', input: { pullRequestId: 'fixture-pull-1', expectedHeadOid: local } },
        { mutation: 'dequeuePullRequest', input: { id: 'fixture-pull-1' } },
        { mutation: 'mergePullRequest', input: { pullRequestId: 'fixture-pull-1', expectedHeadOid: local, mergeMethod: 'SQUASH' } },
      ])
    }
    finally {
      process.chdir(previousCwd)
      if (path === undefined) delete process.env.PATH
      else process.env.PATH = path
    }
  }, 60_000)

  it.skipIf(process.platform === 'win32')('updates a behind GitHub branch once and refreshes the reviewed head', async () => {
    const { project, cli, local, base, url, readState } = seedPullRequestLifecycle('Update the report branch', false)
    const path = process.env.PATH
    const previousCwd = process.cwd()
    process.env.PATH = cli.bin + delimiter + path
    try {
      process.chdir(join(import.meta.dir, '../../..'))
      await harness.engine.dispatch({ id: 'pr-update-project', at: Date.now(),
        command: { type: 'workspace.register', path: realpathSync(project), trusted: true } })
      let host = 'http://127.0.0.1:' + port
      const readForm = () => pullRequestLifecycleForm(host + '/pull-requests?' + new URLSearchParams({ selectedUrl: url, sort: 'oldest' }))
      const update = (form: Awaited<ReturnType<typeof readForm>>, overrides: Record<string, string> = {}, accept = 'application/json') => {
        const endpoint = new URL(form.endpoint.pathname + form.endpoint.search, host)
        if (accept === 'text/html') {
          endpoint.searchParams.set('tab', 'code')
          endpoint.searchParams.set('reviewHead', local)
          endpoint.searchParams.set('reviewBase', base)
          endpoint.searchParams.set('reviewLine', 'old-review-range')
        }
        return fetch(endpoint, {
          method: 'POST', redirect: 'manual', headers: { accept, origin: host, 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ ...form.values, action: 'update-branch', method: 'REBASE', ...overrides }),
        })
      }
      cli.configureBranchUpdate(2, 'readonly')
      const reader = await readForm()
      expect(reader.html).toContain('2 commits behind')
      expect(reader.html).not.toContain('data-pr-branch-update-trigger')
      expect((await update(reader)).status).toBe(403)
      cli.configureBranchUpdate(2, 'conflict')
      expect((await readForm()).html).not.toContain('commits behind')
      cli.configureBranchUpdate(2, 'missing-ref')
      expect((await readForm()).html).toContain('Convert to draft')
      cli.configureBranchUpdate(1)
      const form = await readForm()
      expect(form.html).toContain('1 commit behind')
      expect(form.html).toContain('Update with merge')
      expect(form.html).toContain('Update with rebase')
      expect((await update(form, { method: 'SQUASH' })).status).toBe(400)
      expect((await update(form, { head: 'e'.repeat(40) })).status).toBe(409)
      expect((await update(form, { baseBranch: 'stale-base' })).status).toBe(409)
      expect((await update(form, { base: 'e'.repeat(40) })).status).toBe(409)
      cli.configureLifecycle('unconfirmed')
      const pending = await update(form)
      expect(pending.status).toBe(202)
      const refreshedForm = await readForm()
      expect(refreshedForm.values.intent).not.toBe(form.values.intent)
      expect((await update(refreshedForm)).status).toBe(202)
      expect((await update(refreshedForm, { method: 'MERGE' })).status).toBe(409)
      harness.stop()
      harness = await serve({ port: 0, databasePath: join(dir, 'test.sqlite') })
      host = 'http://127.0.0.1:' + harness.server.port
      expect((await update(form)).status).toBe(202)
      cli.revealLifecycle()
      const updated = await update(form, {}, 'text/html')
      expect(updated.status).toBe(303)
      const location = new URL(updated.headers.get('location')!, host)
      expect(location.searchParams.get('tab')).toBe('code')
      expect(location.searchParams.get('sort')).toBe('oldest')
      expect(location.searchParams.has('reviewLine')).toBe(false)
      expect((await update(form)).status).toBe(200)
      const latest = await readForm()
      expect(latest.html).toContain('ffffffff')
      expect(latest.html).not.toContain('data-pr-branch-update-trigger')
      expect(readState().branchWrites).toEqual([{ pullRequestId: 'fixture-pull-1', expectedHeadOid: local, updateMethod: 'REBASE' }])
    }
    finally {
      process.chdir(previousCwd)
      if (path === undefined) delete process.env.PATH
      else process.env.PATH = path
    }
  }, 60_000)

  it.skipIf(process.platform === 'win32')('recovers a GitHub revert PR after restart using the original actor and intent', async () => {
    const { project, cli, local, base, url, readState } = seedPullRequestLifecycle('Review the report changes', false)
    const fixture = readState()
    Object.assign(fixture.pulls[0], { state: 'closed', merged_at: '2026-11-01T18:00:00Z' })
    writeFileSync(cli.state, JSON.stringify(fixture))
    const path = process.env.PATH
    const previousCwd = process.cwd()
    process.env.PATH = cli.bin + delimiter + path
    try {
      process.chdir(join(import.meta.dir, '../../..'))
      await harness.engine.dispatch({ id: 'pr-revert-project', at: Date.now(),
        command: { type: 'workspace.register', path: realpathSync(project), trusted: true } })
      let host = 'http://127.0.0.1:' + port
      const summary = () => host + '/pull-requests?' + new URLSearchParams({ state: 'merged', selectedUrl: url })
      const readForm = () => pullRequestLifecycleForm(summary())
      const revert = (form: Awaited<ReturnType<typeof readForm>>, overrides: Record<string, string> = {}, accept = 'application/json') =>
        fetch(new URL(form.endpoint.pathname + form.endpoint.search, host), {
          method: 'POST', redirect: 'manual', headers: { accept, origin: host, 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ ...form.values, action: 'revert', ...overrides }),
        })
      cli.configureRevert('normal')
      cli.configureMerge('ready')
      const form = await readForm()
      expect(form.html).toContain('Open a revert pull request?')
      expect(form.html).toContain('to reverse #1')
      expect((await revert(form, { base: 'e'.repeat(40) })).status).toBe(409)
      expect((await revert(form, { baseBranch: 'another-branch' })).status).toBe(409)
      expect((await revert(form, { revision: 'c'.repeat(64) })).status).toBe(409)
      cli.configureMerge('readonly')
      expect(await fetch(summary()).then(response => response.text())).not.toContain('data-pr-revert-trigger')
      expect((await revert(form)).status).toBe(403)
      cli.configureMerge('ready')
      cli.configureRevert('denied')
      const denied = await revert(form)
      expect(denied.status).toBe(403)
      expect(await denied.text()).not.toContain('Private revert')
      cli.configureRevert('unavailable')
      expect((await revert(form)).status).toBe(503)
      expect(readState().revertWrites).toBeUndefined()
      cli.configureRevert('unconfirmed')
      expect((await revert(form)).status).toBe(202)
      const refreshed = await readForm()
      expect(refreshed.values.intent).not.toBe(form.values.intent)
      expect((await revert(refreshed)).status).toBe(202)
      harness.stop()
      harness = await serve({ port: 0, databasePath: join(dir, 'test.sqlite') })
      host = 'http://127.0.0.1:' + harness.server.port
      cli.configureRevert('wrong-author')
      expect((await revert(form)).status).toBe(202)
      cli.configureRevert('paged')
      const recovered = await revert(form, {}, 'text/html')
      expect(recovered.status).toBe(303)
      const location = new URL(recovered.headers.get('location')!, host)
      expect(location.searchParams.get('selectedUrl')).toBe(url.replace(/1$/u, '2'))
      expect(location.searchParams.get('state')).toBe('open')
      const html = await fetch(location).then(response => response.text())
      expect(html).toContain('Revert pull request opened on GitHub.')
      expect(html).toContain('data-pr-state="Open"')
      expect((await revert(await readForm())).status).toBe(200)
      expect(readState().revertWrites).toHaveLength(1)
      expect(readState().pulls[0]).toMatchObject({ state: 'closed', head: { sha: local }, base: { sha: base } })
    }
    finally {
      process.chdir(previousCwd)
      if (path === undefined) delete process.env.PATH
      else process.env.PATH = path
    }
  }, 30_000)

  it.skipIf(process.platform === 'win32')('deletes only the reviewed GitHub source ref and recovers a lost reply without deleting a recreated branch', async () => {
    const { project, cli, local, base, url, readState } = seedPullRequestLifecycle('Review the report changes', false)
    const setPull = (properties: object) => {
      const fixture = readState()
      Object.assign(fixture.pulls[0], properties)
      writeFileSync(cli.state, JSON.stringify(fixture))
    }
    setPull({ state: 'closed' })
    cli.configureBranchDeletion({ repository: 'fixture-fork/notebook' })
    const path = process.env.PATH
    const previousCwd = process.cwd()
    process.env.PATH = cli.bin + delimiter + path
    try {
      process.chdir(join(import.meta.dir, '../../..'))
      await harness.engine.dispatch({ id: 'pr-delete-branch-project', at: Date.now(),
        command: { type: 'workspace.register', path: realpathSync(project), trusted: true } })
      let host = 'http://127.0.0.1:' + port
      const summary = () => host + '/pull-requests?' + new URLSearchParams({ state: 'closed', selectedUrl: url })
      const readForm = () => pullRequestLifecycleForm(summary(), 'pr-delete-branch-title')
      const remove = (form: Awaited<ReturnType<typeof readForm>>, overrides: Record<string, string> = {}, accept = 'application/json') =>
        fetch(new URL(form.endpoint.pathname + form.endpoint.search, host), {
          method: 'POST', redirect: 'manual', headers: { accept, origin: host, 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ ...form.values, action: 'delete-branch', ...overrides }),
        })
      const hidden = async () => expect(await fetch(summary()).then(response => response.text())).not.toContain('data-pr-delete-branch-trigger')
      const form = await readForm()
      expect(form.html).toContain('Remove <code>report</code> from <strong>fixture-fork/notebook</strong> on GitHub.')
      expect(form.values.sourceRepositoryId).toBe('fixture-repo:fixture-fork/notebook')
      expect((await remove(form, { sourceRepositoryId: 'fixture-repo:fixture/notebook' })).status).toBe(409)
      expect((await remove(form, { sourceBranch: 'another-branch' })).status).toBe(409)
      expect((await remove(form, { base: 'c'.repeat(40) })).status).toBe(409)
      expect((await remove(form, { viewer: 'another-viewer' })).status).toBe(409)
      setPull({ state: 'open' })
      await hidden()
      expect((await remove(form)).status).toBe(409)
      setPull({ state: 'closed' })
      cli.configureBranchDeletion({ mode: 'readonly' })
      await hidden()
      expect((await remove(form)).status).toBe(403)
      cli.configureBranchDeletion({ mode: 'normal', defaultBranch: 'report' })
      await hidden()
      expect((await remove(form)).status).toBe(403)
      cli.configureBranchDeletion({ defaultBranch: 'main', protected: true })
      await hidden()
      expect((await remove(form)).status).toBe(409)
      cli.configureBranchDeletion({ protected: false, stacked: true })
      await hidden()
      expect((await remove(form)).status).toBe(409)
      cli.configureBranchDeletion({ stacked: false, target: 'e'.repeat(40) })
      const moved = await remove(form)
      expect(moved.status).toBe(409)
      expect(await moved.json()).toMatchObject({ result: 'branch-changed' })
      cli.configureBranchDeletion({ target: local, mode: 'denied' })
      const denied = await remove(form)
      expect(denied.status).toBe(403)
      expect(await denied.text()).not.toContain('Private branch deletion')
      expect(readState().deleteBranchWrites).toBeUndefined()

      cli.configureBranchDeletion({ mode: 'lost-response' })
      const pending = await remove(form, {}, 'text/html')
      expect(pending.status).toBe(202)
      expect(await pending.text()).toContain('Check GitHub again')
      harness.stop()
      harness = await serve({ port: 0, databasePath: join(dir, 'test.sqlite') })
      host = 'http://127.0.0.1:' + harness.server.port
      cli.configureBranchDeletion({ mode: 'normal' })
      const recovered = await remove(form, {}, 'text/html')
      expect(recovered.status).toBe(303)
      expect(recovered.headers.get('location')).toContain('lifecycleResult=delete-branch')
      await hidden()
      cli.configureBranchDeletion({ target: local })
      expect(await (await remove(await readForm())).json()).toMatchObject({ message: 'GitHub already confirmed the earlier update.' })
      expect(readState().branchDeletion.target).toBe(local)
      expect(readState().deleteBranchWrites).toEqual([{ repositoryId: 'fixture-repo:fixture-fork/notebook', clientMutationId: expect.any(String),
        refUpdates: [{ name: 'refs/heads/report', beforeOid: local, afterOid: '0'.repeat(40) }] }])

      const newHead = 'f'.repeat(40)
      setPull({ merged_at: '2026-11-01T18:00:00Z', head: { sha: newHead, ref: 'report' } })
      cli.configureBranchDeletion({ target: newHead, mode: 'moved-on-write' })
      const revised = await readForm()
      const racing = await remove(revised)
      expect(racing.status).toBe(409)
      expect(await racing.json()).toMatchObject({ result: 'branch-changed' })
      expect(readState().branchDeletion.target).toBe('e'.repeat(40))
      expect((await remove(revised)).status).toBe(409)
      expect(readState().deleteBranchWrites).toHaveLength(2)
      expect(readState().pulls[0]).toMatchObject({ state: 'closed', head: { sha: newHead }, base: { ref: 'main', sha: base } })
    }
    finally {
      process.chdir(previousCwd)
      if (path === undefined) delete process.env.PATH
      else process.env.PATH = path
    }
  }, 30_000)

  it('reviews uncommitted changes, branch comparisons, and commits without altering the working tree or index', async () => {
    const project = join(dir, 'review')
    mkdirSync(project)
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(['git', ...args], { cwd: project })
      expect(result.exitCode).toBe(0)
      return result.stdout.toString().trim()
    }
    git('init', '-qb', 'main')
    git('config', 'user.name', 'Fixture')
    git('config', 'user.email', 'fixture@example.invalid')
    await Bun.write(join(project, 'ledger.txt'), 'Ledger\n')
    await Bun.write(join(project, '.gitignore'), '\\[ignored\\].txt\n')
    git('add', '--all')
    git('commit', '-qm', 'Initial ledger')
    const root = git('rev-parse', 'HEAD')
    git('switch', '-qc', 'review/ledger')
    await Bun.write(join(project, 'ledger.txt'), 'Ledger\nCommitted\n')
    git('commit', '-qam', 'Commit ledger')
    const head = git('rev-parse', 'HEAD')
    await Bun.write(join(project, 'ledger.txt'), 'Ledger\nCommitted\nStaged\n')
    git('add', '--', 'ledger.txt')
    await Bun.write(join(project, 'ledger.txt'), 'Ledger\nCommitted\nStaged\nUnstaged\n')
    await Bun.write(join(project, '[new].txt'), 'Untracked\n')
    await Bun.write(join(project, '[ignored].txt'), 'Ignored\n')
    const staged = git('diff', '--cached', '--numstat')
    const dispatch = (id: string, command: Parameters<typeof harness.engine.dispatch>[0]['command']) =>
      harness.engine.dispatch({ id, at: Date.now(), command })
    await dispatch('review-profile', { type: 'profile.create', name: 'Review fixture' })
    const workspaceId = derivedId('review-workspace')
    await dispatch('review-workspace', { type: 'workspace.add', profileId: derivedId('review-profile'), path: project })
    await dispatch('review-trust', { type: 'workspace.trust', workspaceId, trusted: true })
    await dispatch('review-session', { type: 'session.create', workspaceId, driverKind: 'claude' })
    const route = `http://127.0.0.1:${port}/s/${derivedId('review-session')}/diff`
    expect((await fetch(route + '/options', { headers: { origin: 'https://isolated.invalid' } })).status).toBe(403)
    const options = await (await fetch(route + '/options')).json()
    expect(options).toMatchObject({ base: 'refs/heads/main', commits: [{ sha: head, subject: 'Commit ledger' }] })
    expect(options.branches.map((branch: { ref: string }) => branch.ref)).toEqual(['refs/heads/main', 'refs/heads/review/ledger'])
    const read = async (comparison: string, target?: string) => {
      const params = new URLSearchParams({ comparison, ...(target ? { target } : {}) })
      return (await fetch(route + '?' + params)).json()
    }
    const dirty = await read('uncommitted')
    expect(dirty.files).toEqual([
      { path: '[new].txt', status: 'added', insertions: 1, deletions: 0 },
      { path: 'ledger.txt', status: 'modified', insertions: 2, deletions: 0 },
    ])
    expect(dirty.patch).toContain('+Staged\n+Unstaged')
    const branch = await read('branch', 'refs/heads/main')
    expect(branch).toMatchObject({ scope: 'branch', comparisonLabel: 'main' })
    expect(branch.patch).toContain('+Committed\n+Staged\n+Unstaged')
    expect(branch.patch).not.toContain('Ignored')
    expect((await fetch(`${route}?comparison=branch&knownRevision=${branch.revision}`)).status).toBe(204)
    await Bun.write(join(project, 'ledger.txt'), 'Ledger\nCommitted\nStaged\nRefreshed without a commit\n')
    const refreshed = await fetch(`${route}?comparison=branch&knownRevision=${branch.revision}`)
    expect(refreshed.status).toBe(200)
    expect((await refreshed.json()).patch).toContain('+Refreshed without a commit')
    await Bun.write(join(project, 'ledger.txt'), 'Ledger\nCommitted\nStaged\nUnstaged\n')
    expect((await read('branch', 'refs/heads/main~1')).error).toContain('unavailable')
    const commit = await read('commit', head)
    expect(commit.files).toEqual([{ path: 'ledger.txt', status: 'modified', insertions: 1, deletions: 0 }])
    expect(commit.patch).not.toContain('Unstaged')
    expect((await read('commit', root)).patch).toContain('+Ledger')
    expect((await read('commit', 'not-a-hash')).error).toContain('unavailable')
    const oldBlob = git('rev-parse', `${root}:ledger.txt`)
    const context = new URLSearchParams({ file: 'ledger.txt', object: oldBlob, comparison: 'commit', target: head })
    expect((await fetch(`${route}/context?${context}`, { headers: { origin: 'https://isolated.invalid' } })).status).toBe(403)
    const contextResult = await fetch(`${route}/context?${context}`)
    expect(contextResult.headers.get('cache-control')).toBe('private, no-store')
    expect(await contextResult.json()).toEqual({ text: 'Ledger\n' })
    context.set('object', git('rev-parse', `${head}:ledger.txt`))
    expect((await fetch(`${route}/context?${context}`)).status).toBe(409)
    context.set('file', '../ledger.txt')
    expect((await fetch(`${route}/context?${context}`)).status).toBe(404)
    expect(git('diff', '--cached', '--numstat')).toBe(staged)
    expect(await Bun.file(join(project, 'ledger.txt')).text()).toBe('Ledger\nCommitted\nStaged\nUnstaged\n')

    const subdir = join(project, 'subfolder')
    mkdirSync(subdir)
    await dispatch('review-subfolder', { type: 'workspace.add', profileId: derivedId('review-profile'), path: subdir })
    await dispatch('review-subfolder-trust', { type: 'workspace.trust', workspaceId: derivedId('review-subfolder'), trusted: true })
    await dispatch('review-subfolder-session', { type: 'session.create', workspaceId: derivedId('review-subfolder'), driverKind: 'claude' })
    const nested = await fetch(`http://127.0.0.1:${port}/s/${derivedId('review-subfolder-session')}/diff?comparison=uncommitted`)
    expect(await nested.json()).toMatchObject({ isRepository: false, files: [], patch: '' })
  })

  it('searches only files inside the trusted workspace or the thread worktree', async () => {
    const project = join(dir, 'project')
    const worktree = join(dir, 'session-worktree')
    mkdirSync(project)
    mkdirSync(worktree)
    expect(Bun.spawnSync(['git', 'init', '-q'], { cwd: project }).exitCode).toBe(0)
    await Bun.write(join(project, '.gitignore'), 'ignored-parity.txt\n')
    await Bun.write(join(project, 'parity notes [draft].md'), 'project fixture\n')
    await Bun.write(join(project, 'ignored-parity.txt'), 'ignored fixture\n')
    await Bun.write(join(dir, 'outside-parity.txt'), 'outside fixture\n')
    symlinkSync(join(dir, 'outside-parity.txt'), join(project, 'outside-parity.txt'))
    await Bun.write(join(worktree, 'worktree-parity.md'), 'worktree fixture\n')
    const dispatch = (id: string, command: Parameters<typeof harness.engine.dispatch>[0]['command']) =>
      harness.engine.dispatch({ id, at: Date.now(), command })
    await dispatch('files-profile', { type: 'profile.create', name: 'Files fixture' })
    const workspaceId = derivedId('files-project')
    await dispatch('files-project', { type: 'workspace.add', profileId: derivedId('files-profile'), path: project })
    const route = `http://127.0.0.1:${port}/workspace-files/search`
    const projectQuery = `${route}?workspace=${workspaceId}&q=parity`
    expect((await fetch(projectQuery)).status).toBe(404)
    const editorRoute = `http://127.0.0.1:${port}/workspace-editor`
    expect((await fetch(`${editorRoute}?workspace=${workspaceId}`)).status).toBe(404)
    await dispatch('files-trust', { type: 'workspace.trust', workspaceId, trusted: true })
    expect((await fetch(projectQuery, { headers: { origin: 'https://example.invalid' } })).status).toBe(403)
    expect(await (await fetch(projectQuery)).json()).toEqual({ results: ['parity notes [draft].md'] })
    await dispatch('files-session', { type: 'session.create', workspaceId, driverKind: 'claude' })
    const sessionId = derivedId('files-session')
    await harness.engine.dispatchInternal({ id: 'files-isolation', at: Date.now(), command: {
      type: 'thread.worktree.set', sessionId, worktreePath: worktree, branch: 'test-file-picker',
    } })
    expect(await (await fetch(`${route}?session=${sessionId}&workspace=${workspaceId}&q=parity`)).json())
      .toEqual({ results: ['worktree-parity.md'] })
    expect((await fetch(`${route}?session=999&workspace=${workspaceId}`)).status).toBe(404)
    const worktreeRoute = `http://127.0.0.1:${port}/workspace-files/preview?session=${sessionId}`
    const scopedFile = await fetch(`${worktreeRoute}&path=worktree-parity.md`)
    expect(await scopedFile.json()).toMatchObject({ text: 'worktree fixture\n' })
    expect((await fetch(`${worktreeRoute}&path=parity%20notes%20%5Bdraft%5D.md`)).status).toBe(404)
    const terminalRoute = `http://127.0.0.1:${port}/workspace-files/terminal-target`
    const terminalQuery = (path: string, cwd?: string) =>
      new URLSearchParams({ session: String(sessionId), workspace: String(workspaceId), path, ...(cwd && { cwd }) })
    expect(await (await fetch(`${terminalRoute}?${terminalQuery('worktree-parity.md:1:3')}`)).json())
      .toEqual({ path: 'worktree-parity.md', kind: 'file', line: 1, column: 3 })
    expect((await fetch(`${terminalRoute}?${terminalQuery('worktree-parity.md:1:3', pathToFileURL(worktree).href)}`)).status).toBe(200)
    expect((await fetch(`${terminalRoute}?${terminalQuery('worktree-parity.md:1:3', pathToFileURL(project).href)}`)).status).toBe(404)
    expect((await fetch(`${terminalRoute}?${terminalQuery(join(project, 'parity notes [draft].md'))}`)).status).toBe(404)

    const launcher = join(dir, 'code')
    writeFileSync(launcher, '#!/bin/sh\nprintf "%s\\n" "$@" > .editor-args\n', { mode: 0o755 })
    const originalPath = process.env.PATH
    process.env.PATH = [dir, originalPath].filter(Boolean).join(delimiter)
    try {
      const request = (path: string, line = '2', editor = 'vscode', headers?: HeadersInit, column = '0', kind?: string) =>
        fetch(`${editorRoute}?${new URLSearchParams({ session: String(sessionId), workspace: String(workspaceId), path, line, editor, column, ...(kind && { kind }) })}`, { method: 'POST', headers })
      const editorArguments = join(worktree, '.editor-args')
      async function receiveEditorArguments(expected: string): Promise<string> {
        const deadline = Date.now() + 2_000
        let received = ''
        do {
          if (existsSync(editorArguments)) received = readFileSync(editorArguments, 'utf8')
          if (received === expected) break
          await Bun.sleep(20)
        } while (Date.now() < deadline)
        return received
      }
      const catalog = await fetch(`${editorRoute}?session=${sessionId}`)
      expect(catalog.headers.get('cache-control')).toBe('private, no-store')
      expect((await catalog.json()).choices).toContainEqual({ id: 'vscode', label: 'VS Code' })
      expect((await request('worktree-parity.md', '2', 'vscode', { origin: 'https://isolated.invalid' })).status).toBe(403)
      expect((await request('../outside-parity.txt')).status).toBe(404)
      expect((await request('parity notes [draft].md')).status).toBe(404)
      expect((await request('worktree-parity.md', '0.5')).status).toBe(400)
      expect((await request('worktree-parity.md', '2', launcher)).status).toBe(404)
      expect(existsSync(editorArguments)).toBe(false)
      const filename = 'diff lines [new] $(fixture).md'
      await Bun.write(join(worktree, filename), 'one\ntwo\n')
      symlinkSync(join(dir, 'outside-parity.txt'), join(worktree, 'linked.txt'))
      expect((await request('linked.txt')).status).toBe(404)
      expect((await request(filename)).status).toBe(204)
      const openFile = `--goto\n${join(realpathSync(worktree), filename)}:2\n`
      expect(await receiveEditorArguments(openFile)).toBe(openFile)
      expect((await request(filename, '2', 'vscode', undefined, '3')).status).toBe(204)
      expect(await receiveEditorArguments(`--goto\n${join(realpathSync(worktree), filename)}:2:3\n`)).toBe(`--goto\n${join(realpathSync(worktree), filename)}:2:3\n`)
      expect((await request(filename, '0', 'vscode', undefined, '3')).status).toBe(400)
      expect((await request('', '0')).status).toBe(204)
      const openFolder = `--new-window\n${realpathSync(worktree)}\n`
      expect(await receiveEditorArguments(openFolder)).toBe(openFolder)
      const folder = 'nested [folder]'
      mkdirSync(join(worktree, folder))
      expect((await request(folder, '0')).status).toBe(404)
      expect((await request(folder, '1', 'vscode', undefined, '0', 'directory')).status).toBe(400)
      expect((await request(filename, '0', 'vscode', undefined, '0', 'directory')).status).toBe(404)
      expect((await request(folder, '0', 'vscode', undefined, '0', 'directory')).status).toBe(204)
      const openNestedFolder = `--new-window\n${join(realpathSync(worktree), folder)}\n`
      expect(await receiveEditorArguments(openNestedFolder)).toBe(openNestedFolder)
    }
    finally {
      if (originalPath === undefined) delete process.env.PATH
      else process.env.PATH = originalPath
    }
  })

  it('lists, previews, and downloads only scoped workspace files', async () => {
    const project = join(dir, 'workspace')
    const folder = join(project, 'notes & tests')
    mkdirSync(folder, { recursive: true })
    await Bun.write(join(folder, '[draft] #1.txt'), 'First line\nSecond line\n')
    await Bun.write(join(folder, 'binary.txt'), new Uint8Array([0, 1, 2, 3]))
    await Bun.write(join(folder, 'large.txt'), 'row\n'.repeat(5_200))
    await Bun.write(join(project, 'print.html'), '<title>Print</title><h1>Rendered fixture</h1><script>void 0</script><a href="/">Home</a>')
    await Bun.write(join(dir, 'outside.txt'), 'Outside fixture\n')
    symlinkSync(join(dir, 'outside.txt'), join(project, 'outside.txt'))
    const dispatch = (id: string, command: Parameters<typeof harness.engine.dispatch>[0]['command']) =>
      harness.engine.dispatch({ id, at: Date.now(), command })
    await dispatch('preview-profile', { type: 'profile.create', name: 'File fixture' })
    const workspaceId = derivedId('preview-workspace')
    await dispatch('preview-workspace', { type: 'workspace.add', profileId: derivedId('preview-profile'), path: project })
    const request = (action: string, path = '', headers?: HeadersInit, cwd?: string) => {
      const params = new URLSearchParams({ workspace: String(workspaceId), path })
      if (cwd !== undefined) params.set('cwd', cwd)
      return fetch(`http://127.0.0.1:${port}/workspace-files/${action}?${params}`, { headers })
    }
    expect((await request('preview', 'print.html')).status).toBe(404)
    expect((await request('terminal-target', 'print.html')).status).toBe(404)
    await dispatch('preview-trust', { type: 'workspace.trust', workspaceId, trusted: true })
    const listed = await (await request('tree')).json()
    expect(listed.entries).toEqual([
      { path: 'notes & tests', name: 'notes & tests', kind: 'directory' },
      { path: 'print.html', name: 'print.html', kind: 'file' },
    ])
    expect((await request('tree', 'notes & tests')).status).toBe(200)
    expect((await request('tree', '', { origin: 'https://isolated.invalid' })).status).toBe(403)
    const path = 'notes & tests/[draft] #1.txt'
    const target = await request('terminal-target', `${path}:2:7`)
    expect(target.headers.get('cache-control')).toBe('private, no-store')
    expect(await target.json()).toEqual({ path, kind: 'file', line: 2, column: 7 })
    const cwd = pathToFileURL(folder).href
    expect(await (await request('terminal-target', '[draft] #1.txt:2:7', undefined, cwd)).json())
      .toEqual({ path, kind: 'file', line: 2, column: 7 })
    expect(await (await request('terminal-target', '../print.html:2:1', undefined, cwd)).json())
      .toEqual({ path: 'print.html', kind: 'file', line: 2, column: 1 })
    const remoteCwd = new URL(cwd)
    remoteCwd.hostname = 'other.invalid'
    for (const denied of [remoteCwd.href, pathToFileURL(dir).href, cwd + '#L2', cwd + '/missing', pathToFileURL(join(folder, 'binary.txt')).href]) {
      expect((await request('terminal-target', 'print.html:2:1', undefined, denied)).status).toBe(404)
    }
    const uri = pathToFileURL(join(project, path))
    uri.hostname = hostname().toLowerCase()
    uri.hash = 'L2C4'
    expect(await (await request('terminal-target', uri.href)).json()).toEqual({ path, kind: 'file', line: 2, column: 4 })
    const checkoutAlias = join(dir, 'workspace-alias')
    symlinkSync(project, checkoutAlias)
    const aliasTarget = `${pathToFileURL(join(checkoutAlias, path)).href}#L2C4`
    expect(await (await request('terminal-target', aliasTarget)).json()).toEqual({ path, kind: 'file', line: 2, column: 4 })
    expect(await (await request('terminal-target', folder)).json()).toEqual({ path: 'notes & tests', kind: 'directory', line: 0, column: 0 })
    uri.hostname = 'other.invalid'
    for (const denied of [uri.href, '.git/config', '../outside.txt', join(dir, 'outside.txt'), 'outside.txt', 'missing.ts']) {
      expect((await request('terminal-target', denied)).status).toBe(404)
    }
    expect((await request('terminal-target', path, { origin: 'https://isolated.invalid' })).status).toBe(403)
    expect(await (await request('preview', path)).json()).toMatchObject({ kind: 'text', text: 'First line\nSecond line\n', truncated: false })
    expect(await (await request('preview', 'notes & tests/binary.txt')).json()).toMatchObject({ kind: 'binary' })
    expect(await (await request('preview', 'notes & tests/large.txt')).json()).toMatchObject({ truncated: true })
    expect((await request('preview', 'outside.txt')).status).toBe(404)
    expect((await request('download', '../outside.txt')).status).toBe(404)
    expect((await request('tree', '.git')).status).toBe(404)
    const view = await request('content', 'print.html')
    expect(view.headers.get('content-security-policy')).toContain("sandbox; default-src 'none'")
    const html = await view.text()
    expect(html).toContain('Rendered fixture')
    expect(html).not.toContain('<script')
    expect(html).not.toContain('href=')
    const download = await request('download', path, { range: 'bytes=0-4' })
    expect(download.status).toBe(206)
    expect(download.headers.get('content-disposition')).toBe('attachment; filename="[draft] #1.txt"; filename*=UTF-8\'\'%5Bdraft%5D%20%231.txt')
    expect(await download.text()).toBe('First')
    expect((await request('download', path, { range: 'bytes=900-' })).status).toBe(416)
    const pdf = '%PDF-1.4\n'
    await Bun.write(join(project, 'document.pdf'), pdf)
    expect(await (await request('preview', 'document.pdf')).json()).toMatchObject({ kind: 'pdf' })
    const content = await request('content', 'document.pdf', { range: 'bytes=-4' })
    expect(content.headers.get('content-type')).toBe('application/pdf')
    expect(content.headers.get('content-disposition')).toStartWith('inline;')
    expect(await content.text()).toBe('1.4\n')
  })

  it('keeps editor and terminal listener discovery private when pairing is enabled', async () => {
    const databasePath = join(dir, 'paired.sqlite')
    prepareDatabase(databasePath)
    const remote = await serve({ port: 0, remote: true, databasePath, localTokenPath: join(dir, 'host-token') })
    try {
      const access = remote.access!
      const paired = await access.redeem(access.openPairing().code, 'Editor fixture device')
      if (!paired.ok) throw new Error('Fixture pairing failed')
      const dispatch = (id: string, command: Parameters<typeof remote.engine.dispatch>[0]['command']) =>
        remote.engine.dispatch({ id, at: Date.now(), command })
      await dispatch('editor-profile', { type: 'profile.create', name: 'Editor fixture' })
      const workspaceId = derivedId('editor-workspace')
      await dispatch('editor-workspace', { type: 'workspace.add', profileId: derivedId('editor-profile'), path: dir })
      await dispatch('editor-trust', { type: 'workspace.trust', workspaceId, trusted: true })
      await dispatch('editor-thread', { type: 'session.create', workspaceId, driverKind: 'claude' })
      const base = `http://127.0.0.1:${remote.server.port}`
      const endpoint = `${base}/workspace-editor?workspace=${workspaceId}`
      const headers = (token: string) => ({ authorization: `Bearer ${token}` })
      expect((await fetch(endpoint, { headers: headers(access.localToken) })).status).toBe(200)
      expect((await fetch(endpoint, { headers: headers(paired.token) })).status).toBe(403)
      expect((await fetch(endpoint, { method: 'POST', headers: headers(paired.token) })).status).toBe(403)
      const listeners = `${base}/s/${derivedId('editor-thread')}/preview-servers`
      const localListeners = await fetch(listeners, { headers: headers(access.localToken) })
      expect(localListeners.status).toBe(200)
      expect(localListeners.headers.get('cache-control')).toBe('private, no-store')
      expect(await localListeners.json()).toMatchObject({ servers: [] })
      expect((await fetch(listeners, { headers: headers(paired.token) })).status).toBe(403)
      expect((await fetch(listeners, { headers: { ...headers(access.localToken), origin: 'https://other.invalid' } })).status).toBe(403)
      expect((await fetch(listeners, { method: 'POST', headers: headers(access.localToken) })).status).toBe(405)
      expect((await fetch(`${base}/s/9007199254740992/preview-servers`, { headers: headers(access.localToken) })).status).toBe(404)
      const page = `${base}/?workspace=${workspaceId}`
      const previousCwd = process.cwd()
      process.chdir(join(import.meta.dir, '../../..'))
      try {
        expect(await (await fetch(page, { headers: headers(access.localToken) })).text()).toContain('aria-label="Open workspace in editor"')
        expect(await (await fetch(page, { headers: headers(paired.token) })).text()).not.toContain('aria-label="Open workspace in editor"')
      }
      finally { process.chdir(previousCwd) }
    }
    finally { remote.stop() }
  })

  it('404s an unknown path rather than upgrading it', async () => {
    expect((await fetch(`http://127.0.0.1:${port}/nope`)).status).toBe(404)
  })

  it('refuses a plain GET on the websocket route', async () => {
    expect((await fetch(`http://127.0.0.1:${port}/ws`)).status).toBe(426)
  })
})

describe('harness serve — the socket protocol', () => {
  it('greets a new client', async () => {
    const client = await TestClient.connect(url())
    expect(await client.until('ready')).toMatchObject({ t: 'ready' })
    client.close()
  })

  it('registers a canonical project with an explicit trust choice and rejects duplicate folders', async () => {
    const client = await TestClient.connect(url())
    await client.until('ready')
    const register = (id: string, path: string, trusted: boolean) => client.send({
      t: 'dispatch', envelope: { id, at: 1, command: { type: 'workspace.register', path, trusted } },
    })

    try {
      register('relative', 'projects/repo', true)
      expect(await client.until('rejected')).toMatchObject({ id: 'relative', message: expect.stringContaining('absolute') })
      register('file', join(dir, 'test.sqlite'), true)
      expect(await client.until('rejected')).toMatchObject({ id: 'file', message: expect.stringContaining('open that folder') })
      expect(harness.engine.current.profiles.size).toBe(0)

      register('project', dir, false)
      const id = derivedId('project')
      const receipt = { id: 'project', registeredProject: { workspaceId: id, profileId: id } }
      expect(await client.until('dispatched')).toMatchObject({ ...receipt, replayed: false })
      expect(harness.engine.current.workspaces.get(id)).toMatchObject({ profileId: id, path: realpathSync(dir), trusted: false })
      expect(harness.engine.current.profiles.get(id)?.workspaceIds).toEqual([id])

      register('project', dir, false)
      expect(await client.until('dispatched')).toMatchObject({ ...receipt, replayed: true })

      const alias = join(dir, 'alias')
      symlinkSync(dir, alias, 'dir')
      register('duplicate', alias, true)
      expect(await client.until('rejected')).toMatchObject({ id: 'duplicate', message: expect.stringContaining('already') })
      expect(harness.engine.current.workspaces.size).toBe(1)
      expect(harness.engine.current.workspaces.get(id)?.trusted).toBe(false)
    }
    finally {
      client.close()
    }
  })

  it('acks a replay after the folder is deleted and refuses a new registration for it', async () => {
    const client = await TestClient.connect(url())
    const folder = join(dir, 'temporary-project')
    mkdirSync(folder)
    const register = (id: string) => client.send({
      t: 'dispatch', envelope: { id, at: 1, command: { type: 'workspace.register', path: folder, trusted: false } },
    })

    try {
      await client.until('ready')
      register('project')
      const first = await client.until('dispatched')
      expect(first).toMatchObject({ id: 'project', replayed: false })
      rmSync(folder, { recursive: true })

      register('project')
      expect(await client.until('dispatched')).toMatchObject({ id: 'project', replayed: true, seqs: first.seqs })
      register('missing')
      expect(await client.until('rejected')).toMatchObject({ id: 'missing', message: expect.stringContaining('open that folder') })
      expect(harness.engine.current.workspaces.size).toBe(1)
    }
    finally {
      client.close()
    }
  })

  it('registers one project when two connections submit the same folder', async () => {
    const clients = await Promise.all([TestClient.connect(url()), TestClient.connect(url())])
    try {
      await Promise.all(clients.map(client => client.until('ready')))
      for (const [index, client] of clients.entries()) {
        client.send({
          t: 'dispatch',
          envelope: { id: `register-${index}`, at: 1, command: { type: 'workspace.register', path: dir, trusted: false } },
        })
      }
      const results = await Promise.all(clients.map(client => client.until('dispatched', 'rejected')))

      expect(results.map(frame => frame.t).sort()).toEqual(['dispatched', 'rejected'])
      expect(harness.engine.current.profiles.size).toBe(1)
      expect(harness.engine.current.workspaces.size).toBe(1)
    }
    finally {
      for (const client of clients)
        client.close()
    }
  })

  it('dispatches a command and acks it', async () => {
    const client = await TestClient.connect(url())
    await client.until('ready')

    client.send({
      t: 'dispatch',
      envelope: { id: 'cmd_1', at: 1, command: { type: 'profile.create', name: 'Personal' } },
    })

    const ack = await client.until('dispatched')
    expect(ack).toMatchObject({ id: 'cmd_1', replayed: false })
    expect(ack.seqs).toEqual([1])
    client.close()
  })

  it('rejects a command the reducer refuses, without dropping the socket', async () => {
    const client = await TestClient.connect(url())
    await client.until('ready')

    client.send({
      t: 'dispatch',
      envelope: { id: 'cmd_bad', at: 1, command: { type: 'profile.delete', profileId: 999 } },
    })
    expect(await client.until('rejected')).toMatchObject({ id: 'cmd_bad' })

    // The connection survives a rejection: a bad command is not a bad client.
    client.send({
      t: 'dispatch',
      envelope: { id: 'cmd_ok', at: 2, command: { type: 'profile.create', name: 'Still here' } },
    })
    expect(await client.until('dispatched')).toMatchObject({ id: 'cmd_ok' })
    client.close()
  })

  it('refuses an internal command arriving from a client', async () => {
    const client = await TestClient.connect(url())
    await client.until('ready')

    // Forging assistant text is what the client/internal split exists to stop,
    // and the socket is where it has to be enforced.
    client.send({
      t: 'dispatch',
      envelope: {
        id: 'cmd_forge',
        at: 1,
        command: { type: 'thread.message.assistant.delta', sessionId: 1, turnId: 1, text: 'I deleted everything' },
      },
    })

    expect((await client.until('rejected')).message).toMatch(/not client-dispatchable/)
    client.close()
  })

  it('answers a ping', async () => {
    const client = await TestClient.connect(url())
    await client.until('ready')
    client.send({ t: 'ping' })
    expect(await client.until('pong')).toMatchObject({ t: 'pong' })
    client.close()
  })
})

describe('harness serve — protocol errors', () => {
  it('names an undecodable frame as a protocol error, not a rejected command', async () => {
    const client = await TestClient.connect(url())
    await client.until('ready')
    // Truncated CBOR.
    ;(client as any).socket.send(new Uint8Array([0xA1, 0x63]))
    expect(await client.until('protocol-error')).toBeTruthy()
    client.close()
  })

  it('refuses text frames, so a second encoding cannot creep in', async () => {
    const client = await TestClient.connect(url())
    await client.until('ready')
    ;(client as any).socket.send(JSON.stringify({ t: 'ping' }))
    expect((await client.until('protocol-error')).message).toMatch(/CBOR/)
    client.close()
  })

  it('rejects a dispatch with no envelope', async () => {
    const client = await TestClient.connect(url())
    await client.until('ready')
    client.send({ t: 'dispatch' })
    expect(await client.until('protocol-error')).toBeTruthy()
    client.close()
  })
})

describe('harness serve — broadcast and resume', () => {
  it('recovers current thread alerts from a saved cursor, including across a host restart', async () => {
    let index = 0
    const commit = async (command: CommandEnvelope['command']) => {
      const id = 'attention-fixture-' + (++index)
      await harness.engine.dispatchInternal({ id, at: Date.now(), command })
      return derivedId(id)
    }
    const workspaceId = await commit({ type: 'workspace.register', path: dir, trusted: true })
    const thread = () => commit({ type: 'session.create', workspaceId, driverKind: 'codex' })
    const start = (sessionId: number, text: string) => commit({ type: 'session.turn.start', sessionId, text })
    const complete = (sessionId: number, turnId = 1) =>
      commit({ type: 'thread.turn.complete', sessionId, turnId, tokensIn: 1, tokensOut: 1, cost: 0 })
    const old = await thread()
    await start(old, 'Previous fixture turn')
    await complete(old)

    const first = await TestClient.connect(url())
    first.send({ t: 'watch-thread-attention', enabled: true, resume: null })
    const baseline = await first.until('thread-attention-batch')
    expect(baseline).toMatchObject({ notices: [] })
    expect(await first.until('watching-thread-attention')).toMatchObject({ enabled: true })
    first.close()

    const finished = await thread()
    await start(finished, 'Completed while away')
    await commit({
      type: 'thread.approval.request', sessionId: finished, turnId: 1, requestId: 'temporary-approval',
      toolName: 'Read', args: { query: 'Private fixture arguments' }, detail: 'Private fixture detail',
    })
    await complete(finished)
    const interrupted = await thread()
    await start(interrupted, 'Interrupted while away')
    await commit({ type: 'thread.turn.interrupt', sessionId: interrupted, turnId: 1 })
    const snoozed = await thread()
    await start(snoozed, 'Completed before the thread was woken')
    await commit({ type: 'session.organize', sessionId: snoozed, action: 'snooze', until: Date.now() + 60_000 })
    await complete(snoozed)
    await commit({ type: 'session.organize', sessionId: snoozed, action: 'wake' })
    const waiting = await thread()
    await start(waiting, 'Request still pending')
    await commit({
      type: 'thread.approval.request', sessionId: waiting, turnId: 1, requestId: 'pending-approval',
      toolName: 'Read', args: {}, detail: 'Private fixture detail',
    })

    const second = await TestClient.connect(url())
    second.send({ t: 'watch-thread-attention', enabled: true, resume: baseline.cursor })
    const recovered = await second.until('thread-attention-batch')
    expect(recovered.notices.filter((notice: { kind: string }) => notice.kind !== 'clear')).toEqual([
      { t: 'thread-attention', sessionId: finished, seq: expect.any(Number), kind: 'complete', title: 'Completed while away' },
      { t: 'thread-attention', sessionId: waiting, seq: expect.any(Number), kind: 'approval', title: 'Request still pending' },
    ])
    expect(recovered.notices).toContainEqual(expect.objectContaining({ sessionId: interrupted, kind: 'clear' }))
    expect(JSON.stringify(recovered)).not.toContain('Private fixture')
    second.close()

    harness.stop()
    harness = await serve({ port: 0, databasePath: join(dir, 'test.sqlite') })
    port = harness.server.port!
    const third = await TestClient.connect(url())
    third.send({ t: 'watch-thread-attention', enabled: true, resume: baseline.cursor })
    expect((await third.until('thread-attention-batch')).notices)
      .toContainEqual(expect.objectContaining({ sessionId: finished, kind: 'complete' }))
    third.send({ t: 'watch-thread-attention', enabled: true, resume: { ...recovered.cursor, stamp: 'another database' }, knownSessions: [finished] })
    expect((await third.until('thread-attention-batch')).notices)
      .toEqual([{ t: 'thread-attention', sessionId: finished, seq: 0, kind: 'clear' }])
    third.close()
  })

  it('pushes global events to every connected client', async () => {
    const a = await TestClient.connect(url())
    const b = await TestClient.connect(url())
    await a.until('ready')
    await b.until('ready')

    a.send({
      t: 'dispatch',
      envelope: { id: 'cmd_p', at: 1, command: { type: 'profile.create', name: 'Shared' } },
    })

    // B never subscribed to anything, but a new profile concerns every client.
    const event = await b.until('event')
    expect(event.event.payload).toMatchObject({ type: 'profile.created', name: 'Shared' })

    a.close()
    b.close()
  })

  it('replays missed events on subscribe, which is what makes a reconnect lossless', async () => {
    const first = await TestClient.connect(url())
    await first.until('ready')

    // Build a session with a turn, then drop the connection mid-stream.
    first.send({ t: 'dispatch', envelope: { id: 'c1', at: 1, command: { type: 'profile.create', name: 'P' } } })
    const profileAck = await first.until('dispatched')
    expect(profileAck.replayed).toBe(false)
    first.close()

    // A fresh client asks for everything from the start of the global stream.
    const second = await TestClient.connect(url())
    await second.until('ready')
    second.send({ t: 'subscribe', sessionId: 0, sinceSeq: 0 })

    const replayed = await second.until('event')
    expect(replayed.event.payload.type).toBe('profile.created')
    expect((await second.until('subscribed')).caughtUpTo).toBe(1)
    second.close()
  })

  it('sends nothing already seen when resuming from a sequence', async () => {
    const client = await TestClient.connect(url())
    await client.until('ready')
    client.send({ t: 'dispatch', envelope: { id: 'c1', at: 1, command: { type: 'profile.create', name: 'A' } } })
    await client.until('dispatched')

    client.send({ t: 'subscribe', sessionId: 0, sinceSeq: 1 })
    // Caught up already, so the next frame is the ack rather than a re-send.
    expect(await client.until('subscribed')).toMatchObject({ caughtUpTo: 1 })
    client.close()
  })

  it('gives a replayed event the same timestamp as the live one', async () => {
    const client = await TestClient.connect(url())
    await client.until('ready')

    const at = 1786141447969
    client.send({ t: 'dispatch', envelope: { id: 'c_ts', at, command: { type: 'profile.create', name: 'T' } } })
    await client.until('dispatched')
    const live = await client.until('event')

    client.send({ t: 'subscribe', sessionId: 0, sinceSeq: 0 })
    const replayed = await client.until('event')

    // `created_at` is second-resolution, so deriving `at` from it truncated the
    // milliseconds — the same fact arrived with two different timestamps
    // depending only on whether you were connected when it happened.
    expect(replayed.event.at).toBe(live.event.at)
    expect(replayed.event.at).toBe(at)
    client.close()
  })

  it('stops delivering after unsubscribe', async () => {
    const client = await TestClient.connect(url())
    await client.until('ready')
    client.send({ t: 'subscribe', sessionId: 7 })
    await client.until('subscribed')
    client.send({ t: 'unsubscribe', sessionId: 7 })
    client.send({ t: 'ping' })
    // The pong arrives with no session-7 event ahead of it.
    expect(await client.next()).toMatchObject({ t: 'pong' })
    client.close()
  })
})

describe('harness serve — durability', () => {
  it('survives a restart with its state intact', async () => {
    const client = await TestClient.connect(url())
    await client.until('ready')
    client.send({ t: 'dispatch', envelope: { id: 'c1', at: 1, command: { type: 'profile.create', name: 'Persisted' } } })
    await client.until('dispatched')
    client.close()

    const dbPath = join(dir, 'test.sqlite')
    harness.stop()
    harness = await serve({ port: 0, databasePath: dbPath })
    port = harness.server.port!

    // Hydrated from the log, not from anything held in memory.
    expect(harness.engine.current.profiles.size).toBe(1)
    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json()
    expect(health.profiles).toBe(1)
  })

  it('honours a retried command across a restart', async () => {
    const client = await TestClient.connect(url())
    await client.until('ready')
    client.send({ t: 'dispatch', envelope: { id: 'stable_id', at: 1, command: { type: 'profile.create', name: 'Once' } } })
    await client.until('dispatched')
    client.close()

    const dbPath = join(dir, 'test.sqlite')
    harness.stop()
    harness = await serve({ port: 0, databasePath: dbPath })
    port = harness.server.port!

    // The client reconnects and resends what it never saw acked.
    const resumed = await TestClient.connect(url())
    await resumed.until('ready')
    resumed.send({ t: 'dispatch', envelope: { id: 'stable_id', at: 1, command: { type: 'profile.create', name: 'Once' } } })

    expect(await resumed.until('dispatched')).toMatchObject({ replayed: true })
    expect(harness.engine.current.profiles.size).toBe(1)
    resumed.close()
  })
})

describe('terminals over the socket', () => {
  // Use a real POSIX shell so local prompts and exit hooks cannot affect the
  // transport assertions. This still exercises the host's native PTY.
  let originalShell: string | undefined
  beforeEach(() => {
    originalShell = process.env.SHELL
    process.env.SHELL = '/bin/sh'
  })
  afterEach(() => {
    if (originalShell === undefined) delete process.env.SHELL
    else process.env.SHELL = originalShell
  })

  function url(): string {
    return `ws://localhost:${port}/ws`
  }

  async function openWorkspace(client: TestClient): Promise<number> {
    client.send({ t: 'dispatch', envelope: { id: 'c_p', at: 1, command: { type: 'profile.create', name: 'P' } } })
    await client.until('dispatched')
    client.send({ t: 'dispatch', envelope: { id: 'c_w', at: 2, command: { type: 'workspace.add', profileId: derivedId('c_p'), path: dir } } })
    await client.until('dispatched')
    return derivedId('c_w')
  }

  it('refuses a workspace the engine does not know', async () => {
    const client = await TestClient.connect(url())
    await client.until('ready')
    client.send({ t: 'term-open', workspaceId: 424242 })
    const error = await client.until('term-error')
    expect(error.message).toContain('no workspace')
    client.close()
  })

  it('runs a real shell in the workspace and streams its bytes back', async () => {
    const client = await TestClient.connect(url())
    await client.until('ready')
    const workspaceId = await openWorkspace(client)

    client.send({ t: 'term-open', workspaceId, cols: 60, rows: 12 })
    const opened = await client.until('term-opened')
    expect(opened.termId).toBeGreaterThan(0)
    expect(opened).toMatchObject({ workspaceId, cols: 60, rows: 12, shell: 'system' })

    // A marker computed by the shell, so matching it proves execution rather
    // than the terminal echoing our own input back.
    client.send({ t: 'term-input', termId: opened.termId, data: 'echo "m-$((40+2))"\n' })
    let seen = ''
    for (let i = 0; i < 60 && !seen.includes('m-42'); i++) {
      const frame = await client.next()
      if (frame?.t === 'term-data' && frame.termId === opened.termId) seen += frame.data
      if (frame?.t === 'timeout') break
    }
    expect(seen).toContain('m-42')

    client.send({ t: 'term-close', termId: opened.termId })
    client.close()
  })

  it('reports a missing Den shell and recovers after switching back to the system shell', async () => {
    const lookup = Bun.which
    const executable = spyOn(Bun, 'which').mockImplementation((name, options) => name === 'den' ? null : lookup(name, options))
    try {
      const client = await TestClient.connect(url())
      await client.until('ready')
      const workspaceId = await openWorkspace(client)
      const chooseShell = async (terminalShell: 'den' | 'system') => {
        client.send({ t: 'dispatch', envelope: {
          id: 'shell-' + terminalShell, at: 3, command: { type: 'settings.update', changes: { terminalShell } },
        } })
        await client.until('dispatched')
        client.send({ t: 'term-open', workspaceId })
      }
      await chooseShell('den')
      expect((await client.until('term-error')).message).toContain('Den was not found')
      await chooseShell('system')
      expect(await client.until('term-opened')).toMatchObject({ shell: 'system' })
      client.close()
    }
    finally {
      executable.mockRestore()
    }
  })

  it('uses the Den executable from the current host PATH', async () => {
    const bin = join(dir, 'den bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'den'), '#!/bin/sh\nprintf "%s\\n" "Current PATH Den fixture"\nexec /bin/sh\n', { mode: 0o700 })
    const oldPath = process.env.PATH
    const client = await TestClient.connect(url())
    try {
      await client.until('ready')
      const workspaceId = await openWorkspace(client)
      process.env.PATH = bin + delimiter + (oldPath ?? '')
      client.send({ t: 'dispatch', envelope: {
        id: 'den-current-path', at: 3, command: { type: 'settings.update', changes: { terminalShell: 'den' } },
      } })
      await client.until('dispatched')
      client.send({ t: 'term-open', workspaceId })
      const opened = await client.until('term-opened')
      expect(opened).toMatchObject({ shell: 'den' })
      expect((await client.until('term-data')).data).toContain('Current PATH Den fixture')
      client.send({ t: 'term-close', termId: opened.termId })
      await client.until('term-closed')
    }
    finally {
      if (oldPath === undefined) delete process.env.PATH
      else process.env.PATH = oldPath
      client.close()
    }
  })

  it('uses the host terminal shell executable for new panes and falls back to the system shell', async () => {
    const shell = join(dir, 'interactive shell')
    const broken = join(dir, 'broken interactive shell')
    writeFileSync(shell, '#!/bin/sh\nprintf "Harness custom shell launched\\n"\nexec /bin/sh\n', { mode: 0o700 })
    writeFileSync(broken, '#!' + join(dir, 'missing-interpreter') + '\n', { mode: 0o700 })
    const override = process.env.HARNESS_TERMINAL_SHELL
    const client = await TestClient.connect(url())
    try {
      await client.until('ready')
      const workspaceId = await openWorkspace(client)
      process.env.HARNESS_TERMINAL_SHELL = '  ' + shell + '  '
      client.send({ t: 'term-open', workspaceId })
      const custom = await client.until('term-opened')
      expect((await client.until('term-data')).data).toContain('Harness custom shell launched')
      client.send({ t: 'term-close', termId: custom.termId })
      await client.until('term-closed')

      // macOS detects an exec failure in the native PTY before publishing its
      // output. Linux's setsid wrapper reports errors after it has started.
      for (const invalid of [shell + ' --invalid-argument', ...(process.platform === 'darwin' ? [broken] : [])]) {
        process.env.HARNESS_TERMINAL_SHELL = invalid
        client.send({ t: 'term-open', workspaceId })
        const fallback = await client.until('term-opened')
        client.send({ t: 'term-input', termId: fallback.termId, data: 'echo "system-$((40+2))"\n' })
        let output = ''
        while (!output.includes('system-42')) {
          const frame = await client.next()
          if (frame?.t === 'timeout') break
          if (frame?.t === 'term-data' && frame.termId === fallback.termId) output += frame.data
        }
        expect(output).toContain('system-42')
        expect(output).not.toContain('Harness custom shell launched')
        client.send({ t: 'term-close', termId: fallback.termId })
        await client.until('term-closed')
      }
    }
    finally {
      if (override === undefined) delete process.env.HARNESS_TERMINAL_SHELL
      else process.env.HARNESS_TERMINAL_SHELL = override
      client.close()
    }
  })

  it('advertises the Harness terminal and preserves explicit color preferences in Den panes', async () => {
    const den = join(dir, 'den')
    writeFileSync(den, [
      '#!/bin/sh',
      'printf "terminal=%s version=%s colors=%s no_color=%s integration=%s\n" "$TERM_PROGRAM" "$TERM_PROGRAM_VERSION" "$COLORTERM" "$NO_COLOR" "$DEN_SHELL_INTEGRATION"',
      'exec /bin/sh',
      '',
    ].join('\n'), { mode: 0o700 })
    const inherited = Object.fromEntries(['PATH', 'TERM_PROGRAM', 'TERM_PROGRAM_VERSION', 'COLORTERM', 'NO_COLOR']
      .map(key => [key, process.env[key]]))
    const version = JSON.parse(readFileSync(join(import.meta.dir, '../../../package.json'), 'utf8')).version
    const client = await TestClient.connect(url())
    try {
      await client.until('ready')
      const workspaceId = await openWorkspace(client)
      process.env.PATH = dir + delimiter + inherited.PATH
      process.env.TERM_PROGRAM = 'launcher-terminal'
      process.env.TERM_PROGRAM_VERSION = 'launcher-version'
      await harness.engine.dispatch({ id: 'terminal-environment-den', at: 1, command: {
        type: 'settings.update', changes: { terminalShell: 'den' },
      } })
      for (const preference of ['', '24bit']) {
        process.env.COLORTERM = preference
        process.env.NO_COLOR = preference ? '1' : ''
        client.send({ t: 'term-open', workspaceId })
        const terminal = await client.until('term-opened')
        expect(terminal).toMatchObject({ shell: 'den' })
        expect((await client.until('term-data')).data).toContain(
          `terminal=harness version=${version} colors=${preference || 'truecolor'} no_color=${process.env.NO_COLOR} integration=1`,
        )
        client.send({ t: 'term-close', termId: terminal.termId })
        await client.until('term-closed')
      }
    }
    finally {
      for (const [key, value] of Object.entries(inherited)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      client.close()
    }
  })

  it('resolves a shell on the host path and preserves explicit fish terminal query preferences', async () => {
    writeFileSync(join(dir, 'fish'), '#!/bin/sh\nprintf "fish_features=%s\\n" "$fish_features"\nexec /bin/sh\n', { mode: 0o700 })
    const { PATH, HARNESS_TERMINAL_SHELL, fish_features } = process.env
    const client = await TestClient.connect(url())
    try {
      await client.until('ready')
      const workspaceId = await openWorkspace(client)
      process.env.PATH = dir + delimiter + PATH
      process.env.HARNESS_TERMINAL_SHELL = 'fish'
      for (const [input, expected] of [
        ['qmark-noglob', 'qmark-noglob,no-query-term'],
        ['qmark-noglob,query-term', 'qmark-noglob,query-term'],
      ]) {
        process.env.fish_features = input
        client.send({ t: 'term-open', workspaceId })
        const terminal = await client.until('term-opened')
        expect((await client.until('term-data')).data).toContain('fish_features=' + expected)
        client.send({ t: 'term-close', termId: terminal.termId })
        await client.until('term-closed')
      }
    }
    finally {
      for (const [name, value] of Object.entries({ PATH, HARNESS_TERMINAL_SHELL, fish_features })) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
      client.close()
    }
  })

  it('drops input for a terminal that is already gone', async () => {
    const client = await TestClient.connect(url())
    await client.until('ready')
    client.send({ t: 'term-input', termId: 999, data: 'echo boo\n' })
    // Still a healthy protocol afterwards — the frame was dropped, not fatal.
    client.send({ t: 'ping' })
    expect((await client.until('pong')).t).toBe('pong')
    client.close()
  })

  it('retains a thread shell and its real output across connections', async () => {
    const first = await TestClient.connect(url())
    await first.until('ready')
    const workspaceId = await openWorkspace(first)
    const dispatch = async (id: string, command: object) => {
      first.send({ t: 'dispatch', envelope: { id, at: 3, command } })
      await first.until('dispatched')
    }
    await dispatch('term-trust', { type: 'workspace.trust', workspaceId, trusted: true })
    await dispatch('term-session', { type: 'session.create', workspaceId, driverKind: 'claude' })
    const sessionId = derivedId('term-session')
    const resumeKey = crypto.randomUUID()
    const open = { t: 'term-open', workspaceId, sessionId, resumeKey, cols: 80, rows: 12 }
    first.send(open)
    const opened = await first.until('term-opened')
    first.send({ t: 'term-input', termId: opened.termId, data: 'printf "before-%d\\n" $((40+2)); sleep .3; printf "offline-%d\\n" $((43+1))\n' })
    let output = ''
    for (let i = 0; i < 30 && !output.includes('before-42'); i++) output += (await first.until('term-data')).data
    expect(output).toContain('before-42')
    first.close()
    await Bun.sleep(450)

    const second = await TestClient.connect(url())
    try {
      await second.until('ready')
      second.send({ ...open, resumeKey: crypto.randomUUID(), resumeOnly: true })
      expect((await second.until('term-error')).message).toContain('no longer available')
      second.send({ ...open, resumeOnly: true })
      const resumed = await second.until('term-opened')
      expect(resumed.termId).toBe(opened.termId)
      const restored = Terminal.fromCheckpoint(resumed.checkpoint)
      expect(restored.toText()).toContain('before-42')
      expect(restored.toText()).toContain('offline-44')
      second.send({ t: 'term-detach', termId: resumed.termId })
      second.send({ t: 'term-input', termId: resumed.termId, data: 'exit 99\n' })
      second.send({ t: 'term-close', termId: resumed.termId })
      second.send({ ...open, resumeKey: crypto.randomUUID() })
      const otherTab = await second.until('term-opened')
      expect(otherTab.termId).not.toBe(resumed.termId)
      second.send({ t: 'term-close', termId: otherTab.termId })
      expect(await second.until('term-closed')).toMatchObject({ termId: otherTab.termId })
      second.send({ ...open, resumeOnly: true })
      expect(await second.until('term-opened')).toMatchObject({ termId: resumed.termId })
      second.send({ t: 'term-input', termId: resumed.termId, data: 'exit 7\n' })
      expect((await second.until('term-exit')).code).toBe(7)
      second.send({ ...open, resumeOnly: true })
      expect(await second.until('term-opened')).toMatchObject({ termId: opened.termId, exit: { code: 7 } })
      second.send({ t: 'term-close', termId: resumed.termId })
      await second.until('term-closed')
      second.send({ ...open, resumeOnly: true })
      expect((await second.until('term-error')).message).toContain('no longer available')
    }
    finally { second.close() }
  })

  it('recovers each pane’s scrollback with a fresh shell after the host restarts', async () => {
    let client = await TestClient.connect(url())
    const sendOutput = async (termId: number, command: string, expected: string) => {
      client.send({ t: 'term-input', termId, data: `${command}\n` })
      let output = ''
      for (let i = 0; i < 30 && !output.includes(expected); i++) output += (await client.until('term-data')).data ?? ''
      expect(output).toContain(expected)
    }
    const restart = async () => {
      harness.stop()
      client.close()
      harness = await serve({ port: 0, databasePath: join(dir, 'test.sqlite') })
      port = harness.server.port!
      client = await TestClient.connect(url())
      await client.until('ready')
    }

    try {
      await client.until('ready')
      const workspaceId = await openWorkspace(client)
      await harness.engine.dispatch({ id: 'persist-trust', at: 3, command: { type: 'workspace.trust', workspaceId, trusted: true } })
      for (const id of ['persist-session', 'other-session'])
        await harness.engine.dispatch({ id, at: 3, command: { type: 'session.create', workspaceId, driverKind: 'claude' } })
      const sessionId = derivedId('persist-session')
      const left = { t: 'term-open', workspaceId, sessionId, resumeKey: crypto.randomUUID() }
      const right = { ...left, resumeKey: crypto.randomUUID() }
      client.send(left)
      const first = await client.until('term-opened')
      await sendOutput(first.termId, 'export HARNESS_PANE_VALUE=41; printf "left-%d\\n" "$HARNESS_PANE_VALUE"', 'left-41')
      client.send(right)
      const second = await client.until('term-opened')
      await sendOutput(second.termId, 'printf "right-%d\\n" $((70+3))', 'right-73')

      await restart()
      client.send({ ...left, sessionId: derivedId('other-session'), resumeOnly: true })
      expect((await client.until('term-error', 'term-opened')).t).toBe('term-error')
      client.send({ ...left, resumeOnly: true })
      const recovered = await client.until('term-error', 'term-opened')
      expect(recovered.t).toBe('term-opened')
      const history = Terminal.fromCheckpoint(recovered.checkpoint).toText()
      expect(history).toContain('left-41')
      expect(history).toContain('[Host restarted. Previous output restored.]')
      expect(history).not.toContain('right-73')
      await sendOutput(recovered.termId, 'printf "fresh-%s\\n" "${HARNESS_PANE_VALUE:-empty}"', 'fresh-empty')
      client.send({ ...right, resumeOnly: true })
      const recoveredRight = await client.until('term-opened')
      expect(Terminal.fromCheckpoint(recoveredRight.checkpoint).toText()).toContain('right-73')

      using writer = new Database(join(dir, 'test.sqlite'))
      writer.exec('BEGIN IMMEDIATE')
      try {
        client.send({ t: 'term-close', termId: recovered.termId })
        expect(await client.until('term-error', 'term-closed')).toMatchObject({ t: 'term-error', termId: recovered.termId })
      }
      finally { writer.exec('ROLLBACK') }
      client.send({ t: 'term-close', termId: recovered.termId })
      await client.until('term-closed')
      await restart()
      client.send({ ...left, resumeOnly: true })
      expect((await client.until('term-error', 'term-opened')).t).toBe('term-error')
      client.send({ ...right, resumeOnly: true })
      const surviving = await client.until('term-opened')
      expect(Terminal.fromCheckpoint(surviving.checkpoint).toText()).toContain('right-73')
    }
    finally { client.close() }
  })

  it('clears the attached terminal for every peer and keeps the running shell and other tabs', async () => {
    let client = await TestClient.connect(url())
    const peer = await TestClient.connect(url())
    try {
      await Promise.all([client.until('ready'), peer.until('ready')])
      const workspaceId = await openWorkspace(client)
      await harness.engine.dispatch({ id: 'clear-trust', at: 3, command: { type: 'workspace.trust', workspaceId, trusted: true } })
      const commandId = 'clear-thread'
      await harness.engine.dispatch({ id: commandId, at: 3, command: { type: 'session.create', workspaceId, driverKind: 'claude' } })
      const open = { t: 'term-open', workspaceId, sessionId: derivedId(commandId), resumeKey: crypto.randomUUID() }
      const other = { ...open, resumeKey: crypto.randomUUID() }
      const print = async (termId: number, data: string, marker: string) => {
        client.send({ t: 'term-input', termId, data })
        let output = ''
        for (let i = 0; i < 30 && !output.includes(marker); i++) output += (await client.until('term-data')).data
        expect(output).toContain(marker)
      }
      client.send(other)
      const otherTab = await client.until('term-opened')
      client.send(open)
      const { termId } = await client.until('term-opened')
      await print(termId, 'export HARNESS_CLEAR_FIXTURE=43; printf "discard-%d\\n" "$HARNESS_CLEAR_FIXTURE"\n', 'discard-43')

      peer.send({ t: 'term-clear', termId })
      peer.send({ ...open, resumeOnly: true })
      const attached = await peer.until('term-opened', 'term-cleared')
      expect(attached.t).toBe('term-opened')
      expect(Terminal.fromCheckpoint(attached.checkpoint).toText()).toContain('discard-43')

      using writer = new Database(join(dir, 'test.sqlite'))
      writer.exec('BEGIN IMMEDIATE')
      try {
        await print(otherTab.termId, 'printf "keep-%d\\n" $((40+2))\n', 'keep-42')
        // Let the other pane's 500 ms checkpoint run while writes are locked.
        await Bun.sleep(550)
        peer.send({ t: 'term-clear', termId })
        expect(await peer.until('term-clear-error', 'term-cleared')).toMatchObject({ t: 'term-clear-error', termId })
      }
      finally { writer.exec('ROLLBACK') }
      peer.send({ ...open, resumeOnly: true })
      expect(Terminal.fromCheckpoint((await peer.until('term-opened')).checkpoint).toText()).toContain('discard-43')

      peer.send({ t: 'term-clear', termId })
      for (const observer of [client, peer])
        expect(await observer.until('term-cleared')).toMatchObject({ termId })
      client.send({ ...open, resumeOnly: true })
      const cleared = await client.until('term-opened')
      expect(cleared.termId).toBe(termId)
      expect(Terminal.fromCheckpoint(cleared.checkpoint).toText()).not.toContain('discard-43')
      await print(termId, 'printf "live-%d\\n" "$HARNESS_CLEAR_FIXTURE"\n', 'live-43')

      harness.stop()
      client.close()
      harness = await serve({ port: 0, databasePath: join(dir, 'test.sqlite') })
      port = harness.server.port!
      client = await TestClient.connect(url())
      await client.until('ready')
      client.send({ ...open, resumeOnly: true })
      const history = Terminal.fromCheckpoint((await client.until('term-opened')).checkpoint).toText()
      expect(history).toContain('live-43')
      expect(history).not.toContain('discard-43')
      client.send({ ...other, resumeOnly: true })
      expect(Terminal.fromCheckpoint((await client.until('term-opened')).checkpoint).toText()).toContain('keep-42')
    }
    finally {
      peer.close()
      client.close()
    }
  })

  it('resizes a live terminal, and the shell sees the new size', async () => {
    // The native backend (pty-shim.c via TinyCC) is what makes this possible;
    // asked via `stty size` so the answer comes from the kernel's winsize,
    // not from anything this test wrote.
    const client = await TestClient.connect(url())
    await client.until('ready')
    const workspaceId = await openWorkspace(client)

    client.send({ t: 'term-open', workspaceId, cols: 60, rows: 12 })
    const opened = await client.until('term-opened')

    async function sttySize(marker: string): Promise<string> {
      // The command echo shows the unexpanded substitution, so `marker-NxM`
      // can only come from the shell's answer.
      client.send({ t: 'term-input', termId: opened.termId, data: `echo "${marker}-$(stty size | tr ' ' 'x')"\n` })
      let seen = ''
      const want = new RegExp(`${marker}-(\\d+x\\d+)`)
      for (let i = 0; i < 60; i++) {
        const frame = await client.next()
        if (frame?.t === 'term-data' && frame.termId === opened.termId) seen += frame.data
        if (frame?.t === 'timeout') break
        const match = seen.match(want)
        if (match?.[1]) return match[1]
      }
      return ''
    }

    expect(await sttySize('sz1')).toBe('12x60')

    client.send({ t: 'term-resize', termId: opened.termId, cols: 96, rows: 30 })
    // The resize is an ioctl away, but give the event loop a beat.
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(await sttySize('sz2')).toBe('30x96')

    // The slave must be the shell's *controlling* terminal, not merely its
    // stdio — job control and ^C-to-the-foreground-group depend on it. A
    // shell without one reports tpgid 0 (macOS) or -1 (Linux).
    client.send({ t: 'term-input', termId: opened.termId, data: 'echo "jc-$(ps -o tpgid= -p $$ | tr -d \' \')"\n' })
    let jc = ''
    for (let i = 0; i < 60; i++) {
      const frame = await client.next()
      if (frame?.t === 'term-data' && frame.termId === opened.termId) jc += frame.data
      if (frame?.t === 'timeout') break
      if (/jc-\S+\r?\n/.test(jc.replace(/\x1B\[[0-9;?]*[a-z]/gi, ''))) break
    }
    const tpgid = Number(jc.replace(/\x1B\[[0-9;?]*[a-z]/gi, '').match(/jc-(-?\d+)/)?.[1] ?? 0)
    expect(tpgid).toBeGreaterThan(0)

    client.send({ t: 'term-close', termId: opened.termId })
    client.close()
  })
})

describe('the render cache', () => {
  // The real template renders here — slow, so one test carries the whole
  // contract: concurrent miss, equivalent URL hit, state invalidation.
  // The view resolves from cwd, which under `bun test` is the package dir.
  it('renders once per state change and invalidates on the next event', async () => {
    const root = join(import.meta.dir, '../../..')
    const previousCwd = process.cwd()
    process.chdir(root)
    try {
      const base = `http://127.0.0.1:${port}`
      const [first, duplicate] = await Promise.all([
        fetch(`${base}/`),
        fetch(`${base}/?tracking=concurrent`),
      ])
      expect(first.status).toBe(200)
      expect(duplicate.status).toBe(200)
      expect([first, duplicate].map(response => response.headers.get('x-render-cache')).sort())
        .toEqual(['coalesced', 'miss'])
      const body = await first.text()
      expect(await duplicate.text()).toBe(body)
      const factoryPath = (html: string) => /data-stx-page-factory src="([^"]+)"/u.exec(html)?.[1]
      const sharedFactory = factoryPath(body)
      expect(sharedFactory).toMatch(/^\/_stx\/modules\.[0-9a-f]{16}\.js$/u)
      const probePath = /<script stx-inline data-stx-scoped data-stx-run="always" src="(\/_stx\/native-probe\.[0-9a-f]{16}\.js)"><\/script>/u.exec(body)?.[1]
      expect(probePath).toBeDefined()
      const probe = await fetch(`${base}${probePath}`)
      expect(probe.status).toBe(200)
      expect(probe.headers.get('cache-control')).toContain('immutable')
      const probeCode = await probe.text()
      expect(probeCode).toContain('/native-probe')
      expect(probeCode).not.toContain('initialHasTurns')
      const assets = [...new Set(Array.from(
        body.matchAll(/(?:src|href)="(\/_stx\/(?:runtime|router|modules|css)\.[0-9a-f]{16}\.(?:js|css))"/gu),
        match => match[1]!,
      ))]
      expect(assets.some(path => path.startsWith('/_stx/runtime.'))).toBe(true)
      expect(assets.some(path => path.startsWith('/_stx/css.'))).toBe(true)
      for (const path of assets) {
        const asset = await fetch(`${base}${path}`)
        expect(asset.status).toBe(200)
        expect(asset.headers.get('cache-control')).toContain('immutable')
        expect(asset.headers.get('content-type')).toContain(path.endsWith('.css') ? 'text/css' : 'text/javascript')
        expect((await asset.text()).length).toBeGreaterThan(0)
      }
      expect((await fetch(`${base}/_stx/runtime.0000000000000000.js`)).status).toBe(404)

      const second = await fetch(`${base}/?ignored=tracking&draft=invalid`)
      expect(second.headers.get('x-render-cache')).toBe('hit')
      expect(await second.text()).toBe(body)

      // A request with a different render input gets its own cache entry.
      const other = await fetch(`${base}/?profile=1`)
      expect(other.headers.get('x-render-cache')).toBe('miss')

      const client = await TestClient.connect(url())
      await client.until('ready')
      client.send({
        t: 'dispatch',
        envelope: { id: 'rc_1', at: Date.now(), command: { type: 'profile.create', name: 'Private render cache fixture' } },
      })
      await client.until('dispatched')
      client.close()

      const third = await fetch(`${base}/`)
      expect(third.headers.get('x-render-cache')).toBe('miss')
      // The invalidation was not ceremonial: the new state is in the page.
      const updatedBody = await third.text()
      expect(updatedBody).toContain('Private render cache fixture')
      expect(factoryPath(updatedBody)).toBe(sharedFactory)
      const factory = await fetch(`${base}${sharedFactory}`)
      expect(factory.status).toBe(200)
      expect(await factory.text()).not.toContain('Private render cache fixture')

      const fresh = await fetch(`${base}/?project=none&draft=web_cache_one`)
      const freshBody = await fresh.text()
      expect(fresh.headers.get('x-render-cache')).toBe('miss')
      expect(freshBody).toMatch(/aria-label="Message"\s+autofocus/u)
      expect(freshBody).not.toContain('web_cache_one')

      const anotherDraft = await fetch(`${base}/?project=none&draft=web_cache_two`)
      expect(anotherDraft.headers.get('x-render-cache')).toBe('hit')
      expect(await anotherDraft.text()).toBe(freshBody)

      const ordinaryDraft = await harness.server.fetch(new Request(`${base}/?project=none&draft=invalid`))
      expect(ordinaryDraft.status).toBe(200)
      expect(ordinaryDraft.headers.get('x-render-cache')).toBe('miss')
      expect(await ordinaryDraft.text()).not.toMatch(/aria-label="Message"\s+autofocus/u)
    }
    finally {
      process.chdir(previousCwd)
    }
  }, 60000)
})
