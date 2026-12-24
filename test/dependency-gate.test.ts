import type { GitProvider } from '../src/git/provider'
import type { BuddyConfig } from '../src/types'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { evaluateGates, introducedDependencies, isLicenseAllowed, summarizeGates } from '../src/gates'
import { Logger } from '../src/utils/logger'
import { InMemoryProvider } from './git/in-memory-provider'

const realFetch = globalThis.fetch
const PR = { title: 'feat: add things', body: '', manifest: null }

let routes: Record<string, unknown>
let requested: string[]

/** Serve registry and advisory requests from `routes`; everything else is a 404. */
function stubNetwork(): void {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    requested.push(url)

    if (url.endsWith('/v1/querybatch')) {
      if (routes.osv === 'down')
        return new Response('', { status: 400 })
      const { queries } = JSON.parse(String(init?.body)) as { queries: Array<{ version: string, package: { name: string } }> }
      const vulnerable = (routes.vulnerable ?? []) as string[]
      return Response.json({
        results: queries.map(query => vulnerable.includes(`${query.package.name}@${query.version}`)
          ? { vulns: [{ id: `GHSA-${query.package.name}` }] }
          : {}),
      })
    }
    if (url.includes('/v1/vulns/'))
      return Response.json({ id: decodeURIComponent(url.split('/').pop()!), summary: 'bad' })

    const body = routes[url]
    if (typeof body === 'number')
      return new Response('', { status: body })
    return body === undefined ? new Response('', { status: 404 }) : Response.json(body)
  }) as typeof fetch
}

/** A provider with `main` and `feature` branches, and the diff between them. */
async function change(base: Record<string, string>, head: Record<string, string>) {
  const provider = new InMemoryProvider()
  const files = (tree: Record<string, string>) =>
    Object.entries(tree).map(([path, content]) => ({ path, content, type: 'update' as const }))
  await provider.commitChanges('main', 'base', files(base))
  await provider.commitChanges('feature', 'head', files(head))

  const diff = Object.keys(head)
    .filter(path => head[path] !== base[path])
    .map(path => [
      `diff --git a/${path} b/${path}`,
      `--- a/${path}`,
      `+++ b/${path}`,
      '@@ -1 +1 @@',
      '-old',
      '+new',
      '',
    ].join('\n'))
    .join('')

  return { provider, refs: { head: 'feature', base: 'main', diff } }
}

const manifest = (dependencies: Record<string, string>): string => JSON.stringify({ name: 'app', dependencies })

const bunLock = (direct: Record<string, string>, packages: Record<string, string>): string => JSON.stringify({
  lockfileVersion: 1,
  workspaces: { '': { name: 'app', dependencies: direct } },
  packages: Object.fromEntries(Object.entries(packages).map(([name, version]) => [name, [`${name}@${version}`, '', {}, '']])),
})

async function gate(
  base: Record<string, string>,
  head: Record<string, string>,
  policy: Partial<NonNullable<NonNullable<BuddyConfig['gates']>['dependencyGate']>> = {},
) {
  const { provider, refs } = await change(base, head)
  const [result] = await evaluateGates(provider, PR, refs, {
    gates: { dependencyGate: { mode: 'error', ...policy } },
  }, Logger.silent())
  return result!
}

/** Evaluate with a provider that can say where a pull request started. */
async function evaluateWith<T>(provider: GitProvider, getMergeBase: GitProvider['getMergeBase'], evaluate: () => Promise<T>): Promise<T> {
  provider.getMergeBase = getMergeBase
  return evaluate()
}

beforeEach(() => {
  routes = {}
  requested = []
  stubNetwork()
})

afterEach(() => {
  globalThis.fetch = realFetch
})

describe('dependency gate', () => {
  it('success case - passes when nothing new is a problem', async () => {
    const result = await gate({ 'package.json': manifest({}) }, { 'package.json': manifest({ ok: '1.0.0' }) })

    expect(result).toMatchObject({ passed: true, name: 'dependency-gate' })
    expect(result.neutral).toBeUndefined()
  })

  it('failure case - blocks a vulnerable dependency added by hand', async () => {
    routes.vulnerable = ['lodash@4.17.15']
    const result = await gate(
      { 'package.json': manifest({}) },
      { 'package.json': manifest({ lodash: '4.17.15' }) },
    )

    expect(result.passed).toBe(false)
    expect(result.detail).toContain('`lodash@4.17.15` has a known vulnerability')
    expect(summarizeGates([result]).conclusion).toBe('failure')
  })

  it('failure case - blocks a vulnerable package only the lockfile names', async () => {
    routes.vulnerable = ['deep@1.0.0']
    const result = await gate(
      { 'bun.lock': bunLock({ app: '1.0.0' }, { app: '1.0.0' }) },
      { 'bun.lock': bunLock({ app: '1.0.0' }, { app: '1.0.0', deep: '1.0.0' }) },
    )

    expect(result.detail).toContain('`deep@1.0.0`')
  })

  it('success case - judges the locked version rather than the bottom of the range', async () => {
    routes.vulnerable = ['lodash@4.17.15']
    const result = await gate(
      { 'package.json': manifest({}) },
      {
        'package.json': manifest({ lodash: '^4.17.15' }),
        'bun.lock': bunLock({ lodash: '^4.17.15' }, { lodash: '4.17.21' }),
      },
    )

    expect(result.passed).toBe(true)
  })

  it('success case - ignores a vulnerable dependency the base already has', async () => {
    routes.vulnerable = ['old@1.0.0']
    const result = await gate(
      { 'package.json': manifest({ old: '1.0.0' }) },
      { 'package.json': manifest({ old: '1.0.0', fresh: '1.0.0' }) },
    )

    expect(result.passed).toBe(true)
  })

  it('failure case - blocks a deprecated direct dependency', async () => {
    routes['https://registry.npmjs.org/request/2.88.2'] = { license: 'Apache-2.0', deprecated: 'use something else' }
    const result = await gate({ 'package.json': manifest({}) }, { 'package.json': manifest({ request: '2.88.2' }) })

    expect(result.detail).toContain('`request` is deprecated')
  })

  it('success case - does not look up deprecation of transitive packages', async () => {
    const result = await gate(
      { 'bun.lock': bunLock({ app: '1.0.0' }, { app: '1.0.0' }) },
      { 'bun.lock': bunLock({ app: '1.0.0' }, { app: '1.0.0', deep: '1.0.0' }) },
    )

    expect(result.passed).toBe(true)
    expect(requested.some(url => url.includes('registry.npmjs.org'))).toBe(false)
  })

  it('applies the license allowlist to real licenses', async () => {
    routes['https://registry.npmjs.org/fine/1.0.0'] = { license: '(MIT OR GPL-3.0-only)' }
    routes['https://registry.npmjs.org/copyleft/1.0.0'] = { license: 'GPL-3.0-only' }
    const result = await gate(
      { 'package.json': manifest({}) },
      { 'package.json': manifest({ fine: '1.0.0', copyleft: '1.0.0', mystery: '1.0.0' }) },
      { licenseAllowlist: ['MIT'] },
    )

    expect(result.detail).toContain('`copyleft` is licensed `GPL-3.0-only`')
    expect(result.detail).toContain('`mystery` has an unknown license')
    expect(result.detail).not.toContain('`fine`')
  })

  it('reads a version from registries that only serve the whole document', async () => {
    routes['https://registry.npmjs.org/fine'] = { versions: { '1.0.0': { license: 'MIT' } } }
    const result = await gate(
      { 'package.json': manifest({}) },
      { 'package.json': manifest({ fine: '1.0.0' }) },
      { licenseAllowlist: ['MIT'] },
    )

    expect(result.passed).toBe(true)
  })

  it('covers other ecosystems', async () => {
    routes['https://api.deps.dev/v3/systems/pypi/packages/requests/versions/2.31.0'] = { licenses: ['Apache-2.0'] }
    routes['https://packagist.org/packages/swiftmailer/swiftmailer.json'] = {
      package: { abandoned: 'symfony/mailer', versions: { 'v6.3.0': { license: ['MIT'] } } },
    }
    const result = await gate(
      {},
      {
        'requirements.txt': 'requests==2.31.0\n',
        'composer.json': JSON.stringify({ require: { 'swiftmailer/swiftmailer': '6.3.0' } }),
      },
      { licenseAllowlist: ['MIT', 'Apache-2.0'] },
    )

    expect(result.detail).toBe('- `swiftmailer/swiftmailer` is deprecated')
  })

  it('checks actions for advisories but not for licenses', async () => {
    routes.vulnerable = ['tj-actions/changed-files@45.0.7']
    const result = await gate(
      {},
      { '.github/workflows/ci.yml': 'jobs:\n  a:\n    steps:\n      - uses: tj-actions/changed-files@v45.0.7\n' },
      { licenseAllowlist: ['MIT'] },
    )

    expect(result.detail).toBe('- `tj-actions/changed-files@45.0.7` has a known vulnerability')
  })

  it('edge case - reports an outage as not checked rather than as a pass', async () => {
    routes.osv = 'down'
    const result = await gate({ 'package.json': manifest({}) }, { 'package.json': manifest({ ok: '1.0.0' }) })

    expect(result).toMatchObject({ neutral: true })
    expect(summarizeGates([result]).conclusion).toBe('neutral')
  })

  it('failure case - a package nobody can look up does not hide a vulnerable one', async () => {
    routes.vulnerable = ['lodash@4.17.15']
    routes['https://registry.npmjs.org/@acme%2Fui/1.0.0'] = 401
    routes['https://registry.npmjs.org/@acme%2fui/1.0.0'] = 401
    const base = { 'package.json': manifest({}) }

    const both = await gate(base, { 'package.json': manifest({ 'lodash': '4.17.15', '@acme/ui': '1.0.0' }) })
    expect(both).toMatchObject({ passed: false, mode: 'error' })
    expect(both.detail).toContain('`lodash@4.17.15` has a known vulnerability')
    expect(both.detail).toContain('`@acme/ui@1.0.0` could not be checked')
    expect(summarizeGates([both]).conclusion).toBe('failure')

    const alone = await gate(base, { 'package.json': manifest({ '@acme/ui': '1.0.0' }) })
    const title = { name: 'title', mode: 'error', passed: true, summary: 'ok' } as const
    expect(alone).toMatchObject({ neutral: true })
    expect(summarizeGates([title, alone]).conclusion).toBe('neutral')
  })

  it('success case - does not blame an old pull request for what its base fixed since', async () => {
    routes.vulnerable = ['lodash@4.17.15']
    const old = { 'package.json': manifest({ lodash: '4.17.15' }) }
    const { provider, refs } = await change(old, { 'package.json': manifest({ lodash: '4.17.15', zod: '3.23.0' }) })
    await provider.commitChanges('start', 'where it began', [{ path: 'package.json', content: old['package.json'], type: 'update' }])
    await provider.commitChanges('main', 'fix', [{ path: 'package.json', content: manifest({ lodash: '4.17.21' }), type: 'update' }])
    const evaluate = async () => (await evaluateGates(provider, PR, refs, { gates: { dependencyGate: { mode: 'error' } } }, Logger.silent()))[0]!

    expect((await evaluate()).passed).toBe(false)
    expect(await evaluateWith(provider, async () => 'start', evaluate)).toMatchObject({ passed: true })
    // Not knowing where it began must not switch the gate off.
    expect((await evaluateWith(provider, async () => { throw new Error('down') }, evaluate)).passed).toBe(false)
  })

  it('failure case - does not take a lockfile it cannot read for an empty one', async () => {
    const result = await gate({ 'bun.lock': bunLock({}, {}) }, { 'bun.lock': '<<<<<<< HEAD\n{}' })
    expect(result).toMatchObject({ neutral: true, mode: 'error' })
  })

  it('edge case - skips peers, local paths and deleted files', async () => {
    const { provider, refs } = await change({}, {
      'package.json': JSON.stringify({ peerDependencies: { react: '>=17' }, dependencies: { sibling: 'workspace:*' } }),
    })

    expect(await introducedDependencies(provider, refs.diff, refs)).toEqual([])
  })
})

describe('isLicenseAllowed', () => {
  it('needs one side of an OR and both sides of an AND', () => {
    expect(isLicenseAllowed('MIT OR GPL-3.0-only', ['mit'])).toBe(true)
    expect(isLicenseAllowed('MIT AND GPL-3.0-only', ['MIT'])).toBe(false)
    expect(isLicenseAllowed('MIT AND (Zlib OR GPL-3.0-only)', ['MIT', 'Zlib'])).toBe(true)
    expect(isLicenseAllowed('GPL-3.0-only OR MIT AND Zlib', ['MIT'])).toBe(false)
  })

  it('judges an exception by the license it modifies', () => {
    expect(isLicenseAllowed('Apache-2.0 WITH LLVM-exception', ['Apache-2.0'])).toBe(true)
    expect(isLicenseAllowed('GPL-2.0-only WITH Classpath-exception-2.0', ['MIT'])).toBe(false)
  })

  it('edge case - never accepts text it cannot parse', () => {
    expect(isLicenseAllowed('MIT see file', ['MIT'])).toBe(false)
    expect(isLicenseAllowed('(MIT', ['MIT'])).toBe(false)
    expect(isLicenseAllowed('MIT WITH', ['MIT'])).toBe(false)
    expect(isLicenseAllowed('SEE LICENSE IN LICENSE', ['SEE LICENSE IN LICENSE'])).toBe(true)
  })
})
