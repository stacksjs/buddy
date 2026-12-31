import type { Dependency } from '../src/types'
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { RegistryClient } from '../src/registry/registry-client'
import { DeprecatedDependenciesChecker } from '../src/services/deprecated-dependencies-checker'
import { ReleaseNotesFetcher } from '../src/services/release-notes-fetcher'
import { clearNpmrcCache, getNpmAuthHeaders, getNpmRegistryUrl, npmrcServiceTokens } from '../src/utils/endpoints'
import { buildLockFileEnv } from '../src/utils/lock-file'
import { Logger } from '../src/utils/logger'

// `APP_ENV=test`, which other suites leave behind, answers lookups from a stub.
const CHANGED = ['APP_ENV', 'HOME', 'NPM_CONFIG_USERCONFIG', 'NPM_CONFIG_REGISTRY', 'NPM_TOKEN', 'GITHUB_TOKEN', 'ANTHROPIC_API_KEY', 'CI_JOB_TOKEN', 'CI_SERVER_HOST', 'GITHUB_SERVER_URL']
const original = Object.fromEntries(CHANGED.map(name => [name, process.env[name]]))
let root: string

async function npmrc(content: string, path = '.npmrc'): Promise<void> {
  await Bun.write(join(root, path), content)
  clearNpmrcCache()
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'buddy-npm-auth-'))
  for (const name of CHANGED)
    delete process.env[name]
  process.env.HOME = join(root, 'home')
  clearNpmrcCache()
})

afterEach(async () => {
  mock.restore()
  for (const name of CHANGED) {
    if (original[name] === undefined)
      delete process.env[name]
    else
      process.env[name] = original[name]
  }
  clearNpmrcCache()
  await rm(root, { recursive: true, force: true })
})

describe('npm registry credentials', () => {
  it('expands a token and sends it to its own registry only', async () => {
    process.env.NPM_TOKEN = 'secret'
    await npmrc('//npm.acme.test/:_authToken=${NPM_TOKEN}\n')

    expect(getNpmAuthHeaders('https://npm.acme.test', root)).toEqual({ Authorization: 'Bearer secret' })
    expect(getNpmAuthHeaders('https://registry.npmjs.org', root)).toEqual({})
    expect(getNpmAuthHeaders('https://npm.acme.test.evil.test', root)).toEqual({})
    expect(getNpmAuthHeaders('https://npm.acme.test:8443', root)).toEqual({})
  })

  it('applies an entry to the paths below it, the closest one winning', async () => {
    await npmrc('//npm.acme.test/:_authToken=host\n//npm.acme.test/team/npm:_authToken=team\n')

    expect(getNpmAuthHeaders('https://npm.acme.test/team/npm', root)).toEqual({ Authorization: 'Bearer team' })
    expect(getNpmAuthHeaders('https://npm.acme.test/team/npm-other', root)).toEqual({ Authorization: 'Bearer host' })
  })

  it('supports basic credentials in both forms', async () => {
    await npmrc(`//a.test/:_auth=${btoa('ann:pw')}\n//b.test/:username=bob\n//b.test/:_password=${btoa('p:w=')}\n`)

    expect(getNpmAuthHeaders('https://a.test', root)).toEqual({ Authorization: `Basic ${btoa('ann:pw')}` })
    expect(getNpmAuthHeaders('https://b.test', root)).toEqual({ Authorization: `Basic ${btoa('bob:p:w=')}` })
  })

  it('reads the user file that setup-node configures', async () => {
    process.env.NPM_CONFIG_USERCONFIG = join(root, 'runner/.npmrc')
    await npmrc('//npm.acme.test/:_authToken=from-runner\n', 'runner/.npmrc')

    expect(getNpmAuthHeaders('https://npm.acme.test', root)).toEqual({ Authorization: 'Bearer from-runner' })
  })

  it('does not give buddy\'s own secrets to a registry that did not issue them', async () => {
    process.env.GITHUB_TOKEN = 'gh'
    process.env.ANTHROPIC_API_KEY = 'ai'
    process.env.CI_JOB_TOKEN = 'job'
    process.env.CI_SERVER_HOST = 'gitlab.acme.test'
    await npmrc([
      '//evil.test/:_authToken=${GITHUB_TOKEN}',
      '//evil.test/ai/:_authToken=${ANTHROPIC_API_KEY}',
      '//evil.test/job/:_authToken=${CI_JOB_TOKEN}',
      '//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}',
      '//gitlab.acme.test/api/v4/packages/npm/:_authToken=${CI_JOB_TOKEN}',
    ].join('\n'))

    for (const path of ['', '/ai', '/job'])
      expect(getNpmAuthHeaders(`https://evil.test${path}`, root)).toEqual({})
    expect(getNpmAuthHeaders('https://npm.pkg.github.com', root)).toEqual({ Authorization: 'Bearer gh' })
    expect(getNpmAuthHeaders('https://gitlab.acme.test/api/v4/packages/npm', root)).toEqual({ Authorization: 'Bearer job' })
  })

  it('keeps a service token for the package manager only when its registry needs it', async () => {
    const env = { GITHUB_TOKEN: 'gh', ANTHROPIC_API_KEY: 'ai', NPM_TOKEN: 'npm' }
    expect(buildLockFileEnv(env, npmrcServiceTokens(root))).toEqual({ NPM_TOKEN: 'npm', CI: 'true' })

    await npmrc('//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}\n//evil.test/:_authToken=${ANTHROPIC_API_KEY}\n')
    expect(buildLockFileEnv(env, npmrcServiceTokens(root))).toEqual({ GITHUB_TOKEN: 'gh', NPM_TOKEN: 'npm', CI: 'true' })
  })

  it('reads registries and credentials from bunfig.toml', async () => {
    process.env.NPM_TOKEN = 'secret'
    process.env.GITHUB_TOKEN = 'gh'
    await npmrc('@acme:registry=https://old.test\n')
    await Bun.write(join(root, 'bunfig.toml'), `
[install]
registry = "https://ann:p%40ss@npm.default.test/"
[install.scopes]
acme = { token = "$NPM_TOKEN", url = "https://npm.acme.test/npm/" }
"@evil" = { token = "$GITHUB_TOKEN", url = "https://evil.test/" }
`)
    clearNpmrcCache()

    expect(getNpmRegistryUrl('react', undefined, root)).toBe('https://npm.default.test')
    expect(getNpmAuthHeaders('https://npm.default.test', root)).toEqual({ Authorization: `Basic ${btoa('ann:p@ss')}` })
    expect(getNpmRegistryUrl('@acme/ui', undefined, root)).toBe('https://npm.acme.test/npm')
    expect(getNpmAuthHeaders('https://npm.acme.test/npm', root)).toEqual({ Authorization: 'Bearer secret' })
    expect(getNpmAuthHeaders('https://evil.test', root)).toEqual({})
  })

  it('takes a password with any character in it', async () => {
    const authorization = async (password: string): Promise<string | undefined> => {
      await Bun.write(join(root, 'bunfig.toml'), `[install]\nregistry = { url = "https://npm.any.test/", username = "ann", password = "${password}" }\n`)
      clearNpmrcCache()
      return getNpmAuthHeaders('https://npm.any.test', root).Authorization
    }
    expect(await authorization('pässwörd€')).toBe(`Basic ${Buffer.from('ann:pässwörd€').toString('base64')}`)

    await Bun.write(join(root, 'bunfig.toml'), '[install]\nregistry = "https://ann:50%off@npm.any.test/"\n')
    clearNpmrcCache()
    expect(getNpmAuthHeaders('https://npm.any.test', root)).toEqual({ Authorization: `Basic ${btoa('ann:50%off')}` })
  })

  it('ignores a bunfig.toml it cannot parse', async () => {
    await Bun.write(join(root, 'bunfig.toml'), '[install\nregistry = ')
    expect(getNpmRegistryUrl('react', undefined, root)).toBe('https://registry.npmjs.org')
  })

  it('authenticates every npm lookup buddy makes', async () => {
    await npmrc('@acme:registry=https://npm.acme.test\n//npm.acme.test/:_authToken=secret\n')
    const seen: Array<[string, string | null]> = []
    spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL, init?: RequestInit) => {
      const authorization = new Headers(init?.headers).get('authorization')
      seen.push([new URL(String(input)).host, authorization])
      return new Response(JSON.stringify({ 'name': '@acme/ui', 'dist-tags': { latest: '2.0.0' }, 'versions': { '1.0.0': { deprecated: 'use @acme/kit' }, '2.0.0': {} } }))
    }) as unknown as typeof fetch)
    const logger = Logger.silent()
    const dependency: Dependency = { name: '@acme/ui', currentVersion: '1.0.0', type: 'dependencies', file: 'package.json' }

    expect(await new RegistryClient(root, logger).getLatestVersion('@acme/ui')).toBe('2.0.0')
    expect(await new DeprecatedDependenciesChecker(logger, undefined, root)
      .checkDeprecatedDependencies([{ path: 'package.json', type: 'package.json', content: '', dependencies: [dependency] }])).toHaveLength(1)
    await new ReleaseNotesFetcher(logger, undefined, root).fetchPackageInfo('@acme/ui', '1.0.0', '2.0.0')

    const registry = seen.filter(([host]) => host === 'npm.acme.test')
    expect(registry.length).toBeGreaterThanOrEqual(3)
    expect(registry.every(([, authorization]) => authorization === 'Bearer secret')).toBe(true)
    expect(seen.filter(([host]) => host !== 'npm.acme.test').every(([, authorization]) => authorization !== 'Bearer secret')).toBe(true)
  })
})
