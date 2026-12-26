import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { emptyState } from '@harness/engine'
import {
  cancelForgejoAutoMerge,
  enableForgejoAutoMerge,
  listGitLabPipelineJobs,
  retryFailedGitLabPipelineJobs,
  retryGitLabJob,
} from '../src/forge-ci-automerge'
import { extractAdfText, JiraCloudClient, toAdfDocument } from '../src/jira-issues'
import { OperationStores, respondOperations } from '../src/operations-http'
import {
  normalizeQuestionTopic,
  renameEnvironmentEverywhere,
  resolveThreadMcpServers,
  resolveThreadSkills,
  ThreadCapabilitiesStore,
} from '../src/thread-capabilities'

describe('thread capabilities, question topics, and environment rename', () => {
  test('persists per-thread MCP and skill overrides with disable precedence', () => {
    const db = new Database(':memory:')
    const store = new ThreadCapabilitiesStore(db)
    const saved = store.set(42, {
      enabledMcpServers: ['github', 'linear'],
      disabledMcpServers: ['linear'],
      enabledSkills: ['deploy-check'],
      disabledSkills: ['noisy-skill'],
    })

    expect(saved.enabledMcpServers).toEqual(['github'])
    expect(saved.disabledMcpServers).toEqual(['linear'])
    expect(store.get(42).enabledSkills).toEqual(['deploy-check'])

    const resolvedMcp = resolveThreadMcpServers([
      { name: 'github', transport: 'stdio', command: 'gh-mcp', enabled: false },
      { name: 'linear', transport: 'http', url: 'https://mcp.linear.app', enabled: true },
      { name: 'postgres', transport: 'stdio', command: 'pg-mcp', enabled: true },
    ], saved)
    expect(resolvedMcp.map(s => [s.name, s.enabled])).toEqual([
      ['github', true],
      ['linear', false],
      ['postgres', true],
    ])

    const resolvedSkills = resolveThreadSkills(['noisy-skill', 'stacks-orm'], saved)
    expect(resolvedSkills).toEqual(['stacks-orm', 'deploy-check'])

    expect(store.clear(42)).toBe(true)
    expect(store.get(42).disabledMcpServers).toEqual([])
    db.close()
  })

  test('normalizes concise topic pill labels for structured agent questions', () => {
    expect(normalizeQuestionTopic({ topic: 'Database migration strategy?' })).toBe('Database migration strategy')
    expect(normalizeQuestionTopic({ header: 'Choose deployment target for production staging cluster' })).toBe('Choose deployment target for')
    expect(normalizeQuestionTopic({ question: '' })).toBe('Question')
  })

  test('renames an environment everywhere while enforcing uniqueness', () => {
    const result = renameEnvironmentEverywhere({
      environments: [
        { id: 'env-1', name: 'Staging' },
        { id: 'env-2', name: 'Production' },
      ],
      environmentOverrides: { 'env-1': { theme: 'dark' } },
      bookmarks: [
        { id: 'b1', environmentId: 'env-1', environmentName: 'Staging' },
        { id: 'b2', environmentId: 'env-2', environmentName: 'Production' },
      ],
    }, 'env-1', 'QA Cluster')

    expect(result.previousName).toBe('Staging')
    expect(result.newName).toBe('QA Cluster')
    expect(result.updatedBookmarks).toBe(1)
    expect(result.preservedOverride).toBe(true)
    expect(result.snapshot.bookmarks?.[0]?.environmentName).toBe('QA Cluster')
    expect(() => renameEnvironmentEverywhere(result.snapshot, 'env-1', 'production')).toThrow('already exists')
  })

  test('exposes /api/threads/capabilities over HTTP', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-cap-http-'))
    const dbPath = join(dir, 'ops.db')
    const stores = new OperationStores(dbPath)
    const state = emptyState()
    state.profiles.set(1, {
      id: 1,
      name: 'Work',
      icon: '',
      tint: '',
      position: 1,
      workspaceIds: [10],
      mcpServers: [
        { name: 'github', transport: 'stdio', command: 'gh', enabled: true },
        { name: 'sentry', transport: 'http', url: 'https://sentry.io/mcp', enabled: false },
      ],
    })
    state.workspaces.set(10, { id: 10, profileId: 1, path: dir, trusted: true })
    state.sessions.set(7, {
      id: 7,
      workspaceId: 10,
      driverKind: 'claude',
      model: 'claude-sonnet-4',
      providerSessionId: '',
      state: 'idle',
      lastSeq: 4,
      turns: [],
      checkpoints: [],
    })
    try {
      const postRes = await respondOperations(
        stores,
        state,
        dbPath,
        new Request('http://127.0.0.1/api/threads/capabilities?session=7', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enabledMcpServers: ['sentry'], disabledMcpServers: ['github'] }),
        }),
        new URL('http://127.0.0.1/api/threads/capabilities?session=7'),
      )
      expect(postRes.status).toBe(200)

      const getRes = await respondOperations(
        stores,
        state,
        dbPath,
        new Request('http://127.0.0.1/api/threads/capabilities?session=7&skill=stacks-orm'),
        new URL('http://127.0.0.1/api/threads/capabilities?session=7&skill=stacks-orm'),
      )
      const data = await getRes.json() as { mcpServers: Array<{ name: string, enabled: boolean }>, skills: string[] }
      expect(data.mcpServers.map(m => [m.name, m.enabled])).toEqual([['github', false], ['sentry', true]])
      expect(data.skills).toEqual(['stacks-orm'])
    }
    finally {
      stores.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('Jira Cloud REST API v3 client', () => {
  test('extracts ADF text and constructs ADF documents', () => {
    const adf = toAdfDocument('First paragraph\nline two\n\nSecond paragraph')
    expect(extractAdfText(adf)).toBe('First paragraph\nline two\nSecond paragraph')
  })

  test('searches, inspects, transitions, comments, and creates issues', async () => {
    const calls: Array<{ url: string, method: string, body?: string }> = []
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      calls.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined })

      if (url.endsWith('/rest/api/3/search/jql')) {
        return Response.json({
          issues: [{
            id: '10001',
            key: 'ENG-42',
            fields: {
              summary: 'Sync provider models',
              status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
              issuetype: { name: 'Story' },
              priority: { name: 'High' },
              assignee: { displayName: 'Chris' },
              reporter: { displayName: 'Alex' },
              labels: ['parity'],
              created: '2026-01-01T00:00:00Z',
              updated: '2026-01-02T00:00:00Z',
            },
          }],
          isLast: true,
        })
      }
      if (url.includes('/rest/api/3/issue/ENG-42?')) {
        return Response.json({
          id: '10001',
          key: 'ENG-42',
          fields: {
            summary: 'Sync provider models',
            description: toAdfDocument('Detailed spec'),
            status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
            comment: {
              comments: [{ id: 'c1', author: { displayName: 'Chris' }, body: toAdfDocument('On it'), created: '2026-01-02T01:00:00Z' }],
            },
          },
        })
      }
      if (url.endsWith('/rest/api/3/issue/ENG-42/transitions') && method === 'GET') {
        return Response.json({
          transitions: [{ id: '31', name: 'Done', to: { name: 'Done', statusCategory: { key: 'done' } } }],
        })
      }
      if (url.endsWith('/rest/api/3/issue/ENG-42/transitions') && method === 'POST') {
        return new Response(null, { status: 204 })
      }
      if (url.endsWith('/rest/api/3/issue/ENG-42/comment')) {
        return Response.json({ id: 'c2', author: { displayName: 'Chris' }, body: toAdfDocument('Shipped'), created: '2026-01-02T02:00:00Z' })
      }
      if (url.endsWith('/rest/api/3/issue') && method === 'POST') {
        return Response.json({ id: '10002', key: 'ENG-43' })
      }
      return new Response('not found', { status: 404 })
    }) as typeof globalThis.fetch

    const jira = new JiraCloudClient({
      siteUrl: 'https://acme.atlassian.net/',
      email: 'dev@acme.test',
      apiToken: 'secret-token',
      fetch: mockFetch,
    })

    const search = await jira.searchIssues({ jql: 'project = ENG' })
    expect(search.issues[0]?.key).toBe('ENG-42')
    expect(search.issues[0]?.url).toBe('https://acme.atlassian.net/browse/ENG-42')

    const detail = await jira.getIssue('ENG-42')
    expect(detail.description).toBe('Detailed spec')
    expect(detail.comments[0]?.body).toBe('On it')

    const transitions = await jira.listTransitions('ENG-42')
    expect(transitions[0]?.id).toBe('31')
    await jira.transitionIssue('ENG-42', '31')

    const comment = await jira.addComment('ENG-42', 'Shipped')
    expect(comment.id).toBe('c2')

    const created = await jira.createIssue({ projectKey: 'eng', summary: 'Follow up', labels: ['ci'] })
    expect(created).toEqual({ id: '10002', key: 'ENG-43', url: 'https://acme.atlassian.net/browse/ENG-43' })
    expect(calls.length).toBe(6)
  })
})

describe('GitLab CI jobs and Forgejo PR auto-merge', () => {
  test('lists GitLab pipeline jobs and retries failed non-allowed-failure jobs', async () => {
    const retriedIds: number[] = []
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/pipelines/99/jobs')) {
        return Response.json([
          { id: 101, name: 'lint', stage: 'test', status: 'success', allow_failure: false, duration: 12 },
          { id: 102, name: 'unit', stage: 'test', status: 'failed', allow_failure: false, duration: 45 },
          { id: 103, name: 'flaky', stage: 'test', status: 'failed', allow_failure: true, duration: 10 },
        ])
      }
      const match = url.match(/\/jobs\/(\d+)\/retry$/u)
      if (match && init?.method === 'POST') {
        const id = Number(match[1])
        retriedIds.push(id)
        return Response.json({ id: id + 1000, name: 'unit', stage: 'test', status: 'pending', allow_failure: false })
      }
      return new Response('not found', { status: 404 })
    }) as typeof globalThis.fetch

    const config = { host: 'gitlab.example.com', projectPath: 'group/app', token: 'glpat-test', fetch: mockFetch }
    const jobs = await listGitLabPipelineJobs(config, 99)
    expect(jobs.map(j => [j.id, j.retryable])).toEqual([[101, false], [102, true], [103, true]])

    const retried = await retryFailedGitLabPipelineJobs(config, 99)
    expect(retriedIds).toEqual([102])
    expect(retried[0]?.status).toBe('pending')

    const single = await retryGitLabJob(config, 103)
    expect(single.id).toBe(1103)
  })

  test('enables and cancels Forgejo PR auto-merge when checks pass', async () => {
    let lastPayload: Record<string, unknown> | null = null
    // eslint-disable-next-line pickier/no-unused-vars
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'POST') {
        lastPayload = JSON.parse(String(init.body))
        return new Response(null, { status: 201 })
      }
      if (init?.method === 'DELETE') {
        return new Response(null, { status: 204 })
      }
      return new Response('err', { status: 500 })
    }) as typeof globalThis.fetch

    const config = { baseUrl: 'https://codeberg.org', owner: 'stacks', repo: 'harness', token: 'fj-token', fetch: mockFetch }
    const enabled = await enableForgejoAutoMerge(config, 17, { method: 'squash' })
    expect(enabled.queued).toBe(true)
    expect(enabled.mergedImmediately).toBe(false)
    expect(lastPayload).toMatchObject({ Do: 'squash', merge_when_checks_succeed: true })

    const canceled = await cancelForgejoAutoMerge(config, 17)
    expect(canceled).toEqual({ canceled: true, status: 204 })
  })
})
