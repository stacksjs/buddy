import type { BuddyConfig } from '../src/types'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import process from 'node:process'
import { createProvider } from '../src/git/provider'
import { ReleaseNotesFetcher } from '../src/services/release-notes-fetcher'
import { getGitHubApiUrl, getGitLabApiUrl } from '../src/utils/endpoints'
import { getGitHubPackagesToken, getGitHubReadToken } from '../src/utils/github-auth'
import { fetchLatestActionVersion } from '../src/utils/github-actions-parser'
import { Logger } from '../src/utils/logger'

function on(provider: string, extra: Record<string, string> = {}): BuddyConfig {
  return { repository: { provider, owner: 'acme', name: 'app', ...extra } } as BuddyConfig
}

describe('getGitHubReadToken', () => {
  it('success case - a GitHub project reads with its own token', () => {
    expect(getGitHubReadToken(on('github'), { BUDDY_TOKEN: 'buddy', GITHUB_TOKEN: 'ambient' })).toBe('buddy')
    expect(getGitHubReadToken(on('github', { token: 'configured' }), { BUDDY_TOKEN: 'buddy' })).toBe('configured')
  })

  it('failure case - the token of another git host is never used', () => {
    for (const provider of ['gitlab', 'bitbucket'])
      expect(getGitHubReadToken(on(provider, { token: 'configured' }), { BUDDY_TOKEN: 'buddy' })).toBeUndefined()
  })

  it('success case - a token named after GitHub still is', () => {
    expect(getGitHubReadToken(on('gitlab'), { BUDDY_TOKEN: 'gitlab', GITHUB_TOKEN: 'github' })).toBe('github')
  })

  it('success case - a github.com token serves every project but one on Enterprise', () => {
    const env = { GITHUB_COM_TOKEN: 'public' }
    for (const provider of ['github', 'gitlab', 'bitbucket'])
      expect(getGitHubReadToken(on(provider), env)).toBe('public')
    expect(getGitHubReadToken(on('github', { apiUrl: 'https://ghe.acme.com/api/v3' }), env)).toBeUndefined()
  })

  it('edge case - without configuration the CI job says which host it is', () => {
    expect(getGitHubReadToken(undefined, { BUDDY_TOKEN: 'buddy', CI_PROJECT_PATH: 'acme/app' })).toBeUndefined()
    expect(getGitHubReadToken(undefined, { BUDDY_TOKEN: 'buddy', BITBUCKET_REPO_FULL_NAME: 'acme/app' })).toBeUndefined()
    expect(getGitHubReadToken(undefined, { BUDDY_TOKEN: 'buddy' })).toBe('buddy')
  })
})

describe('getGitHubPackagesToken', () => {
  it('success case - a github.com job pulls with its token', () => {
    expect(getGitHubPackagesToken({ GITHUB_TOKEN: 'ambient', GITHUB_SERVER_URL: 'https://github.com' })).toBe('ambient')
  })

  it('failure case - an Enterprise token is not sent to ghcr.io', () => {
    expect(getGitHubPackagesToken({ GITHUB_TOKEN: 'ambient', GITHUB_SERVER_URL: 'https://github.acme.com' })).toBeUndefined()
  })

  it('failure case - neither is the token of another git host', () => {
    expect(getGitHubPackagesToken({ BUDDY_TOKEN: 'gitlab', CI_PROJECT_PATH: 'acme/app' })).toBeUndefined()
  })
})

describe('git host addresses', () => {
  it('success case - GitLab CI names the instance', () => {
    expect(getGitLabApiUrl(undefined, { CI_API_V4_URL: 'https://gitlab.acme.com/api/v4/' })).toBe('https://gitlab.acme.com/api/v4')
  })

  it('success case - configuration wins, and gitlab.com is the default', () => {
    expect(getGitLabApiUrl('https://git.acme.com/api/v4', { CI_API_V4_URL: 'https://gitlab.acme.com/api/v4' })).toBe('https://git.acme.com/api/v4')
    expect(getGitLabApiUrl(undefined, {})).toBe('https://gitlab.com/api/v4')
  })

  it('failure case - the address of a GitLab instance is not GitHub\'s', () => {
    expect(getGitHubApiUrl(on('gitlab', { apiUrl: 'https://gitlab.acme.com/api/v4' }))).not.toContain('gitlab')
  })
})

/** What each request sent, by host. */
describe('requests', () => {
  const NAMES = ['APP_ENV', 'BUDDY_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN', 'CI_PROJECT_PATH', 'GITHUB_REPOSITORY', 'GITHUB_API_URL']
  const realFetch = globalThis.fetch
  const saved = Object.fromEntries(NAMES.map(name => [name, process.env[name]]))
  let sent: Array<{ host: string, authorization: string | null }>

  beforeEach(() => {
    sent = []
    for (const name of NAMES)
      delete process.env[name]
    process.env.CI_PROJECT_PATH = 'acme/app'
    process.env.BUDDY_TOKEN = 'gitlab-secret'
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      sent.push({ host: new URL(String(input)).host, authorization: headers.get('authorization') ?? headers.get('private-token') })
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch
  })

  afterEach(() => {
    globalThis.fetch = realFetch
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined)
        delete process.env[name]
      else
        process.env[name] = value
    }
  })

  it('failure case - GitHub never sees the token of a GitLab job', async () => {
    await fetchLatestActionVersion('actions/checkout')
    const fetcher = new ReleaseNotesFetcher(Logger.silent(), on('gitlab', { token: 'gitlab-secret' }))
    await fetcher.fetchSpanReleases('github.com/acme/lib', '1.0.0', '2.0.0').catch(() => [])

    expect(sent.some(request => request.host === 'api.github.com')).toBe(true)
    expect(sent.map(request => request.authorization)).toEqual(sent.map(() => null))
  })

  it('success case - a self-managed GitLab gets its token, and gitlab.com does not', async () => {
    const provider = await createProvider(
      { provider: 'gitlab', owner: 'acme', name: 'app' },
      { logger: Logger.silent(), env: { BUDDY_TOKEN: 'gitlab-secret', CI_API_V4_URL: 'https://gitlab.acme.com/api/v4' } },
    )
    await provider.branchExists('main')

    expect(sent).toEqual([{ host: 'gitlab.acme.com', authorization: 'gitlab-secret' }])
  })
})
