import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import process from 'node:process'
import { ReleaseNotesFetcher } from '../src/services/release-notes-fetcher'
import { fetchLatestActionVersion } from '../src/utils/github-actions-parser'
import { Logger } from '../src/utils/logger'

const NAMES = ['APP_ENV', 'BUDDY_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_COM_TOKEN', 'GITHUB_API_URL'] as const
const saved = Object.fromEntries(NAMES.map(name => [name, process.env[name]]))
let requests: Array<{ url: string, authorization: string | null }>
let fetchSpy: { mockRestore: () => void }

/** Answer from a map of URL endings; anything else does not exist. */
function serve(answers: Record<string, unknown>): void {
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL, init?: RequestInit) => {
    const url = String(input)
    requests.push({ url, authorization: new Headers(init?.headers).get('authorization') })
    const answer = Object.entries(answers).find(([ending]) => url.endsWith(ending))
    return answer ? Response.json(answer[1]) : new Response('{}', { status: 404 })
  }) as unknown as typeof fetch)
}

const release = (tag: string): object => ({ tag_name: tag, html_url: `https://github.com/acme/mono/releases/${tag}`, published_at: '2026-01-01T00:00:00Z', prerelease: false, body: `notes of ${tag}` })
const packument = { repository: { url: 'git+https://github.com/acme/mono.git' } }

beforeEach(() => {
  requests = []
  for (const name of NAMES)
    delete process.env[name]
})

afterEach(() => {
  fetchSpy.mockRestore()
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined)
      delete process.env[name]
    else
      process.env[name] = value
  }
})

describe('release notes of a package in a monorepo', () => {
  it('success case - finds its own releases and links tags that exist', async () => {
    serve({
      '/@acme%2Fui': packument,
      '/releases?per_page=100&page=1': [release('@acme/ui@1.2.0'), release('@acme/api@1.1.5'), release('v1.1.7'), release('@acme/ui@1.1.0'), release('@acme/ui@1.0.0')],
    })
    const info = await new ReleaseNotesFetcher(Logger.silent()).fetchPackageInfo('@acme/ui', '^1.0.0', '1.2.0')

    expect(info.releaseNotes.map(note => [note.version, note.body])).toEqual([
      ['1.2.0', 'notes of @acme/ui@1.2.0'],
      ['1.1.0', 'notes of @acme/ui@1.1.0'],
    ])
    expect(info.compareUrl).toBe('https://github.com/acme/mono/compare/%40acme%2Fui%401.0.0...%40acme%2Fui%401.2.0')
    expect(requests.filter(({ url }) => url.includes('/contents/'))).toEqual([])
  })

  it('edge case - falls back to tags for a project without releases', async () => {
    serve({
      '/lib': packument,
      '/tags?per_page=100': [{ name: '2.0.0' }, { name: '1.9.0' }],
      '/git/ref/tags/1.0.0': { ref: 'refs/tags/1.0.0' },
    })
    const info = await new ReleaseNotesFetcher(Logger.silent()).fetchPackageInfo('lib', '1.0.0', '2.0.0')

    expect(info.compareUrl).toBe('https://github.com/acme/mono/compare/1.0.0...2.0.0')
  })

  it('failure case - leaves the link out when a version has no tag', async () => {
    serve({ '/lib': packument, '/releases?per_page=100&page=1': [release('v2.0.0')] })
    const info = await new ReleaseNotesFetcher(Logger.silent()).fetchPackageInfo('lib', '1.0.0', '2.0.0')

    expect(info.releaseNotes).toHaveLength(1)
    expect(info.compareUrl).toBeUndefined()
  })
})

describe('on GitHub Enterprise', () => {
  beforeEach(() => {
    process.env.GITHUB_API_URL = 'https://ghe.example.test/api/v3'
    process.env.GITHUB_TOKEN = 'enterprise'
  })

  it('success case - packages on github.com are read there, without the Enterprise token', async () => {
    serve({ '/lib': packument, '/releases?per_page=100&page=1': [release('v2.0.0'), release('v1.0.0')] })
    await new ReleaseNotesFetcher(Logger.silent()).fetchPackageInfo('lib', '1.0.0', '2.0.0')

    expect(requests.filter(({ url }) => url.includes('/releases'))).toEqual([
      { url: 'https://api.github.com/repos/acme/mono/releases?per_page=100&page=1', authorization: null },
    ])
  })

  it('success case - an action the server does not have is looked up on github.com', async () => {
    process.env.GITHUB_COM_TOKEN = 'public'
    serve({ 'api.github.com/repos/actions/checkout/releases/latest': { tag_name: 'v5' } })

    expect(await fetchLatestActionVersion('actions/checkout')).toBe('v5')
    expect(requests).toEqual([
      { url: 'https://ghe.example.test/api/v3/repos/actions/checkout/releases/latest', authorization: 'Bearer enterprise' },
      { url: 'https://api.github.com/repos/actions/checkout/releases/latest', authorization: 'Bearer public' },
    ])
  })
})
