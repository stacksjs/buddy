import type { BuddyConfig } from '../src/types'
import type { Logger } from '../src/utils/logger'
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import fs from 'node:fs'
import path from 'node:path'
import { RegistryClient } from '../src/registry/registry-client'
import { shouldSkipPackageDirectory } from '../src/utils/package-paths'

// Walks a wrapper object created via `{ readFileSync: spyOn(fs, 'readFileSync'), ... }`
// (sometimes nested, e.g. `{ promises: { readdir: spyOn(...) } }`) and restores
// every Bun spy it finds. Plain `wrapper?.mockRestore?.()` on the wrapper object
// silently no-ops because `mockRestore` lives on the inner spies, not the
// wrapper — leaving fs/path globals mocked across test files.
function restoreSpiesIn(obj: any): void {
  if (!obj || typeof obj !== 'object')
    return
  for (const value of Object.values(obj)) {
    if (typeof value === 'function' && typeof (value as any).mockRestore === 'function')
      (value as any).mockRestore()
    else if (value && typeof value === 'object')
      restoreSpiesIn(value)
  }
}

describe('RegistryClient - Workspace Detection', () => {
  let registryClient: RegistryClient
  let mockLogger: Logger
  let runCommandSpy: any
  let fsSpy: any
  let pathSpy: any

  const mockConfig: BuddyConfig = {
    packages: {
      strategy: 'all',
      ignore: ['ignored/package'],
    },
  }

  beforeEach(() => {
    // Create a mock logger
    mockLogger = {
      info: mock(),
      warn: mock(),
      error: mock(),
      success: mock(),
      debug: mock(),
    } as unknown as Logger

    registryClient = new RegistryClient('/test/project', mockLogger, mockConfig)

    // Mock the runCommand method
    runCommandSpy = spyOn(registryClient as any, 'runCommand')
  })

  afterEach(() => {
    runCommandSpy?.mockRestore?.()
    restoreSpiesIn(fsSpy)
    restoreSpiesIn(pathSpy)
    fsSpy = undefined
    pathSpy = undefined
  })

  describe('getWorkspaceNames', () => {
    it('should find workspace package names from package.json files', async () => {
      // Mock findPackageJsonFiles to return test files
      spyOn(registryClient as any, 'findPackageJsonFiles').mockResolvedValue([
        'packages/ai/package.json',
        'packages/cloud/package.json',
        'packages/storage/package.json',
      ])

      // Mock fs and path imports
      fsSpy = {
        readFileSync: spyOn(fs, 'readFileSync'),
      }

      pathSpy = {
        join: spyOn(path, 'join'),
      }

      // Mock path.join to return predictable paths
      pathSpy.join.mockImplementation((...args: string[]) => args.join('/'))

      // Mock package.json content
      fsSpy.readFileSync
        .mockReturnValueOnce(JSON.stringify({ name: '@stacksjs/ai' }))
        .mockReturnValueOnce(JSON.stringify({ name: '@stacksjs/cloud' }))
        .mockReturnValueOnce(JSON.stringify({ name: '@stacksjs/storage' }))

      const workspaceNames = await (registryClient as any).getWorkspaceNames()

      expect(workspaceNames).toEqual(['@stacksjs/ai', '@stacksjs/cloud', '@stacksjs/storage'])
    })

    it('should handle package.json parsing errors gracefully', async () => {
      // Mock findPackageJsonFiles to return test file
      spyOn(registryClient as any, 'findPackageJsonFiles').mockResolvedValue(['test/package.json'])

      fsSpy = {
        readFileSync: spyOn(fs, 'readFileSync'),
      }

      pathSpy = {
        join: spyOn(path, 'join'),
      }

      pathSpy.join.mockReturnValue('test/package.json')

      // Mock invalid JSON
      fsSpy.readFileSync.mockImplementation(() => {
        throw new Error('Invalid JSON')
      })

      const workspaceNames = await (registryClient as any).getWorkspaceNames()

      expect(workspaceNames).toEqual([])
      expect(mockLogger.warn).toHaveBeenCalledWith('Failed to parse package.json test/package.json:', expect.any(Error))
    })

    it('should skip root package.json file', async () => {
      const fs = await import('node:fs')
      const path = await import('node:path')

      // Mock findPackageJsonFiles to return only root package.json
      spyOn(registryClient as any, 'findPackageJsonFiles').mockResolvedValue(['package.json'])

      fsSpy = {
        readFileSync: spyOn(fs, 'readFileSync'),
      }

      pathSpy = {
        join: spyOn(path, 'join'),
      }

      pathSpy.join.mockReturnValue('package.json')
      fsSpy.readFileSync.mockReturnValue(JSON.stringify({ name: 'root-package' }))

      const workspaceNames = await (registryClient as any).getWorkspaceNames()

      expect(workspaceNames).toEqual([])
    })
  })

  describe('runBunOutdatedForWorkspaces', () => {
    it('should cover every workspace with one bun outdated run', async () => {
      const mockBunOutput = `
┌───────────────────────────────────────┬─────────┬─────────┬─────────┬──────────────┐
│ Package                               │ Current │ Update  │ Latest  │ Workspace    │
├───────────────────────────────────────┼─────────┼─────────┼─────────┼──────────────┤
│ @aws-sdk/client-bedrock-runtime (dev) │ 3.848.0 │ 3.857.0 │ 3.857.0 │ @stacksjs/ai │
├───────────────────────────────────────┼─────────┼─────────┼─────────┼──────────────┤
│ @aws-sdk/credential-providers (dev)   │ 3.848.0 │ 3.857.0 │ 3.857.0 │ @stacksjs/ai │
└───────────────────────────────────────┴─────────┴─────────┴─────────┴──────────────┘
`

      runCommandSpy.mockResolvedValueOnce(mockBunOutput)

      const results = await (registryClient as any).runBunOutdatedForWorkspaces(['@stacksjs/ai'])

      expect(runCommandSpy).toHaveBeenCalledWith('bun', ['outdated', '--filter', '*'])
      expect(results).toHaveLength(2)
      expect(results[0]).toEqual({
        name: '@aws-sdk/client-bedrock-runtime',
        current: '3.848.0',
        update: '3.857.0',
        latest: '3.857.0',
        workspace: '@stacksjs/ai',
      })
      expect(results[1]).toEqual({
        name: '@aws-sdk/credential-providers',
        current: '3.848.0',
        update: '3.857.0',
        latest: '3.857.0',
        workspace: '@stacksjs/ai',
      })
    })

    it('should read catalog entries and leave out the root and unknown packages', async () => {
      runCommandSpy.mockResolvedValueOnce(`
| Package       | Current | Update | Latest | Workspace              |
| is-number     | 6.0.0   | 6.0.0  | 7.0.0  | root                   |
| is-odd (dev)  | 3.0.0   | 3.0.0  | 3.0.1  | catalog (@stacksjs/ai) |
| is-even       | 0.1.0   | 0.1.0  | 1.0.0  | fixture                |
`)

      const results = await (registryClient as any).runBunOutdatedForWorkspaces(['@stacksjs/ai'])

      expect(results).toEqual([
        { name: 'is-odd', current: '3.0.0', update: '3.0.0', latest: '3.0.1', workspace: '@stacksjs/ai' },
      ])
    })

    it('should handle bun outdated command failures gracefully', async () => {
      runCommandSpy.mockRejectedValueOnce(new Error('Command failed'))

      const results = await (registryClient as any).runBunOutdatedForWorkspaces(['@stacksjs/ai'])

      expect(results).toEqual([])
      expect(mockLogger.warn).toHaveBeenCalledWith('Failed to run bun outdated for the workspaces:', expect.any(Error))
    })

    it('should handle empty bun outdated output', async () => {
      runCommandSpy.mockResolvedValueOnce('')

      const results = await (registryClient as any).runBunOutdatedForWorkspaces(['@stacksjs/ai'])

      expect(results).toEqual([])
    })
  })

  describe('getWorkspaceOutdatedPackages', () => {
    it('should check all workspace packages and aggregate results', async () => {
      // Mock getWorkspaceNames to return test workspaces
      spyOn(registryClient as any, 'getWorkspaceNames').mockResolvedValue(['@stacksjs/ai', '@stacksjs/cloud'])

      const runSpy = spyOn(registryClient as any, 'runBunOutdatedForWorkspaces').mockResolvedValue([
        { name: '@aws-sdk/client-bedrock-runtime', current: '3.848.0', update: '3.857.0', latest: '3.857.0', workspace: '@stacksjs/ai' },
        { name: '@aws-sdk/client-s3', current: '3.850.0', update: '3.857.0', latest: '3.857.0', workspace: '@stacksjs/cloud' },
        { name: '@aws-sdk/client-cloudformation', current: '3.848.0', update: '3.857.0', latest: '3.857.0', workspace: '@stacksjs/cloud' },
      ])

      const results = await (registryClient as any).getWorkspaceOutdatedPackages()

      expect(runSpy).toHaveBeenCalledTimes(1)
      expect(results).toHaveLength(3)
      expect(results[0].workspace).toBe('@stacksjs/ai')
      expect(results[1].workspace).toBe('@stacksjs/cloud')
      expect(results[2].workspace).toBe('@stacksjs/cloud')
      expect(mockLogger.info).toHaveBeenCalledWith('Found 2 workspace packages to check')
      expect(mockLogger.info).toHaveBeenCalledWith('Found 3 outdated packages across workspaces')
    })

    it('should not run bun outdated for workspaces when there are none', async () => {
      spyOn(registryClient as any, 'getWorkspaceNames').mockResolvedValue([])
      spyOn(registryClient as any, 'findPackageJsonFiles').mockResolvedValue([])

      expect(await (registryClient as any).getWorkspaceOutdatedPackages()).toEqual([])
      expect(runCommandSpy).not.toHaveBeenCalled()
    })

    it('should keep checking manifests when bun outdated fails', async () => {
      spyOn(registryClient as any, 'getWorkspaceNames').mockResolvedValue(['@stacksjs/ai'])
      spyOn(registryClient as any, 'findPackageJsonFiles').mockResolvedValue([])
      runCommandSpy.mockRejectedValueOnce(new Error('Command failed'))

      expect(await (registryClient as any).getWorkspaceOutdatedPackages()).toEqual([])
      expect(mockLogger.info).toHaveBeenCalledWith('Checking 0 package.json files directly')
    })

    it('should handle getWorkspaceNames failure', async () => {
      spyOn(registryClient as any, 'getWorkspaceNames').mockRejectedValue(new Error('Failed to get workspace names'))

      const results = await (registryClient as any).getWorkspaceOutdatedPackages()

      expect(results).toEqual([])
      expect(mockLogger.warn).toHaveBeenCalledWith('Failed to check workspace packages:', expect.any(Error))
    })
  })

  // Owned recursive discovery and generated-directory exclusions are exercised
  // through the real public API in registry-owned-manifests.test.ts.

  describe('shouldSkipPackageDirectory', () => {
    it('should skip common directories', () => {
      const shouldSkip = shouldSkipPackageDirectory

      expect(shouldSkip('node_modules')).toBe(true)
      expect(shouldSkip('.git')).toBe(true)
      expect(shouldSkip('.next')).toBe(true)
      expect(shouldSkip('dist')).toBe(true)
      expect(shouldSkip('build')).toBe(true)
      expect(shouldSkip('coverage')).toBe(true)
      expect(shouldSkip('.cache')).toBe(true)
      expect(shouldSkip('.vscode')).toBe(true)
      expect(shouldSkip('.idea')).toBe(true)
    })

    it('should skip directories starting with dot', () => {
      const shouldSkip = shouldSkipPackageDirectory

      expect(shouldSkip('.env')).toBe(true)
      expect(shouldSkip('.custom')).toBe(true)
      expect(shouldSkip('.hidden')).toBe(true)
    })

    it('should not skip regular directories', () => {
      const shouldSkip = shouldSkipPackageDirectory

      expect(shouldSkip('src')).toBe(false)
      expect(shouldSkip('lib')).toBe(false)
      expect(shouldSkip('components')).toBe(false)
      expect(shouldSkip('utils')).toBe(false)
    })
  })
})
