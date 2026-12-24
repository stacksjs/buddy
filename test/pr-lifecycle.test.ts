import type { UpdateCandidate } from '../src/rules/version-policy'
import type { BuddyConfig, PackageUpdate, PullRequest, UpdateSelection } from '../src/types'
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { chmod, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { Buddy } from '../src/buddy'
import { DASHBOARD_MARKER } from '../src/dashboard/find-dashboard'
import { GitHubProvider } from '../src/git/github-provider'
import { belongsToGroup, isDeclined, refreshedLabels, wasClosedByBuddy } from '../src/pr/lifecycle'
import { parseManifest } from '../src/pr/pr-manifest'
import { RegistryClient } from '../src/registry/registry-client'
import { SecurityAdvisoryService } from '../src/services/security-advisories'
import { createGitFixture } from './fixtures/git-repo'
import { InMemoryProvider } from './git/in-memory-provider'

const TOKENS = ['GITHUB_TOKEN', 'BUDDY_TOKEN', 'BUDDY_BOT_TOKEN', 'GITHUB_REPOSITORY']
const savedTokens = Object.fromEntries(TOKENS.map(name => [name, process.env[name]]))
const DELEGATED = [
  'getPullRequests',
  'updatePullRequest',
  'closePullRequest',
  'reopenPullRequest',
  'createPullRequest',
  'createComment',
  'listOwnComments',
  'commitChanges',
  'cancelAutoMerge',
  'createBranch',
  'deleteBranch',
  'branchExists',
  'getIssues',
  'createIssue',
  'updateIssue',
] as const

let root: string
let provider: InMemoryProvider
/** Published versions by package, newest first; every one is declared at 1.0.0. */
let published: Record<string, string[]>

function sizeOf(version: string): UpdateCandidate['updateType'] {
  const [major, minor] = version.split('.')
  return major !== '1' ? 'major' : minor !== '0' ? 'minor' : 'patch'
}

function buddyFor(config: BuddyConfig = {}): Buddy {
  const buddy = new Buddy({
    logLevel: 'silent',
    repository: { provider: 'github', owner: 'o', name: 'r' },
    security: { enabled: false },
    releaseNotes: { enabled: false },
    ...config,
  } as BuddyConfig, root)

  // On the prototype, because some checks scan through a Buddy of their own.
  spyOn(RegistryClient.prototype, 'getOutdatedPackages').mockImplementation(async () => Object.entries(published).map(([name, versions]) => ({
    name,
    currentVersion: '1.0.0',
    newVersion: versions[0]!,
    updateType: sizeOf(versions[0]!),
    dependencyType: 'dependencies',
    file: 'package.json',
    alternatives: async () => versions.slice(1).map(version => ({ version, updateType: sizeOf(version) })),
  })))
  return buddy
}

async function run(selection?: UpdateSelection, config?: BuddyConfig): Promise<void> {
  const buddy = buddyFor(config)
  await buddy.createPullRequests(await buddy.scanBaseBranch(selection))
}

const open = (): Promise<PullRequest[]> => provider.getPullRequests('open')
const contents = (pr: PullRequest | undefined): Record<string, string> =>
  Object.fromEntries((parseManifest(pr?.body)?.updates ?? []).map(({ name, target }) => [name, target]))

beforeEach(async () => {
  for (const name of TOKENS)
    delete process.env[name]
  process.env.GITHUB_TOKEN = 'test-token'
  root = await mkdtemp(join(tmpdir(), 'buddy-lifecycle-'))
  published = { 'left-pad': ['1.0.1'], 'react': ['1.2.0', '1.0.9'] }
  await Bun.write(join(root, 'package.json'), JSON.stringify({ dependencies: { 'left-pad': '^1.0.0', 'react': '^1.0.0', 'vue': '^1.0.0' } }, null, 2))

  provider = new InMemoryProvider()
  await provider.createBranch('main', 'main').catch(() => {})
  for (const method of DELEGATED) {
    spyOn(GitHubProvider.prototype, method as 'closePullRequest')
      .mockImplementation(((...args: unknown[]) => (provider[method] as (...args: unknown[]) => unknown)(...args)) as never)
  }
  spyOn(GitHubProvider.prototype, 'getPullRequestFiles').mockResolvedValue(['package.json'])
  spyOn(globalThis, 'fetch').mockImplementation((async () => new Response('{}', { status: 404 })) as unknown as typeof fetch)
})

afterEach(async () => {
  mock.restore()
  for (const name of TOKENS) {
    if (savedTokens[name] === undefined)
      delete process.env[name]
    else
      process.env[name] = savedTokens[name]
  }
  await rm(root, { recursive: true, force: true })
})

describe('closing a pull request', () => {
  it('declines the versions it carried, and only those', async () => {
    await run()
    const [first] = await open()
    expect(contents(first)).toEqual({ 'left-pad': '1.0.1', 'react': '1.2.0' })

    await provider.closePullRequest(first!.number)
    await run()
    expect(await open()).toEqual([])

    published['left-pad'] = ['1.0.2']
    await run()
    expect((await open()).map(contents)).toEqual([{ 'left-pad': '1.0.2' }])
  })

  it('keeps honouring it once another pull request is open', async () => {
    await run()
    await provider.closePullRequest((await open())[0]!.number)
    published.vue = ['1.1.0']
    await run()
    await run()

    const [pr] = await open()
    expect(contents(pr)).toEqual({ vue: '1.1.0' })
    await buddyFor().refreshPullRequest(provider, pr!, { force: true })
    expect(contents((await open())[0])).toEqual({ vue: '1.1.0' })
  })

  it('is undone by reopening it', async () => {
    await run()
    const [first] = await open()
    await provider.closePullRequest(first!.number)
    await provider.reopenPullRequest(first!.number)
    published.vue = ['1.1.0']
    await run()

    expect((await open()).map(contents)).toEqual([{ 'left-pad': '1.0.1', 'react': '1.2.0', 'vue': '1.1.0' }])
  })

  it('declines a major version as a whole', () => {
    const update = { name: 'react', currentVersion: '1.0.0', updateType: 'major', dependencyType: 'dependencies', file: 'package.json' } as const
    const declined = [{ name: 'react', current: '1.0.0', target: '2.0.0', type: 'major' as const, file: 'package.json', dependencyType: 'dependencies' }]

    expect(isDeclined({ ...update, newVersion: '2.4.0' }, declined)).toBe(true)
    expect(isDeclined({ ...update, newVersion: '3.0.0' }, declined)).toBe(false)
    expect(isDeclined({ ...update, newVersion: '1.9.0', updateType: 'minor' }, declined)).toBe(false)
    expect(isDeclined({ ...update, newVersion: '2.0.0', dependencyType: 'docker-image', file: 'Dockerfile' }, declined)).toBe(false)
  })

  it('does not count when buddy did it', async () => {
    published = { 'left-pad': ['1.0.1'] }
    await run()
    const [first] = await open()
    await Bun.write(join(root, 'package.json'), JSON.stringify({ dependencies: { 'left-pad': '^1.0.1', 'vue': '^1.0.0' } }))
    published = { vue: ['1.1.0'] }
    await buddyFor().checkAndCloseSatisfiedPRs(provider)

    const [closed] = await provider.getPullRequests('closed')
    expect(closed!.number).toBe(first!.number)
    expect(wasClosedByBuddy(closed!)).toBe(true)

    // Somebody reverts the update, so it is needed after all.
    await Bun.write(join(root, 'package.json'), JSON.stringify({ dependencies: { 'left-pad': '^1.0.0' } }))
    published = { 'left-pad': ['1.0.1'] }
    await run()
    const [again] = await open()
    expect(again!.number).toBe(first!.number)
    expect(wasClosedByBuddy(again!)).toBe(false)
  })
})

describe('a pull request an older buddy closed', () => {
  const closeAsBefore = async (comment: string): Promise<void> => {
    await run()
    const [first] = await open()
    await provider.createComment(first!.number, comment)
    await provider.closePullRequest(first!.number)
  }

  it('does not decline its updates', async () => {
    await closeAsBefore('🤖 **Auto-closing satisfied PR**\n\nAll done.')
    await run()

    expect((await open()).map(contents)).toEqual([{ 'left-pad': '1.0.1', 'react': '1.2.0' }])
  })

  it('is taken as declined when buddy said nothing about it, or nobody can tell', async () => {
    await closeAsBefore('A comment about something else')
    await run()
    expect(await open()).toEqual([])

    spyOn(provider, 'listOwnComments').mockRejectedValue(new Error('down'))
    await run()
    expect(await open()).toEqual([])
  })
})

describe('runs that look at part of the updates', () => {
  it('leave the rest of the open pull request in place', async () => {
    await run({ strategy: 'minor' })
    published['left-pad'] = ['1.0.2']
    published.react = ['2.0.0', '1.3.0', '1.0.9']
    await run({ strategy: 'patch' })

    const prs = await open()
    expect(prs).toHaveLength(1)
    // React stays the minor update it was, at its newest minor version.
    expect(contents(prs[0])).toEqual({ 'left-pad': '1.0.2', 'react': '1.3.0' })
    expect(prs[0]!.labels).toContain('minor')
  })

  it('propose only their part when nothing is open', async () => {
    await run({ strategy: 'patch' })
    expect((await open()).map(contents)).toEqual([{ 'left-pad': '1.0.1', 'react': '1.0.9' }])
  })

  it('drop an update that has landed since', async () => {
    await run()
    delete published.react
    published['left-pad'] = ['1.0.2']
    await run({ strategy: 'patch' })
    expect((await open()).map(contents)).toEqual([{ 'left-pad': '1.0.2' }])
  })

  it('work the same for named packages', async () => {
    await run()
    published['left-pad'] = ['1.0.2']
    await run({ packages: ['left-pad'] })
    expect((await open()).map(contents)).toEqual([{ 'left-pad': '1.0.2', 'react': '1.2.0' }])

    await provider.mergePullRequest((await open())[0]!.number)
    published.vue = ['1.1.0']
    await run({ packages: ['vue'] })
    expect((await open()).map(contents)).toEqual([{ vue: '1.1.0' }])
  })

  it('refresh a wider pull request than the configured strategy would open', async () => {
    await run({ strategy: 'minor' })
    const [pr] = await open()
    await buddyFor({ packages: { strategy: 'patch' } }).refreshPullRequest(provider, pr!, { force: true })
    expect(contents((await open())[0])).toEqual({ 'left-pad': '1.0.1', 'react': '1.2.0' })
  })
})

// Seen on stacksjs/buddy#1475: a pantry.lock that lists only Bun never changes
// with package.json, and its absence had the branch force-pushed every run.
describe('an open pull request without a lock file its manifest has', () => {
  const originalPath = process.env.PATH
  let dispose: () => void

  /** Work in a git checkout whose `pantry` does what the script says. */
  async function useProject(pantry: string): Promise<void> {
    const fixture = createGitFixture({
      'package.json': await Bun.file(join(root, 'package.json')).text(),
      'pantry.lock': '{"packages":{}}\n',
      'bin/pantry': `#!/bin/sh\n${pantry}\n`,
    })
    await rm(root, { recursive: true, force: true })
    dispose = fixture.dispose
    root = fixture.checkout
    await chmod(join(root, 'bin/pantry'), 0o755)
    process.env.PATH = `${join(root, 'bin')}:${originalPath}`
  }

  afterEach(() => {
    process.env.PATH = originalPath
    dispose()
  })

  /** Open the pull request, then offer it the same updates again. */
  async function runTwice(): Promise<{ commits: number, rewrites: number }> {
    const buddy = buddyFor()
    const scan = await buddy.scanBaseBranch()
    await buddy.createPullRequests(scan)
    const committed = spyOn(provider, 'commitChanges')
    const rewritten = spyOn(provider, 'updatePullRequest')
    await buddy.createPullRequests(scan)
    expect(await open()).toHaveLength(1)
    return { commits: committed.mock.calls.length, rewrites: rewritten.mock.calls.length }
  }

  it('is left alone when the update does not alter that lock file', async () => {
    await useProject('exit 0')
    expect(await runTwice()).toEqual({ commits: 0, rewrites: 0 })
  })

  it('is refreshed when the update does alter it', async () => {
    await useProject('cp package.json pantry.lock')
    expect(await runTwice()).toEqual({ commits: 1, rewrites: 1 })
  })
})

describe('updates that wait for their window', () => {
  // The day before yesterday, whenever this runs.
  const past = new Date(Date.now() - 2 * 86_400_000).getUTCDate()
  const waiting = { packages: { rules: [{ matchPackages: ['react'], schedule: `* * ${past} * *`, scheduleTimezone: 'UTC' }] } } as BuddyConfig

  it('are not proposed', async () => {
    await run(undefined, waiting)
    expect((await open()).map(contents)).toEqual([{ 'left-pad': '1.0.1' }])
  })

  it('stay in the pull request that has them, at the version it has', async () => {
    await run()
    published = { 'left-pad': ['1.0.2'], 'react': ['1.3.0'], 'vue': ['1.1.0'] }
    await run(undefined, waiting)
    expect((await open()).map(contents)).toEqual([{ 'left-pad': '1.0.2', 'react': '1.2.0', 'vue': '1.1.0' }])

    await run()
    expect(contents((await open())[0])).toMatchObject({ react: '1.3.0' })
  })

  it('can be refreshed when a pull request has nothing else', async () => {
    published = { react: ['1.2.0'] }
    await run()
    const [pr] = await open()
    published = { 'react': ['1.2.0'], 'left-pad': ['1.0.1'] }

    expect(await buddyFor(waiting).refreshPullRequest(provider, pr!, { force: true })).toBe('refreshed')
    expect(contents((await open())[0])).toMatchObject({ react: '1.2.0' })
  })

  it('do not wait when they fix a vulnerability', async () => {
    spyOn(SecurityAdvisoryService.prototype, 'findAdvisories').mockResolvedValue(new Map())
    spyOn(SecurityAdvisoryService.prototype, 'annotateUpdates').mockImplementation(async updates => updates.map(update =>
      update.name === 'react' ? { ...update, securityAdvisories: [{ id: 'GHSA-1', aliases: [], summary: 's', severity: 'high', url: 'https://osv.dev/GHSA-1' }] as PackageUpdate['securityAdvisories'] } : update))
    await run(undefined, { ...waiting, security: { enabled: true } })

    expect(Object.assign({}, ...(await open()).map(contents))).toEqual({ 'left-pad': '1.0.1', 'react': '1.2.0' })
  })
})

describe('a queued merge', () => {
  const cancel = () => spyOn(GitHubProvider.prototype, 'cancelAutoMerge').mockRejectedValue(new Error('GraphQL: 502 Bad Gateway'))
  const patchOnly = { pullRequest: { autoMerge: { enabled: true, strategy: 'squash', conditions: ['patch-only'] } } } as BuddyConfig

  it('is not looked for in a repository without auto-merge', async () => {
    await run()
    const asked = cancel()
    published['left-pad'] = ['1.0.2']
    await run()

    expect(asked).not.toHaveBeenCalled()
    expect(contents((await open())[0])['left-pad']).toBe('1.0.2')
  })

  it('is not looked for when the provider says there is none', async () => {
    await run()
    const asked = cancel()
    for (const pr of await open())
      pr.isQueuedToMerge = false
    published['left-pad'] = ['1.0.2']
    await run(undefined, patchOnly)

    expect(asked).not.toHaveBeenCalled()
  })

  it('stops the refresh when it cannot be taken back', async () => {
    await run()
    cancel()
    published['left-pad'] = ['1.0.2']

    await expect(run(undefined, patchOnly)).rejects.toThrow('502')
    expect(contents((await open())[0])['left-pad']).toBe('1.0.1')
  })

  it('is taken back once auto-merge is switched off', async () => {
    await run()
    const asked = spyOn(GitHubProvider.prototype, 'cancelAutoMerge').mockResolvedValue(true)
    const buddy = buddyFor({ pullRequest: { autoMerge: { enabled: false, strategy: 'squash' } } } as BuddyConfig)

    expect(await buddy.mergeEligiblePullRequests()).toEqual([])
    expect(asked).toHaveBeenCalledTimes(1)
  })
})

describe('labels', () => {
  it('keeps the ones people added and renews its own', async () => {
    await run({ strategy: 'patch' })
    const [pr] = await open()
    await provider.updatePullRequest(pr!.number, { labels: [...pr!.labels, 'no-auto-merge', 'team:web'] })
    await run()

    const { labels } = (await open())[0]!
    expect(labels).toEqual(expect.arrayContaining(['dependencies', 'minor', 'no-auto-merge', 'team:web']))
    expect(labels).not.toContain('patch')
  })

  it('has nothing to keep on an unlabelled pull request', () => {
    expect(refreshedLabels([], ['a', 'a', 'b'], ['a'])).toEqual(['a', 'b'])
  })
})

describe('telling groups apart', () => {
  const groups = { packages: { strategy: 'all', groups: [{ name: 'TypeScript', patterns: ['left-pad'] }, { name: 'TypeScript Types', patterns: ['react'] }] } } as BuddyConfig

  it('gives each group a pull request of its own', async () => {
    const reversed = { packages: { ...groups.packages!, groups: [...groups.packages!.groups!].reverse() } } as BuddyConfig
    await run(undefined, reversed)
    published['left-pad'] = ['1.0.2']
    await run(undefined, groups)

    expect(Object.fromEntries((await open()).map(pr => [pr.head, contents(pr)]))).toEqual({
      'buddy/update-typescript': { 'left-pad': '1.0.2' },
      'buddy/update-typescript-types': { react: '1.2.0' },
    })
  })

  it('does not let two names share a branch', async () => {
    await run(undefined, { packages: { strategy: 'all', groups: [{ name: 'C', patterns: ['left-pad'] }, { name: 'C++', patterns: ['react'] }] } } as BuddyConfig)
    const heads = (await open()).map(pr => pr.head)
    expect(new Set(heads).size).toBe(2)

    published['left-pad'] = ['1.0.2']
    published.react = ['1.3.0']
    await run(undefined, { packages: { strategy: 'all', groups: [{ name: 'C', patterns: ['left-pad'] }, { name: 'C++', patterns: ['react'] }] } } as BuddyConfig)
    expect((await open()).map(pr => pr.head)).toEqual(heads)
    expect((await open()).map(contents)).toEqual([{ 'left-pad': '1.0.2' }, { react: '1.3.0' }])
  })

  it('compares branches only for pull requests without a manifest', () => {
    const group = { name: 'Node', updates: [], updateType: 'patch' as const, title: 'chore(deps): update Node', body: '' }
    const expected = { branch: 'buddy/update-node', title: group.title }
    const pr = (head: string, extra: Partial<PullRequest> = {}): PullRequest => ({ head, title: 'x', body: '', author: 'buddy', labels: [], ...extra } as PullRequest)
    const matches = (candidate: PullRequest): boolean => belongsToGroup(candidate, group, expected, () => false)

    expect(matches(pr('buddy/update-node'))).toBe(true)
    expect(matches(pr('buddy/update-node-1751575575536'))).toBe(true)
    expect(matches(pr('buddy/update-node-20'))).toBe(false)
    expect(matches(pr('buddy/update-node-types'))).toBe(false)
    expect(matches(pr('buddy/update-node', { isFromFork: true }))).toBe(false)
    expect(matches(pr('renovate/node', { title: group.title }))).toBe(false)
  })
})

describe('more updates than a run may open', () => {
  const apart: BuddyConfig = {
    maxPRsPerRun: 1,
    packages: { strategy: 'all', groups: ['left-pad', 'react', 'vue'].map(name => ({ name, patterns: [name] })) },
  }

  it('still refreshes what is open already, and opens the rest later', async () => {
    published = { vue: ['1.1.0'] }
    await run(undefined, apart)
    published = { 'left-pad': ['1.0.1'], 'react': ['1.2.0'], 'vue': ['1.1.1'] }
    await run(undefined, apart)

    const names = async (): Promise<string[]> => (await open()).flatMap(pr => Object.keys(contents(pr))).sort()
    expect(await names()).toHaveLength(2)
    // The limit came first, and the pull request behind it was left on 1.1.0.
    expect((await open()).map(contents)).toContainEqual({ vue: '1.1.1' })

    await run(undefined, apart)
    expect(await names()).toEqual(['left-pad', 'react', 'vue'])
  })

  it('says on the dashboard what waits, until nothing does', async () => {
    const issue = await provider.createIssue({ title: 'Dependency Dashboard', body: `Hello\n\n---\n\n- [ ] <!-- manual job -->Run\n\n${DASHBOARD_MARKER}\n`, labels: ['dashboard'] })
    const body = async (): Promise<string> => (await provider.getIssues('open')).find(({ number }) => number === issue.number)!.body
    published = { 'left-pad': ['1.0.1'], 'react': ['1.2.0'] }

    await run(undefined, { ...apart, dashboard: { issueNumber: issue.number } })
    expect(await body()).toMatch(/Hello\n\n<!-- buddy:waiting -->\n## Waiting[\s\S]+`(?:react|left-pad)`[\s\S]+<!-- manual job -->/)
    await run(undefined, { ...apart, dashboard: { issueNumber: issue.number } })
    expect(await body()).toBe(`Hello\n\n---\n\n- [ ] <!-- manual job -->Run\n\n${DASHBOARD_MARKER}\n`)
  })
})
