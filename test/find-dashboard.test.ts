import type { GitProvider } from '../src/git/provider'
import type { Issue } from '../src/types'
import { describe, expect, it } from 'bun:test'
import { DashboardGenerator } from '../src/dashboard/dashboard-generator'
import { DASHBOARD_MARKER, findDashboard } from '../src/dashboard/find-dashboard'
import { NO_CAPABILITIES } from '../src/git/provider'
import { Logger } from '../src/utils/logger'

const INTRO = 'This issue lists Buddy updates and detected dependencies.'

const issue = (fields: Partial<Issue>): Issue => ({
  number: 1,
  title: 'Dependency Dashboard',
  body: INTRO,
  state: 'open',
  url: '',
  createdAt: new Date(0),
  updatedAt: new Date(0),
  author: 'github-actions[bot]',
  isAuthorTrusted: true,
  assignees: [],
  labels: [],
  ...fields,
})

/** Find the dashboard among these issues, newest first, where only `maintainer` may write. */
async function find(issues: Issue[], issueNumber?: number): Promise<number | null> {
  const provider = {
    capabilities: () => ({ ...NO_CAPABILITIES, permissionLookup: true }),
    getIssues: async () => issues,
    hasWriteAccess: async (login: string) => login === 'maintainer',
  } as unknown as GitProvider
  const config = issueNumber ? { dashboard: { issueNumber } } : {}
  return (await findDashboard(provider, config, Logger.silent()))?.number ?? null
}

describe('findDashboard', () => {
  it('success case - what Buddy wrote is enough, whatever the title and labels', async () => {
    expect(await find([issue({ number: 9, title: 'Renamed by hand' })])).toBe(9)
    expect(await find([issue({ number: 9, title: 'Our deps', body: `# Custom\n${DASHBOARD_MARKER}` })])).toBe(9)
  })

  it('success case - labels plus title still match a pre-marker dashboard', async () => {
    expect(await find([issue({ number: 10, body: 'older body', labels: ['dashboard', 'dependencies'] })])).toBe(10)
  })

  it('failure case - never adopts a foreign title-only dashboard', async () => {
    // Renovate's dashboard has the same title; adopting it would overwrite
    // a different tool's issue.
    expect(await find([issue({ body: 'This issue lists Renovate updates and detected dependencies.' })])).toBeNull()
  })

  it('failure case - ignores a look-alike somebody without access opened', async () => {
    const fake = issue({ number: 50, author: 'stranger', isAuthorTrusted: false, body: `${INTRO}\n- [x] <!-- rebase-all-open-prs -->\n${DASHBOARD_MARKER}` })

    expect(await find([fake])).toBeNull()
    expect(await find([fake, issue({ number: 7 })])).toBe(7)
  })

  it('success case - trusts a dashboard a maintainer\'s token opened', async () => {
    expect(await find([issue({ number: 8, author: 'maintainer', isAuthorTrusted: undefined })])).toBe(8)
  })

  it('edge case - prefers what Buddy wrote over an issue that is only labelled alike', async () => {
    const labelled = issue({ number: 30, body: 'Renovate', labels: ['dashboard', 'dependencies'] })
    expect(await find([labelled, issue({ number: 7 })])).toBe(7)
  })

  it('success case - honors an explicit issue number even without marker or labels', async () => {
    expect(await find([issue({ number: 42, title: 'My deps', body: 'plain' })], 42)).toBe(42)
    expect(await find([issue({ number: 1 })], 42)).toBeNull()
  })

  // Absence and failure must stay distinguishable. The caller reads null as
  // "no dashboard exists" and creates one, so degrading a transient failure to
  // null turned a momentary 5xx into a permanent duplicate dashboard.
  it.each([undefined, 1911])('failure case - a failed lookup rejects instead of reporting absence', async (issueNumber) => {
    const provider = { getIssues: async () => Promise.reject(new Error('api down')) } as unknown as GitProvider

    await expect(findDashboard(provider, { dashboard: { issueNumber } }, Logger.silent())).rejects.toThrow('api down')
  })
})

describe('a dashboard from a template', () => {
  it('success case - keeps its checkboxes and can be found again', async () => {
    const { body } = new DashboardGenerator().generateDashboard({
      openPRs: [{ number: 3, title: 'Update react', body: '', head: 'buddy/update-react', url: 'https://github.com/o/r/pull/3', labels: [] }],
      detectedDependencies: { packageJson: [], dependencyFiles: [], githubActions: [] },
      repository: { owner: 'o', name: 'r', provider: 'github' },
      lastUpdated: new Date(0),
    } as unknown as Parameters<DashboardGenerator['generateDashboard']>[0], { bodyTemplate: '# {{repository.name}}' })

    expect(body).toStartWith('# r\n')
    expect(body).toContain('rebase-branch=buddy/update-react')
    expect(body).toContain('<!-- manual job -->')
    expect(await find([issue({ number: 5, title: 'Our deps', body })])).toBe(5)
  })
})
