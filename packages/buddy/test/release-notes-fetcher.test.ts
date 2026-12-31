import type { BuddyConfig, PackageUpdate } from '../src/types'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import process from 'node:process'
import { PullRequestGenerator } from '../src/pr/pr-generator'
import { DeprecatedDependenciesChecker } from '../src/services/deprecated-dependencies-checker'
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

describe('release notes outside npm', () => {
  const update = (overrides: Partial<PackageUpdate>): PackageUpdate => ({
    name: 'requests',
    currentVersion: '==2.31.0',
    newVersion: '2.32.3',
    updateType: 'minor',
    dependencyType: 'python',
    file: 'requirements.txt',
    ...overrides,
  })
  const bodyOf = (...updates: PackageUpdate[]): Promise<string> => new PullRequestGenerator({ repository: { provider: 'github', owner: 'acme', name: 'app' } }, Logger.silent())
    .generateBody({ name: 'Updates', title: 'Updates', body: '', updateType: 'minor', updates })
  const releases = '/repos/acme/mono/releases?per_page=100&page=1'
  const source = { links: [{ label: 'HOMEPAGE', url: 'https://acme.test' }, { label: 'SOURCE_REPO', url: 'https://github.com/acme/mono/tree/main' }] }

  it.each([
    ['a Python package', update({}), 'systems/pypi/packages/requests/versions/2.32.3', 'v2.32.0', 'v2.31.0'],
    ['a crate', update({ name: 'serde', dependencyType: 'rust', currentVersion: '1.0.0', newVersion: '1.0.5' }), 'systems/cargo/packages/serde/versions/1.0.5', 'v1.0.5', 'v1.0.0'],
    ['a Go module', update({ name: 'github.com/acme/mono', dependencyType: 'go', currentVersion: 'v1.0.0', newVersion: 'v1.1.0' }), 'systems/go/packages/github.com%2Facme%2Fmono/versions/v1.1.0', 'v1.1.0', 'v1.0.0'],
    ['a gem', update({ name: 'rails', dependencyType: 'ruby', currentVersion: '~> 7.0.8', newVersion: '7.0.8.1' }), 'systems/rubygems/packages/rails/versions/7.0.8.1', 'v7.0.8.1', 'v7.0.8'],
  ])('success case - finds those of %s', async (_name, dependency, address, wanted, current) => {
    serve({ [address]: source, [releases]: [release(wanted), release(current)] })
    const body = await bodyOf(dependency)

    expect(body).toContain(`<summary>acme/mono (${dependency.name})</summary>`)
    expect(body).toContain(`notes of ${wanted}`)
    expect(body).not.toContain(`notes of ${current}\n`)
  })

  it('success case - finds those of an image through its label, whatever its variant', async () => {
    serve({
      '/manifests/3.1-alpine': { config: { digest: 'sha256:c' } },
      '/blobs/sha256:c': { config: { Labels: { 'org.opencontainers.image.source': 'https://github.com/acme/mono' } } },
      [releases]: [release('v3.1.0'), release('v3.0.0')],
    })
    const body = await bodyOf(update({ name: 'ghcr.io/acme/image', dependencyType: 'docker-image', file: 'Dockerfile', currentVersion: '3.0-alpine', newVersion: '3.1-alpine' }))
    expect(body).toContain('notes of v3.1.0')
    expect(body).not.toContain('notes of v3.0.0')
  })

  it('success case - finds those of an action, and links the page of one without any', async () => {
    serve({ '/repos/acme/action/releases?per_page=100&page=1': [release('v5'), release('v4')] })
    const action = update({ name: 'acme/action/sub', dependencyType: 'github-actions', file: '.github/workflows/ci.yml', currentVersion: 'v4', newVersion: 'v5' })
    const body = await bodyOf(action, { ...action, name: 'other/action' })
    expect(body).toContain('notes of v5')
    expect(body).toContain('[View Release Notes](https://github.com/other/action/releases)')
  })

  it('edge case - tells a prerelease from a package name', async () => {
    serve({ '/lib': packument, [releases]: ['v2.0.0-2', '2.0.0rc1', 'v2.0.0.beta1', 'v1.0.0-20250101'].map(release) })
    const { releaseNotes } = await new ReleaseNotesFetcher(Logger.silent()).fetchPackageInfo('lib', '1.0.0', '2.0.0')
    expect(releaseNotes.map(note => note.version)).toEqual(['v2.0.0-2', '2.0.0rc1', 'v2.0.0.beta1'])
  })

  it('success case - a private Composer registry is asked, not Packagist', async () => {
    const config = { registries: { composer: 'https://satis.acme.test' } } as BuddyConfig
    serve({ '/packages/acme/lib.json': { package: { name: 'acme/lib', versions: { '1.0.0': {} }, abandoned: 'acme/new' } } })
    await new ReleaseNotesFetcher(Logger.silent(), config).fetchComposerPackageInfo('acme/lib')
    await new DeprecatedDependenciesChecker(Logger.silent(), config)
      .checkDeprecatedDependencies([{ path: 'composer.json', type: 'composer.json', content: '', dependencies: [{ name: 'acme/lib', currentVersion: '1.0.0', type: 'require', file: 'composer.json' }] }])
    expect(requests.map(({ url }) => new URL(url).host)).toEqual(['satis.acme.test', 'satis.acme.test'])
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
