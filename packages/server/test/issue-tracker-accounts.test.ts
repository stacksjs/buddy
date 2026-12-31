import type { TrackerProbes } from '../src/issue-tracker-accounts'
import type { WorkspaceState } from '@harness/engine'
import { afterEach, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acceptedIssueProjects } from '@harness/contract'
import { linearIssueBindingsFor, probeLinearAccount } from '../src/linear-issues'
import { IssueTrackerAccounts, TrackerAccountError } from '../src/issue-tracker-accounts'

const folders: string[] = []
const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})
const folder = () => {
  const path = join(mkdtempSync(join(tmpdir(), 'harness-trackers-')), 'trackers')
  folders.push(join(path, '..'))
  return path
}
const signal = new AbortController().signal
const probes: TrackerProbes = { jira: async () => { throw new Error('unused') }, linear: async (token) => {
  if (token.includes('bad')) throw new TrackerAccountError('Linear did not accept this key.')
  const [, scope, viewer] = /key-(\w+)-(\w+)/u.exec(token)!
  return { scope: scope!, viewer: viewer!, name: viewer!, projects: [{ key: 'ENG', name: 'Engineering' }] }
} }
const workspace = (issueProjects: WorkspaceState['issueProjects'], extra: Partial<WorkspaceState> = {}): WorkspaceState =>
  ({ id: 7, profileId: 1, path: '/work/app', trusted: true, issueProjects, ...extra })

it('keeps two teams with the same key apart by account', async () => {
  const directory = folder()
  const accounts = new IssueTrackerAccounts(directory, probes)
  const atlas = await accounts.connect('linear', { token: ' key-atlas-riley ' }, signal)
  const client = await accounts.connect('linear', { token: 'key-client-riley' }, signal)
  const bound = linearIssueBindingsFor(workspace([{ account: atlas.id, project: 'ENG' }, { account: client.id, project: 'ENG' }]))
  expect(bound.map(row => row.key)).toEqual(['linear:linear.app/atlas/eng', 'linear:linear.app/client/eng'])
  expect(bound.map(row => readFileSync(row.credentialFile, 'utf8').trim())).toEqual(['key-atlas-riley', 'key-client-riley'])
  expect(statSync(bound[0]!.credentialFile).mode & 0o777).toBe(0o600)
  expect(statSync(directory).mode & 0o777).toBe(0o700)
  expect(JSON.stringify(accounts.list())).not.toContain('key-')
  // An untrusted project reads nothing.
  expect(linearIssueBindingsFor(workspace([{ account: atlas.id, project: 'ENG' }], { trusted: false }))).toEqual([])
  accounts.close()
  expect(linearIssueBindingsFor(workspace([{ account: atlas.id, project: 'ENG' }]))).toEqual([])

  // A restart finds them again.
  const reopened = new IssueTrackerAccounts(directory, probes)
  expect(reopened.list().map(account => account.scope)).toEqual(['atlas', 'client'])
  expect(linearIssueBindingsFor(workspace([{ account: atlas.id, project: 'ENG' }]))).toHaveLength(1)
  reopened.close()
})

it('replaces the key of a connected account, and keeps the old one when the new one fails', async () => {
  const directory = folder()
  const accounts = new IssueTrackerAccounts(directory, probes)
  const first = await accounts.connect('linear', { token: 'key-atlas-riley-1' }, signal)
  const again = await accounts.connect('linear', { token: 'key-atlas-riley-2' }, signal)
  expect(again.id).toBe(first.id)
  await expect(accounts.connect('linear', { token: 'bad' }, signal)).rejects.toThrow('did not accept')
  expect(readFileSync(join(directory, first.id + '.key'), 'utf8')).toBe('key-atlas-riley-2\n')
  expect(readdirSync(directory)).toHaveLength(2)
  expect(await accounts.disconnect(first.id)).toBe(true)
  expect(await accounts.disconnect('../' + first.id)).toBe(false)
  expect(existsSync(join(directory, first.id + '.key'))).toBe(false)
  accounts.close()
})

it('accepts only well-formed bindings', () => {
  const account = crypto.randomUUID()
  expect(acceptedIssueProjects([{ account, project: 'ENG', extra: 1 }, { account, project: 'ENG' }])).toEqual([{ account, project: 'ENG' }])
  for (const wrong of [null, [{ account: '../key', project: 'ENG' }], [{ account, project: 'eng/..' }], [null], Array.from({ length: 51 }, () => ({ account, project: 'A' }))])
    expect(acceptedIssueProjects(wrong)).toBeNull()
})

it('reads every page of teams and sends the key to Linear only', async () => {
  const asked: string[] = []
  const viewer = 'a7c8d3e3-3bbc-41dc-96e4-210ec153fd94'
  globalThis.fetch = Object.assign(async (url: unknown, init?: RequestInit) => {
    asked.push(String(url))
    if ((init!.headers as Record<string, string>).Authorization !== 'lin_api_goodkey123') return new Response(null, { status: 401 })
    const { after } = JSON.parse(String(init!.body)).variables
    return Response.json({ data: { organization: { urlKey: 'Atlas' }, viewer: { id: viewer, displayName: 'Riley' },
      teams: after ? { nodes: [{ key: 'OPS', name: 'Operations' }], pageInfo: { hasNextPage: false } }
        : { nodes: [{ key: 'ENG', name: 'Engineering' }, { key: 'not a key' }], pageInfo: { hasNextPage: true, endCursor: 'next' } } } })
  }, { preconnect: realFetch.preconnect })
  expect(await probeLinearAccount('lin_api_goodkey123', {}, signal)).toEqual({ scope: 'atlas', viewer, name: 'Riley',
    projects: [{ key: 'ENG', name: 'Engineering' }, { key: 'OPS', name: 'Operations' }] })
  await expect(probeLinearAccount('lin_api_wrongkey1', {}, signal)).rejects.toThrow('did not accept')
  asked.splice(0)
  await expect(probeLinearAccount('hello', {}, signal)).rejects.toThrow('starts with lin_api_')
  expect(asked).toEqual([])
})
