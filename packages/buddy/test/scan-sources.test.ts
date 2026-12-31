import type { UpdateCandidate } from '../src/rules/version-policy'
import type { BuddyConfig } from '../src/types'
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Buddy } from '../src/buddy'
import { OciClient, parseImageRef } from '../src/registry/oci-client'
import { applyCatalogUpdates, scanCatalogs } from '../src/scanner/catalog-scan'
import { isVersionRef } from '../src/utils/github-actions-parser'
import { Logger } from '../src/utils/logger'

const SHA = 'a'.repeat(40)
let root: string

/** Answer requests from a table keyed by a fragment of the URL, longest first. */
function stubFetch(routes: Record<string, unknown>): string[] {
  const requested: string[] = []
  const fragments = Object.keys(routes).sort((a, b) => b.length - a.length)
  spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input)
    requested.push(url)
    const fragment = fragments.find(key => url.includes(key))
    return fragment
      ? new Response(JSON.stringify(routes[fragment]), { headers: { 'content-type': 'application/json' } })
      : new Response('{}', { status: 404 })
  }) as unknown as typeof fetch)
  return requested
}

function buddyFor(packages: NonNullable<BuddyConfig['packages']> = { strategy: 'all' }): Buddy {
  return new Buddy({ packages, security: { enabled: false } } as BuddyConfig, root)
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'buddy-sources-'))
})

afterEach(async () => {
  mock.restore()
  await rm(root, { recursive: true, force: true })
})

describe('repositories without a package.json', () => {
  it('scans a repository that holds only a Dockerfile', async () => {
    await Bun.write(join(root, 'Dockerfile'), 'FROM node:20.1.0-alpine\n')
    stubFetch({
      '/tags/list': { tags: ['20.1.0-alpine', '20.2.0-alpine', '22.0.0-alpine', '22.1.0'] },
      'endoflife.date/api/nodejs': [{ cycle: '22', lts: '2024-10-29' }, { cycle: '20', lts: '2023-10-24' }],
    })

    const { updates } = await buddyFor().scanForUpdates()
    expect(updates.map(update => [update.name, update.newVersion])).toEqual([['node', '22.0.0-alpine']])

    const minor = await buddyFor({ strategy: 'minor' }).scanForUpdates()
    expect(minor.updates.map(update => update.newVersion)).toEqual(['20.2.0-alpine'])
  })

  it('scans a repository that holds only workflows', async () => {
    await Bun.write(join(root, '.github/workflows/ci.yml'), 'jobs:\n  a:\n    steps:\n      - uses: acme/tool@v1.0.0\n')
    stubFetch({ '/repos/acme/tool/releases/latest': { tag_name: 'v2.0.0' } })

    const { updates } = await buddyFor().scanForUpdates()
    expect(updates.map(update => update.newVersion)).toEqual(['v2.0.0'])
  })
})

describe('action refs', () => {
  it('tells versions from branches', () => {
    expect(['v4', '1.2.3', 'v4.2', 'v2.0.0-beta.1'].every(isVersionRef)).toBe(true)
    expect(['stable', 'main', 'release/v1', 'nightly', 'codeql-bundle-v2.1.0', SHA].some(isVersionRef)).toBe(false)
  })

  it('leaves an action that follows a branch alone', async () => {
    await Bun.write(join(root, '.github/workflows/ci.yml'), 'jobs:\n  a:\n    steps:\n      - uses: dtolnay/rust-toolchain@stable\n')
    const requested = stubFetch({ '/tags': [{ name: 'v1' }] })

    expect((await buddyFor().scanForUpdates()).updates).toEqual([])
    expect(requested.filter(url => url.includes('rust-toolchain'))).toEqual([])
  })

  it('moves a pin to the commit of the release the policy settles on', async () => {
    await Bun.write(join(root, '.github/workflows/ci.yml'), `jobs:\n  a:\n    steps:\n      - uses: acme/tool@${SHA} # v1.0.0\n`)
    stubFetch({
      '/repos/acme/tool/releases/latest': { tag_name: 'v2.0.0' },
      '/repos/acme/tool/releases?': ['v2.0.0', 'nightly', 'v1.9.0', 'v1.10.0', 'v0.9.0'].map(tag_name => ({ tag_name, published_at: '2026-01-01T00:00:00Z' })),
      '/commits/v2.0.0': { sha: 'b'.repeat(40) },
      '/commits/v1.10.0': { sha: 'c'.repeat(40) },
    })

    const { updates } = await buddyFor({ strategy: 'minor' }).scanForUpdates()
    expect(updates[0]).toMatchObject({ newVersion: 'v1.10.0', updateType: 'minor', resolved: { sha: 'c'.repeat(40) } })
  })
})

describe('image build dates', () => {
  const ref = parseImageRef('ghcr.io/acme/app:1.0.0')
  const index = {
    manifests: [
      { digest: 'sha256:attestation', platform: { os: 'unknown', architecture: 'unknown' } },
      { digest: 'sha256:arm', platform: { os: 'linux', architecture: 'arm64' } },
      { digest: 'sha256:amd', platform: { os: 'linux', architecture: 'amd64' } },
    ],
  }

  it('reads the date through an image index', async () => {
    stubFetch({
      'manifests/1.0.0': index,
      'manifests/sha256:amd': { config: { digest: 'sha256:config' } },
      'blobs/sha256:config': { created: '2026-02-03T04:05:06Z' },
    })
    expect(await new OciClient({ env: {} }).createdAt(ref)).toEqual(new Date('2026-02-03T04:05:06Z'))
  })

  it.each(['1970-01-01T00:00:00Z', '0001-01-01T00:00:00Z', 'garbage'])('does not take %s for a date', async (created) => {
    stubFetch({ 'manifests/1.0.0': { config: { digest: 'sha256:config' } }, 'blobs/': { created } })
    expect(await new OciClient({ env: {} }).createdAt(ref)).toBeNull()
  })

  it('answers null when the registry does not know the image', async () => {
    stubFetch({})
    expect(await new OciClient({ env: {} }).createdAt(ref)).toBeNull()
  })

  it('holds an image that is younger than the minimum age', async () => {
    await Bun.write(join(root, 'Dockerfile'), 'FROM ghcr.io/acme/app:1.0.0\n')
    stubFetch({
      '/tags/list': { tags: ['1.0.0', '1.1.0', '1.2.0'] },
      'manifests/1.1.0': { config: { digest: 'old' } },
      'manifests/1.2.0': { config: { digest: 'new' } },
      'blobs/old': { created: new Date(Date.now() - 30 * 86_400_000).toISOString() },
      'blobs/new': { created: new Date().toISOString() },
    })

    const { updates } = await buddyFor({ strategy: 'all', minimumReleaseAge: 1440 }).scanForUpdates()
    expect(updates.map(update => update.newVersion)).toEqual(['1.1.0'])
  })
})

describe('bun workspace catalogs', () => {
  const manifest = `${JSON.stringify({
    name: 'root',
    workspaces: {
      packages: ['packages/*'],
      catalog: { react: '^18.0.0', union: '^1.0.0 || ^2.0.0' },
      catalogs: { legacy: { react: '~17.0.0' } },
    },
    dependencies: { react: 'catalog:', lib: '^1.0.0' },
  }, null, 4)}\n`

  const versionsOf = async (): Promise<string[]> => ['17.0.0', '18.3.0', '19.0.0']

  it('finds and writes entries in every catalog', async () => {
    await Bun.write(join(root, 'package.json'), manifest)

    const { updates, file } = await scanCatalogs(root, async name => name === 'react' ? '19.0.0' : '2.5.0', { logger: Logger.silent(), versionsOf })

    expect(file).toBe('package.json')
    // `union` admits 2.5.0 already.
    expect(updates.map(update => [update.name, update.resolved?.catalog, update.newVersion])).toEqual([
      ['react', 'default', '19.0.0'],
      ['react', 'legacy', '19.0.0'],
    ])
    expect(await updates[0]!.alternatives?.()).toEqual([{ version: '18.3.0', updateType: 'minor' }])
    expect(applyCatalogUpdates(manifest, updates, 'package.json')).toBe(manifest.replace('"^18.0.0"', '"^19.0.0"').replace('"~17.0.0"', '"~19.0.0"'))
  })

  it('writes catalog and dependency updates into one change', async () => {
    await Bun.write(join(root, 'package.json'), manifest)
    const update: UpdateCandidate = { name: 'react', currentVersion: '^18.0.0', newVersion: '19.0.0', updateType: 'major', dependencyType: 'catalog', file: 'package.json', resolved: { catalog: 'default' } }

    const changes = await buddyFor().generateAllFileUpdates([
      update,
      { ...update, name: 'lib', currentVersion: '1.0.0', newVersion: '1.1.0', dependencyType: 'dependencies', resolved: undefined },
    ])

    expect(changes).toHaveLength(1)
    expect(changes[0]!.content).toBe(manifest.replace('"^18.0.0"', '"^19.0.0"').replace('"lib": "^1.0.0"', '"lib": "^1.1.0"'))
  })
})
