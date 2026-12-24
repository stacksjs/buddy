import type { GitProvider } from '../src/git/provider'
import type { FakeRepo } from './git/fake-api'
import { afterAll, afterEach, describe, expect, it } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { BitbucketProvider } from '../src/git/bitbucket-provider'
import { GitLabProvider } from '../src/git/gitlab-provider'
import {
  generateBitbucketPipeline,
  generateGitLabPipeline,
} from '../src/templates/gitlab-ci'
import { detectRepository, parseRemote } from '../src/setup'
import { REPOSITORY_ENV_VARS, resolveRepositoryConfig } from '../src/utils/repository'
import { Logger } from '../src/utils/logger'
import { createGitFixture } from './fixtures/git-repo'
import { bitbucketApi, createRepo, gitlabApi } from './git/fake-api'
import { runProviderConformance } from './git/provider-conformance'

const realFetch = globalThis.fetch

// A project without lock files: left to default, these would run the package
// managers on buddy's own checkout.
const project = mkdtempSync(join(tmpdir(), 'buddy-providers-'))
afterAll(() => rmSync(project, { recursive: true, force: true }))

afterEach(() => {
  globalThis.fetch = realFetch
})

/**
 * Both providers run through the conformance suite against a fake API rather
 * than a hand-written stub, so the actual HTTP mapping is what gets tested —
 * URL shapes, field names, state vocabularies. That translation layer is the
 * half most likely to be wrong.
 *
 * `globalThis.fetch` is set inside the factory because the suite creates a
 * fresh provider per test and each needs its own isolated repository.
 */
runProviderConformance('gitlab', () => {
  const repo = createRepo()
  globalThis.fetch = gitlabApi(repo)
  return new GitLabProvider('token', 'group/sub', 'repo', 'https://gitlab.test/api/v4', Logger.silent(), project)
})

runProviderConformance('bitbucket', () => {
  const repo = createRepo()
  globalThis.fetch = bitbucketApi(repo)
  return new BitbucketProvider('token', 'workspace', 'repo', 'https://api.bitbucket.test/2.0', Logger.silent(), project)
})

/** A GitLab provider over a fresh repository. */
function gitlab(): { provider: GitLabProvider, repo: FakeRepo } {
  const repo = createRepo()
  globalThis.fetch = gitlabApi(repo)
  return {
    provider: new GitLabProvider('token', 'group/sub', 'repo', 'https://gitlab.test/api/v4', Logger.silent(), project),
    repo,
  }
}

/** A Bitbucket provider over a fresh repository. */
function bitbucket(): { provider: BitbucketProvider, repo: FakeRepo } {
  const repo = createRepo()
  globalThis.fetch = bitbucketApi(repo)
  return {
    provider: new BitbucketProvider('token', 'workspace', 'repo', 'https://api.bitbucket.test/2.0', Logger.silent(), project),
    repo,
  }
}

describe('gitlab specifics', () => {
  it('success case - encodes a nested group path as one segment', async () => {
    // `group/subgroup/repo` has slashes that are part of the project *name*,
    // not the URL structure. Joining them into the path addresses nothing.
    let seen = ''
    globalThis.fetch = (async (input: string) => {
      seen = String(input)
      return new Response('{}', { status: 404 })
    }) as unknown as typeof fetch

    const provider = new GitLabProvider('t', 'group/sub', 'repo', 'https://gitlab.test/api/v4', Logger.silent(), project)
    await provider.branchExists('x')

    expect(seen).toContain('group%2Fsub%2Frepo')
  })

  it('success case - places comments on renamed files, unchanged lines and ranges', async () => {
    const posted: Array<{ body: string, position?: Record<string, unknown> }> = []
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST')
        posted.push(JSON.parse(String(init.body)))
      if (url.includes('/versions'))
        return Response.json([{ head_commit_sha: 'h', base_commit_sha: 'b', start_commit_sha: 's' }])
      if (url.includes('/changes'))
        return Response.json({ changes: [{ old_path: 'old.ts', new_path: 'new.ts', renamed_file: true, diff: '@@ -10,3 +10,4 @@\n-gone\n+new\n+newer\n same\n more\n' }] })
      return Response.json({})
    }) as unknown as typeof fetch

    const provider = new GitLabProvider('t', 'acme', 'app', undefined, Logger.silent())
    const body = 'why\n\n```suggestion\nx\n```'
    const result = await provider.createReview(1, {
      body: 'summary',
      event: 'COMMENT',
      comments: [
        { path: 'new.ts', line: 11, startLine: 10, side: 'RIGHT', body },
        { path: 'new.ts', line: 13, side: 'RIGHT', body },
      ],
    })

    expect(result.inlineComments).toBe(2)
    expect(posted.slice(1).map(({ body, position }) => [body.split('\n')[2], position?.old_path, position?.new_path, position?.old_line, position?.new_line])).toEqual([
      ['```suggestion:-1+0', 'old.ts', 'new.ts', undefined, 11],
      ['```suggestion', 'old.ts', 'new.ts', 12, 13],
    ])
  })

  it('success case - a draft is marked by a title prefix', async () => {
    const { provider } = gitlab()
    const pr = await provider.createPullRequest({
      title: 'add the thing',
      body: '',
      head: 'feature',
      base: 'main',
      draft: true,
    })

    expect(pr.draft).toBe(true)
    // The prefix is GitLab's marker, not part of the title a caller set —
    // returning it would make an update round-trip grow `Draft: Draft:`.
    expect(pr.title).toBe('add the thing')
  })

  it('success case - a draft title survives a round-trip unchanged', async () => {
    const { provider } = gitlab()
    const pr = await provider.createPullRequest({
      title: 'add the thing',
      body: '',
      head: 'feature',
      base: 'main',
      draft: true,
    })

    const updated = await provider.updatePullRequest(pr.number, { body: 'new body' })

    expect(updated.title).toBe('add the thing')
  })

  it('success case - merged is distinct from closed', async () => {
    const { provider } = gitlab()
    await provider.createBranch('feature', 'main')
    const pr = await provider.createPullRequest({ title: 'a', body: '', head: 'feature', base: 'main' })
    await provider.mergePullRequest(pr.number)

    const merged = (await provider.getPullRequests('all')).find(entry => entry.number === pr.number)
    expect(merged?.state).toBe('merged')
  })

  it('success case - commit resolves create versus update against the base', async () => {
    // GitLab rejects the whole commit if one action has the wrong verb, so it
    // cannot be assumed from the caller's `type`.
    const { provider, repo } = gitlab()
    repo.branches.get('main')!.set('existing.txt', 'old')

    await provider.commitChanges('feature', 'msg', [
      { path: 'existing.txt', content: 'new', type: 'update' },
      { path: 'fresh.txt', content: 'hello', type: 'create' },
    ], 'main')

    expect(await provider.getFileContent('existing.txt', 'feature')).toBe('new')
    expect(await provider.getFileContent('fresh.txt', 'feature')).toBe('hello')
  })

  it('success case - makes a new script executable', async () => {
    const { provider, repo } = gitlab()
    await provider.commitChanges('feature', 'msg', [
      { path: 'run.sh', content: 'x', type: 'create', executable: true },
      { path: 'a.txt', content: 'x', type: 'create' },
    ], 'main')

    expect([...repo.executables]).toEqual(['run.sh'])
  })

  it('success case - recommitting resets rather than stacking', async () => {
    const { provider } = gitlab()

    await provider.commitChanges('feature', 'first', [{ path: 'a.txt', content: '1', type: 'create' }], 'main')
    await provider.commitChanges('feature', 'second', [{ path: 'b.txt', content: '2', type: 'create' }], 'main')

    // A re-run produces the same tree as a first run, not the union.
    expect(await provider.getFileContent('a.txt', 'feature')).toBeNull()
    expect(await provider.getFileContent('b.txt', 'feature')).toBe('2')
  })

  it('success case - declines issue pinning rather than pretending', async () => {
    const { provider } = gitlab()

    expect(provider.capabilities().pinIssues).toBe(false)
    // Safe to call unconditionally during cleanup.
    expect(await provider.unpinIssue(1)).toBe(false)
  })
})

describe('gitlab rebase', () => {
  const COMMITS = [{ title: 'feat: x', author_email: 'a@example.test', authored_date: '2026-01-01' }]

  /** A merge request that is rebased from `old` to `new` in two looks. */
  function rebasing(options: { commits?: unknown[][], error?: string, diverged?: number } = {}): { provider: GitLabProvider, sent: Array<[string, string, unknown]> } {
    const sent: Array<[string, string, unknown]> = []
    const commits = options.commits ?? [COMMITS, COMMITS]
    let looks = 0
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      const path = new URL(input).pathname.split('/merge_requests/7')[1]!
      const method = init?.method ?? 'GET'
      if (method === 'PUT') {
        sent.push([method, path, init?.body ? JSON.parse(String(init.body)) : undefined])
        return Response.json({})
      }
      if (path === '/commits')
        return Response.json(commits.shift())
      const isRebased = sent.length > 0 && ++looks > 1
      return Response.json({ iid: 7, sha: isRebased ? 'new' : 'old', diverged_commits_count: options.diverged ?? 2, rebase_in_progress: sent.length > 0 && !isRebased, merge_error: isRebased ? options.error ?? null : null })
    }) as unknown as typeof fetch
    const provider = new GitLabProvider('token', 'group', 'repo', undefined, Logger.silent())
    Object.assign(provider, { rebasePollMs: 0 })
    return { provider, sent }
  }

  it('success case - rebases, waits, and merges what came of it', async () => {
    const { provider, sent } = rebasing()
    await provider.mergePullRequest(7, 'rebase', 'old')
    expect(sent).toEqual([
      ['PUT', '/rebase', undefined],
      ['PUT', '/merge', { sha: 'new', squash: false, should_remove_source_branch: true }],
    ])
  })

  it('success case - queues a merge of the rebased commit', async () => {
    const { provider, sent } = rebasing()
    expect(await provider.enableAutoMerge(7, 'rebase')).toBe(true)
    expect(sent.at(-1)![2]).toMatchObject({ sha: 'new', merge_when_pipeline_succeeds: true })
  })

  it('edge case - leaves one alone that is on top of its target already', async () => {
    const { provider, sent } = rebasing({ diverged: 0 })
    await provider.mergePullRequest(7, 'rebase')
    expect(sent.map(([, path]) => path)).toEqual(['/merge'])
  })

  it.each([
    ['it conflicts', { error: 'Rebase failed: conflict' }, 'old', 'conflict'],
    ['somebody pushes meanwhile', { commits: [COMMITS, [...COMMITS, { title: 'evil' }]] }, 'old', 'other commits'],
    ['it had moved on before', {}, 'earlier', 'moved on'],
  ])('failure case - does not merge when %s', async (_name, options, head, message) => {
    const { provider, sent } = rebasing(options)
    await expect(provider.mergePullRequest(7, 'rebase', head)).rejects.toThrow(message)
    expect(sent.some(([, path]) => path === '/merge')).toBe(false)
  })
})

describe('bitbucket specifics', () => {
  it('failure case - reopening says so rather than silently doing nothing', async () => {
    // A silent no-op leaves a caller believing the pull request is open again
    // when it is permanently declined.
    const { provider } = bitbucket()
    await provider.createBranch('feature', 'main')
    const pr = await provider.createPullRequest({ title: 'a', body: '', head: 'feature', base: 'main' })
    await provider.closePullRequest(pr.number)

    await expect(provider.reopenPullRequest(pr.number)).rejects.toThrow(/cannot reopen/i)
  })

  it('success case - a draft request opens as ready rather than faking one', async () => {
    // A "[Draft]" title prefix nothing understands is worse than an honest
    // absence.
    const { provider } = bitbucket()
    const pr = await provider.createPullRequest({
      title: 'add the thing',
      body: '',
      head: 'feature',
      base: 'main',
      draft: true,
    })

    expect(pr.draft).toBe(false)
    expect(pr.title).toBe('add the thing')
  })

  it('success case - declined and merged are both closed, but distinct', async () => {
    const { provider } = bitbucket()
    const declined = await provider.createPullRequest({ title: 'a', body: '', head: 'h1', base: 'main' })
    const merged = await provider.createPullRequest({ title: 'b', body: '', head: 'h2', base: 'main' })

    await provider.closePullRequest(declined.number)
    await provider.mergePullRequest(merged.number)

    const all = await provider.getPullRequests('all')
    expect(all.find(pr => pr.number === declined.number)?.state).toBe('closed')
    expect(all.find(pr => pr.number === merged.number)?.state).toBe('merged')
  })

  it('success case - commits create the branch implicitly', async () => {
    // Bitbucket's `/src` endpoint takes a parent commit, so there is no window
    // in which a branch exists with nothing on it.
    const { provider } = bitbucket()

    await provider.commitChanges('feature', 'msg', [
      { path: 'a.txt', content: 'hello', type: 'create' },
    ], 'main')

    expect(await provider.branchExists('feature')).toBe(true)
    expect(await provider.getFileContent('a.txt', 'feature')).toBe('hello')
  })

  it('success case - a refreshed branch starts again from its base', async () => {
    const fixture = createGitFixture({ 'package.txt': 'one\n', 'left.txt': 'x\n' })
    const { git, checkout, remote, pushAsTeammate } = fixture
    git(checkout, 'checkout', '-q', '-b', 'buddy/update')
    await Bun.write(join(checkout, 'package.txt'), 'two\n')
    await Bun.write(join(checkout, 'old.txt'), 'from an earlier update\n')
    git(checkout, 'add', '--all')
    git(checkout, '-c', 'user.name=Token Owner', 'commit', '-q', '-m', 'first')
    git(checkout, 'push', '-q', 'origin', 'buddy/update')
    git(checkout, 'checkout', '-q', 'main')
    pushAsTeammate({ 'package.txt': 'one and a half\n' })
    await Bun.write(join(checkout, 'left.txt'), 'uncommitted\n')

    globalThis.fetch = (async (input: string) => {
      const branch = decodeURIComponent(new URL(input).pathname.split('/refs/branches/')[1] ?? '')
      return new Response(JSON.stringify({ target: { hash: git(remote, 'rev-parse', branch) } }))
    }) as unknown as typeof fetch
    const provider = new BitbucketProvider('token', 'workspace', 'repo', undefined, Logger.silent(), checkout)
    await provider.commitChanges('buddy/update', 'second', [{ path: 'package.txt', content: 'three\n', type: 'update' }], 'main')

    expect(git(remote, 'log', '--format=%an: %s', 'main..buddy/update')).toBe('Token Owner: second')
    expect(git(remote, 'rev-parse', 'buddy/update~1')).toBe(git(remote, 'rev-parse', 'main'))
    expect(git(remote, 'diff', '--name-only', 'main', 'buddy/update')).toBe('package.txt')
    expect(git(checkout, 'status', '--short')).toBe('M left.txt')

    // The base catching up leaves the branch, and with it the pull request.
    pushAsTeammate({ 'package.txt': 'three\n' })
    const before = git(remote, 'rev-parse', 'buddy/update')
    await provider.commitChanges('buddy/update', 'third', [{ path: 'package.txt', content: 'three\n', type: 'update' }], 'main')
    expect(git(remote, 'rev-parse', 'buddy/update')).toBe(before)
    fixture.dispose()
  })

  it('failure case - a branch it cannot rebuild is an error, not a commit on top', async () => {
    const { provider } = bitbucket()
    const change = (content: string): Promise<void> => provider.commitChanges('feature', 'msg', [{ path: 'a.txt', content, type: 'create' }], 'main')
    await change('1')
    await expect(change('2')).rejects.toThrow(/Could not rebuild feature from main/)
    expect(await provider.getFileContent('a.txt', 'feature')).toBe('1')
  })

  it('success case - reviewers are sent as accounts, and never block the pull request', async () => {
    const sent: unknown[] = []
    const uuid = '{01234567-89ab-cdef-0123-456789abcdef}'
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      if (input.includes('/members'))
        return new Response(JSON.stringify({ values: [{ user: { nickname: 'Ada', uuid } }, { user: { nickname: 'sam', uuid: '{1}' } }, { user: { nickname: 'sam', uuid: '{2}' } }] }))
      const body = JSON.parse(String(init?.body))
      sent.push(body.reviewers)
      return body.reviewers
        ? new Response('{"error":{"message":"ada is the author and cannot be included as a reviewer."}}', { status: 400 })
        : new Response(JSON.stringify({ id: 1, title: 'a', state: 'OPEN' }))
    }) as unknown as typeof fetch
    const provider = new BitbucketProvider('token', 'workspace', 'repo', undefined, Logger.silent(), project)
    const pr = await provider.createPullRequest({ title: 'a', body: '', head: 'h', base: 'main', reviewers: ['ada', 'sam', 'nobody', '557058:01234567-89ab-cdef-0123-456789abcdef'] })

    expect(pr.number).toBe(1)
    expect(sent).toEqual([[{ uuid }, { account_id: '557058:01234567-89ab-cdef-0123-456789abcdef' }], undefined])
  })

  it('success case - deletions are sent as repeated files parameters', async () => {
    const { provider, repo } = bitbucket()
    repo.branches.get('main')!.set('gone.txt', 'x')

    await provider.commitChanges('feature', 'msg', [
      { path: 'gone.txt', content: '', type: 'delete' },
      { path: 'kept.txt', content: 'y', type: 'create' },
    ], 'main')

    expect(await provider.getFileContent('gone.txt', 'feature')).toBeNull()
    expect(await provider.getFileContent('kept.txt', 'feature')).toBe('y')
  })

  it('success case - declines every capability it lacks', () => {
    const caps = bitbucket().provider.capabilities()

    expect(caps.nativeAutoMerge).toBe(false)
    expect(caps.draftPullRequests).toBe(false)
    expect(caps.commentReactions).toBe(false)
    expect(caps.ciLogs).toBe(false)
    expect(caps.pinIssues).toBe(false)
    expect(caps.issues).toBe(false)
    expect(caps.reopenPullRequests).toBe(false)
    expect(caps.reviewSuggestions).toBe(false)
  })

  it('success case - the methods it lacks are absent, not stubs', () => {
    // A method present but inert is worse than one absent: `supports()` checks
    // both the flag and the method, so a stub would report the capability as
    // usable. Typed as the interface, which is how callers see it.
    const provider: GitProvider = bitbucket().provider

    expect(provider.enableAutoMerge).toBeUndefined()
    expect(provider.reactToComment).toBeUndefined()
    expect(provider.getWorkflowRunLogs).toBeUndefined()
    expect(provider.pinIssue).toBeUndefined()
  })
})

describe('cross-provider behaviour', () => {
  it.each(['gitlab', 'bitbucket'] as const)('failure case - %s: a token without an account has no comments, an outage says nothing', async (name) => {
    let status = 401
    globalThis.fetch = (async (url: string) => url.endsWith('/user') ? new Response('', { status }) : Response.json([])) as unknown as typeof fetch
    const provider = name === 'gitlab'
      ? new GitLabProvider('t', 'acme', 'app', undefined, Logger.silent())
      : new BitbucketProvider('t', 'acme', 'app', undefined, Logger.silent())

    expect(await provider.listOwnComments(1)).toEqual([])
    status = 400
    await expect(provider.listOwnComments(1)).rejects.toThrow('400')
  })

  it('success case - both report the same shape for a pull request', async () => {
    // The whole point of the abstraction: a caller cannot tell them apart.
    const gl = gitlab()
    await gl.provider.createBranch('feature', 'main')
    const fromGitlab = await gl.provider.createPullRequest({
      title: 'a',
      body: 'b',
      head: 'feature',
      base: 'main',
    })

    const bb = bitbucket()
    const fromBitbucket = await bb.provider.createPullRequest({
      title: 'a',
      body: 'b',
      head: 'feature',
      base: 'main',
    })

    for (const pr of [fromGitlab, fromBitbucket]) {
      expect(pr).toMatchObject({ title: 'a', body: 'b', head: 'feature', base: 'main', state: 'open' })
      expect(pr.createdAt).toBeInstanceOf(Date)
      expect(Array.isArray(pr.labels)).toBe(true)
      expect(typeof pr.draft).toBe('boolean')
    }
  })

  it('success case - both surface a missing file as null', async () => {
    // Callers read optional files speculatively; a throw would turn "not
    // configured" into a failed run.
    expect(await gitlab().provider.getFileContent('.buddy/guidelines.md', 'main')).toBeNull()
    expect(await bitbucket().provider.getFileContent('.buddy/guidelines.md', 'main')).toBeNull()
  })
})

describe('CI templates', () => {
  it('success case - GitLab jobs gate on the schedule variable', () => {
    // GitLab schedules live in the UI and surface as a variable, so a file
    // that assumed a `schedule:` block would never run and give no clue why.
    const yaml = generateGitLabPipeline()

    expect(yaml).toContain('$BUDDY_JOB == "update"')
    expect(yaml).toContain('$BUDDY_JOB == "dashboard"')
    expect(yaml).toContain('Pipeline schedules')
  })

  it('success case - GitLab says which token is needed and why', () => {
    // CI_JOB_TOKEN cannot open merge requests, which is the failure a user
    // would otherwise hit on their first scheduled run.
    expect(generateGitLabPipeline()).toContain('CI_JOB_TOKEN cannot open merge requests')
  })

  it('success case - the review job is opt-in', () => {
    expect(generateGitLabPipeline()).not.toContain('buddy:review')
    expect(generateGitLabPipeline({ review: true })).toContain('buddy:review')
  })

  it('success case - GitLab reacts to merge request events', () => {
    expect(generateGitLabPipeline()).toContain('merge_request_event')
  })

  it('success case - Bitbucket exposes custom pipelines for schedules to target', () => {
    const yaml = generateBitbucketPipeline()

    expect(yaml).toContain('buddy-update:')
    // Its issue tracker is gone, so there is nowhere for a dashboard to live.
    expect(yaml).not.toContain('buddy dashboard')
    expect(yaml).toContain('pull-requests:')
  })

  it('success case - both templates parse as YAML', () => {
    // A template that does not parse is one nobody finds out about until CI
    // rejects it.
    expect(() => Bun.YAML.parse(generateGitLabPipeline({ review: true }))).not.toThrow()
    expect(() => Bun.YAML.parse(generateBitbucketPipeline({ review: true }))).not.toThrow()
  })

  it('security case - templates leave project dependencies uninstalled, and pin their image', () => {
    const gl = generateGitLabPipeline({ review: true })
    const bb = generateBitbucketPipeline({ review: true })

    for (const yaml of [gl, bb]) {
      expect(yaml).toContain('image: node:24')
      expect(yaml).not.toContain('bun install')
      expect(yaml).not.toContain('dashboard --pin')
      expect(yaml).toContain('--light')
    }
    expect(gl).toContain('"$CI_MERGE_REQUEST_IID"')
    expect(bb).toContain('"$BITBUCKET_PR_ID"')
  })

  it('success case - every job has the tools lock files need', () => {
    const gl = Bun.YAML.parse(generateGitLabPipeline({ review: true })) as Record<string, { extends?: string, before_script?: string[] }>
    expect(gl['.buddy']!.before_script).toEqual(['npm install --global --force bun corepack', 'corepack enable'])
    expect(Object.entries(gl).filter(([name]) => name !== '.buddy').every(([, job]) => job.extends === '.buddy')).toBe(true)

    const bb = Bun.YAML.parse(generateBitbucketPipeline({ review: true })) as {
      pipelines: Record<string, Record<string, Array<{ step: { script: string[] } }>>>
    }
    const steps = Object.values(bb.pipelines).flatMap(pipelines => Object.values(pipelines).flat())
    expect(steps).toHaveLength(3)
    expect(steps.every(({ step }) => step.script.slice(0, 2).join() === 'npm install --global --force bun corepack,corepack enable')).toBe(true)
  })
})

describe('remote detection', () => {
  it('success case - recognises each platform, HTTPS and SSH', () => {
    expect(parseRemote('https://github.com/stacksjs/buddy.git'))
      .toEqual({ owner: 'stacksjs', name: 'buddy', provider: 'github' })
    expect(parseRemote('git@gitlab.com:group/repo.git'))
      .toEqual({ owner: 'group', name: 'repo', provider: 'gitlab' })
    expect(parseRemote('https://bitbucket.org/workspace/repo'))
      .toEqual({ owner: 'workspace', name: 'repo', provider: 'bitbucket' })
  })

  it('success case - keeps a GitLab subgroup path intact', () => {
    // Truncating it would configure a project that does not exist.
    expect(parseRemote('git@gitlab.com:group/sub/deeper/repo.git'))
      .toEqual({ owner: 'group/sub/deeper', name: 'repo', provider: 'gitlab' })
  })

  it('failure case - an unknown host is not guessed at', () => {
    expect(parseRemote('git@git.acme.com:team/repo.git')).toBeNull()
    // Contains `github.com`, and is somebody else's.
    expect(parseRemote('https://notgithub.com/team/repo')).toBeNull()
    expect(parseRemote('https://evil.example/github.com/team/repo')).toBeNull()
    for (const remote of ['', '/srv/git/repo.git', 'https://github.com/only-owner', 'file:///srv/github.com/a/b'])
      expect(parseRemote(remote)).toBeNull()
  })

  it.each([
    'https://github.com/acme/app/',
    'https://user:token@github.com/acme/app.git',
    'ssh://git@github.com/acme/app.git',
    'ssh://git@ssh.github.com:443/acme/app.git',
    'git@GitHub.com:/acme/app',
  ])('success case - reads %s', (remote) => {
    expect(parseRemote(remote)).toEqual({ owner: 'acme', name: 'app', provider: 'github' })
  })

  it('success case - finds the API of a server of one\'s own', () => {
    expect(parseRemote('git@github.acme.com:team/app.git')).toEqual({ owner: 'team', name: 'app', provider: 'github', apiUrl: 'https://github.acme.com/api/v3' })
    expect(parseRemote('https://acme.ghe.com/team/app')).toMatchObject({ provider: 'github', apiUrl: 'https://api.acme.ghe.com' })
    expect(parseRemote('https://gitlab.acme.com:8443/a/b/app')).toMatchObject({ owner: 'a/b', provider: 'gitlab', apiUrl: 'https://gitlab.acme.com:8443/api/v4' })
    // An SSH port says nothing about the website, and the name says nothing at all.
    expect(parseRemote('ssh://git@code.acme.com:7999/team/app', 'gitlab')).toMatchObject({ provider: 'gitlab', apiUrl: 'https://code.acme.com/api/v4' })
  })

  it('success case - follows an alias from the ssh config', async () => {
    const { checkout, git, dispose } = createGitFixture({ 'a.txt': 'a' })
    const { PATH } = process.env
    await Bun.write(join(checkout, 'bin/ssh'), '#!/bin/sh\n[ "$1 $2" = "-G work" ] && printf "user git\\nhostname github.com\\n"\n')
    chmodSync(join(checkout, 'bin/ssh'), 0o755)
    process.env.PATH = `${join(checkout, 'bin')}:${PATH}`
    try {
      git(checkout, 'remote', 'set-url', 'origin', 'git@work:acme/app.git')
      expect(await detectRepository(undefined, checkout)).toEqual({ owner: 'acme', name: 'app', provider: 'github' })
    }
    finally {
      process.env.PATH = PATH
      dispose()
    }
  })
})

describe('repository detection across CI platforms', () => {
  function resolve(env: Record<string, string | undefined>) {
    const config = { repository: { provider: 'github' as const, owner: '', name: '' } }
    return { result: resolveRepositoryConfig(config, env), config }
  }

  it('success case - reads GitHub Actions', () => {
    expect(resolve({ GITHUB_REPOSITORY: 'stacksjs/buddy' }).result)
      .toMatchObject({ owner: 'stacksjs', name: 'buddy' })
  })

  it('success case - reads GitLab CI', () => {
    // Without this, buddy on GitLab CI with no config file cannot find
    // the repository it is running in at all.
    expect(resolve({ CI_PROJECT_PATH: 'group/repo' }).result)
      .toMatchObject({ owner: 'group', name: 'repo' })
  })

  it('success case - keeps a GitLab subgroup path in the owner', () => {
    // Truncating it would target a project that does not exist.
    expect(resolve({ CI_PROJECT_PATH: 'group/sub/deeper/repo' }).result)
      .toMatchObject({ owner: 'group/sub/deeper', name: 'repo' })
  })

  it('success case - reads Bitbucket Pipelines', () => {
    expect(resolve({ BITBUCKET_REPO_FULL_NAME: 'workspace/repo' }).result)
      .toMatchObject({ owner: 'workspace', name: 'repo' })
  })

  it('success case - resolves deterministically when several are set', () => {
    // A GitLab job mirroring from GitHub sets both; order decides, not chance.
    expect(resolve({ GITHUB_REPOSITORY: 'a/b', CI_PROJECT_PATH: 'c/d' }).result)
      .toMatchObject({ owner: 'a', name: 'b' })
    expect(REPOSITORY_ENV_VARS[0]).toBe('GITHUB_REPOSITORY')
  })

  it('edge case - a malformed value is ignored rather than half-parsed', () => {
    expect(resolve({ CI_PROJECT_PATH: 'norepo' }).result.source).toBe('unresolved')
    expect(resolve({ CI_PROJECT_PATH: '' }).result.source).toBe('unresolved')
  })
})

describe('setup generates the right CI file', () => {
  it('success case - the GitLab template declares no variable nothing reads', () => {
    // A setting in generated output that no code consults is worse than none:
    // it implies configuration that does nothing.
    expect(generateGitLabPipeline()).not.toContain('BUDDY_PROVIDER')
  })
})
