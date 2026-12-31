import type { UpdateCandidate } from '../src/rules/version-policy'
import type { Dependency, PackageFile } from '../src/types'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Buddy } from '../src/buddy'
import { applyPins } from '../src/rules/pins'
import { dropOverridden } from '../src/scanner/overrides'
import { Logger } from '../src/utils/logger'

const logger = Logger.silent()

function update(overrides: Partial<UpdateCandidate> = {}): UpdateCandidate {
  return {
    name: 'typescript',
    currentVersion: '^5.8.2',
    newVersion: '5.9.0',
    updateType: 'minor',
    dependencyType: 'devDependencies',
    file: 'package.json',
    ...overrides,
  }
}

function declares(path: string, name: string, currentVersion: string, type: Dependency['type'], metadata?: Record<string, string>): PackageFile {
  return { path, type: 'package.json', content: '', dependencies: [{ name, currentVersion, type, file: path, ...(metadata ? { metadata } : {}) }] }
}

describe('packages.pin', () => {
  const pins = { typescript: '5.8.2' }

  it('success case - leaves a package that is at its pin where it is', async () => {
    for (const currentVersion of ['5.8.2', '=5.8.2', 'v5.8.2'])
      expect(await applyPins([update({ currentVersion })], { pins, logger })).toEqual([])
  })

  it('success case - replaces a range around the pin, which would not hold it', async () => {
    const [held] = await applyPins([update()], { pins, logger })
    expect(held).toMatchObject({ currentVersion: '^5.8.2', newVersion: '5.8.2', resolved: { constraint: '5.8.2' } })
  })

  it('success case - moves a package back when nothing newer is out', async () => {
    const packageFiles = [declares('package.json', 'typescript', '5.9.0', 'devDependencies'), declares('bun.lock', 'typescript', '5.9.0', 'dependencies')]
    expect(await applyPins([], { pins, packageFiles, logger })).toMatchObject([
      { name: 'typescript', file: 'package.json', currentVersion: '5.9.0', newVersion: '5.8.2', updateType: 'minor' },
    ])
  })

  it('success case - covers catalogs, and writes an exact version each manifest understands', async () => {
    const held = await applyPins([], {
      pins: { react: '18.2.0', requests: '2.31.0', serde: '1.0.200' },
      packageFiles: [declares('requirements.txt', 'requests', '>=2.0', 'python'), declares('Cargo.toml', 'serde', '1.0', 'rust')],
      catalogs: [{ name: 'react', version: '^18.2.0', catalog: 'default', file: 'pnpm-workspace.yaml' }],
      logger,
    })
    expect(held.map(({ name, resolved }) => [name, resolved?.constraint]).sort()).toEqual([
      ['react', '18.2.0'],
      ['requests', '==2.31.0'],
      ['serde', '=1.0.200'],
    ])
  })

  it('edge case - keeps an action pinned by commit on a commit', async () => {
    const packageFiles = [declares('.github/workflows/ci.yml', 'actions/checkout', 'a'.repeat(40), 'github-actions', { pinnedSha: 'a'.repeat(40), pinnedVersion: 'v4.2.0' })]
    const options = { pins: { 'actions/checkout': 'v4.1.0' }, packageFiles, logger }
    expect(await applyPins([], { ...options, commitOf: async () => 'b'.repeat(40) })).toMatchObject([{ newVersion: 'v4.1.0', resolved: { sha: 'b'.repeat(40) } }])
    expect(await applyPins([], { ...options, commitOf: async () => null })).toEqual([])
  })

  it('edge case - leaves ignored packages, peer ranges and places alone', async () => {
    const packageFiles = [
      declares('package.json', 'typescript', '>=5', 'peerDependencies'),
      declares('app/package.json', 'typescript', 'workspace:*', 'dependencies'),
    ]
    expect(await applyPins([], { pins, packageFiles, logger })).toEqual([])
    expect(await applyPins([], { pins, ignore: ['typescript'], packageFiles: [declares('package.json', 'typescript', '5.0.0', 'dependencies')], logger })).toEqual([])
  })

  it('edge case - no pins and other packages pass through', async () => {
    expect(await applyPins([update()], { pins: {}, logger })).toHaveLength(1)
    expect(await applyPins([update({ name: 'react' })], { pins, logger })).toMatchObject([{ name: 'react', newVersion: '5.9.0' }])
  })
})

describe('writing files', () => {
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'buddy-pins-'))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  async function changed(updates: UpdateCandidate[]): Promise<Record<string, string>> {
    const buddy = new Buddy({ verbose: false }, root) as unknown as {
      generateAllFileUpdates: (updates: UpdateCandidate[], root: string) => Promise<Array<{ path: string, content: string }>>
    }
    return Object.fromEntries((await buddy.generateAllFileUpdates(updates, root)).map(({ path, content }) => [path, content]))
  }

  it('success case - writes the pinned version without the range', async () => {
    await Bun.write(join(root, 'package.json'), '{\n  "devDependencies": { "typescript": "^5.9.0" },\n  "peerDependencies": { "typescript": ">=5" }\n}\n')
    await Bun.write(join(root, 'requirements.txt'), 'requests>=2.0,<3\n')
    await Bun.write(join(root, 'Cargo.toml'), '[dependencies]\nserde = { version = "1.0" }\n')
    await Bun.write(join(root, 'Gemfile'), 'gem \'rails\', \'>= 7.0\', \'< 8\', require: false\n')

    const files = await changed([
      update({ currentVersion: '^5.9.0', newVersion: '5.8.2', resolved: { constraint: '5.8.2' } }),
      update({ name: 'requests', file: 'requirements.txt', dependencyType: 'python', currentVersion: '>=2.0,<3', newVersion: '2.31.0', resolved: { constraint: '==2.31.0' } }),
      update({ name: 'serde', file: 'Cargo.toml', dependencyType: 'rust', currentVersion: '1.0', newVersion: '1.0.200', resolved: { constraint: '=1.0.200' } }),
      update({ name: 'rails', file: 'Gemfile', dependencyType: 'ruby', currentVersion: '>= 7.0, < 8', newVersion: '7.1.2', resolved: { constraint: '7.1.2' } }),
    ])

    expect(JSON.parse(files['package.json']!)).toEqual({ devDependencies: { typescript: '5.8.2' }, peerDependencies: { typescript: '>=5' } })
    expect(files['requirements.txt']).toBe('requests==2.31.0\n')
    expect(files['Cargo.toml']).toContain('serde = { version = "=1.0.200" }')
    expect(files.Gemfile).toBe('gem \'rails\', \'7.1.2\', require: false\n')
  })

  it('success case - commits the go.mod that `go mod tidy` leaves behind', async () => {
    await Bun.write(join(root, 'go.mod'), 'module example.com/app\n\nrequire example.com/lib v1.0.0\n')
    await Bun.write(join(root, 'go.sum'), 'old\n')
    const bin = join(root, 'bin')
    await Bun.write(join(bin, 'go'), '#!/bin/sh\necho "require example.com/extra v0.1.0 // indirect" >> go.mod\necho new > go.sum\n')
    await Bun.$`chmod +x ${join(bin, 'go')}`
    const path = process.env.PATH
    process.env.PATH = `${bin}:${path}`

    try {
      const files = await changed([update({ name: 'example.com/lib', file: 'go.mod', dependencyType: 'go', currentVersion: 'v1.0.0', newVersion: 'v1.1.0' })])
      expect(files['go.sum']).toBe('new\n')
      expect(files['go.mod']).toContain('require example.com/lib v1.1.0')
      expect(files['go.mod']).toContain('example.com/extra v0.1.0 // indirect')
    }
    finally {
      process.env.PATH = path
    }
  })

  it('success case - updates a crate the manifest renames', async () => {
    await Bun.write(join(root, 'Cargo.toml'), '[dependencies]\nold-serde = { package = "serde", version = "1.0.100" }\nother = "1.0.100"\n')
    const files = await changed([update({ name: 'serde', file: 'Cargo.toml', dependencyType: 'rust', currentVersion: '1.0.100', newVersion: '1.0.200' })])
    expect(files['Cargo.toml']).toBe('[dependencies]\nold-serde = { package = "serde", version = "1.0.200" }\nother = "1.0.100"\n')
  })

  describe('overrides', () => {
    const lodash = (overrides: Partial<UpdateCandidate> = {}): UpdateCandidate =>
      update({ name: 'lodash', currentVersion: '4.17.20', newVersion: '4.17.21', dependencyType: 'dependencies', ...overrides })
    const manifest = (path: string, content: object | string): PackageFile =>
      ({ path, type: 'package.json', content: typeof content === 'string' ? content : JSON.stringify(content), dependencies: [] })
    const lockfile = (path: string): PackageFile => ({ path, type: 'package-lock.json', content: '', dependencies: [] })

    it('success case - drops what an override would undo, and keeps what it admits', async () => {
      const files = [manifest('package.json', { overrides: { lodash: '4.17.20' }, resolutions: { axios: '^1.0.0' } })]
      const kept = await dropOverridden([lodash(), lodash({ name: 'axios', newVersion: '1.7.0' }), lodash({ dependencyType: 'python' })], files, root, logger)
      expect(kept.map(({ name, dependencyType }) => `${name} ${dependencyType}`)).toEqual(['axios dependencies', 'lodash python'])
    })

    it('success case - reads the overrides of pnpm-workspace.yaml', async () => {
      await Bun.write(join(root, 'pnpm-workspace.yaml'), 'packages: ["apps/*"]\noverrides:\n  lodash: 4.17.20\n')
      expect(await dropOverridden([lodash({ file: 'apps/web/package.json' })], [manifest('package.json', {})], root, logger)).toEqual([])
    })

    it('edge case - an override in a workspace member, or under one parent, holds nothing', async () => {
      const member = manifest('apps/web/package.json', { overrides: { lodash: '4.17.20' } })
      const scoped = manifest('package.json', { overrides: { gulp: { lodash: '4.17.20' } }, resolutions: { 'gulp/lodash': '4.17.20' } })
      expect(await dropOverridden([lodash(), lodash({ file: 'apps/web/package.json' })], [scoped, member], root, logger)).toHaveLength(2)
    })

    it('edge case - a project with a lock file of its own answers for itself', async () => {
      const files = [manifest('package.json', {}), manifest('site/package.json', { overrides: { lodash: '4.17.20' } }), lockfile('site/package-lock.json')]
      const kept = await dropOverridden([lodash(), lodash({ file: 'site/package.json' })], files, root, logger)
      expect(kept.map(({ file }) => file)).toEqual(['package.json'])
    })

    it('failure case - a manifest that does not parse holds nothing', async () => {
      expect(await dropOverridden([lodash()], [manifest('package.json', '{ nope')], root, logger)).toHaveLength(1)
    })
  })
})
