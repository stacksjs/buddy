/**
 * GitLab CI pipeline job inspection/retry and Forgejo PR auto-merge helpers.
 */

import { fetchWithCredential } from './credentialed-fetch'

export interface GitLabCiConfig {
  host?: string
  projectPath: string
  token: string
  fetch?: typeof globalThis.fetch
}

export interface GitLabCiJob {
  id: number
  name: string
  stage: string
  status: string
  allowFailure: boolean
  webUrl: string
  durationSeconds: number | null
  startedAt: number
  finishedAt: number
  retryable: boolean
}

const RETRYABLE_GITLAB_STATUSES = new Set(['failed', 'canceled', 'manual'])

function normalizeGitLabBaseUrl(host?: string): string {
  const raw = (host ?? 'gitlab.com').trim()
  if (!raw) throw new Error('GitLab host is required.')
  const withProtocol = /^https?:\/\//iu.test(raw) ? raw : `https://${raw}`
  const parsed = new URL(withProtocol)
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('GitLab host must use http or https.')
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/u, '')}`
}

function mapGitLabJob(raw: unknown): GitLabCiJob | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (typeof r.id !== 'number' || !Number.isSafeInteger(r.id) || r.id <= 0) return null
  const status = typeof r.status === 'string' ? r.status : 'unknown'
  return {
    id: r.id,
    name: typeof r.name === 'string' ? r.name : `job-${r.id}`,
    stage: typeof r.stage === 'string' ? r.stage : '',
    status,
    allowFailure: r.allow_failure === true,
    webUrl: typeof r.web_url === 'string' ? r.web_url : '',
    durationSeconds: typeof r.duration === 'number' && Number.isFinite(r.duration) ? r.duration : null,
    startedAt: typeof r.started_at === 'string' ? Date.parse(r.started_at) || 0 : 0,
    finishedAt: typeof r.finished_at === 'string' ? Date.parse(r.finished_at) || 0 : 0,
    retryable: RETRYABLE_GITLAB_STATUSES.has(status),
  }
}

export async function listGitLabPipelineJobs(
  config: GitLabCiConfig,
  pipelineId: number,
): Promise<GitLabCiJob[]> {
  if (!Number.isSafeInteger(pipelineId) || pipelineId <= 0) {
    throw new Error('pipelineId must be a positive integer.')
  }
  const project = config.projectPath.trim().replace(/^\/+|\/+$/gu, '')
  if (!project) throw new Error('GitLab projectPath is required.')
  if (!config.token.trim()) throw new Error('GitLab token is required.')

  const baseUrl = normalizeGitLabBaseUrl(config.host)
  const fetchImpl = config.fetch ?? globalThis.fetch
  const url = `${baseUrl}/api/v4/projects/${encodeURIComponent(project)}/pipelines/${pipelineId}/jobs?per_page=100`
  const response = await fetchWithCredential('GitLab', fetchImpl, url, {
    headers: {
      'accept': 'application/json',
      'private-token': config.token.trim(),
    },
  })
  if (!response.ok) {
    throw new Error(`GitLab CI jobs request failed (${response.status}).`)
  }
  const body = await response.json()
  if (!Array.isArray(body)) return []
  return body.map(mapGitLabJob).filter((job): job is GitLabCiJob => job !== null)
}

export async function retryGitLabJob(
  config: GitLabCiConfig,
  jobId: number,
): Promise<GitLabCiJob> {
  if (!Number.isSafeInteger(jobId) || jobId <= 0) {
    throw new Error('jobId must be a positive integer.')
  }
  const project = config.projectPath.trim().replace(/^\/+|\/+$/gu, '')
  if (!project) throw new Error('GitLab projectPath is required.')
  if (!config.token.trim()) throw new Error('GitLab token is required.')

  const baseUrl = normalizeGitLabBaseUrl(config.host)
  const fetchImpl = config.fetch ?? globalThis.fetch
  const url = `${baseUrl}/api/v4/projects/${encodeURIComponent(project)}/jobs/${jobId}/retry`
  const response = await fetchWithCredential('GitLab', fetchImpl, url, {
    method: 'POST',
    headers: {
      'accept': 'application/json',
      'private-token': config.token.trim(),
    },
  })
  if (!response.ok) {
    throw new Error(`GitLab job retry failed (${response.status}).`)
  }
  const mapped = mapGitLabJob(await response.json())
  if (!mapped) throw new Error('GitLab returned an unreadable job payload.')
  return mapped
}

export async function retryFailedGitLabPipelineJobs(
  config: GitLabCiConfig,
  pipelineId: number,
  options: { includeAllowedFailures?: boolean, maxRetries?: number } = {},
): Promise<GitLabCiJob[]> {
  const jobs = await listGitLabPipelineJobs(config, pipelineId)
  const cap = Math.min(Math.max(Math.floor(options.maxRetries ?? 20), 1), 50)
  const failed = jobs
    .filter(job => job.status === 'failed' && (options.includeAllowedFailures || !job.allowFailure))
    .slice(0, cap)

  const retried: GitLabCiJob[] = []
  for (const job of failed) {
    retried.push(await retryGitLabJob(config, job.id))
  }
  return retried
}

export type ForgejoMergeMethod = 'merge' | 'rebase' | 'rebase-merge' | 'squash' | 'fast-forward-only'

export interface ForgejoAutoMergeConfig {
  baseUrl: string
  owner: string
  repo: string
  token: string
  fetch?: typeof globalThis.fetch
}

export interface ForgejoAutoMergeOptions {
  method?: ForgejoMergeMethod
  deleteBranchAfterMerge?: boolean
  mergeTitleField?: string
  mergeMessageField?: string
  headCommitId?: string
}

export interface ForgejoAutoMergeResult {
  queued: boolean
  mergedImmediately: boolean
  status: number
  message: string
}

function normalizeForgejoBaseUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error('Forgejo baseUrl is required.')
  const parsed = new URL(trimmed)
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Forgejo baseUrl must use http or https.')
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/u, '')}`
}

function validateOwnerRepo(owner: string, repo: string): [string, string] {
  const cleanOwner = owner.trim()
  const cleanRepo = repo.trim()
  if (!cleanOwner || !cleanRepo) throw new Error('Forgejo owner and repo are required.')
  return [cleanOwner, cleanRepo]
}

export async function enableForgejoAutoMerge(
  config: ForgejoAutoMergeConfig,
  prNumber: number,
  options: ForgejoAutoMergeOptions = {},
): Promise<ForgejoAutoMergeResult> {
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
    throw new Error('prNumber must be a positive integer.')
  }
  const [owner, repo] = validateOwnerRepo(config.owner, config.repo)
  if (!config.token.trim()) throw new Error('Forgejo token is required.')

  const baseUrl = normalizeForgejoBaseUrl(config.baseUrl)
  const fetchImpl = config.fetch ?? globalThis.fetch
  const url = `${baseUrl}/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${prNumber}/merge`

  const payload: Record<string, unknown> = {
    Do: options.method ?? 'squash',
    merge_when_checks_succeed: true,
    delete_branch_after_merge: options.deleteBranchAfterMerge ?? true,
  }
  if (options.mergeTitleField) payload.MergeTitleField = options.mergeTitleField
  if (options.mergeMessageField) payload.MergeMessageField = options.mergeMessageField
  if (options.headCommitId) payload.head_commit_id = options.headCommitId

  const response = await fetchWithCredential('Forgejo', fetchImpl, url, {
    method: 'POST',
    headers: {
      'accept': 'application/json',
      'content-type': 'application/json',
      'authorization': `token ${config.token.trim()}`,
    },
    body: JSON.stringify(payload),
  })

  // Forgejo returns 200 when merged immediately, 201 when scheduled for auto-merge.
  if (response.status === 201) {
    return {
      queued: true,
      mergedImmediately: false,
      status: response.status,
      message: 'Pull request scheduled to auto-merge when checks pass.',
    }
  }
  if (response.status === 200) {
    return {
      queued: false,
      mergedImmediately: true,
      status: response.status,
      message: 'Pull request merged immediately.',
    }
  }

  const detail = await response.text().catch(() => '')
  throw new Error(`Forgejo auto-merge failed (${response.status}): ${detail.slice(0, 200) || response.statusText}`)
}

export async function cancelForgejoAutoMerge(
  config: ForgejoAutoMergeConfig,
  prNumber: number,
): Promise<{ canceled: boolean, status: number }> {
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
    throw new Error('prNumber must be a positive integer.')
  }
  const [owner, repo] = validateOwnerRepo(config.owner, config.repo)
  if (!config.token.trim()) throw new Error('Forgejo token is required.')

  const baseUrl = normalizeForgejoBaseUrl(config.baseUrl)
  const fetchImpl = config.fetch ?? globalThis.fetch
  const url = `${baseUrl}/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${prNumber}/merge`

  const response = await fetchWithCredential('Forgejo', fetchImpl, url, {
    method: 'DELETE',
    headers: {
      accept: 'application/json',
      authorization: `token ${config.token.trim()}`,
    },
  })

  if (response.status === 204 || response.status === 200) {
    return { canceled: true, status: response.status }
  }
  if (response.status === 404) {
    return { canceled: false, status: response.status }
  }
  throw new Error(`Forgejo cancel auto-merge failed (${response.status}).`)
}
