import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import {
  cancelForgejoAutoMerge,
  enableForgejoAutoMerge,
  listGitLabPipelineJobs,
  retryFailedGitLabPipelineJobs,
  retryGitLabJob,
} from '../src/forge-ci-automerge'
import {
  normalizeQuestionTopic,
  renameEnvironmentEverywhere,
} from '../src/thread-capabilities'

describe('question topics and environment rename', () => {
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
