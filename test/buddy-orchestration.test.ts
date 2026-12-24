import type { BuddyConfig, Issue, PackageFile, PackageUpdate, PullRequest, UpdateScanResult } from '../src/types'
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { Buddy } from '../src/buddy'
import { CLOSED_BY_BUDDY } from '../src/pr/lifecycle'
import { GitHubProvider } from '../src/git/github-provider'
import { serializeManifest } from '../src/pr/pr-manifest'
import { createRepo, gitlabApi } from './git/fake-api'

/**
 * Orchestration-layer coverage for src/buddy.ts: the auto-merge fallback loop,
 * the satisfied-PR auto-close verifier, the dashboard pipeline driven through
 * the real GitHub provider against a stubbed fetch, and the pure grouping and
 * dedup helpers. Everything runs offline — the preload fetch guard stays armed
 * except where a test installs its own stub, and every global touched here
 * (env tokens, fetch, prototype spies) is restored in afterEach.
 */

const DASHBOARD_MARKER = 'This issue lists Buddy updates and detected dependencies'

const MANAGED_ENV_VARS = [
  'GITHUB_TOKEN',
  'BUDDY_TOKEN',
  'BUDDY_BOT_TOKEN',
  'GH_TOKEN',
  'GITHUB_REPOSITORY',
  'GITHUB_API_URL',
  'CI_PROJECT_PATH',
  'BITBUCKET_REPO_FULL_NAME',
] as const

let savedEnv: Record<string, string | undefined> = {}
let originalFetch: typeof globalThis.fetch
const restorers: Array<() => void> = []

beforeEach(() => {
  savedEnv = {}
  for (const name of MANAGED_ENV_VARS) {
    savedEnv[name] = process.env[name]
    delete process.env[name]
  }
  originalFetch = globalThis.fetch
})

afterEach(() => {
  for (const name of MANAGED_ENV_VARS) {
    const value = savedEnv[name]
    if (value === undefined)
      delete process.env[name]
    else
      process.env[name] = value
  }
  globalThis.fetch = originalFetch
  while (restorers.length > 0) {
    const restore = restorers.pop()
    restore?.()
  }
})

function makeUpdate(overrides: Partial<PackageUpdate> = {}): PackageUpdate {
  return {
    name: 'lodash',
    currentVersion: '4.17.20',
    newVersion: '4.17.21',
    updateType: 'patch',
    dependencyType: 'dependencies',
    file: 'package.json',
    ...overrides,
  }
}

function makePR(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    number: 101,
    title: 'chore(deps): update all non-major dependencies',
    body: `updates${serializeManifest([makeUpdate()])}`,
    head: 'buddy/update-non-major',
    base: 'main',
    state: 'open',
    url: 'https://github.com/test-owner/test-repo/pull/101',
    createdAt: new Date(0),
    updatedAt: new Date(0),
    author: 'github-actions[bot]',
    reviewers: [],
    assignees: [],
    labels: ['dependencies'],
    draft: false,
    ...overrides,
  }
}

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    number: 1,
    title: 'Some issue',
    body: 'body',
    state: 'open',
    url: 'https://github.com/test-owner/test-repo/issues/1',
    createdAt: new Date(0),
    updatedAt: new Date(0),
    author: 'someone',
    assignees: [],
    labels: [],
    ...overrides,
  }
}

function makeScanResult(updates: PackageUpdate[]): UpdateScanResult {
  return {
    totalPackages: updates.length,
    updates,
    groups: [],
    scannedAt: new Date(0),
    duration: 1,
  }
}

function baseConfig(overrides: Record<string, unknown> = {}): BuddyConfig {
  return {
    logLevel: 'silent',
    repository: { provider: 'github', owner: 'test-owner', name: 'test-repo' },
    security: { enabled: false },
    ...overrides,
  } as BuddyConfig
}

function autoMergeConfig(overrides: Record<string, unknown> = {}): BuddyConfig {
  return baseConfig({
    pullRequest: { autoMerge: { enabled: true, strategy: 'squash', conditions: ['patch-only'] } },
    ...overrides,
  })
}

/** Spy on the private logger without letting output reach the console. */
function loggerSpy(buddy: Buddy, method: 'error' | 'warn' | 'info'): any {
  const spy = spyOn((buddy as any).logger, method).mockImplementation(() => {})
  restorers.push(() => spy.mockRestore())
  return spy
}

/** Mock the inner scan `checkAndCloseSatisfiedPRs` performs, restorably. */
function stubScan(updates: PackageUpdate[]): void {
  const spy = spyOn(Buddy.prototype, 'scanForUpdates').mockResolvedValue(makeScanResult(updates))
  restorers.push(() => spy.mockRestore())
}

interface RecordedCall {
  method: string
  url: string
  body?: string
}

let fetchCalls: RecordedCall[] = []

/**
 * Replace the preload fetch guard with a URL-routed stub for one test.
 *
 * Unrouted requests come back as 400 — a non-transient status, so the
 * provider fails fast with the URL in the error instead of retrying.
 */
function stubFetch(route: (method: string, url: string) => unknown): void {
  fetchCalls = []
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : String((input as { url?: string })?.url ?? input)
    const method = String(init?.method ?? 'GET').toUpperCase()
    fetchCalls.push({ method, url, body: typeof init?.body === 'string' ? init.body : undefined })
    const payload = route(method, url)
    if (payload === undefined)
      return new Response(JSON.stringify({ message: `Unrouted test request: ${method} ${url}` }), { status: 400 })
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof globalThis.fetch
}

function issueJson(number: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number,
    title: 'Dependency Dashboard',
    body: 'existing body',
    state: 'open',
    html_url: `https://github.com/test-owner/test-repo/issues/${number}`,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    closed_at: null,
    user: { login: 'github-actions[bot]' },
    assignees: [],
    labels: [],
    ...overrides,
  }
}

describe('buddy orchestration', () => {
  describe('mergeEligiblePullRequests', () => {
    function makeMergeProvider(prs: PullRequest[], checksState?: string): any {
      const provider: any = {
        capabilities: () => ({ nativeAutoMerge: true }),
        getPullRequests: mock(() => Promise.resolve(prs)),
        mergePullRequest: mock(() => Promise.resolve()),
        getPullRequestHeadSha: mock(() => Promise.resolve('abc123')),
      }
      if (checksState !== undefined)
        provider.getPullRequestChecksState = mock(() => Promise.resolve(checksState))
      return provider
    }

    it('success case - merges a green patch-only buddy PR and reports its number', async () => {
      const provider = makeMergeProvider([makePR()], 'success')
      const buddy = new Buddy(autoMergeConfig())
      ;(buddy as any).createGitProvider = async () => provider

      const merged = await buddy.mergeEligiblePullRequests()

      expect(merged).toEqual([101])
      expect(provider.mergePullRequest).toHaveBeenCalledWith(101, 'squash', 'abc123')
    })

    it('failure case - refuses a PR whose checks are failing', async () => {
      const provider = makeMergeProvider([makePR()], 'failure')
      const buddy = new Buddy(autoMergeConfig())
      ;(buddy as any).createGitProvider = async () => provider

      expect(await buddy.mergeEligiblePullRequests()).toEqual([])
      expect(provider.mergePullRequest).not.toHaveBeenCalled()
    })

    it('failure case - refuses a PR whose checks are still pending', async () => {
      const provider = makeMergeProvider([makePR()], 'pending')
      const buddy = new Buddy(autoMergeConfig())
      ;(buddy as any).createGitProvider = async () => provider

      expect(await buddy.mergeEligiblePullRequests()).toEqual([])
      expect(provider.mergePullRequest).not.toHaveBeenCalled()
    })

    it('failure case - refuses a PR that has no checks', async () => {
      // A push made with GITHUB_TOKEN starts no workflow, so "no checks" is
      // also what a repository with failing CI looks like.
      const provider = makeMergeProvider([makePR()], 'none')
      const buddy = new Buddy(autoMergeConfig())
      ;(buddy as any).createGitProvider = async () => provider

      expect(await buddy.mergeEligiblePullRequests()).toEqual([])
      expect(provider.mergePullRequest).not.toHaveBeenCalled()
    })

    it('edge case - merges without checks once requireGreenCI is off', async () => {
      const provider = makeMergeProvider([makePR()], 'none')
      const config = autoMergeConfig()
      config.pullRequest!.autoMerge!.requireGreenCI = false
      const buddy = new Buddy(config)
      ;(buddy as any).createGitProvider = async () => provider

      expect(await buddy.mergeEligiblePullRequests()).toEqual([101])
    })

    it('success case - dry run lists would-merge PRs without touching the provider', async () => {
      const provider = makeMergeProvider([makePR()], 'success')
      const buddy = new Buddy(autoMergeConfig())
      ;(buddy as any).createGitProvider = async () => provider

      expect(await buddy.mergeEligiblePullRequests(true)).toEqual([101])
      expect(provider.mergePullRequest).not.toHaveBeenCalled()
    })

    it('failure case - swallows a provider merge failure and continues to the next PR', async () => {
      const prs = [
        makePR({ number: 101, head: 'buddy/update-a' }),
        makePR({ number: 102, head: 'buddy/update-b' }),
      ]
      const provider = makeMergeProvider(prs, 'success')
      provider.mergePullRequest = mock((prNumber: number) =>
        prNumber === 101 ? Promise.reject(new Error('merge conflict')) : Promise.resolve())
      const buddy = new Buddy(autoMergeConfig())
      ;(buddy as any).createGitProvider = async () => provider
      loggerSpy(buddy, 'warn')

      const merged = await buddy.mergeEligiblePullRequests()

      expect(merged).toEqual([102])
      expect(provider.mergePullRequest).toHaveBeenCalledTimes(2)
    })

    it('failure case - does not merge a commit it could not read', async () => {
      // One 502 used to mean the merge went ahead without pinning the commit.
      const provider = makeMergeProvider([makePR()], 'success')
      provider.getPullRequestHeadSha = mock(() => Promise.resolve(''))
      const buddy = new Buddy(autoMergeConfig())
      ;(buddy as any).createGitProvider = async () => provider
      loggerSpy(buddy, 'warn')

      expect(await buddy.mergeEligiblePullRequests()).toEqual([])
      expect(provider.mergePullRequest).not.toHaveBeenCalled()
    })

    it('success case - withdraws a queued PR that a maintainer opted out', async () => {
      const provider = makeMergeProvider([makePR({ labels: ['do-not-merge'] })], 'pending')
      provider.cancelAutoMerge = mock(() => Promise.resolve(true))
      const config = autoMergeConfig()
      config.pullRequest!.autoMerge!.optOutLabel = 'do-not-merge'
      const buddy = new Buddy(config)
      ;(buddy as any).createGitProvider = async () => provider
      loggerSpy(buddy, 'warn')

      expect(await buddy.mergeEligiblePullRequests()).toEqual([])
      expect(provider.cancelAutoMerge).toHaveBeenCalledWith(101)
    })

    it('edge case - a queued PR that only waits for its checks stays queued', async () => {
      const provider = makeMergeProvider([makePR()], 'pending')
      provider.cancelAutoMerge = mock(() => Promise.resolve(true))
      const buddy = new Buddy(autoMergeConfig())
      ;(buddy as any).createGitProvider = async () => provider

      await buddy.mergeEligiblePullRequests()
      expect(provider.cancelAutoMerge).not.toHaveBeenCalled()
    })

    it('edge case - returns empty when auto-merge is disabled, without building a provider', async () => {
      const buddy = new Buddy(baseConfig())
      const factory = mock(() => Promise.resolve(makeMergeProvider([makePR()], 'success')))
      ;(buddy as any).createGitProvider = factory

      expect(await buddy.mergeEligiblePullRequests()).toEqual([])
      expect(factory).not.toHaveBeenCalled()
    })

    it('edge case - returns empty when no provider can be built', async () => {
      // Auto-merge enabled but no repository configured and no env tokens:
      // createGitProvider degrades to null and the run reports nothing merged.
      const buddy = new Buddy(autoMergeConfig({ repository: undefined }))
      loggerSpy(buddy, 'warn')

      expect(await buddy.mergeEligiblePullRequests()).toEqual([])
    })
  })

  describe('queueAutoMerge', () => {
    const pr = { number: 7, title: 't', body: 'b', head: 'buddy/update-x', labels: [], draft: false }

    it('failure case - respects the nativeAutoMerge capability gate', async () => {
      const provider: any = {
        capabilities: () => ({ nativeAutoMerge: false }),
        enableAutoMerge: mock(() => Promise.resolve(true)),
      }
      const buddy = new Buddy(autoMergeConfig())

      await (buddy as any).queueAutoMerge(provider, pr, [makeUpdate()], [])

      expect(provider.enableAutoMerge).not.toHaveBeenCalled()
    })

    it('edge case - a refused queue request does not throw', async () => {
      const provider: any = {
        capabilities: () => ({ nativeAutoMerge: true }),
        enableAutoMerge: mock(() => Promise.resolve(false)),
      }
      const buddy = new Buddy(autoMergeConfig())

      await (buddy as any).queueAutoMerge(provider, pr, [makeUpdate()], [])

      expect(provider.enableAutoMerge).toHaveBeenCalledWith(7, 'squash')
    })

    it('failure case - swallows an enableAutoMerge rejection', async () => {
      // A PR that could not be queued is still a perfectly good PR.
      const provider: any = {
        capabilities: () => ({ nativeAutoMerge: true }),
        enableAutoMerge: mock(() => Promise.reject(new Error('no required checks'))),
      }
      const buddy = new Buddy(autoMergeConfig())
      loggerSpy(buddy, 'warn')

      await (buddy as any).queueAutoMerge(provider, pr, [makeUpdate()], [])

      expect(provider.enableAutoMerge).toHaveBeenCalledTimes(1)
    })
  })

  describe('checkAndCloseSatisfiedPRs', () => {
    function makeCloseProvider(prs: PullRequest[]): any {
      return {
        getPullRequests: mock(() => Promise.resolve(prs)),
        createComment: mock(() => Promise.resolve()),
        updatePullRequest: mock(() => Promise.resolve()),
        closePullRequest: mock(() => Promise.resolve()),
        deleteBranch: mock(() => Promise.resolve()),
      }
    }

    function lodashPR(): PullRequest {
      return makePR({
        number: 123,
        head: 'buddy/update-lodash',
        body: `updates${serializeManifest([makeUpdate({ name: 'lodash', currentVersion: '4.17.20', newVersion: '4.17.21' })])}`,
      })
    }

    it('success case - closes a PR whose every package is verifiably at or beyond target', async () => {
      stubScan([makeUpdate({ name: 'lodash', currentVersion: '4.17.21', newVersion: '4.17.22' })])
      const provider = makeCloseProvider([lodashPR()])
      const buddy = new Buddy(baseConfig(), os.tmpdir())
      const emitted: Array<[string, unknown]> = []
      ;(buddy as any).eventBus = { emit: async (event: string, payload: unknown) => { emitted.push([event, payload]) } }

      await buddy.checkAndCloseSatisfiedPRs(provider, false)

      const closedEvent = emitted.find(([event]) => event === 'pr.closed')
      expect(closedEvent?.[1]).toMatchObject({ number: 123, reason: expect.stringContaining('satisfied') })

      expect(provider.createComment).toHaveBeenCalledTimes(1)
      const [prNumber, comment] = provider.createComment.mock.calls[0]
      expect(prNumber).toBe(123)
      expect(comment).toContain('lodash')
      expect(provider.closePullRequest).toHaveBeenCalledWith(123)
      expect(provider.deleteBranch).toHaveBeenCalledWith('buddy/update-lodash')
    })

    it('success case - closes a fully satisfied PR by consulting the manifest when its packages left the scan', async () => {
      // The scan lists only what is still outdated, so a fully satisfied PR
      // has no packages in it at all — the manifest is the positive evidence.
      const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-close-'))
      fs.writeFileSync(path.join(projectDir, 'package.json'), JSON.stringify({
        devDependencies: { typescript: '^7.0.2' },
      }))
      restorers.push(() => fs.rmSync(projectDir, { recursive: true, force: true }))

      stubScan([makeUpdate({ name: 'react', currentVersion: '18.0.0', newVersion: '18.2.0' })])
      const provider = makeCloseProvider([makePR({
        number: 125,
        head: 'buddy/update-typescript',
        body: `updates${serializeManifest([makeUpdate({ name: 'typescript', currentVersion: '6.0.3', newVersion: '7.0.2' })])}`,
      })])
      const buddy = new Buddy(baseConfig(), projectDir)

      await buddy.checkAndCloseSatisfiedPRs(provider, false)

      expect(provider.closePullRequest).toHaveBeenCalledWith(125)
      const [, comment] = provider.createComment.mock.calls[0]
      expect(comment).toContain('typescript')
    })

    it('failure case - keeps the PR when the manifest declares a version still behind the target', async () => {
      const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-close-'))
      fs.writeFileSync(path.join(projectDir, 'package.json'), JSON.stringify({
        dependencies: { lodash: '^4.17.20' },
      }))
      restorers.push(() => fs.rmSync(projectDir, { recursive: true, force: true }))

      stubScan([makeUpdate({ name: 'react', currentVersion: '18.0.0', newVersion: '18.2.0' })])
      const provider = makeCloseProvider([lodashPR()])
      const buddy = new Buddy(baseConfig(), projectDir)

      await buddy.checkAndCloseSatisfiedPRs(provider, false)

      expect(provider.closePullRequest).not.toHaveBeenCalled()
    })

    it('failure case - never closes on an empty scan (mass-closure guard)', async () => {
      // A scan returning nothing may mean bun outdated failed or the registry
      // rate-limited — closing every PR on that evidence would wipe them out.
      stubScan([])
      const provider = makeCloseProvider([lodashPR()])
      const buddy = new Buddy(baseConfig(), os.tmpdir())
      loggerSpy(buddy, 'warn')

      await buddy.checkAndCloseSatisfiedPRs(provider, false)

      expect(provider.createComment).not.toHaveBeenCalled()
      expect(provider.closePullRequest).not.toHaveBeenCalled()
    })

    it('failure case - keeps a PR open when its package is absent from the scan (unverifiable)', async () => {
      stubScan([makeUpdate({ name: 'react', currentVersion: '18.0.0', newVersion: '18.2.0' })])
      const provider = makeCloseProvider([lodashPR()])
      const buddy = new Buddy(baseConfig(), os.tmpdir())

      await buddy.checkAndCloseSatisfiedPRs(provider, false)

      expect(provider.closePullRequest).not.toHaveBeenCalled()
    })

    it('failure case - keeps a PR open when the scan still wants the same target version', async () => {
      stubScan([makeUpdate({ name: 'lodash', currentVersion: '4.17.20', newVersion: '4.17.21' })])
      const provider = makeCloseProvider([lodashPR()])
      const buddy = new Buddy(baseConfig(), os.tmpdir())

      await buddy.checkAndCloseSatisfiedPRs(provider, false)

      expect(provider.closePullRequest).not.toHaveBeenCalled()
    })

    it('failure case - one unverifiable package keeps a multi-package PR open', async () => {
      const twoPackagePR = makePR({
        number: 124,
        head: 'buddy/update-two',
        body: `updates${serializeManifest([
          makeUpdate({ name: 'lodash', currentVersion: '4.17.20', newVersion: '4.17.21' }),
          makeUpdate({ name: 'express', currentVersion: '4.18.0', newVersion: '4.18.2' }),
        ])}`,
      })
      // lodash is verifiably satisfied, express is absent from the scan: the
      // zero-unverifiable rule must keep the PR open.
      stubScan([makeUpdate({ name: 'lodash', currentVersion: '4.17.21', newVersion: '4.17.22' })])
      const provider = makeCloseProvider([twoPackagePR])
      const buddy = new Buddy(baseConfig(), os.tmpdir())

      await buddy.checkAndCloseSatisfiedPRs(provider, false)

      expect(provider.closePullRequest).not.toHaveBeenCalled()
    })

    it('edge case - dry run counts closures without performing them', async () => {
      stubScan([makeUpdate({ name: 'lodash', currentVersion: '4.17.21', newVersion: '4.17.22' })])
      const provider = makeCloseProvider([lodashPR()])
      const buddy = new Buddy(baseConfig(), os.tmpdir())

      await buddy.checkAndCloseSatisfiedPRs(provider, true)

      expect(provider.createComment).not.toHaveBeenCalled()
      expect(provider.closePullRequest).not.toHaveBeenCalled()
    })
  })

  describe('extractFilePathsFromPRBody', () => {
    it('failure case - renovate-era badge tables yield no phantom paths', () => {
      const buddy = new Buddy(baseConfig()) as any
      const body = [
        '| Package | Change | Age | Adoption | Passing | Confidence |',
        '|---|---|---|---|---|---|',
        '| [typescript](https://github.com/microsoft/TypeScript/tree/master) | [`6.0.3` -> `7.0.2`](https://renovatebot.com/diffs/npm/typescript/6.0.3/7.0.2) | [![age](https://developer.mend.io/api/mc/badges/age/npm/typescript/7.0.2?slim=true)](https://docs.renovatebot.com/merge-confidence/) | [![adoption](https://developer.mend.io/api/mc/badges/adoption/npm/typescript/7.0.2?slim=true)](https://docs.renovatebot.com/merge-confidence/) | ok | ok |',
      ].join('\n')

      expect(buddy.extractFilePathsFromPRBody(body)).toEqual([])
    })

    it('success case - real file cells and bold paths still extract', () => {
      const buddy = new Buddy(baseConfig()) as any
      const body = [
        '| [lodash](https://npmjs.com/lodash) | ^4.17.20 → ^4.17.21 | **package.json** | ✅ |',
        'Also touches **.github/workflows/ci.yml** along the way.',
      ].join('\n')

      const paths = buddy.extractFilePathsFromPRBody(body)
      expect(paths).toContain('package.json')
      expect(paths).toContain('.github/workflows/ci.yml')
    })
  })

  describe('compareVersionsSafe', () => {
    it('distinguishes at-or-beyond, behind, and failed', () => {
      const buddy = new Buddy(baseConfig()) as any

      expect(buddy.compareVersionsSafe('4.17.21', '4.17.21')).toBe('at-or-beyond')
      expect(buddy.compareVersionsSafe('4.17.22', '4.17.21')).toBe('at-or-beyond')
      expect(buddy.compareVersionsSafe('4.17.20', '4.17.21')).toBe('behind')
      // GH-Actions-style short versions must fail the comparison rather than
      // report a verdict — a false 'at-or-beyond' would close a live PR.
      expect(buddy.compareVersionsSafe('v4', '4.2.2')).toBe('failed')
      expect(buddy.compareVersionsSafe('garbage', '1.0.0')).toBe('failed')
    })
  })

  describe('createOrUpdateDashboard', () => {
    let projectDir: string

    beforeEach(() => {
      projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-test-'))
      fs.writeFileSync(
        path.join(projectDir, 'package.json'),
        JSON.stringify({ name: 'dash-fixture', version: '1.0.0' }),
      )
    })

    afterEach(() => {
      fs.rmSync(projectDir, { recursive: true, force: true })
    })

    function dashboardConfig(overrides: Record<string, unknown> = {}): BuddyConfig {
      return {
        logLevel: 'silent',
        repository: { provider: 'github', owner: 'test-owner', name: 'test-repo', token: 'test-token' },
        security: { enabled: false },
        packages: { detectResolutionDrift: false },
        dashboard: {},
        ...overrides,
      } as BuddyConfig
    }

    it('success case - creates a fresh issue through the real GitHub provider offline', async () => {
      stubFetch((method, url) => {
        if (method === 'GET' && url.includes('/pulls?'))
          return []
        if (method === 'GET' && url.includes('/issues?'))
          return []
        if (method === 'POST' && url.endsWith('/issues'))
          return issueJson(42)
        return undefined
      })

      const buddy = new Buddy(dashboardConfig(), projectDir)
      const emitted: Array<[string, unknown]> = []
      ;(buddy as any).eventBus = { emit: async (event: string, payload: unknown) => { emitted.push([event, payload]) } }
      const issue = await buddy.createOrUpdateDashboard()

      expect(issue.number).toBe(42)
      const dashboardEvent = emitted.find(([event]) => event === 'dashboard.updated')
      expect(dashboardEvent?.[1]).toMatchObject({ number: 42 })

      const post = fetchCalls.find(call => call.method === 'POST' && call.url.endsWith('/issues'))
      expect(post).toBeDefined()
      expect(post?.url).toContain('/repos/test-owner/test-repo/issues')
      const payload = JSON.parse(post?.body ?? '{}')
      expect(payload.title).toBe('Dependency Dashboard')
      expect(payload.body).toContain(DASHBOARD_MARKER)
      expect(payload.labels).toEqual(['dependencies', 'dashboard'])
      // pin was not configured, so no pin/unpin GraphQL traffic happens.
      expect(fetchCalls.some(call => call.url.includes('/graphql'))).toBe(false)
    })

    it('queries the installed Bun version and keeps only active advisories on the dashboard', async () => {
      const fixtures: PackageFile[] = ['1.4.4', '1.1.25'].map((version) => {
        const file = `${version}/deps.yaml`
        return {
          path: file,
          type: 'deps.yaml',
          content: `dependencies:\n  bun: ${version}\n`,
          dependencies: [{ name: 'bun', currentVersion: `@${version}`, type: 'dependencies', file }],
        }
      })
      stubFetch((method, url) => {
        if (method === 'POST' && url.includes('/v1/querybatch')) {
          const { queries } = JSON.parse(fetchCalls.at(-1)?.body ?? '{}')
          return { results: queries.map((query: { package: { name: string }, version: string }) =>
            query.package.name === 'bun' && query.version !== '1.4.4'
              ? { vulns: [{ id: 'GHSA-bun-active' }, { id: 'GHSA-bun-withdrawn' }] }
              : {}) }
        }
        if (url.endsWith('/vulns/GHSA-bun-active'))
          return { id: 'GHSA-bun-active', summary: 'Current Bun advisory', database_specific: { severity: 'HIGH' } }
        if (url.endsWith('/vulns/GHSA-bun-withdrawn'))
          return { id: 'GHSA-bun-withdrawn', summary: 'Withdrawn Bun advisory', withdrawn: '2025-01-01T00:00:00Z' }
        if (method === 'GET' && (url.includes('/pulls?') || url.includes('/issues?')))
          return []
        if (method === 'POST' && url.endsWith('/issues'))
          return issueJson(42)
        return undefined
      })

      const buddy = new Buddy(dashboardConfig({ security: { enabled: true } }), projectDir)
      const scanner = spyOn(buddy['scanner'], 'scanProject').mockResolvedValue(fixtures)
      restorers.push(() => scanner.mockRestore())
      await buddy.createOrUpdateDashboard()

      const request = fetchCalls.find(call => call.url.includes('/v1/querybatch'))
      const { queries } = JSON.parse(request?.body ?? '{}')
      const versions = queries.filter((query: { package: { name: string } }) => query.package.name === 'bun')
        .map((query: { version: string }) => query.version).sort()
      expect(versions).toEqual(['1.1.25', '1.4.4'])
      const update = fetchCalls.find(call => call.method === 'POST' && call.url.endsWith('/issues'))
      const { body } = JSON.parse(update?.body ?? '{}')
      expect(body).toContain('GHSA-bun-active')
      expect(body).not.toContain('GHSA-bun-withdrawn')
    })

    it('success case - unpins the dashboard only when config says pin false', async () => {
      stubFetch((method, url) => {
        if (method === 'GET' && url.includes('/pulls?'))
          return []
        if (method === 'GET' && url.includes('/issues?'))
          return []
        if (method === 'POST' && url.endsWith('/issues'))
          return issueJson(42)
        if (method === 'GET' && url.includes('/issues/42'))
          return { ...issueJson(42), node_id: 'node-42' }
        if (method === 'POST' && url.endsWith('/graphql'))
          return { data: { unpinIssue: { issue: { number: 42 } } } }
        return undefined
      })

      const buddy = new Buddy(dashboardConfig({ dashboard: { pin: false } }), projectDir)
      await buddy.createOrUpdateDashboard()

      const graphql = fetchCalls.find(call => call.url.endsWith('/graphql'))
      expect(graphql).toBeDefined()
      expect(graphql?.body).toContain('unpinIssue')
    })

    it('success case - updates an existing marker-bearing issue instead of creating a duplicate', async () => {
      stubFetch((method, url) => {
        if (method === 'GET' && url.includes('/pulls?'))
          return []
        if (method === 'GET' && url.includes('/issues?'))
          return [issueJson(7, { title: 'Anything', body: `intro\n\n${DASHBOARD_MARKER}. Read the docs.` })]
        if (method === 'PATCH' && url.includes('/issues/7'))
          return issueJson(7)
        return undefined
      })

      const buddy = new Buddy(dashboardConfig(), projectDir)
      const issue = await buddy.createOrUpdateDashboard()

      expect(issue.number).toBe(7)
      expect(fetchCalls.some(call => call.method === 'PATCH' && call.url.includes('/issues/7'))).toBe(true)
      expect(fetchCalls.some(call => call.method === 'POST' && call.url.endsWith('/issues'))).toBe(false)
    })

    it('success case - creates one on GitLab, then updates it', async () => {
      const repo = createRepo()
      globalThis.fetch = gitlabApi(repo)
      const buddy = new Buddy(
        { logLevel: 'silent', repository: { provider: 'gitlab', owner: 'group/sub', name: 'r', token: 't' } } as BuddyConfig,
        projectDir,
      )

      const created = await buddy.createOrUpdateDashboard()
      const updated = await buddy.createOrUpdateDashboard()

      expect(updated.number).toBe(created.number)
      expect(repo.issues.size).toBe(1)
      expect(repo.issues.get(created.number)?.title).toContain('Dashboard')
    })

    it('failure case - says why there is none on Bitbucket', async () => {
      const buddy = new Buddy(
        { logLevel: 'silent', repository: { provider: 'bitbucket', owner: 'o', name: 'r', token: 't' } } as BuddyConfig,
        projectDir,
      )

      await expect(buddy.createOrUpdateDashboard()).rejects.toThrow('no issue tracker')
    })

    it('failure case - rejects a repository missing owner and name', async () => {
      const buddy = new Buddy(
        { logLevel: 'silent', repository: { provider: 'github' } } as unknown as BuddyConfig,
        projectDir,
      )

      await expect(buddy.createOrUpdateDashboard()).rejects.toThrow('owner and name are required')
    })
  })

  describe('findExistingDashboard', () => {
    function findDashboard(provider: unknown, issueNumber?: number): Promise<Issue | null> {
      const buddy = new Buddy(baseConfig())
      return (buddy as any).findExistingDashboard(provider, issueNumber)
    }

    it('success case - the body marker alone identifies a dashboard', async () => {
      const dashboard = makeIssue({ number: 9, title: 'Renamed by hand', body: `${DASHBOARD_MARKER}.`, labels: [] })
      const provider = { getIssues: mock(() => Promise.resolve([dashboard])) }

      const found = await findDashboard(provider)

      expect(found?.number).toBe(9)
    })

    it('success case - labels plus title still match a pre-marker dashboard', async () => {
      const dashboard = makeIssue({
        number: 10,
        title: 'Dependency Dashboard',
        body: 'older body',
        labels: ['dashboard', 'dependencies'],
      })
      const provider = { getIssues: mock(() => Promise.resolve([dashboard])) }

      const found = await findDashboard(provider)

      expect(found?.number).toBe(10)
    })

    it('failure case - never adopts a foreign title-only dashboard', async () => {
      // Renovate's dashboard has the same title; adopting it would overwrite
      // a different tool's issue.
      const foreign = makeIssue({ number: 11, title: 'Dependency Dashboard', body: 'not ours', labels: [] })
      const provider = { getIssues: mock(() => Promise.resolve([foreign])) }

      expect(await findDashboard(provider)).toBeNull()
    })

    // Absence and failure must stay distinguishable. The caller reads null as
    // "no dashboard exists" and creates one, so degrading a transient failure to
    // null turned a momentary 5xx into a permanent duplicate dashboard while the
    // run still exited 0. Failing the run is recoverable - the next scheduled run
    // retries; a duplicate dashboard has to be closed by hand.
    it('failure case - a getIssues failure rejects instead of reporting absence', async () => {
      const provider = { getIssues: mock(() => Promise.reject(new Error('api down'))) }

      await expect(findDashboard(provider)).rejects.toThrow('api down')
    })

    it('failure case - the pre-create race check rejects on the same failure', async () => {
      // The race check calls this same helper, so while it failed open it was no
      // protection at all: whatever broke the first lookup is usually still
      // broken a moment later.
      const provider = { getIssues: mock(() => Promise.reject(new Error('secondary rate limit'))) }

      await expect(findDashboard(provider)).rejects.toThrow('secondary rate limit')
    })

    it('failure case - a configured issueNumber lookup rejects rather than reporting it missing', async () => {
      // This path calls getIssues too, so it failed open in the same way - and
      // "configured dashboard is missing" is exactly what triggers a create.
      const provider = { getIssues: mock(() => Promise.reject(new Error('api down'))) }

      await expect(findDashboard(provider, 1911)).rejects.toThrow('api down')
    })

    it('success case - honors an explicit issueNumber even without marker or labels', async () => {
      const plain = makeIssue({ number: 42, title: 'My deps', body: 'plain', labels: [] })
      const provider = { getIssues: mock(() => Promise.resolve([plain])) }

      const found = await findDashboard(provider, 42)

      expect(found?.number).toBe(42)
    })

    it('failure case - reports a configured issueNumber that no longer exists as null', async () => {
      const provider = { getIssues: mock(() => Promise.resolve([makeIssue({ number: 1 })])) }
      const buddy = new Buddy(baseConfig())
      loggerSpy(buddy, 'warn')

      expect(await (buddy as any).findExistingDashboard(provider, 42)).toBeNull()
    })
  })

  describe('createPullRequests guard clauses', () => {
    it.each([
      { state: 'already exists', initiallyExists: true, creations: 0 },
      { state: 'gets restored', initiallyExists: false, creations: 1 },
    ])('publishes fresh updates when the head branch $state and its closed PR cannot reopen', async ({ initiallyExists, creations }) => {
      process.env.GITHUB_TOKEN = 'test-token'
      const buddy = new Buddy(baseConfig(), os.tmpdir())
      const update = makeUpdate()
      const group = { name: 'Non-Major Updates', updates: [update], updateType: 'patch' as const, title: 'chore(deps): update all non-major dependencies', body: 'x' }
      const head = 'buddy/update-non-major-updates'
      const closed = makePR({ head, state: 'closed', updatedAt: new Date(), body: `${CLOSED_BY_BUDDY}\nold` })
      let branchExists = initiallyExists
      const generate = spyOn(buddy as any, 'generateAllFileUpdates').mockResolvedValue([
        { path: 'package.json', content: '{"changed":true}\n', type: 'update' },
      ])
      const pulls = spyOn(GitHubProvider.prototype, 'getPullRequests').mockImplementation(async state => state === 'closed' ? [closed] : [])
      const exists = spyOn(GitHubProvider.prototype, 'branchExists').mockImplementation(async () => branchExists)
      const remove = spyOn(GitHubProvider.prototype, 'deleteBranch').mockImplementation(async () => { branchExists = false })
      const create = spyOn(GitHubProvider.prototype, 'createBranch').mockImplementation(async () => {
        if (branchExists)
          throw new Error('422 Reference already exists')
        branchExists = true
      })
      const commit = spyOn(GitHubProvider.prototype, 'commitChanges').mockResolvedValue()
      const reopen = spyOn(GitHubProvider.prototype, 'reopenPullRequest').mockRejectedValue(new Error('422 The branch was force-pushed or recreated.'))
      const publish = spyOn(GitHubProvider.prototype, 'createPullRequest').mockResolvedValue(makePR({ number: 102, head }))
      restorers.push(...[generate, pulls, exists, remove, create, commit, reopen, publish].map(spy => () => spy.mockRestore()))

      await buddy.createPullRequests({ ...makeScanResult([update]), groups: [group] })

      expect(reopen).toHaveBeenCalledTimes(1)
      expect(reopen).toHaveBeenCalledWith(closed.number)
      expect(remove).not.toHaveBeenCalled()
      expect(create).toHaveBeenCalledTimes(creations)
      expect(commit).toHaveBeenLastCalledWith(head, expect.any(String), expect.any(Array), 'main')
      expect(publish).toHaveBeenCalledTimes(1)
      expect(publish).toHaveBeenCalledWith(expect.objectContaining({ head, base: 'main' }))
    })

    it('failure case - refuses to run when no repository is configured', async () => {
      const buddy = new Buddy({ logLevel: 'silent' } as BuddyConfig)

      // Returning quietly ended in "Update process completed!" and exit 0.
      await expect(buddy.createPullRequests(makeScanResult([]))).rejects.toThrow('Repository configuration required')
    })

    it('failure case - refuses to run when owner or name is missing', async () => {
      const buddy = new Buddy({ logLevel: 'silent', repository: { provider: 'github' } } as unknown as BuddyConfig)

      // Returning quietly ended in "Update process completed!" and exit 0.
      await expect(buddy.createPullRequests(makeScanResult([]))).rejects.toThrow('owner and name are required')
    })

    it('failure case - refuses to run when no token is in the environment', async () => {
      const buddy = new Buddy(baseConfig(), os.tmpdir())

      // Returning quietly ended in "Update process completed!" and exit 0.
      await expect(buddy.createPullRequests(makeScanResult([]))).rejects.toThrow('GITHUB_TOKEN or BUDDY_TOKEN')
    })

    it('edge case - accepts the PAT under the older BUDDY_BOT_TOKEN name', async () => {
      // Workflows generated before the rename still pass BUDDY_BOT_TOKEN.
      process.env.BUDDY_BOT_TOKEN = 'pat'
      const buddy = new Buddy(baseConfig(), os.tmpdir())
      const errorSpy = loggerSpy(buddy, 'error')
      const infoSpy = loggerSpy(buddy, 'info')

      await buddy.createPullRequests(makeScanResult([]))

      expect(errorSpy.mock.calls.some((call: unknown[]) =>
        String(call[0]).includes('GITHUB_TOKEN or BUDDY_TOKEN'))).toBe(false)
      expect(infoSpy.mock.calls.some((call: unknown[]) =>
        String(call[0]).includes('BUDDY_TOKEN detected'))).toBe(true)
    })

    it('failure case - fails the run when a group\'s pull request cannot be created', async () => {
      // Every PR refused used to end in "Completed PR creation", a green run,
      // and a repository silently out of date.
      process.env.GITHUB_TOKEN = 'test-token'
      const buddy = new Buddy(baseConfig(), os.tmpdir())
      spyOn(buddy as any, 'generateAllFileUpdates').mockResolvedValue([
        { path: 'package.json', content: '{"changed":true}\n', type: 'update' },
      ])
      globalThis.fetch = (async (_input: string | URL, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET')
          return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })
        return new Response(JSON.stringify({ message: 'GitHub Actions is not permitted to create or approve pull requests.' }), { status: 403, headers: { 'content-type': 'application/json' } })
      }) as unknown as typeof fetch

      const update = makeUpdate({ name: 'left-pad', currentVersion: '1.0.0', newVersion: '1.1.0', updateType: 'minor', file: 'package.json' })
      const scanResult: UpdateScanResult = {
        ...makeScanResult([update]),
        groups: [{ name: 'Non-Major Updates', updates: [update], updateType: 'minor', title: 'chore(deps): update all non-major dependencies', body: 'x' }],
      }

      await expect(buddy.createPullRequests(scanResult)).rejects.toThrow(/Could not create pull requests for 1 of 1 group/)
    })

    it('edge case - skips a workflow-file-only group when BUDDY_TOKEN is absent (#1359)', async () => {
      // GITHUB_TOKEN cannot push workflow files; without the skip, the run
      // would create a branch plus empty commit and fail to open the PR,
      // leaving an orphan branch every run.
      process.env.GITHUB_TOKEN = 'test-token'
      const buddy = new Buddy(baseConfig(), os.tmpdir())
      const warnSpy = loggerSpy(buddy, 'warn')

      const update = makeUpdate({
        name: 'actions/checkout',
        currentVersion: 'v4',
        newVersion: 'v4.2.2',
        updateType: 'minor',
        dependencyType: 'github-actions',
        file: '.github/workflows/ci.yml',
      })
      const scanResult: UpdateScanResult = {
        ...makeScanResult([update]),
        groups: [{
          name: 'GitHub Actions',
          updates: [update],
          updateType: 'minor',
          title: 'chore(deps): update github actions',
          body: 'x',
        }],
      }

      await buddy.createPullRequests(scanResult)

      expect(warnSpy.mock.calls.some((call: unknown[]) =>
        String(call[0]).includes('workflow-file updates require BUDDY_TOKEN'))).toBe(true)
    })
  })

  describe('run', () => {
    it('edge case - does not create PRs when no updates exist', async () => {
      const buddy = new Buddy(baseConfig({ pullRequest: {} }), os.tmpdir())
      const scanSpy = spyOn(buddy, 'scanForUpdates').mockResolvedValue(makeScanResult([]))
      const createSpy = spyOn(buddy, 'createPullRequests').mockResolvedValue(undefined)
      restorers.push(() => scanSpy.mockRestore(), () => createSpy.mockRestore())

      const result = await buddy.run()

      expect(result.updates).toEqual([])
      expect(createSpy).not.toHaveBeenCalled()
    })

    it('success case - creates PRs when updates exist and pullRequest is configured', async () => {
      const buddy = new Buddy(baseConfig({ pullRequest: {} }), os.tmpdir())
      const scanResult = makeScanResult([makeUpdate()])
      const scanSpy = spyOn(buddy, 'scanForUpdates').mockResolvedValue(scanResult)
      const createSpy = spyOn(buddy, 'createPullRequests').mockResolvedValue(undefined)
      restorers.push(() => scanSpy.mockRestore(), () => createSpy.mockRestore())

      const result = await buddy.run()

      expect(result).toBe(scanResult)
      expect(createSpy).toHaveBeenCalledTimes(1)
      expect(createSpy).toHaveBeenCalledWith(scanResult)
    })

    it('edge case - skips PR creation when pullRequest is not configured', async () => {
      const buddy = new Buddy(baseConfig(), os.tmpdir())
      const scanSpy = spyOn(buddy, 'scanForUpdates').mockResolvedValue(makeScanResult([makeUpdate()]))
      const createSpy = spyOn(buddy, 'createPullRequests').mockResolvedValue(undefined)
      restorers.push(() => scanSpy.mockRestore(), () => createSpy.mockRestore())

      await buddy.run()

      expect(createSpy).not.toHaveBeenCalled()
    })
  })

  describe('groupUpdatesByConfig', () => {
    it('success case - claims by glob, filters by per-group strategy, and falls through to defaults', () => {
      const config = baseConfig({
        packages: {
          groups: [
            // Multi-star pattern first, so it claims before the broad one —
            // and pins the fix for the first-star-only regex bug.
            { name: 'FooTypes', patterns: ['@types/*-foo'] },
            { name: 'Types', patterns: ['@types/*'], strategy: 'patch' },
          ],
        },
      })
      const buddy = new Buddy(config) as any
      const updates = [
        makeUpdate({ name: '@types/node', updateType: 'minor', newVersion: '18.1.0' }),
        makeUpdate({ name: '@types/bun-foo', updateType: 'patch' }),
        makeUpdate({ name: 'react', updateType: 'patch' }),
      ]

      const groups = buddy.groupUpdatesByConfig(updates)

      const fooTypes = groups.find((group: { name: string }) => group.name === 'FooTypes')
      expect(fooTypes?.updates.map((update: PackageUpdate) => update.name)).toEqual(['@types/bun-foo'])

      // '@types/node' is claimed by the Types group but its minor update is
      // filtered out by the group's patch strategy — and a group left empty
      // by its own strategy filter is not emitted at all.
      expect(groups.find((group: { name: string }) => group.name === 'Types')).toBeUndefined()

      const nonMajor = groups.find((group: { name: string }) => group.name === 'Non-Major Updates')
      expect(nonMajor?.updates.map((update: PackageUpdate) => update.name)).toEqual(['react'])
    })

    it('edge case - a malformed glob pattern claims nothing and does not throw', () => {
      const config = baseConfig({
        packages: { groups: [{ name: 'Bad', patterns: ['['] }] },
      })
      const buddy = new Buddy(config) as any
      const updates = [makeUpdate({ name: 'react', updateType: 'patch' })]

      const groups = buddy.groupUpdatesByConfig(updates)

      expect(groups.find((group: { name: string }) => group.name === 'Bad')).toBeUndefined()
      const nonMajor = groups.find((group: { name: string }) => group.name === 'Non-Major Updates')
      expect(nonMajor?.updates.map((update: PackageUpdate) => update.name)).toEqual(['react'])
    })

    it('success case - rule-named updates form one group before legacy groups run', () => {
      const config = baseConfig({
        packages: {
          rules: [{ matchPackages: ['react*'], groupName: 'React' }],
        },
      })
      const buddy = new Buddy(config) as any
      const updates = [
        makeUpdate({ name: 'react', updateType: 'minor', newVersion: '18.3.0' }),
        makeUpdate({ name: 'react-dom', updateType: 'patch' }),
        makeUpdate({ name: 'lodash', updateType: 'patch' }),
      ]

      const groups = buddy.groupUpdatesByConfig(updates)

      const reactGroup = groups.find((group: { name: string }) => group.name === 'React')
      expect(reactGroup?.updates.map((update: PackageUpdate) => update.name).sort()).toEqual(['react', 'react-dom'])
      expect(reactGroup?.updateType).toBe('minor')

      const nonMajor = groups.find((group: { name: string }) => group.name === 'Non-Major Updates')
      expect(nonMajor?.updates.map((update: PackageUpdate) => update.name)).toEqual(['lodash'])
    })
  })

  describe('isSimilarPRTitle', () => {
    function similar(existingTitle: string, newTitle: string): boolean {
      const buddy = new Buddy(baseConfig()) as any
      return buddy.isSimilarPRTitle(existingTitle, newTitle)
    }

    it('separates ecosystems and major vs non-major groups', () => {
      // Two GitHub Actions titles land in the same PR.
      expect(similar('chore(deps): update github actions', 'chore(deps): update GitHub Actions dependencies')).toBe(true)
      // A GH-Actions PR is not the npm grouped PR.
      expect(similar('chore(deps): update github actions', 'chore(deps): update all non-major dependencies')).toBe(false)
      // Docker images share one PR.
      expect(similar('chore(deps): update docker image node', 'chore(deps): update docker image nginx')).toBe(true)
      // Major and non-major grouped PRs stay separate.
      expect(similar('chore(deps): update all non-major dependencies', 'chore(deps): update dependencies (major)')).toBe(false)
      // Same single dependency, new version: update the existing PR.
      expect(similar('chore(deps): update dependency react to v18', 'chore(deps): update dependency react to v19')).toBe(true)
      // Different dependencies are different PRs.
      expect(similar('chore(deps): update dependency react to v18', 'chore(deps): update dependency vue to v3')).toBe(false)
    })
  })

  describe('dropOverriddenUpdates', () => {
    function packageJsonFile(content: string): PackageFile {
      return { path: 'package.json', type: 'package.json', content, dependencies: [] }
    }

    it('success case - drops a pinned package but keeps one whose override admits the new version', async () => {
      const buddy = new Buddy(baseConfig()) as any
      const updates = [
        makeUpdate({ name: 'lodash', currentVersion: '4.17.20', newVersion: '4.17.21' }),
        makeUpdate({ name: 'axios', currentVersion: '1.6.0', newVersion: '1.7.0' }),
      ]
      const files = [packageJsonFile(JSON.stringify({
        overrides: { lodash: '4.17.20' },
        resolutions: { axios: '^1.0.0' },
      }))]

      const result = await buddy.dropOverriddenUpdates(updates, files)

      // lodash's exact override excludes the target; axios's range admits it.
      expect(result.map((update: PackageUpdate) => update.name)).toEqual(['axios'])
    })

    it('edge case - a manifest with unparseable JSON contributes nothing and does not throw', async () => {
      const buddy = new Buddy(baseConfig()) as any
      const updates = [makeUpdate({ name: 'lodash' })]

      const result = await buddy.dropOverriddenUpdates(updates, [packageJsonFile('{ not json')])

      expect(result).toEqual(updates)
    })
  })

  describe('checkDockerfilesForUpdates', () => {
    function dockerFile(version: string): PackageFile {
      return {
        path: 'Dockerfile',
        type: 'Dockerfile',
        content: `FROM node:${version}`,
        dependencies: [{ name: 'node', currentVersion: version, type: 'docker-image', file: 'Dockerfile' }],
      }
    }

    it('edge case - respects wildcard tags without touching the registry', async () => {
      // 'latest' short-circuits before any fetch; the preload guard proves no
      // network call happened by failing the test loudly if one did.
      const buddy = new Buddy(baseConfig()) as any

      const result = await buddy.checkDockerfilesForUpdates([dockerFile('latest')])

      expect(result).toEqual([])
    })

    it('failure case - tolerates registry failures per-image instead of failing the scan', async () => {
      stubFetch(() => undefined) // every registry request comes back 400
      const buddy = new Buddy(baseConfig()) as any

      const result = await buddy.checkDockerfilesForUpdates([dockerFile('20.11.1')])

      expect(result).toEqual([])
    })
  })

  describe('analyzeMajors', () => {
    it('edge case - returns an empty report when majorUpgrades is not enabled', async () => {
      // The contract that keeps PRs byte-identical when the feature is off:
      // no report, no draft, and no AI client constructed (the preload fetch
      // guard would catch any network attempt).
      const buddy = new Buddy({ logLevel: 'silent' } as BuddyConfig) as any

      const result = await buddy.analyzeMajors([makeUpdate({ updateType: 'major', newVersion: '5.0.0' })], [])

      expect(result).toEqual({ report: '', draft: false, migrated: [] })
    })
  })
})
