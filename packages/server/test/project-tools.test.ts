import { emptyState } from '@harness/engine'
import { afterAll, beforeAll, expect, it } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bundledBuddy, ProjectTools, projectToolsHref, projectToolsView, respondProjectTools, toolGroups } from '../src/project-tools'
import { checkout, git, standInBuddy } from './support/stand-in-buddy'

const folder = realpathSync(mkdtempSync(join(tmpdir(), 'harness-tools-')))
const savedProjects = process.env.BUDDY_PROJECTS_FILE
const open: ProjectTools[] = []
const state = emptyState()
let standIn: () => string[]

beforeAll(() => {
  process.env.BUDDY_PROJECTS_FILE = join(folder, 'projects.json')
  const { path: sum, cli } = standInBuddy(folder)
  standIn = cli
  state.workspaces.set(1, { id: 1, profileId: 1, path: sum, trusted: true })
  state.workspaces.set(2, { id: 2, profileId: 1, path: checkout(folder, 'untrusted'), trusted: false })
  state.workspaces.set(3, { id: 3, profileId: 1, path: checkout(folder, 'elsewhere', 'https://gitlab.com/acme/elsewhere.git'), trusted: true })
})
afterAll(() => {
  open.forEach(tools => tools.close())
  if (savedProjects === undefined) delete process.env.BUDDY_PROJECTS_FILE
  else process.env.BUDDY_PROJECTS_FILE = savedProjects
  rmSync(folder, { recursive: true, force: true })
})

function start(name: string) {
  const tools = new ProjectTools({
    directory: join(folder, name), state: () => state, cli: standIn, token: async () => 'stand-in',
    // The Stacks CLI knows a folder this app does not trust, and one it has never seen.
    registered: () => [{ id: 'stacks-untrusted', name: 'untrusted', path: join(folder, 'untrusted') }, { id: 'stacks-other', name: 'other', path: join(folder, 'other') }],
  })
  open.push(tools)
  const ask = async (path: string, body?: unknown) => {
    const url = new URL(`http://127.0.0.1${path}`)
    const response = await respondProjectTools(tools, new Request(url, body === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }), url)
    return { status: response.status, data: await response.json() as any }
  }
  const settled = async (id: string) => {
    for (let tries = 0; tries < 400; tries++) {
      const { picked } = (await ask(`/api/tools/runs?run=${id}`)).data
      if (picked.status !== 'running' && !picked.fixes.some((fix: any) => fix.check?.status === 'running')) return picked
      await Bun.sleep(25)
    }
    throw new Error('The run did not finish.')
  }
  return { tools, ask, settled }
}

it('offers every action once, for the thing it works on', () => {
  const offered = (['project', 'pull', 'issue'] as const).flatMap(kind => toolGroups(kind).flatMap(group => group.actions.map(action => action.id)))
  expect(offered).toHaveLength(25)
  expect(new Set(offered).size).toBe(25)
  expect(bundledBuddy()?.[1]).toMatch(/(?:packages\/buddy\/bin\/entry\.ts|@buddysh\/buddy\/dist\/bin\/entry\.js)$/)
  expect(bundledBuddy(folder)).toBeUndefined()
})

it('reads the address of a pull request, an issue, or a project', () => {
  const href = projectToolsHref('https://github.com/Acme/Sum/pull/7', '/pull-requests?profile=1')
  expect(projectToolsView(new URL(href, 'http://127.0.0.1').searchParams)).toMatchObject({
    kind: 'pull', number: 7, repository: 'acme/sum', heading: 'Pull request acme/sum #7', from: '/pull-requests?profile=1',
  })
  expect(projectToolsHref('https://github.com/acme/sum/issues/3', '/')).toContain('issue=3')
  expect(projectToolsHref('https://gitlab.com/acme/sum/-/merge_requests/7', '/')).toBe('')
  expect(projectToolsView(new URLSearchParams({ repository: 'acme/sum', pull: '7; ls' }))).toBeNull()
  expect(projectToolsView(new URLSearchParams({ pull: '7' }))).toBeNull()
  expect(projectToolsView(new URLSearchParams({ from: 'https://example.test/issues' }))).toMatchObject({ kind: 'project', from: '/' })
})

it('works only in projects that are trusted here', async () => {
  checkout(folder, 'other')
  const { ask } = start('trust')
  expect((await ask('/api/tools/projects')).data.projects.map((project: any) => project.repository)).toEqual(['acme/sum', 'acme/other'])
  expect(await ask('/api/tools/runs', { action: 'scan', repository: 'acme/untrusted' })).toMatchObject({ status: 404 })
  expect(await ask('/api/tools/runs', { action: 'scan', project: 'stacks-untrusted' })).toMatchObject({ status: 404 })
  state.workspaces.get(2)!.trusted = true
  expect(await ask('/api/tools/runs', { action: 'scan', repository: 'acme/untrusted' })).toMatchObject({ status: 202 })
  state.workspaces.get(2)!.trusted = false
})

it('asks before it changes something, and stops a run', async () => {
  const { ask, settled } = start('runs')
  expect(await ask('/api/tools/runs', { action: 'update', repository: 'acme/sum' })).toEqual({ status: 409, data: { message: 'Confirm the action before running it.' } })
  const { data: { run } } = await ask('/api/tools/runs', { action: 'update', repository: 'acme/sum', confirmed: true })
  expect(run).toMatchObject({ title: 'Create dependency PRs', repository: 'acme/sum', status: 'running', number: null })
  expect((await ask('/api/tools/runs', { action: 'scan', repository: 'acme/sum' })).status).toBe(409)
  expect((await ask('/api/tools/runs/cancel', { runId: run.id })).status).toBe(202)
  expect((await settled(run.id)).status).toBe('cancelled')
  const scan = (await ask('/api/tools/runs', { action: 'scan', repository: 'acme/sum' })).data.run
  expect(await settled(scan.id)).toMatchObject({ status: 'complete', output: 'acme/sum signed in scan', report: null, fixes: [] })
  expect((await ask('/api/tools/runs')).data.runs.map((item: any) => item.action)).toEqual(['scan', 'update'])
})

it('shows a review, and takes its fix to a tested commit', async () => {
  const { ask, settled } = start('fixes')
  const { data: { run } } = await ask('/api/tools/runs', { action: 'preview-pr-fixes', repository: 'acme/sum', kind: 'pull', number: 7 })
  const review = await settled(run.id)
  expect(review.report).toMatchObject({ summary: 'Adds two numbers.', counts: '1 finding · 1 major', findings: [{ location: 'sum.ts:1', severity: 'major', category: 'bug', description: 'It subtracts.' }] })
  expect(review.fixes).toMatchObject([{ index: 0, place: 'sum.ts:1', worktree: '', check: null, checkLabel: 'Tests not run', commit: null }])
  const work = (action: string, more = {}) => ask('/api/tools/fixes', { action, runId: run.id, fixIndex: 0, confirmed: true, ...more })
  expect((await work('delete')).status).toBe(400)
  expect((await work('apply')).status).toBe(200)
  expect((await work('commit', { message: 'fix: add' })).status).toBe(409)
  expect((await work('test')).status).toBe(202)
  expect((await settled(run.id)).fixes[0]).toMatchObject({ checkLabel: '1 test passed', check: { status: 'passed', files: ['sum.test.ts'] } })
  const { data: commit } = await work('commit', { message: 'fix: add' })
  expect(git(join(folder, 'sum'), 'log', '-1', '--format=%s', commit.branch)).toBe('fix: add')
  expect((await work('remove')).data).toEqual({ removed: true, branch: commit.branch })
}, 60_000)
