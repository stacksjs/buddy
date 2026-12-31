import type { PackageMetadata } from '../src/types'
import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { compareVersions, isPrereleaseVersion, lookUpPackage, parsePackageSpec, resolveVersion } from '../src/registry/package-lookup'
import { RegistryClient } from '../src/registry/registry-client'
import { Logger } from '../src/utils/logger'

const metadata: PackageMetadata = {
  name: 'next',
  latestVersion: '15.0.0',
  // By publication date: the maintenance release came after the new major.
  versions: ['13.5.0', '14.2.0', '15.0.0-canary.1', '15.0.0', '14.2.35', '15.1.0-canary.3'],
  distTags: { latest: '15.0.0', canary: '15.1.0-canary.3' },
}

describe('parsePackageSpec', () => {
  it.each([
    ['react', { name: 'react', isComposer: false }],
    ['react@18.2.0', { name: 'react', wanted: '18.2.0', isComposer: false }],
    ['@types/node', { name: '@types/node', isComposer: false }],
    ['@types/node@^20', { name: '@types/node', wanted: '^20', isComposer: false }],
    ['laravel/framework', { name: 'laravel/framework', isComposer: true }],
    ['laravel/framework:^11.0', { name: 'laravel/framework', wanted: '^11.0', isComposer: true }],
  ])('success case - %s', (text, spec) => {
    expect(parsePackageSpec(text)).toEqual(spec)
  })
})

describe('versions', () => {
  it('success case - resolves tags, versions and ranges', () => {
    expect(resolveVersion(metadata, 'canary')).toBe('15.1.0-canary.3')
    expect(resolveVersion(metadata, 'v14.2.0')).toBe('14.2.0')
    expect(resolveVersion(metadata, '14')).toBe('14.2.35')
    expect(resolveVersion(metadata, '^15')).toBe('15.0.0')
  })

  it('failure case - nothing published matches', () => {
    expect(resolveVersion(metadata, 'nightly')).toBeNull()
    expect(resolveVersion(metadata, '99.0.0')).toBeNull()
  })

  it('success case - compares by precedence, not by publication date', () => {
    expect(compareVersions('14.2.35', '15.0.0', metadata.versions)).toEqual({ direction: 'newer', updateType: 'major', between: 0 })
    expect(compareVersions('15.0.0', '13.5.0', metadata.versions)).toEqual({ direction: 'older', updateType: 'major', between: 2 })
    expect(compareVersions('15.0.0', '15.0.0', metadata.versions).direction).toBe('same')
  })

  it('edge case - tells prereleases of either registry from releases', () => {
    expect(['1.0.0-beta.1', 'v11.0.0-RC1', 'dev-main', '1.x-dev', '1.0.0RC1'].filter(isPrereleaseVersion)).toHaveLength(5)
    expect(['1.0.0', 'v11.0.0', '2024.1', '1.0.0+build'].filter(isPrereleaseVersion)).toEqual([])
  })
})

describe('lookUpPackage', () => {
  const realFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = realFetch
  })

  it('success case - describes the version that was asked for', async () => {
    const urls: string[] = []
    spyOn(globalThis, 'fetch').mockImplementation((async (url: string) => {
      urls.push(String(url))
      return new Response(JSON.stringify({
        'name': 'react',
        'dist-tags': { latest: '19.0.0' },
        'versions': { '18.0.0': { dependencies: { loose: '1' } }, '19.0.0': {} },
      }))
    }) as unknown as typeof fetch)
    const client = new RegistryClient(process.cwd(), Logger.silent())

    const old = await lookUpPackage(client, 'react@18')
    expect([old?.version, old?.metadata.latestVersion, old?.metadata.dependencies]).toEqual(['18.0.0', '19.0.0', { loose: '1' }])
    expect((await lookUpPackage(client, 'react'))?.version).toBe('19.0.0')
    expect(await lookUpPackage(client, 'react@17')).toBeNull()
    expect(urls).toHaveLength(1)
  })
})
