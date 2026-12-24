import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RegistryClient } from '../src/registry/registry-client'
import { runGit } from '../src/utils/git'
import { changedComposerPackages, getInstallCommand } from '../src/utils/lock-file'
import { Logger } from '../src/utils/logger'

const MANIFEST = {
  'require': { 'php': '^8.2', 'acme/web': '^10.0', 'acme/either': '^1.0 || ^2.0', 'acme/log': '^3.0' },
  'require-dev': { 'acme/test': '~10.0' },
}
let root: string

const write = (manifest: object): Promise<number> => Bun.write(join(root, 'composer.json'), JSON.stringify(manifest))

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'buddy-composer-'))
  await write(MANIFEST)
  await Bun.write(join(root, 'composer.lock'), '{}')
})

afterEach(async () => {
  mock.restore()
  await rm(root, { recursive: true, force: true })
})

describe('regenerating composer.lock', () => {
  const commit = async (): Promise<void> => {
    await runGit(['add', '-A'], root)
    await runGit(['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'x'], root)
  }

  beforeEach(async () => {
    await runGit(['init', '-q'], root)
    await commit()
  })

  it('names the packages whose constraints changed', async () => {
    await write({ 'require': { ...MANIFEST.require, 'php': '^8.4', 'acme/web': '^11.0' }, 'require-dev': { 'acme/test': '~10.5' } })

    expect(await changedComposerPackages(root)).toEqual(['acme/test', 'acme/web'])
  })

  it('still finds them once the manifest is committed without its lock file', async () => {
    await write({ ...MANIFEST, require: { ...MANIFEST.require, 'acme/web': '^11.0' } })
    await commit()
    await Bun.write(join(root, 'README.md'), 'later')
    await commit()

    expect(await changedComposerPackages(root)).toEqual(['acme/web'])
  })

  it('never passes an option off as a package', async () => {
    await write({ require: { '--working-dir=/x': '1', '-a/b': '1', 'a b/c': '1' } })
    expect(await changedComposerPackages(root)).toEqual([])
  })

  it('resolves those packages, and only refreshes the hash without any', () => {
    expect(getInstallCommand('composer', ['acme/web']).args.slice(0, 3)).toEqual(['update', 'acme/web', '--with-all-dependencies'])
    expect(getInstallCommand('composer', ['acme/web']).args).not.toContain('--lock')
    expect(getInstallCommand('composer').args.slice(0, 2)).toEqual(['update', '--lock'])
  })
})

it('has nothing to compare outside a repository', async () => {
  expect(await changedComposerPackages(root)).toEqual([])
})

describe('outdated composer packages', () => {
  it('reports one update per requirement, with the rest as alternatives', async () => {
    const client = new RegistryClient(root, Logger.silent())
    const commands: string[][] = []
    const available: Record<string, string[]> = {
      'acme/web': ['v11.2.0', 'v12.0.0-RC1', 'v11.0.0', 'v10.4.1', 'v10.0.0', 'dev-main'],
      'acme/either': ['3.0.0'],
      'acme/test': ['10.0.3', '10.5.0'],
    }
    spyOn(client as unknown as { runCommand: (command: string, args: string[]) => Promise<string> }, 'runCommand').mockImplementation(async (_command, args) => {
      commands.push(args)
      if (args[0] === 'outdated')
        return JSON.stringify({ locked: [...Object.keys(available), 'acme/transitive'].map(name => ({ name, version: '1.0.0', latest: '9.9.9' })) })
      return args[0] === 'show' ? JSON.stringify({ versions: available[args[1]!] }) : 'Composer version 2.8.0'
    })
    spyOn(client, 'getComposerPackageMetadata').mockResolvedValue(undefined)

    const updates = await client.getComposerOutdatedPackages()

    // `^1.0 || ^2.0` has no safe rewrite, so it is not offered.
    expect(updates.map(update => [update.name, update.newVersion, update.updateType, update.dependencyType])).toEqual([
      ['acme/web', 'v11.2.0', 'major', 'require'],
      ['acme/test', '10.5.0', 'minor', 'require-dev'],
    ])
    expect((await updates[0]!.alternatives!()).map(({ version }) => version)).toEqual(['v11.0.0', 'v10.4.1'])
    expect(commands).toContainEqual(['outdated', '--locked', '--format=json'])
  })

  it('checks every composer.json, each in its own directory', async () => {
    await Bun.write(join(root, 'services/api/composer.json'), JSON.stringify({ require: { 'acme/web': '~8.0' } }))
    await Bun.write(join(root, 'vendor/acme/web/composer.json'), JSON.stringify({ require: { 'acme/log': '^1.0' } }))
    const client = new RegistryClient(root, Logger.silent())
    spyOn(client as unknown as { runCommand: (command: string, args: string[], directory?: string) => Promise<string> }, 'runCommand').mockImplementation(async (_command, args, directory) => {
      if (args[0] === 'outdated')
        return JSON.stringify({ installed: directory === 'services/api' ? [{ name: 'acme/web', version: '8.0.0', latest: '9.0.0' }] : [] })
      return args[0] === 'show' ? JSON.stringify({ versions: ['8.3.1'] }) : 'Composer version 2.8.0'
    })
    spyOn(client, 'getComposerPackageMetadata').mockResolvedValue(undefined)

    expect((await client.getComposerOutdatedPackages()).map(({ file, name, newVersion }) => [file, name, newVersion])).toEqual([
      ['services/api/composer.json', 'acme/web', '8.3.1'],
    ])
  })
})
