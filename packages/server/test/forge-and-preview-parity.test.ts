import { describe, expect, it } from 'bun:test'
import { parseForgeRemote, planCombinedPullRequests, prRowQuickActions } from '../src/forge-adapters'
import { checkPreviewAccess, ExternalRepositoryRegistry, parseProjectPreviewTargets, planSparseRewind } from '../src/preview-policy'

describe('multi-forge adapters, combined PR planning, and row quick actions', () => {
  it('parses GitHub, GitLab, Bitbucket SSH, Azure DevOps, Forgejo, GitCafe, TanStack Source, and Cursor Origin', () => {
    expect(parseForgeRemote('git@github.com:stacksjs/harness.git')?.pullRequestUrl(69))
      .toBe('https://github.com/stacksjs/harness/pull/69')
    expect(parseForgeRemote('https://gitlab.com/acme/platform/api.git')?.pullRequestUrl(12))
      .toBe('https://gitlab.com/acme/platform/api/-/merge_requests/12')
    expect(parseForgeRemote('git@bitbucket.org:team/core.git')?.pullRequestUrl(8))
      .toBe('https://bitbucket.org/team/core/pull-requests/8')
    expect(parseForgeRemote('https://dev.azure.com/org/proj/_git/web')?.pullRequestUrl(4))
      .toBe('https://dev.azure.com/org/proj/_git/web/pullrequest/4')
    expect(parseForgeRemote('git@ssh.dev.azure.com:v3/org/proj/web')?.forge).toBe('azure-devops')
    expect(parseForgeRemote('https://codeberg.org/dev/app.git')?.forge).toBe('forgejo')
    expect(parseForgeRemote('https://gitcafe.com/dev/app.git')?.forge).toBe('gitcafe')
    expect(parseForgeRemote('https://source.tanstack.com/tanner/router.git')?.forge).toBe('tanstack-source')
    expect(parseForgeRemote('https://origin.cursor.com/team/agent.git')?.forge).toBe('cursor-origin')
  })

  it('plans combined multi-repository pull requests with cross-links and issue references', () => {
    const plan = planCombinedPullRequests([
      { label: 'Backend', remoteUrl: 'git@github.com:acme/api.git', branch: 'feat/sync', baseBranch: 'main', aheadCommits: 2 },
      { label: 'Frontend', remoteUrl: 'https://gitlab.com/acme/web.git', branch: 'feat/sync', baseBranch: 'main', aheadCommits: 1 },
      { label: 'Unchanged', remoteUrl: 'git@github.com:acme/docs.git', branch: 'main', baseBranch: 'main', aheadCommits: 0 },
    ], 'Sync API schema', '#42')

    expect(plan).toHaveLength(2)
    expect(plan[0]!.body).toContain('Related repositories:')
    expect(plan[0]!.body).toContain('acme/web')
    expect(plan[0]!.body).toContain('Refs #42')
    expect(plan[1]!.forge).toBe('gitlab')
  })

  it('computes pull request row quick actions from state and checks', () => {
    expect(prRowQuickActions({
      state: 'open', isDraft: false, isAuthor: false, canMerge: true, behindBase: true, hasFailingChecks: false, canDeleteBranch: false,
    })).toEqual(['approve', 'update-branch', 'merge'])

    expect(prRowQuickActions({
      state: 'open', isDraft: false, isAuthor: true, canMerge: true, behindBase: false, hasFailingChecks: true, canDeleteBranch: false,
    })).toEqual(['open-checks'])

    expect(prRowQuickActions({
      state: 'merged', isDraft: false, isAuthor: true, canMerge: false, behindBase: false, hasFailingChecks: false, canDeleteBranch: true,
    })).toEqual(['delete-branch'])
  })
})

describe('preview targets, guest isolation, external repos, and sparse rewind', () => {
  it('validates project-configured preview URLs and rejects insecure external HTTP', () => {
    const targets = parseProjectPreviewTargets([
      { label: 'Web', url: 'http://127.0.0.1:3000' },
      { label: 'Staging', url: 'https://staging.example.com' },
      { label: 'Insecure', url: 'http://evil.example.com' },
      { label: 'Bad', url: 'javascript:alert(1)' },
    ])
    expect(targets).toEqual([
      { label: 'Web', url: 'http://127.0.0.1:3000/', port: 3000 },
      { label: 'Staging', url: 'https://staging.example.com/' },
    ])
  })

  it('enforces isolation for revoked clients and guests', () => {
    expect(checkPreviewAccess({ role: 'paired-device', revoked: true, action: 'view' }).allowed).toBe(false)
    expect(checkPreviewAccess({ role: 'guest', revoked: false, action: 'forward-port', guestPreviewAllowed: true }).allowed).toBe(false)
    expect(checkPreviewAccess({ role: 'guest', revoked: false, action: 'view', guestPreviewAllowed: true }).allowed).toBe(true)
    expect(checkPreviewAccess({ role: 'paired-device', revoked: false, action: 'debug' }).allowed).toBe(false)
    expect(checkPreviewAccess({ role: 'host', revoked: false, action: 'debug' }).allowed).toBe(true)
  })

  it('tracks external repositories and computes minimal sparse rewind plans', () => {
    const registry = new ExternalRepositoryRegistry()
    const a = registry.add({ label: 'Shared Lib', path: '/tmp/shared-lib', readOnly: true })
    const dup = registry.add({ label: 'Duplicate', path: '/tmp/shared-lib/' })
    expect(dup.id).toBe(a.id)
    expect(registry.list()).toHaveLength(1)

    const plan = planSparseRewind(
      { 'a.ts': 'h1', 'b.ts': 'h2', 'nested/keep.ts': 'h3' },
      { 'a.ts': 'h1', 'b.ts': 'changed', 'c.ts': 'new', 'nested/keep.ts': 'outside-edit' },
      ['nested'],
    )
    expect(plan).toEqual({
      restore: ['b.ts'],
      deleteUntracked: ['c.ts'],
      untouched: ['a.ts', 'nested/keep.ts'],
    })
  })
})
