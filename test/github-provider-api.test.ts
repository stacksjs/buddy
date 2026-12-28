import { Buffer } from 'node:buffer'
import { afterEach, describe, expect, it } from 'bun:test'
import { GitHubProvider } from '../src/git/github-provider'
import { findIssue, findPullRequest } from '../src/git/lookup'
import { GitHubApiError } from '../src/utils/errors'
import { FileChangeValidationError } from '../src/utils/file-changes'
import { Logger } from '../src/utils/logger'

const realFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = realFetch
})

interface RecordedCall {
  url: string
  method: string
  headers: Record<string, string>
  body: string | undefined
}

/**
 * Replace fetch with a router keyed off the recorded call, recording every
 * request so tests can assert on URLs, methods, headers and bodies.
 */
function stubFetch(route: (call: RecordedCall) => Response | Promise<Response>): RecordedCall[] {
  const calls: RecordedCall[] = []
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const call: RecordedCall = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === 'string' ? init.body : undefined,
    }
    calls.push(call)
    return route(call)
  }) as unknown as typeof fetch
  return calls
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function github(token = 'token'): GitHubProvider {
  return new GitHubProvider(token, 'owner', 'repo', false, undefined, 'https://api.github.test', Logger.silent())
}

function prResponse(number: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number,
    title: `chore(deps): update #${number}`,
    body: 'pr body',
    head: { ref: 'buddy/update-x' },
    base: { ref: 'main' },
    state: 'open',
    html_url: `https://github.com/owner/repo/pull/${number}`,
    created_at: '2026-01-02T03:04:05Z',
    updated_at: '2026-01-02T03:04:06Z',
    merged_at: null,
    draft: false,
    user: { login: 'github-actions[bot]' },
    ...overrides,
  }
}

function issueResponse(number: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number,
    title: `issue #${number}`,
    body: 'issue body',
    state: 'open',
    html_url: `https://github.com/owner/repo/issues/${number}`,
    created_at: '2026-01-02T03:04:05Z',
    updated_at: '2026-01-02T03:04:06Z',
    closed_at: null,
    user: { login: 'octocat' },
    assignees: [],
    labels: [],
    ...overrides,
  }
}

describe('gitHubProvider API surface', () => {
  describe('runCommand', () => {
    it('success case - resolves accumulated stdout on exit 0', async () => {
      const output = await github().runCommand('sh', ['-c', 'echo hello'])
      expect(output).toContain('hello')
    })

    it('failure case - a failed command redacts the token and token-shaped strings from stderr', async () => {
      const prov = github('supersecrettoken1234')
      const error = await prov
        .runCommand('sh', ['-c', '>&2 echo "auth supersecrettoken1234 ghp_ABCDEFGHIJKLMNOPQRST12345"; exit 3'])
        .catch((e: unknown) => e)

      expect(error).toBeInstanceOf(Error)
      const message = (error as Error).message
      expect(message).toContain('code 3')
      expect(message).toContain('[REDACTED]')
      expect(message).not.toContain('supersecrettoken1234')
      expect(message).not.toContain('ghp_ABCDEFGHIJKLMNOPQRST12345')
    })
  })

  describe('createPullRequest', () => {
    const options = { title: 't', body: 'b', head: 'buddy/x', base: 'main' }

    it('failure case - falls back to the API when the gh CLI is missing', async () => {
      const prov = github()
      ;(prov as any).runCommand = async () => {
        throw new Error('gh: not found')
      }
      const calls = stubFetch(() => json(prResponse(55), 201))

      const pr = await prov.createPullRequest(options)

      expect(pr.number).toBe(55)
      expect(pr.head).toBe('buddy/update-x')
      expect(pr.url).toBe('https://github.com/owner/repo/pull/55')
      expect(pr.createdAt).toEqual(new Date('2026-01-02T03:04:05Z'))
      expect(calls.filter(c => c.method === 'POST' && c.url.endsWith('/pulls'))).toHaveLength(1)
    })

    describe('when the repository forbids GITHUB_TOKEN from opening pull requests', () => {
      const forbidden = () => json({ message: 'GitHub Actions is not permitted to create or approve pull requests.', status: '403' }, 403)
      const withPat = () => new GitHubProvider('token', 'owner', 'repo', true, 'pat', 'https://api.github.test', Logger.silent())

      it('opens the PR with the PAT instead', async () => {
        const prov = withPat()
        ;(prov as any).runCommand = async () => {
          throw new Error('pull request create failed: GraphQL: GitHub Actions is not permitted to create or approve pull requests')
        }
        const calls = stubFetch(call => call.headers.Authorization === 'Bearer pat' ? json(prResponse(57), 201) : forbidden())

        const pr = await prov.createPullRequest(options)

        expect(pr.number).toBe(57)
        const posts = calls.filter(c => c.method === 'POST' && c.url.endsWith('/pulls'))
        expect(posts.map(c => c.headers.Authorization)).toEqual(['Bearer token', 'Bearer pat'])
      })

      it('says how to fix it when there is no PAT', async () => {
        const prov = github()
        ;(prov as any).runCommand = async () => {
          throw new Error('gh: not found')
        }
        stubFetch(() => forbidden())

        await expect(prov.createPullRequest(options)).rejects.toThrow(/BUDDY_TOKEN[\s\S]*Allow GitHub Actions to create and approve pull requests/)
      })

      it('leaves any other failure alone', async () => {
        const prov = withPat()
        ;(prov as any).runCommand = async () => {
          throw new Error('gh: not found')
        }
        const calls = stubFetch(() => json({ message: 'Validation Failed' }, 422))

        await expect(prov.createPullRequest(options)).rejects.toThrow(/422/)
        expect(calls.filter(c => c.method === 'POST' && c.url.endsWith('/pulls'))).toHaveLength(1)
      })
    })

    it('failure case - falls back to the API when gh prints no PR URL', async () => {
      const prov = github()
      ;(prov as any).runCommand = async () => 'no url in this output\n'
      const calls = stubFetch(() => json(prResponse(56), 201))

      const pr = await prov.createPullRequest(options)

      expect(pr.number).toBe(56)
      expect(calls.filter(c => c.method === 'POST' && c.url.endsWith('/pulls'))).toHaveLength(1)
    })

    it('success case - parses the PR number from gh output and adds labels via API afterwards', async () => {
      const prov = github()
      const commands: Array<{ command: string, args: string[] }> = []
      ;(prov as any).runCommand = async (command: string, args: string[]) => {
        commands.push({ command, args })
        return 'https://github.com/owner/repo/pull/123\n'
      }
      const apiCalls: Array<{ endpoint: string, data: unknown }> = []
      ;(prov as any).apiRequest = async (endpoint: string, data?: unknown) => {
        apiCalls.push({ endpoint, data })
        return {}
      }

      const pr = await prov.createPullRequest({
        ...options,
        labels: ['dependencies'],
        reviewers: ['alice'],
      })

      expect(pr.number).toBe(123)
      expect(pr.url).toBe('https://github.com/owner/repo/pull/123')
      expect(commands[0].command).toBe('gh')
      expect(commands[0].args).toContain('--reviewer')
      const labelCall = apiCalls.find(c => c.endpoint === 'POST /repos/owner/repo/issues/123/labels')
      expect(labelCall?.data).toEqual({ labels: ['dependencies'] })
    })

    it('failure case - the API path survives a reviewer-add failure and retries labels one-by-one', async () => {
      const prov = github()
      ;(prov as any).runCommand = async () => {
        throw new Error('gh missing')
      }
      const labelBodies: string[] = []
      stubFetch((call) => {
        if (call.url.includes('/requested_reviewers'))
          return json({ message: 'Validation Failed' }, 422)
        if (call.url.includes('/labels')) {
          labelBodies.push(call.body ?? '')
          const labels = JSON.parse(call.body ?? '{}').labels ?? []
          return labels.length > 1 ? json({ message: 'Validation Failed' }, 422) : json({})
        }
        return json(prResponse(9), 201)
      })

      const pr = await prov.createPullRequest({
        ...options,
        reviewers: ['alice'],
        labels: ['a', 'b'],
      })

      expect(pr.number).toBe(9)
      expect(labelBodies.map(body => JSON.parse(body).labels)).toEqual([['a', 'b'], ['a'], ['b']])
    })
  })

  describe('updatePullRequest', () => {
    it('success case - PATCHes only the provided fields and falls back per label', async () => {
      const calls = stubFetch((call) => {
        if (call.method === 'PATCH')
          return json(prResponse(7))
        if (call.method === 'PUT')
          return json({ message: 'Forbidden' }, 403)
        return json({})
      })

      const pr = await github().updatePullRequest(7, { title: 'x', labels: ['a'] })

      const patch = calls.find(c => c.method === 'PATCH')
      expect(JSON.parse(patch?.body ?? '')).toEqual({ title: 'x' })
      const put = calls.find(c => c.method === 'PUT')
      expect(put?.url).toContain('/issues/7/labels')
      const post = calls.find(c => c.method === 'POST')
      expect(JSON.parse(post?.body ?? '')).toEqual({ labels: ['a'] })
      expect(pr.number).toBe(7)
      expect(pr.title).toBe('chore(deps): update #7')
      expect(pr.labels).toEqual(['a'])
    })
  })

  describe('closePullRequest', () => {
    it('edge case - tolerates a non-JSON success response', async () => {
      const calls = stubFetch(() =>
        new Response('', { status: 200, headers: { 'content-type': 'text/plain' } }))

      await github().closePullRequest(7)

      expect(calls[0].method).toBe('PATCH')
      expect(JSON.parse(calls[0].body ?? '')).toEqual({ state: 'closed' })
    })
  })

  describe('mergePullRequest', () => {
    it('success case - maps the strategy, deletes the head branch, and swallows cleanup failure', async () => {
      const prov = github()
      const apiCalls: Array<{ endpoint: string, data: unknown }> = []
      ;(prov as any).apiRequest = async (endpoint: string, data?: unknown) => {
        apiCalls.push({ endpoint, data })
        if (endpoint.startsWith('GET'))
          return { head: { ref: 'buddy/x' } }
        return {}
      }
      const deleted: string[] = []
      ;(prov as any).deleteBranch = async (name: string) => {
        deleted.push(name)
        throw new Error('branch is protected')
      }

      await prov.mergePullRequest(9, 'squash')

      const merge = apiCalls.find(c => c.endpoint === 'PUT /repos/owner/repo/pulls/9/merge')
      expect(merge?.data).toEqual({ merge_method: 'squash' })
      expect(deleted).toEqual(['buddy/x'])
    })
  })

  describe('hasWriteAccess', () => {
    it('success case - grants admin access', async () => {
      stubFetch(() => json({ permission: 'admin' }))
      expect(await github().hasWriteAccess('alice')).toBe(true)
    })

    it('success case - denies read-only collaborators', async () => {
      stubFetch(() => json({ permission: 'read' }))
      expect(await github().hasWriteAccess('alice')).toBe(false)
    })

    it('failure case - a 404 (not a collaborator) is a definitive no', async () => {
      stubFetch(() => json({ message: 'Not Found' }, 404))
      expect(await github().hasWriteAccess('stranger')).toBe(false)
    })

    it('failure case - an unknown error must not grant access', async () => {
      stubFetch(() => json({ message: 'boom' }, 500))
      expect(await github().hasWriteAccess('alice')).toBe(false)
    })

    it('edge case - the username is URL-encoded', async () => {
      const calls = stubFetch(() => json({ permission: 'admin' }))
      await github().hasWriteAccess('a b')
      expect(calls[0].url).toContain('/collaborators/a%20b/permission')
    })
  })

  describe('getWorkflowRunLogs', () => {
    it('success case - collapses non-printable bytes to spaces but keeps tabs and newlines', async () => {
      stubFetch(() => new Response(new Uint8Array([...Buffer.from('ok\x00\x01text\tend\n')])))

      const logs = await github().getWorkflowRunLogs(5)

      expect(logs).toBe('ok text\tend\n')
    })

    it('failure case - unavailable logs read as null', async () => {
      stubFetch(() => json({ message: 'Not Found' }, 404))
      expect(await github().getWorkflowRunLogs(5)).toBeNull()
    })

    it('failure case - an unreadable body reads as null rather than throwing', async () => {
      stubFetch(() => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        arrayBuffer: () => Promise.reject(new Error('corrupt archive')),
      }) as unknown as Response)

      expect(await github().getWorkflowRunLogs(5)).toBeNull()
    })
  })

  describe('servers other than github.com', () => {
    const on = (apiUrl: string): GitHubProvider => new GitHubProvider('token', 'owner', 'repo', false, undefined, apiUrl, Logger.silent())

    it('success case - points gh at the server the repository is on', async () => {
      const print = ['-c', 'echo "$GH_HOST $GH_ENTERPRISE_TOKEN"']
      expect(await on('https://github.acme.com/api/v3').runCommand('sh', print)).toBe('github.acme.com token\n')
      expect(await on('https://api.acme.ghe.com').runCommand('sh', print)).toBe('acme.ghe.com token\n')
      expect(await on('https://api.github.com').runCommand('sh', print)).not.toContain('token')
    })

    it.each([
      ['https://github.acme.com/api/v3', 'https://github.acme.com/api/graphql'],
      ['https://api.acme.ghe.com', 'https://api.acme.ghe.com/graphql'],
      ['https://api.github.com', 'https://api.github.com/graphql'],
    ])('success case - finds the GraphQL endpoint of %s', async (apiUrl, endpoint) => {
      const calls = stubFetch(() => json({ data: { viewer: null } }))
      await on(apiUrl).listOwnComments(1)
      expect(calls[0]!.url).toBe(endpoint)
    })
  })

  describe('createCheckRun', () => {
    it('edge case - shortens a summary GitHub would refuse', async () => {
      const calls = stubFetch(() => json({}, 201))
      await github().createCheckRun('buddy gate', 'abc', { conclusion: 'failure', title: 't', summary: 'a finding\n'.repeat(10_000) })

      const { summary } = JSON.parse(calls[0]!.body!).output
      expect(summary.length).toBeLessThanOrEqual(65_535)
      expect(summary).toContain('Shortened to fit')
    })

    it('failure case - logs instead of throwing when checks:write is missing', async () => {
      stubFetch(() => json({ message: 'Resource not accessible by integration' }, 403))

      await expect(
        github().createCheckRun('buddy gate', 'abc', { conclusion: 'failure', title: 't', summary: 's' }),
      ).resolves.toBeUndefined()
    })

    it('success case - posts a completed check run with the result output', async () => {
      const calls = stubFetch(() => json({}, 201))

      await github().createCheckRun('buddy gate', 'abc123', {
        conclusion: 'success',
        title: 'All gates passed',
        summary: 'details',
      })

      expect(calls[0].url).toBe('https://api.github.test/repos/owner/repo/check-runs')
      const body = JSON.parse(calls[0].body ?? '')
      expect(body.name).toBe('buddy gate')
      expect(body.head_sha).toBe('abc123')
      expect(body.status).toBe('completed')
      expect(body.conclusion).toBe('success')
      expect(body.output).toEqual({ title: 'All gates passed', summary: 'details' })
    })
  })

  describe('getFileContent', () => {
    it('success case - decodes base64 content', async () => {
      const calls = stubFetch(() => json({
        content: Buffer.from('hello').toString('base64'),
        encoding: 'base64',
      }))

      const content = await github().getFileContent('docs/read me.md', 'feat/x')

      expect(content).toBe('hello')
      expect(calls[0].url).toContain('/contents/docs/read%20me.md?ref=feat%2Fx')
    })

    it('edge case - a response with no content reads as null', async () => {
      stubFetch(() => json({}))
      expect(await github().getFileContent('a.txt', 'main')).toBeNull()
    })

    it('failure case - a 404 reads as null', async () => {
      stubFetch(() => json({ message: 'Not Found' }, 404))
      expect(await github().getFileContent('missing.txt', 'main')).toBeNull()
    })

    it('failure case - other failures rethrow as typed errors', async () => {
      stubFetch(() => json({ message: 'boom' }, 500))
      const error = await github().getFileContent('a.txt', 'main').catch((e: unknown) => e)
      expect(error).toBeInstanceOf(GitHubApiError)
      expect((error as GitHubApiError).status).toBe(500)
    })
  })

  describe('getPullRequestDiff', () => {
    it('success case - asks for the diff media type and returns the text verbatim', async () => {
      const calls = stubFetch(() => new Response('diff --git a/x b/x'))

      const diff = await github().getPullRequestDiff(3)

      expect(diff).toBe('diff --git a/x b/x')
      expect(calls[0].headers.Accept).toBe('application/vnd.github.v3.diff')
    })

    it('failure case - throws a typed error on failure', async () => {
      stubFetch(() => json({ message: 'Not Found' }, 404))
      const error = await github().getPullRequestDiff(3).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(GitHubApiError)
      expect((error as GitHubApiError).status).toBe(404)
    })
  })

  describe('getPullRequest and getIssue', () => {
    const issue = { number: 4, title: 't', body: null, state: 'closed', html_url: 'u', created_at: '2026-01-01', updated_at: '2026-01-01', user: { login: 'a' } }

    it('success case - reads one without listing the others', async () => {
      const calls = stubFetch(call => json(call.url.includes('/pulls/') ? { ...issue, head: { ref: 'x' }, base: { ref: 'main' } } : issue))
      const provider = github()

      expect(await provider.getPullRequest(4)).toMatchObject({ number: 4, body: '', head: 'x', state: 'closed' })
      expect(await provider.getIssue(4)).toMatchObject({ number: 4, body: '', state: 'closed', isAuthorTrusted: false })
      expect(calls.map(call => new URL(call.url).pathname.split('/').slice(-2).join('/'))).toEqual(['pulls/4', 'issues/4'])
      expect(await findPullRequest(provider, 4)).toBeUndefined()
      expect(await findIssue(provider, 4, 'all')).toBeDefined()
    })

    it('failure case - there is none, or it is a pull request', async () => {
      stubFetch(call => call.url.includes('/issues/5') ? json({ ...issue, pull_request: {} }) : json({ message: 'Not Found' }, 404))

      expect(await github().getPullRequest(4)).toBeNull()
      expect(await github().getIssue(4)).toBeNull()
      expect(await github().getIssue(5)).toBeNull()
    })

    it('failure case - an outage is not an answer', async () => {
      stubFetch(() => json({ message: 'no' }, 403))
      await expect(github().getIssue(4)).rejects.toThrow('403')
    })
  })

  describe('createReview', () => {
    it('failure case - one rejected comment does not take the others with it', async () => {
      const good = { path: 'a.ts', line: 1, side: 'RIGHT' as const, body: 'fine' }
      const bad = { path: 'a.ts', line: 99, side: 'RIGHT' as const, body: 'nowhere' }
      const calls = stubFetch((call) => {
        const body = JSON.parse(call.body ?? '{}')
        return Array.isArray(body.comments) || body.line === 99
          ? json({ message: 'Validation Failed' }, 422)
          : json({})
      })

      const result = await github().createReview(4, {
        body: 'summary',
        event: 'COMMENT',
        commitId: 'abc123',
        comments: [good, bad],
      })

      expect(result).toEqual({ posted: true, inlineComments: 1, unplaced: [bad] })
      const placed = calls.find(call => call.url.endsWith('/pulls/4/comments'))
      expect(JSON.parse(placed?.body ?? '')).toEqual({ ...good, commit_id: 'abc123' })
    })

    it('success case - attaches a comment to a range of lines', async () => {
      const calls = stubFetch(() => json({}))
      await github().createReview(4, {
        body: 'summary',
        event: 'COMMENT',
        comments: [{ path: 'a.ts', line: 7, startLine: 5, side: 'RIGHT', body: 'finding' }],
      })

      expect(JSON.parse(calls[0]?.body ?? '').comments).toEqual([
        { path: 'a.ts', start_line: 5, start_side: 'RIGHT', line: 7, side: 'RIGHT', body: 'finding' },
      ])
    })

    it('success case - anchors the review to the commit that was reviewed', async () => {
      const calls = stubFetch(() => json({}))
      await github().createReview(4, { body: 'summary', event: 'COMMENT', commitId: 'abc123' })

      expect(JSON.parse(calls[0]?.body ?? '').commit_id).toBe('abc123')
    })

    it('failure case - an error that is not about anchors is not worked around', async () => {
      const calls = stubFetch(() => json({ message: 'Resource not accessible' }, 403))
      const error = await github().createReview(4, {
        body: 'summary',
        event: 'COMMENT',
        comments: [{ path: 'a.ts', line: 1, side: 'RIGHT', body: 'finding' }],
      }).catch((e: unknown) => e)

      expect(error).toBeInstanceOf(GitHubApiError)
      expect(calls).toHaveLength(1)
    })

    it('failure case - a rejected review with no comments is not silently retried', async () => {
      const calls = stubFetch(() => json({ message: 'Validation Failed' }, 422))
      const error = await github()
        .createReview(4, { body: 'summary', event: 'COMMENT' })
        .catch((e: unknown) => e)

      expect(error).toBeInstanceOf(GitHubApiError)
      expect(calls).toHaveLength(1)
    })
  })

  describe('listOwnComments', () => {
    const viewer = (login: string | null) => json({ data: { viewer: login ? { login } : null } })

    it('success case - merges own comments and reviews in the order they were written', async () => {
      const bot = { login: 'github-actions[bot]', type: 'Bot' }
      stubFetch((call) => {
        if (call.url.includes('/graphql'))
          return viewer('github-actions[bot]')
        if (call.url.includes('/issues/4/comments')) {
          return json([
            { body: 'mine, later', user: bot, created_at: '2026-01-03T00:00:00Z' },
            { body: 'forged', user: { login: 'mallory', type: 'User' }, created_at: '2026-01-04T00:00:00Z' },
            { body: 'impostor', user: { login: 'github-actions', type: 'Organization' }, created_at: '2026-01-05T00:00:00Z' },
          ])
        }
        if (call.url.includes('/pulls/4/comments'))
          return json([{ body: 'inline', user: bot, created_at: '2026-01-01T00:00:00Z' }])
        return json([{ body: 'my review', user: bot, submitted_at: '2026-01-02T00:00:00Z' }])
      })

      expect(await github().listOwnComments(4)).toEqual(['inline', 'my review', 'mine, later'])
    })

    it('failure case - an unanswered question is not an empty pull request', async () => {
      let isDown = true
      stubFetch(call => call.url.includes('/graphql') ? isDown ? new Response('', { status: 502 }) : viewer('me') : json([]))
      const provider = github()
      await expect(provider.listOwnComments(4)).rejects.toThrow('Could not tell which account the token belongs to')

      isDown = false
      expect(await provider.listOwnComments(4)).toEqual([])
    })

    it('failure case - trusts nothing when the account is unknown', async () => {
      stubFetch(call => call.url.includes('/graphql') ? viewer(null) : json([{ body: 'x', user: { login: 'a' } }]))
      expect(await github().listOwnComments(4)).toEqual([])
    })
  })

  describe('enableAutoMerge', () => {
    it('failure case - treats GraphQL errors as a fallback signal', async () => {
      stubFetch(call => call.url.includes('/graphql')
        ? json({ errors: [{ message: 'Pull request is in clean status' }] })
        : json({ node_id: 'PR_abc' }))

      expect(await github().enableAutoMerge(5)).toBe(false)
    })

    it('success case - uppercases the merge method in the mutation variables', async () => {
      const calls = stubFetch(call => call.url.includes('/graphql')
        ? json({ data: {} })
        : json({ node_id: 'PR_abc' }))

      expect(await github().enableAutoMerge(5, 'squash')).toBe(true)

      const gql = calls.find(c => c.url.includes('/graphql'))
      expect(JSON.parse(gql?.body ?? '').variables).toEqual({
        pullRequestId: 'PR_abc',
        mergeMethod: 'SQUASH',
      })
    })
  })

  describe('cancelAutoMerge', () => {
    const queuedBy = (login: string | null) => stubFetch(call => json(call.body?.includes('disablePullRequestAutoMerge')
      ? { data: {} }
      : {
          data: {
            viewer: { login: 'github-actions[bot]' },
            repository: { pullRequest: { id: 'PR_abc', autoMergeRequest: login ? { enabledBy: { login } } : null } },
          },
        }))
    const mutations = (calls: Array<{ body?: string }>) => calls.filter(call => call.body?.includes('disablePullRequestAutoMerge'))

    it('success case - takes back what Buddy queued', async () => {
      const calls = queuedBy('github-actions')

      expect(await github().cancelAutoMerge(5)).toBe(true)
      expect(mutations(calls)).toHaveLength(1)
    })

    it('failure case - leaves a merge a person queued', async () => {
      const calls = queuedBy('maintainer')

      expect(await github().cancelAutoMerge(5)).toBe(false)
      expect(mutations(calls)).toHaveLength(0)
    })

    it('edge case - does nothing when none is queued', async () => {
      queuedBy(null)
      expect(await github().cancelAutoMerge(5)).toBe(false)
    })
  })

  describe('conversations', () => {
    it('success case - reads one thread of the diff, or the main conversation', async () => {
      const paths: string[] = []
      stubFetch(({ url }) => {
        paths.push(new URL(url).pathname)
        return json([
          { id: 1, user: { login: 'buddy[bot]' }, body: 'Racy.' },
          { id: 2, user: { login: 'eve' }, body: 'Elsewhere.' },
          { id: 3, in_reply_to_id: 1, user: null, body: null },
        ])
      })

      expect(await github().listConversation(8, 1)).toEqual([
        { id: 1, author: 'buddy[bot]', body: 'Racy.' },
        { id: 3, author: 'unknown', body: '' },
      ])
      expect(await github().listConversation(8)).toHaveLength(3)
      expect(paths.map(path => path.split('/').slice(-3).join('/'))).toEqual(['pulls/8/comments', 'issues/8/comments'])
    })

    it('success case - replies and reacts where the comment is', async () => {
      const paths: string[] = []
      stubFetch(({ url }) => {
        paths.push(new URL(url).pathname)
        return json({})
      })

      await github().replyToThread(8, 1, 'Because.')
      await github().reactToComment(3, 'eyes', true)
      await github().reactToComment(4, 'eyes')

      expect(paths.map(path => path.split('/').slice(4).join('/'))).toEqual(['pulls/8/comments/1/replies', 'pulls/comments/3/reactions', 'issues/comments/4/reactions'])
    })
  })

  describe('listReviewThreads', () => {
    it('success case - maps thread nodes and drops the unusable ones', async () => {
      stubFetch(() => json({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: [
                  {
                    id: 'T1',
                    isResolved: true,
                    path: 'src/a.ts',
                    resolvedBy: { login: 'bob' },
                    comments: { nodes: [{ body: 'first', author: { login: 'alice' } }, { author: null }] },
                  },
                  null,
                  { id: 'T2', isResolved: false, comments: { nodes: [] } },
                ],
              },
            },
          },
        },
      }))

      const threads = await github().listReviewThreads(8)

      expect(threads).toHaveLength(2)
      expect(threads[0]).toEqual({
        id: 'T1',
        isResolved: true,
        path: 'src/a.ts',
        body: 'first',
        resolvedBy: 'bob',
        authorLogins: ['alice'],
      })
      expect(threads[1]).toEqual({ id: 'T2', isResolved: false, authorLogins: [] })
      expect('path' in threads[1]).toBe(false)
    })

    it('failure case - GraphQL errors read as no threads', async () => {
      stubFetch(() => json({ errors: [{ message: 'boom' }] }))
      expect(await github().listReviewThreads(8)).toEqual([])
    })

    it('failure case - an unreadable conversation reads as nothing to tidy', async () => {
      stubFetch(() => json({ message: 'boom' }, 500))
      expect(await github().listReviewThreads(8)).toEqual([])
    })
  })

  describe('getPullRequestChecksState', () => {
    function stubChecks(checkRuns: unknown, status: unknown): void {
      stubFetch((call) => {
        if (call.url.includes('/check-runs'))
          return json(checkRuns)
        if (call.url.includes('/status'))
          return json(status)
        return json({ head: { sha: 'abc' } })
      })
    }

    it('edge case - no runs and no statuses read as none', async () => {
      stubChecks({ check_runs: [] }, { statuses: [], state: 'pending' })
      expect(await github().getPullRequestChecksState(9)).toBe('none')
    })

    it('failure case - a timed-out run reads as failure', async () => {
      stubChecks(
        { check_runs: [{ status: 'completed', conclusion: 'timed_out' }] },
        { statuses: [], state: 'success' },
      )
      expect(await github().getPullRequestChecksState(9)).toBe('failure')
    })

    it('edge case - green runs with a pending legacy status read as pending', async () => {
      stubChecks(
        { check_runs: [{ status: 'completed', conclusion: 'success' }] },
        { statuses: [{ state: 'pending' }], state: 'pending' },
      )
      expect(await github().getPullRequestChecksState(9)).toBe('pending')
    })

    it('success case - everything green reads as success', async () => {
      stubChecks(
        { check_runs: [{ status: 'completed', conclusion: 'success' }] },
        { statuses: [{ state: 'success' }], state: 'success' },
      )
      expect(await github().getPullRequestChecksState(9)).toBe('success')
    })

    it('success case - green Actions check runs with empty legacy pending status read as success', async () => {
      stubChecks(
        { check_runs: [{ status: 'completed', conclusion: 'success' }] },
        { statuses: [], state: 'pending' },
      )
      expect(await github().getPullRequestChecksState(9)).toBe('success')
    })

    it('failure case - an unreadable check state reads as pending, never success', async () => {
      stubFetch(() => json({ message: 'boom' }, 500))
      expect(await github().getPullRequestChecksState(9)).toBe('pending')
    })
  })

  describe('getBuddyBranches API fallback', () => {
    it('success case - paginates branches and protects unknown commit-date branches as fresh', async () => {
      const prov = github()
      ;(prov as any).runCommand = async () => {
        throw new Error('git missing')
      }
      ;(prov as any).apiRequest = async (endpoint: string) => {
        if (endpoint.includes('/branches?')) {
          return [
            { name: 'buddy/a', commit: { sha: 'sha-a' } },
            { name: 'buddy/b', commit: { sha: 'sha-b' } },
            { name: 'feature/c', commit: { sha: 'sha-c' } },
          ]
        }
        if (endpoint.includes('/commits/sha-a'))
          return { commit: { committer: { date: '2026-01-01T00:00:00Z' } } }
        throw new Error('commit lookup failed')
      }

      const before = Date.now()
      const branches = await prov.getBuddyBranches()

      expect(branches).toHaveLength(2)
      expect(branches[0]).toEqual({ name: 'buddy/a', sha: 'sha-a', lastCommitDate: new Date('2026-01-01T00:00:00Z') })
      expect(branches[1].name).toBe('buddy/b')
      expect(branches[1].sha).toBe('sha-b')
      expect(branches[1].lastCommitDate.getTime()).toBeGreaterThanOrEqual(before)
    })

    it('failure case - an unlistable repository reads as no buddy branches', async () => {
      const prov = github()
      ;(prov as any).runCommand = async () => {
        throw new Error('git missing')
      }
      ;(prov as any).apiRequest = async () => {
        throw new Error('branch listing failed')
      }

      expect(await prov.getBuddyBranches()).toEqual([])
    })
  })

  describe('commitChanges via API', () => {
    function writableApiCommit(paths: string[], truncated = false) {
      const prov = github()
      ;(prov as any).runCommand = async () => { throw new Error('git unavailable') }
      const calls = stubFetch((call) => {
        if (call.url.includes('/git/ref/heads/'))
          return json({ object: { sha: 'base-sha' } })
        if (call.method === 'GET' && call.url.includes('/git/commits/'))
          return json({ tree: { sha: 'tree-sha' } })
        if (call.method === 'GET' && call.url.includes('/git/trees/tree-sha'))
          return json({ truncated, tree: paths.map(path => ({ path, type: 'blob' })) })
        return json({ sha: 'written-sha' })
      })
      return { prov, calls }
    }

    it('does not write a manifest without the tracked Bun and Pantry locks', async () => {
      const { prov, calls } = writableApiCommit(['package.json', 'bun.lock', 'pantry.lock'])

      const error = await prov.commitChanges('buddy/x', 'msg', [
        { path: 'package.json', content: '{"dependencies":{"stacks":"0.75.711"}}', type: 'update' },
      ]).catch((e: unknown) => e)

      expect((error as Error)?.message).toContain('bun.lock, pantry.lock')
      expect(calls.filter(call => call.method !== 'GET')).toEqual([])
    })

    it('allows a standalone nested update with its own supplied lock', async () => {
      const { prov, calls } = writableApiCommit(['bun.lock', 'docs/package.json', 'docs/pnpm-lock.yaml'])

      await prov.commitChanges('buddy/x', 'msg', [
        { path: 'docs/package.json', content: '{"dependencies":{"docs":"1.1.0"}}', type: 'update' },
        { path: 'docs/pnpm-lock.yaml', content: 'updated lock', type: 'update' },
      ])

      expect(calls.filter(call => call.method === 'PATCH')).toHaveLength(1)
    })

    it('keeps a script a script, and makes one of a new file that is', async () => {
      const prov = github()
      ;(prov as any).runCommand = async () => { throw new Error('git unavailable') }
      const calls = stubFetch((call) => {
        if (call.url.includes('/git/ref/heads/'))
          return json({ object: { sha: 'base-sha' } })
        if (call.method === 'GET' && call.url.includes('/git/commits/'))
          return json({ tree: { sha: 'tree-sha' } })
        if (call.method === 'GET' && call.url.includes('/git/trees/tree-sha'))
          return json({ truncated: false, tree: [{ path: 'run.sh', type: 'blob', mode: '100755' }, { path: 'a.txt', type: 'blob', mode: '100644' }] })
        return json({ sha: 'written-sha' })
      })

      await prov.commitChanges('buddy/x', 'msg', [
        { path: 'run.sh', content: 'x', type: 'update' },
        { path: 'a.txt', content: 'x', type: 'update' },
        { path: 'new.sh', content: 'x', type: 'create', executable: true },
      ])

      const tree = calls.find(call => call.method === 'POST' && call.url.endsWith('/git/trees'))!
      expect(JSON.parse(tree.body ?? '').tree.map((entry: { mode: string }) => entry.mode)).toEqual(['100755', '100644', '100755'])
    })

    it('allows an API manifest update in a repository without lockfiles', async () => {
      const { prov, calls } = writableApiCommit(['package.json'])

      await prov.commitChanges('buddy/x', 'msg', [
        { path: 'package.json', content: '{"dependencies":{"stacks":"0.75.711"}}', type: 'update' },
      ])

      expect(calls.filter(call => call.method === 'PATCH')).toHaveLength(1)
    })

    it('does not count a deleted lock as a regenerated lock', async () => {
      const { prov, calls } = writableApiCommit(['package.json', 'bun.lock'])

      await expect(prov.commitChanges('buddy/x', 'msg', [
        { path: 'package.json', content: '{}', type: 'update' },
        { path: 'bun.lock', content: '', type: 'delete' },
      ])).rejects.toThrow('without updated lockfiles: bun.lock')
      expect(calls.filter(call => call.method !== 'GET')).toEqual([])
    })

    it('does not write a manifest if the base tree is incomplete', async () => {
      const { prov, calls } = writableApiCommit(['package.json'], true)

      await expect(prov.commitChanges('buddy/x', 'msg', [
        { path: 'package.json', content: '{}', type: 'update' },
      ])).rejects.toThrow('The base tree is incomplete')
      expect(calls.filter(call => call.method !== 'GET')).toEqual([])
    })

    function providerForCommit(contentsError: Error): { prov: GitHubProvider, endpoints: string[] } {
      const prov = github()
      ;(prov as any).runCommand = async () => {
        throw new Error('git unavailable')
      }
      const endpoints: string[] = []
      ;(prov as any).apiRequest = async (endpoint: string) => {
        endpoints.push(endpoint)
        if (endpoint.includes('/git/ref/heads/'))
          return { object: { sha: 'base-sha' } }
        if (endpoint.includes('/git/commits/'))
          return { tree: { sha: 'tree-sha' } }
        if (endpoint.includes('/contents/'))
          throw contentsError
        return {}
      }
      return { prov, endpoints }
    }

    it('failure case - refuses an update target missing from base', async () => {
      const { prov, endpoints } = providerForCommit(new Error('404 not found'))

      const error = await prov
        .commitChanges('buddy/x', 'msg', [{ path: 'package.json', content: '{"name":"y"}', type: 'update' }])
        .catch((e: unknown) => e)

      expect(error).toBeInstanceOf(FileChangeValidationError)
      expect((error as Error).message).toContain('Refusing to create missing update target')
      expect(endpoints.some(e => e.includes('/git/blobs'))).toBe(false)
    })

    it('failure case - a non-404 lookup failure rethrows instead of masquerading as missing', async () => {
      const { prov } = providerForCommit(new Error('500 server error'))

      const error = await prov
        .commitChanges('buddy/x', 'msg', [{ path: 'package.json', content: '{"name":"y"}', type: 'update' }])
        .catch((e: unknown) => e)

      expect(error).not.toBeInstanceOf(FileChangeValidationError)
      expect((error as Error).message).toContain('500 server error')
    })
  })

  describe('getIssues', () => {
    it('success case - filters out pull requests, walks pages, and serves the cache on the second call', async () => {
      const prov = github()
      const calls = stubFetch((call) => {
        if (call.url.includes('&page=1')) {
          const items = Array.from({ length: 100 }, (_, i) =>
            issueResponse(i + 1, i === 0 ? { pull_request: { url: 'x' } } : {}))
          return json(items)
        }
        return json([issueResponse(101)])
      })

      const issues = await prov.getIssues('open')

      expect(issues).toHaveLength(100)
      expect(issues.some(issue => issue.number === 1)).toBe(false)
      expect(issues.some(issue => issue.number === 101)).toBe(true)
      expect(calls.some(c => c.url.includes('&page=1'))).toBe(true)
      expect(calls.some(c => c.url.includes('&page=2'))).toBe(true)

      const callCount = calls.length
      const again = await prov.getIssues('open')
      expect(again).toHaveLength(100)
      expect(calls).toHaveLength(callCount)
    })
  })

  describe('updateIssue', () => {
    it('edge case - passes explicit empty arrays through so labels can be cleared', async () => {
      const calls = stubFetch(() => json(issueResponse(3)))

      const issue = await github().updateIssue(3, { labels: [], assignees: [] })

      expect(calls[0].method).toBe('PATCH')
      expect(JSON.parse(calls[0].body ?? '')).toEqual({ labels: [], assignees: [] })
      expect(issue.number).toBe(3)
      expect(issue.author).toBe('octocat')
    })
  })

  describe('rate-limit retry', () => {
    it('failure case - a rate-limited list retries through the transport with zero delay', async () => {
      let attempt = 0
      const calls = stubFetch(() => {
        attempt++
        return attempt === 1
          ? new Response('', { status: 429, headers: { 'retry-after': '0' } })
          : json([])
      })

      const prs = await github().getPullRequests('open')

      expect(prs).toEqual([])
      expect(calls).toHaveLength(2)
    })
  })

  describe('pull requests changed since a time', () => {
    it('success case - stops at the first page that reaches older ones', async () => {
      const page = (first: number, last: string) => Array.from({ length: 100 }, (_, index) =>
        prResponse(first + index, { state: 'closed', updated_at: index < 60 ? '2026-12-20T00:00:00Z' : last }))
      const calls = stubFetch(call => json(call.url.endsWith('&page=1') ? page(1, '2026-12-19T00:00:00Z') : page(101, '2026-12-01T00:00:00Z')))

      const prs = await github().getPullRequests('closed', new Date('2026-12-10T00:00:00Z'))

      expect(calls).toHaveLength(2)
      expect(calls[0].url).toContain('sort=updated&direction=desc')
      expect(prs).toHaveLength(160)
      expect(prs.at(-1)?.number).toBe(160)
    })
  })

  describe('issue pinning', () => {
    it('failure case - returns false on GraphQL refusal and never throws', async () => {
      stubFetch(call => call.url.includes('/graphql')
        ? json({ errors: [{ message: 'Only 3 issues can be pinned' }] })
        : json({ node_id: 'I_x' }))

      expect(await github().pinIssue(11)).toBe(false)
    })

    it('success case - pins and unpins with the matching mutation', async () => {
      const prov = github()
      const calls = stubFetch(call => call.url.includes('/graphql')
        ? json({ data: {} })
        : json({ node_id: 'I_x' }))

      expect(await prov.pinIssue(11)).toBe(true)
      expect(await prov.unpinIssue(11)).toBe(true)

      const bodies = calls.filter(c => c.url.includes('/graphql')).map(c => c.body ?? '')
      expect(bodies[0]).toContain('pinIssue(input')
      expect(bodies[0]).not.toContain('unpinIssue')
      expect(bodies[1]).toContain('unpinIssue(input')
    })

    it('failure case - an unreadable issue reads as not pinned rather than a thrown error', async () => {
      stubFetch(() => json({ message: 'boom' }, 500))
      expect(await github().pinIssue(11)).toBe(false)
    })
  })

  describe('branchExists', () => {
    it('success case - an existing ref reads as true', async () => {
      stubFetch(() => json({ ref: 'refs/heads/main' }))
      expect(await github().branchExists('main')).toBe(true)
    })

    it('success case - a 404 reads as absent', async () => {
      stubFetch(() => json({ message: 'Not Found' }, 404))
      expect(await github().branchExists('gone')).toBe(false)
    })

    it('failure case - any other failure reads as conservative false', async () => {
      stubFetch(() => json({ message: 'boom' }, 500))
      expect(await github().branchExists('main')).toBe(false)
    })
  })

  describe('createBranch', () => {
    it('success case - creates the ref from the base branch SHA', async () => {
      const calls = stubFetch(call => call.method === 'POST'
        ? json({}, 201)
        : json({ object: { sha: 'abc' } }))

      await github().createBranch('buddy/new', 'main')

      const post = calls.find(c => c.method === 'POST')
      expect(post?.url).toBe('https://api.github.test/repos/owner/repo/git/refs')
      expect(JSON.parse(post?.body ?? '')).toEqual({ ref: 'refs/heads/buddy/new', sha: 'abc' })
    })

    it('failure case - a failing ref creation rejects', async () => {
      stubFetch(call => call.method === 'POST'
        ? json({ message: 'Reference already exists' }, 400)
        : json({ object: { sha: 'abc' } }))

      const error = await github().createBranch('buddy/new', 'main').catch((e: unknown) => e)
      expect(error).toBeInstanceOf(GitHubApiError)
    })
  })
})
