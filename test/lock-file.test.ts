import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import {
  buildLockFileEnv,
  detectRequiredPackageManagers,
  getAllLockFilePaths,
  getInstallCommand,
  hasLockFile,
  lockFileFor,
  missingLockFiles,
  requiredLockFiles,
  regenerateLockFile,
  usesModernYarn,
} from '../src/utils/lock-file'

/**
 * 188 lines, publicly re-exported, and no direct test — the dossier's
 * shortlist. The spawn-heavy path is exercised through its non-fatal error
 * contract; the pure parts are asserted directly.
 */
describe('lock-file', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length > 0)
      cleanups.pop()?.()
  })

  /** A temp directory removed after the test. */
  function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'buddy-lock-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    return dir
  }

  describe('getAllLockFilePaths', () => {
    it('success case - names every lock file a regeneration may touch', () => {
      const paths = getAllLockFilePaths()

      // The staging step after regeneration adds exactly these; a manager
      // whose lock file is missing here gets regenerated and then not
      // committed, which looks like the update never ran.
      for (const expected of ['bun.lock', 'bun.lockb', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'composer.lock', 'pantry.lock'])
        expect(paths).toContain(expected)
    })
  })

  describe('getInstallCommand & buildLockFileEnv', () => {
    it('security - disables lifecycle scripts for every package manager', () => {
      expect(getInstallCommand('bun').args).toContain('--ignore-scripts')
      expect(getInstallCommand('npm').args).toContain('--ignore-scripts')
      expect(getInstallCommand('npm').args).toContain('--package-lock-only')
      expect(getInstallCommand('yarn').args).toContain('--ignore-scripts')
      expect(getInstallCommand('pnpm').args).toContain('--ignore-scripts')
      expect(getInstallCommand('pnpm').args).toContain('--lockfile-only')
      expect(getInstallCommand('composer').args).toContain('--no-scripts')
      expect(getInstallCommand('pantry').args).toContain('--ignore-scripts')
    })

    it('security - strips VCS and AI credentials from the child environment', () => {
      const env = buildLockFileEnv({
        PATH: '/usr/bin',
        HOME: '/home/ci',
        NPM_CONFIG_REGISTRY: 'https://registry.npmjs.org',
        GITHUB_TOKEN: 'ghp_secret',
        BUDDY_TOKEN: 'ghp_buddy',
        ANTHROPIC_API_KEY: 'sk-ant-secret',
        OPENAI_API_KEY: 'sk-proj-secret',
        GITLAB_TOKEN: 'glpat-secret',
      })

      expect(env.PATH).toBe('/usr/bin')
      expect(env.NPM_CONFIG_REGISTRY).toBe('https://registry.npmjs.org')
      expect(env.CI).toBe('true')
      expect(env.GITHUB_TOKEN).toBeUndefined()
      expect(env.BUDDY_TOKEN).toBeUndefined()
      expect(env.ANTHROPIC_API_KEY).toBeUndefined()
      expect(env.OPENAI_API_KEY).toBeUndefined()
      expect(env.GITLAB_TOKEN).toBeUndefined()
    })
  })

  describe('hasLockFile', () => {
    it('success case - finds each manager by its lock file', () => {
      const dir = tempDir()
      writeFileSync(join(dir, 'yarn.lock'), '')
      writeFileSync(join(dir, 'composer.lock'), '{}')
      writeFileSync(join(dir, 'pantry.lock'), '{}')

      expect(hasLockFile('yarn', dir)).toBe(true)
      expect(hasLockFile('composer', dir)).toBe(true)
      expect(hasLockFile('pantry', dir)).toBe(true)
      expect(hasLockFile('npm', dir)).toBe(false)
      expect(hasLockFile('pnpm', dir)).toBe(false)
    })

    it('edge case - either bun lock format counts', () => {
      const textual = tempDir()
      writeFileSync(join(textual, 'bun.lock'), '')
      expect(hasLockFile('bun', textual)).toBe(true)

      const binary = tempDir()
      writeFileSync(join(binary, 'bun.lockb'), '')
      expect(hasLockFile('bun', binary)).toBe(true)

      expect(hasLockFile('bun', tempDir())).toBe(false)
    })
  })

  describe('detectRequiredPackageManagers', () => {
    /** A project root holding exactly these lock files. */
    function project(...lockfiles: string[]): string {
      const dir = tempDir()
      for (const lockfile of lockfiles)
        writeFileSync(join(dir, lockfile), '')
      return dir
    }

    it('success case - a package.json update needs the JS manager', () => {
      const dir = project('bun.lock')
      expect(detectRequiredPackageManagers(['package.json'], dir)).toEqual(['bun'])
      expect(detectRequiredPackageManagers(['packages/app/package.json'], dir)).toEqual(['bun'])
    })

    it('success case - a composer.json update needs composer', () => {
      expect(detectRequiredPackageManagers(['composer.json'], project('bun.lock'))).toEqual(['composer'])
    })

    it('success case - mixed updates need both, once each', () => {
      const managers = detectRequiredPackageManagers([
        'package.json',
        'composer.json',
        'sub/package.json',
      ], project('bun.lock'))

      expect(managers.sort()).toEqual(['bun', 'composer'])
    })

    it('edge case - unrelated files need nothing', () => {
      expect(detectRequiredPackageManagers(['deps.yaml', 'README.md', 'Dockerfile'], project('bun.lock'))).toEqual([])
    })

    // stacksjs/stacks#2848: pantry.lock records npm resolutions too, so a
    // package.json bump that regenerated only bun.lock failed the workspace's
    // "install must not change the lockfiles" check on every dependency PR.
    it('success case - a package.json update in a pantry project also regenerates pantry.lock, after the JS lockfile', () => {
      expect(detectRequiredPackageManagers(['package.json'], project('bun.lock', 'pantry.lock'))).toEqual(['bun', 'pantry'])
    })

    it('success case - a pantry manifest update regenerates pantry.lock alone', () => {
      const dir = project('bun.lock', 'pantry.lock')
      expect(detectRequiredPackageManagers(['deps.yaml'], dir)).toEqual(['pantry'])
      expect(detectRequiredPackageManagers(['pantry.jsonc'], dir)).toEqual(['pantry'])
    })

    it('edge case - pantry is not required without a pantry.lock', () => {
      expect(detectRequiredPackageManagers(['package.json', 'deps.yaml'], project('bun.lock'))).toEqual(['bun'])
    })

    it('edge case - pantry runs last even when composer is also needed', () => {
      const managers = detectRequiredPackageManagers(['composer.json', 'package.json'], project('bun.lock', 'pantry.lock'))
      expect(managers.at(-1)).toBe('pantry')
    })
  })

  // A pull request whose updates still match was skipped even when it had
  // never regenerated a lock file its manifests require, so it stayed red on
  // every run (stacksjs/stacks#2848: four open PRs without pantry.lock).
  describe('missingLockFiles', () => {
    function project(...lockfiles: string[]): string {
      const dir = tempDir()
      for (const lockfile of lockfiles)
        writeFileSync(join(dir, lockfile), '')
      return dir
    }

    it('names the pantry.lock a package.json bump left behind', () => {
      const dir = project('bun.lock', 'pantry.lock')
      expect(missingLockFiles(['package.json', 'bun.lock'], dir)).toEqual(['pantry.lock'])
    })

    it('is satisfied when every required lock file changed', () => {
      const dir = project('bun.lock', 'pantry.lock')
      expect(missingLockFiles(['packages/a/package.json', 'bun.lock', 'pantry.lock'], dir)).toEqual([])
    })

    it('expects only the lock files the project has', () => {
      expect(missingLockFiles(['package.json', 'bun.lock'], project('bun.lock'))).toEqual([])
      expect(missingLockFiles(['README.md'], project('bun.lock', 'pantry.lock'))).toEqual([])
    })

    it('finds the binary bun lock too', () => {
      const dir = project('bun.lockb')
      expect(lockFileFor('bun', dir)).toBe('bun.lockb')
      expect(missingLockFiles(['package.json'], dir)).toEqual(['bun.lockb'])
    })
  })

  // A package.json beside its own lock file is a separate install: buddy bumped
  // stacksjs/stacks' bench/routing/package.json, regenerated only the root
  // lock, and CI's frozen install of bench/routing failed.
  describe('requiredLockFiles', () => {
    function repo(): string {
      const dir = tempDir()
      writeFileSync(join(dir, 'bun.lock'), '')
      mkdirSync(join(dir, 'bench/routing'), { recursive: true })
      writeFileSync(join(dir, 'bench/routing/bun.lock'), '')
      mkdirSync(join(dir, 'packages/core'), { recursive: true })
      return dir
    }

    it('finds a manifest that has a lock file of its own', () => {
      expect(requiredLockFiles(['bench/routing/package.json', 'packages/core/package.json', 'package.json'], repo())).toEqual([
        { dir: 'bench/routing', manager: 'bun', lockFile: 'bench/routing/bun.lock' },
        { dir: '', manager: 'bun', lockFile: 'bun.lock' },
      ])
    })

    it('expects that lock file in the pull request', () => {
      const dir = repo()
      expect(missingLockFiles(['bench/routing/package.json'], dir)).toEqual(['bench/routing/bun.lock'])
      expect(missingLockFiles(['bench/routing/package.json', 'bench/routing/bun.lock'], dir)).toEqual([])
    })

    it('leaves workspace members to the root lock file', () => {
      const dir = repo()
      expect(requiredLockFiles(['packages/core/package.json'], dir)).toEqual([{ dir: '', manager: 'bun', lockFile: 'bun.lock' }])
      expect(missingLockFiles(['packages/core/package.json'], dir)).toEqual(['bun.lock'])
    })

    // Its lock file never changed, so the pull request was refreshed on every run.
    it('expects nothing for a package outside the workspace that has no lock file', () => {
      const dir = repo()
      writeFileSync(join(dir, 'pantry.lock'), '')
      writeFileSync(join(dir, 'package.json'), JSON.stringify({
        workspaces: ['./packages/*/', '!packages/legacy'],
        dependencies: { shared: 'file:./vendor/shared' },
      }))
      const missing = (path: string): string[] => missingLockFiles([path], dir)

      expect(missing('examples/demo/package.json')).toEqual([])
      expect(missing('packages/legacy/package.json')).toEqual([])
      expect(missing('packages/core/package.json')).toEqual(['bun.lock', 'pantry.lock'])
      expect(missing('vendor/shared/package.json')).toEqual(['bun.lock', 'pantry.lock'])
      expect(missing('examples/demo/deps.yaml')).toEqual([])
      expect(missing('deps.yaml')).toEqual(['pantry.lock'])
    })

    it('reads pnpm members from pnpm-workspace.yaml, and looks past a project a member is not part of', () => {
      const dir = tempDir()
      for (const [file, content] of Object.entries({
        'pnpm-lock.yaml': '',
        'pnpm-workspace.yaml': 'packages:\n  - apps/**\n',
        'apps/site/package-lock.json': '',
        'apps/site/package.json': '{}',
      })) {
        mkdirSync(join(dir, file, '..'), { recursive: true })
        writeFileSync(join(dir, file), content)
      }

      expect(missingLockFiles(['apps/site/package.json'], dir)).toEqual(['apps/site/package-lock.json'])
      expect(missingLockFiles(['apps/site/plugins/a/package.json'], dir)).toEqual(['pnpm-lock.yaml'])
      expect(missingLockFiles(['tools/package.json'], dir)).toEqual([])
    })
  })

  it('success case - a nested workspace and a nested Composer project use their own lock files', () => {
    const dir = tempDir()
    for (const file of ['bun.lock', 'composer.lock', 'apps/site/yarn.lock', 'services/api/composer.lock']) {
      mkdirSync(join(dir, file, '..'), { recursive: true })
      writeFileSync(join(dir, file), '')
    }
    const changed = ['apps/site/packages/ui/package.json', 'services/api/composer.json']

    expect(requiredLockFiles(changed, dir)).toEqual([
      { dir: 'apps/site', manager: 'yarn', lockFile: 'apps/site/yarn.lock' },
      { dir: 'services/api', manager: 'composer', lockFile: 'services/api/composer.lock' },
    ])
    expect(missingLockFiles(changed, dir)).toEqual(['apps/site/yarn.lock', 'services/api/composer.lock'])
  })

  it('success case - Yarn 2 and later get flags they accept', () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'yarn.lock'), '# yarn lockfile v1\n')
    expect(usesModernYarn(dir)).toBe(false)
    writeFileSync(join(dir, 'package.json'), '{ "packageManager": "yarn@1.22.22" }')
    expect(usesModernYarn(dir)).toBe(false)
    writeFileSync(join(dir, 'package.json'), '{ "packageManager": "yarn@4.5.0" }')
    expect(usesModernYarn(dir)).toBe(true)
    writeFileSync(join(dir, 'package.json'), '{}')
    writeFileSync(join(dir, 'yarn.lock'), '__metadata:\n  version: 8\n')
    expect(usesModernYarn(dir)).toBe(true)
    expect(getInstallCommand('yarn', [], true).args).toEqual(['install', '--mode=update-lockfile'])
  })

  describe('regenerateLockFile', () => {
    it('failure case - a missing binary resolves rather than throwing', async () => {
      // The contract is non-fatal: a machine without the manager installed
      // gets a result object naming the failure, not an unhandled rejection
      // that sinks the whole update run.
      const originalPath = process.env.PATH
      process.env.PATH = tempDir()
      cleanups.push(() => {
        process.env.PATH = originalPath
      })

      const result = await regenerateLockFile('yarn', tempDir())

      expect(result.success).toBe(false)
      expect(result.packageManager).toBe('yarn')
      // Which channel reports the missing binary is platform-dependent —
      // node fires the `error` event, Bun closes with a negative code. The
      // contract is only that the failure is named, not how it was caught.
      expect(result.message).toMatch(/Failed to run yarn|exited with code/)
    })
  })
})
