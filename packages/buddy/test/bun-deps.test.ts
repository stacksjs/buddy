import type { BuddyConfig } from '../src/types'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as pantry from 'ts-pantry'
import { Buddy } from '../src/buddy'

// `mock.module` outlives the file that calls it, so the real one is put back.
const realPantry = { ...pantry }

// Mock the ts-pantry module to return our test dependencies
const mockResolveDependencyFile = mock(() => Promise.resolve({
  allDependencies: [
    {
      name: 'bun.sh',
      constraint: '1.0.0',
      version: '1.2.0',
      isOsSpecific: false,
    },
    {
      name: 'some-other-package',
      constraint: '^1.2.3',
      version: '1.2.3',
      isOsSpecific: false,
    },
  ],
  uniquePackages: ['bun.sh'],
  conflicts: {},
  osSpecificDeps: {},
}))

describe('Bun deps.yaml Update Tests', () => {
  let testDir: string
  let config: BuddyConfig

  beforeAll(async () => {
    // Create a temporary directory for testing
    testDir = await mkdtemp(join(tmpdir(), 'buddy-test-'))

    // Create a basic package.json file
    await writeFile(
      join(testDir, 'package.json'),
      JSON.stringify({
        name: 'test-project',
        version: '1.0.0',
        dependencies: {
          // Add some dummy dependencies to make bun happy
          typescript: '^5.0.0',
        },
      }, null, 2),
    )

    // Create an empty bun.lockb file
    await writeFile(join(testDir, 'bun.lockb'), '')

    // Create a basic deps.yaml file
    await writeFile(
      join(testDir, 'deps.yaml'),
      `dependencies:
  bun.sh: 1.0.0
  some-other-package: ^1.2.3
`,
    )

    // Create a basic buddy.config.ts file
    config = {
      // The scan under test is about dependency files, not advisories:
      // leaving security on makes it reach OSV over the network.
      security: { enabled: false },
      repository: {
        provider: 'github' as const,
        owner: 'test-owner',
        name: 'test-repo',
        baseBranch: 'main',
        token: 'test-token',
      },
      // @ts-expect-error - Using partial config for testing
      updates: {
        strategy: 'all',
        schedule: '0 0 * * *',
        autoMerge: false,
        autoApprove: false,
        maxConcurrentUpdates: 5,
        ignorePatterns: [],
        updateTypes: ['major', 'minor', 'patch'] as const,
        commitMessage: 'chore(deps): update {{name}} from {{currentVersion}} to {{newVersion}}',
        branchName: 'buddy/update-{{name}}-{{newVersion}}',
        prTitle: 'chore(deps): update {{name}} from {{currentVersion}} to {{newVersion}}',
        prBody: 'This PR updates {{name}} from {{currentVersion}} to {{newVersion}}.',
        labels: ['dependencies'],
        assignees: [],
        reviewers: [],
        requireCodeOwnerReviews: false,
        draft: false,
      },
    }
  })

  afterAll(async () => {
    mock.module('ts-pantry', () => realPantry)
    // Clean up
    await rm(testDir, { recursive: true, force: true })
  })

  beforeEach(() => {
    // Clear all mocks before each test
    mock.restore()
  })

  afterEach(() => {
    // Clear all mocks after each test
    mock.restore()
  })

  test('should include Bun update in file updates', async () => {
    // Mock the ts-pantry module
    mock.module('ts-pantry', () => ({
      resolveDependencyFile: mockResolveDependencyFile,
    }))

    // Create a test instance of Buddy
    const buddy = new Buddy(config, testDir)

    // Mock the registry client methods to avoid actual command execution
    const registryClient = buddy['context'].registry
    if (registryClient) {
      // Mock all the methods that getOutdatedPackages calls
      spyOn(registryClient as any, 'runBunOutdated').mockResolvedValue([])
      spyOn(registryClient as any, 'getWorkspaceOutdatedPackages').mockResolvedValue([])
      spyOn(registryClient as any, 'getPackageJsonOutdated').mockResolvedValue([])
      spyOn(registryClient, 'getComposerOutdatedPackages').mockResolvedValue([])
    }

    // Run a scan to get updates
    const scanResult = await buddy.scanForUpdates()

    // Check that we found updates from dependency files
    const depsYamlUpdate = scanResult.updates.find(update =>
      update.file.includes('deps.yaml') && update.name === 'bun.sh',
    )

    expect(depsYamlUpdate).toBeDefined()
    expect(depsYamlUpdate?.name).toBe('bun.sh')
    expect(depsYamlUpdate?.currentVersion).toBe('1.0.0')
    expect(depsYamlUpdate?.newVersion).toBe('1.2.0')
  })
})
