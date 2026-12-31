import type { EcosystemAdapter } from '../src/ecosystems'
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { goAdapter, pythonAdapter, regenerateLockfiles, rubyAdapter, rustAdapter, scanEcosystems } from '../src/ecosystems'
import { floorOf, rewriteConstraint } from '../src/ecosystems/constraints'
import { comparePep440 } from '../src/ecosystems/pep440'
import { compareNumeric } from '../src/ecosystems/shared'
import { Logger } from '../src/utils/logger'

function stubRegistry(answer: (url: string) => unknown): ReturnType<typeof spyOn> {
  return spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request) => {
    const body = answer(String(input instanceof Request ? input.url : input))
    if (typeof body === 'number')
      return new Response('', { status: body })
    return new Response(typeof body === 'string' ? body : JSON.stringify(body))
  }) as unknown as typeof fetch)
}

afterEach(() => mock.restore())

describe('rewriteConstraint', () => {
  it.each([
    ['>=2.0,<3.0', '2.9.1', '>=2.9.1,<3.0'],
    ['>=2.0,<3.0', '3.1.4', '>=3.1.4,<4.0'],
    ['<3,>=2.0', '3.1.4', '<4,>=3.1.4'],
    ['>=2.0, <2.5', '2.7.0', '>=2.7.0, <2.8'],
    ['>=1.0,<=1.9', '2.0', '>=2.0,<=2.0'],
    ['>=1.0,!=1.5', '2.0', '>=2.0,!=1.5'],
    ['>1.0', '2.0', '>=2.0'],
    ['==1.2.0', '1.3.0', '==1.3.0'],
    ['==2.28.*', '2.31.0', '==2.31.*'],
    ['~=1.4', '1.6.3', '~=1.6'],
    ['~=1.4.2', '1.6', '~=1.6.0'],
    ['>= 1.0', '2.0', '>= 2.0'],
    ['~1.2', '1.3', '~1.3'],
  ])('keeps %s satisfiable at %s', (constraint, version, expected) => {
    expect(rewriteConstraint(constraint, version, comparePep440)).toBe(expected)
  })

  it.each([
    ['~> 7.0', '7.1.3', '~> 7.1'],
    ['~> 7.0.4', '7.1.3', '~> 7.1.3'],
    ['~> 7', '8.0.1', '~> 8'],
    ['>= 6.0, < 8', '8.0.1', '>= 8.0.1, < 9'],
  ])('keeps the reach of %s', (constraint, version, expected) => {
    expect(rewriteConstraint(constraint, version, compareNumeric)).toBe(expected)
  })

  it.each([
    ['~=1.4', '1.4.2'],
    ['==1.*', '1.9'],
    ['<3.0', '2.0'],
    ['!=1.5', '2.0'],
    ['>=1.0,!=2.0', '2.0'],
    ['>=1.0,!=2.*', '2.3'],
    ['not a constraint', '1.0'],
  ])('has nothing to write for %s at %s', (constraint, version) => {
    expect(rewriteConstraint(constraint, version, comparePep440)).toBeNull()
  })

  it('reads the floor wherever it is written', () => {
    expect(floorOf('<3.0,>=2.1')).toBe('2.1')
    expect(floorOf('==1.2.*')).toBe('1.2')
    expect(floorOf('v1.2.0')).toBe('1.2.0')
    expect(floorOf('<3.0')).toBeNull()
  })
})

describe('hashed requirements', () => {
  const requirements = [
    'requests[socks]==2.28.0 ; python_version >= "3.8" \\',
    '    --hash=sha256:aaa \\',
    '    --hash=sha256:bbb',
    '    # via -r requirements.in',
    'urllib3==1.26.0 --hash=sha256:ccc',
    'plain==1.0  # no hash',
    '',
  ].join('\n')

  it('parses the version without its hashes', async () => {
    const dependencies = await pythonAdapter.parse('requirements.txt', requirements)
    expect(dependencies.map(({ name, currentVersion, metadata }) => [name, currentVersion, metadata?.hashed])).toEqual([
      ['requests', '==2.28.0', 'true'],
      ['urllib3', '==1.26.0', 'true'],
      ['plain', '==1.0', undefined],
    ])
  })

  it('moves the hashes with the version', () => {
    const updated = pythonAdapter.applyUpdate(requirements, {
      name: 'requests',
      currentVersion: '==2.28.0',
      newVersion: '2.31.0',
      section: 'python',
      hashes: ['sha256:111', 'sha256:222', 'sha256:333'],
    })
    expect(updated).toBe(requirements
      .replace('==2.28.0', '==2.31.0')
      .replace('sha256:aaa', 'sha256:111')
      .replace('sha256:bbb', 'sha256:222 \\\n    --hash=sha256:333'))
  })

  it('leaves the requirement alone without hashes for the new version', () => {
    expect(pythonAdapter.applyUpdate(requirements, {
      name: 'urllib3',
      currentVersion: '==1.26.0',
      newVersion: '2.0.0',
      section: 'python',
    })).toBe(requirements)
  })
})

describe('ruby constraints', () => {
  const gemfile = `gem 'rails', '>= 6.0', "< 8" # web\ngem 'rspec', '~> 3.12', group: :test\ngem 'old', '1.0', 'require' => false\n`

  it('reads and rewrites every constraint on the line', async () => {
    expect((await rubyAdapter.parse('Gemfile', gemfile)).map(({ name, currentVersion }) => [name, currentVersion])).toEqual([
      ['rails', '>= 6.0, < 8'],
      ['rspec', '~> 3.12'],
      ['old', '1.0'],
    ])

    const apply = (name: string, currentVersion: string, newVersion: string): string =>
      rubyAdapter.applyUpdate(gemfile, { name, currentVersion, newVersion, section: 'ruby' })
    expect(apply('rails', '>= 6.0, < 8', '8.0.1')).toContain(`gem 'rails', '>= 8.0.1', "< 9" # web`)
    expect(apply('rspec', '~> 3.12', '3.13.0')).toContain(`gem 'rspec', '~> 3.13', group: :test`)
    expect(apply('old', '1.0', '2.0')).toContain(`gem 'old', '2.0', 'require' => false`)
  })
})

describe('registry answers', () => {
  const dependency = { name: 'pkg', currentVersion: '1.0', section: '', file: '' }

  it.each([['python', pythonAdapter], ['rust', rustAdapter], ['go', goAdapter], ['ruby', rubyAdapter]] as Array<[string, EcosystemAdapter]>)('%s tells an unknown package from an outage', async (_, adapter) => {
    const registry = stubRegistry(() => 404)
    expect(await adapter.latest(dependency)).toBeNull()

    registry.mockRestore()
    stubRegistry(() => 403)
    expect(adapter.latest(dependency)).rejects.toThrow('answered 403')
  })

  it('lists go versions with their dates only when asked', async () => {
    const urls: string[] = []
    stubRegistry((url) => {
      urls.push(url)
      if (url.endsWith('/@latest'))
        return { Version: 'v1.3.0', Time: '2026-01-03T00:00:00Z' }
      if (url.endsWith('/list'))
        return 'v1.2.0\nv1.3.0\nv1.3.1-rc.1\n'
      return { Time: '2026-01-02T00:00:00Z' }
    })

    const info = await goAdapter.latest({ ...dependency, name: 'example.com/Mod' })
    expect(urls).toHaveLength(1)

    const versions = typeof info?.versions === 'function' ? await info.versions() : []
    expect(versions.map(({ version }) => version)).toEqual(['v1.2.0', 'v1.3.0'])
    const { publishedAt } = versions[0]!
    expect(typeof publishedAt === 'function' && await publishedAt()).toEqual(new Date('2026-01-02T00:00:00Z'))
    expect(urls.at(-1)).toEndWith('/example.com/!mod/@v/v1.2.0.info')
  })
})

describe('ecosystem scan', () => {
  let root: string
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'buddy-constraints-'))
  })
  afterEach(() => rm(root, { recursive: true, force: true }))

  const pypi = {
    info: { version: '3.1.0' },
    releases: Object.fromEntries([['2.0', 1], ['2.8', 2], ['2.9', 3], ['3.0rc1', 4], ['3.1.0', 5]].map(([version, day]) =>
      [version, [{ upload_time_iso_8601: `2026-01-0${day}T00:00:00Z`, yanked: version === '2.9', digests: { sha256: `h${day}` } }]])),
  }

  it('offers dated alternatives, without yanked or pre-release versions', async () => {
    await Bun.write(join(root, 'requirements.txt'), 'pkg>=2.0,<3.0\n')
    stubRegistry(() => pypi)

    const { updates } = await scanEcosystems({ dir: root, adapters: [pythonAdapter], logger: Logger.silent() })

    expect(updates).toHaveLength(1)
    expect(updates[0]).toMatchObject({ newVersion: '3.1.0', updateType: 'major', publishedAt: new Date('2026-01-05T00:00:00Z') })
    expect(await updates[0]!.alternatives?.()).toEqual([
      { version: '2.8', updateType: 'minor', publishedAt: new Date('2026-01-02T00:00:00Z') },
    ])
  })

  it('carries the hashes of the version it proposes', async () => {
    await Bun.write(join(root, 'requirements.txt'), 'pkg==2.0 --hash=sha256:h1\n')
    stubRegistry(() => pypi)

    const { updates } = await scanEcosystems({ dir: root, adapters: [pythonAdapter], logger: Logger.silent() })

    expect(updates[0]?.resolved).toEqual({ hashes: ['sha256:h5'] })
    const [older] = await updates[0]!.alternatives?.() ?? []
    expect(await older?.resolve?.()).toEqual({ hashes: ['sha256:h2'] })
  })

  it('skips ignored paths and says when a registry is down', async () => {
    await Bun.write(join(root, 'requirements.txt'), 'pkg==2.0\n')
    await Bun.write(join(root, 'examples/requirements.txt'), 'other==1.0\n')
    stubRegistry(() => 403)
    const logger = Logger.silent()
    const warn = spyOn(logger, 'warn')

    const result = await scanEcosystems({ dir: root, adapters: [pythonAdapter], ignorePaths: ['examples/**'], logger })

    expect(result.manifests).toEqual([{ ecosystem: 'python', files: ['requirements.txt'] }])
    expect(warn.mock.calls.flat().join('\n')).toContain('could not check pkg')
  })

  it('regenerates lockfiles beside a nested manifest and at the workspace root', async () => {
    await mkdir(join(root, 'services/api'), { recursive: true })
    const seen: string[] = []
    const adapter: EcosystemAdapter = {
      ...pythonAdapter,
      postWrite: async (dir) => {
        seen.push(dir.slice(root.length))
        return dir.endsWith('api') ? { regenerated: ['uv.lock'] } : { regenerated: [], note: 'needs uv' }
      },
    }

    expect(await regenerateLockfiles(root, ['python'], [adapter], ['services/api/pyproject.toml'])).toEqual({
      regenerated: ['services/api/uv.lock'],
      notes: ['services: needs uv', 'needs uv'],
    })
    expect(seen).toEqual(['/services/api', '/services', ''])
  })
})
