import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

describe('CLI Setup - Non-Interactive Mode', () => {
  let testDir: string
  let originalCwd: string

  beforeEach(async () => {
    // Create a temporary directory for each test
    testDir = await fs.mkdtemp(join(tmpdir(), 'buddy-test-'))
    originalCwd = process.cwd()
    process.chdir(testDir)

    // Create a mock Git repository structure
    await fs.mkdir('.git', { recursive: true })
    await fs.writeFile('.git/config', `[core]
  repositoryformatversion = 0
  filemode = true
  bare = false
  logallrefupdates = true
[remote "origin"]
  url = https://github.com/test-org/test-repo.git
  fetch = +refs/heads/*:refs/remotes/origin/*
[branch "main"]
  remote = origin
  merge = refs/heads/main`)

    // Create package.json for project detection
    await fs.writeFile('package.json', JSON.stringify({
      name: 'test-project',
      version: '1.0.0',
      scripts: {
        test: 'bun test',
      },
    }, null, 2))
  })

  afterEach(async () => {
    process.chdir(originalCwd)
    await fs.rm(testDir, { recursive: true, force: true })
  })

  describe('Workflow Generation Functions', () => {
    it('should generate the update schedule the preset asks for', async () => {
      const { generateUnifiedWorkflow } = await import('../src/setup')

      const workflow = generateUnifiedWorkflow(false)

      expect(workflow).toContain('name: Buddy')
      expect(workflow).toContain('cron: \'0 9 * * 1,3,5\'')
      expect(workflow).toContain('default: true') // dry_run default
      expect(workflow).toContain('dependency-update:') // job name
      expect(workflow).toContain('fetch-depth: 0')
      expect(workflow).toContain('persist-credentials: true')
      expect(workflow).toContain('actions: write')
      expect(workflow).toContain('Configure Git')
      expect(workflow).toContain('Setup PHP and Composer')
      expect(workflow).toContain('Display update configuration')
      expect(workflow).toContain('Run Buddy dependency updates')
      expect(workflow).toContain('Dry run notification')
      expect(workflow).toContain('Create update summary')
    })

    it('should generate update workflow with custom token environment', async () => {
      const { generateUnifiedWorkflow } = await import('../src/setup')

      const workflow = generateUnifiedWorkflow(true)

      // GITHUB_TOKEN is always the built-in token; BUDDY_TOKEN is separate
      // eslint-disable-next-line no-template-curly-in-string
      expect(workflow).toContain('GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}')
      // eslint-disable-next-line no-template-curly-in-string
      expect(workflow).toContain('BUDDY_TOKEN: ${{ secrets.BUDDY_TOKEN }}')
      expect(workflow).toContain('BUDDY_TOKEN (a PAT with \'repo\' and \'workflow\' scopes)')
      expect(workflow).toContain('Create one at: https://github.com/settings/tokens')
    })

    it('should generate update workflow with default token environment', async () => {
      const { generateUnifiedWorkflow } = await import('../src/setup')

      const workflow = generateUnifiedWorkflow(false)

      // eslint-disable-next-line no-template-curly-in-string
      expect(workflow).toContain('${{ secrets.GITHUB_TOKEN }}')
      // Note: The workflow contains BUDDY_TOKEN in comments, which is expected
      // eslint-disable-next-line no-template-curly-in-string
      expect(workflow).toContain('GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}')
    })

    it('should generate buddy-check workflow with correct name and schedule', async () => {
      const { generateUnifiedWorkflow } = await import('../src/setup')

      const workflow = generateUnifiedWorkflow(false)

      expect(workflow).toContain('name: Buddy')
      expect(workflow).toContain('pull_request:') // Rebase checkbox triggers instantly via PR edit event
      expect(workflow).toContain('check:') // job name
      expect(workflow).toContain('bunx @buddysh/buddy update-check')
    })

    it('should generate all core workflows', async () => {
      const { generateCoreWorkflows, getWorkflowPreset } = await import('../src/setup')
      const { Logger } = await import('../src/utils/logger')

      const repoInfo = { owner: 'test-org', name: 'test-repo' }
      const preset = getWorkflowPreset('standard')
      const logger = Logger.quiet()

      await generateCoreWorkflows(preset, repoInfo, false, logger)

      // Check that the unified workflow file was created
      const unifiedExists = await fs.access('.github/workflows/buddy.yml').then(() => true).catch(() => false)

      // Check that the old individual files do not exist
      const dashboardExists = await fs.access('.github/workflows/buddy-dashboard.yml').then(() => true).catch(() => false)
      const checkExists = await fs.access('.github/workflows/buddy-check.yml').then(() => true).catch(() => false)
      const updateExists = await fs.access('.github/workflows/buddy-update.yml').then(() => true).catch(() => false)

      expect(unifiedExists).toBe(true)
      expect(dashboardExists).toBe(false)
      expect(checkExists).toBe(false)
      expect(updateExists).toBe(false)

      // Verify content of the unified workflow file
      const unifiedContent = await fs.readFile('.github/workflows/buddy.yml', 'utf-8')

      expect(unifiedContent).toContain('name: Buddy')
      expect(unifiedContent).toContain('check:') // check job
      expect(unifiedContent).toContain('dependency-update:') // dependency update job
      expect(unifiedContent).toContain('dashboard-update:') // dashboard update job
    })
  })

  describe('Preset Configuration', () => {
    it('should return all preset configurations correctly', async () => {
      const { getWorkflowPreset } = await import('../src/setup')

      const standard = getWorkflowPreset('standard')
      expect(standard.name).toBe('Standard Project')
      expect(standard.description).toContain('Daily patch updates')

      const highFreq = getWorkflowPreset('high-frequency')
      expect(highFreq.name).toBe('High Frequency Updates')
      expect(highFreq.description).toContain('4 times per day')

      const security = getWorkflowPreset('security')
      expect(security.name).toBe('Security Focused')
      expect(security.description).toContain('security-first')

      const minimal = getWorkflowPreset('minimal')
      expect(minimal.name).toBe('Minimal Updates')
      expect(minimal.description).toContain('Weekly')

      const testing = getWorkflowPreset('testing')
      expect(testing.name).toBe('Development/Testing')
      expect(testing.description).toContain('dry run every 20 minutes')
    })
  })

  describe('Configuration File Generation', () => {
    it('should generate TypeScript config file with correct structure', async () => {
      const { generateConfigFile } = await import('../src/setup')

      const repoInfo = { owner: 'test-org', name: 'test-repo' }
      await generateConfigFile(repoInfo, false)

      const configExists = await fs.access('buddy.config.ts').then(() => true).catch(() => false)
      expect(configExists).toBe(true)

      const configContent = await fs.readFile('buddy.config.ts', 'utf-8')
      expect(configContent).toContain('import type { BuddyConfig }')
      expect(configContent).toContain('const config: BuddyConfig')
      expect(configContent).toContain('export default config')
      expect(configContent).toContain('owner: \'test-org\'')
      expect(configContent).toContain('name: \'test-repo\'')
      expect(configContent).toContain('provider: \'github\'')
    })

    it('should generate config file with custom token comments', async () => {
      const { generateConfigFile } = await import('../src/setup')

      const repoInfo = { owner: 'test-org', name: 'test-repo' }
      await generateConfigFile(repoInfo, true)

      const configContent = await fs.readFile('buddy.config.ts', 'utf-8')
      expect(configContent).toContain('// token: process.env.BUDDY_TOKEN,')
    })

    it('should generate config file with default token comments', async () => {
      const { generateConfigFile } = await import('../src/setup')

      const repoInfo = { owner: 'test-org', name: 'test-repo' }
      await generateConfigFile(repoInfo, false)

      const configContent = await fs.readFile('buddy.config.ts', 'utf-8')
      expect(configContent).toContain('// Uses GITHUB_TOKEN by default')
    })
  })

  describe('Repository Detection', () => {
    it('should detect repository information from git config', async () => {
      const { detectRepository } = await import('../src/setup')

      // Since detectRepository uses git command, we test that it doesn't throw
      // The actual parsing logic is tested separately with mock data
      const repoInfo = await detectRepository()

      // In test environment without proper git setup, this may return null
      // but should not throw an error
      expect(repoInfo === null || typeof repoInfo === 'object').toBe(true)

      if (repoInfo) {
        expect(typeof repoInfo.owner).toBe('string')
        expect(typeof repoInfo.name).toBe('string')
      }
    })

    it('should handle missing git repository gracefully', async () => {
      // Remove git directory to simulate non-git environment
      await fs.rm('.git', { recursive: true, force: true })

      const { detectRepository } = await import('../src/setup')
      const repoInfo = await detectRepository()

      expect(repoInfo).toBeNull()
    })
  })

  describe('Progress Tracking', () => {
    it('should create progress tracker with correct total steps', async () => {
      const { createProgressTracker } = await import('../src/setup')

      const progress = createProgressTracker(10)

      expect(progress.totalSteps).toBe(10)
      expect(progress.currentStep).toBe(0)
      expect(progress.stepName).toBe('Initializing')
      expect(Array.isArray(progress.completed)).toBe(true)
    })

    it('should update progress correctly', async () => {
      const { createProgressTracker, updateProgress } = await import('../src/setup')

      const progress = createProgressTracker(5)
      updateProgress(progress, 'Test Step', true) // Mark previous step as completed

      expect(progress.currentStep).toBe(1)
      expect(progress.stepName).toBe('Test Step')
      expect(Array.isArray(progress.completed)).toBe(true)
      expect(progress.completed.length).toBeGreaterThan(0)
    })

    it('should handle progress display without errors', async () => {
      const { createProgressTracker, updateProgress, displayProgress } = await import('../src/setup')

      const progress = createProgressTracker(10)

      // Test initial state
      expect(() => displayProgress(progress)).not.toThrow()

      // Test after update
      updateProgress(progress, 'Test Step')
      expect(() => displayProgress(progress)).not.toThrow()

      // Test edge case where currentStep equals totalSteps
      progress.currentStep = progress.totalSteps
      expect(() => displayProgress(progress)).not.toThrow()

      // Test edge case where currentStep exceeds totalSteps
      progress.currentStep = progress.totalSteps + 1
      expect(() => displayProgress(progress)).not.toThrow()
    })
  })

  describe('Token Setup Configuration', () => {
    it('should handle different token setup modes', async () => {
      const { confirmTokenSetup } = await import('../src/setup')

      // Note: This function uses prompts, so we'd need to mock it for non-interactive testing
      // For now, we test that the function exists and can be imported
      expect(typeof confirmTokenSetup).toBe('function')
    })
  })

  describe('Validation Functions', () => {
    it('should validate workflow generation', async () => {
      const { validateWorkflowGeneration } = await import('../src/setup')

      const validWorkflow = `
name: Test Workflow
on:
  push:
    branches: [main]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: bunx @buddysh/buddy scan
permissions:
  contents: read
`

      const result = await validateWorkflowGeneration(validWorkflow)
      expect(result.success).toBe(true)
      expect(result.errors).toHaveLength(0)
    })

    it('should detect missing workflow fields', async () => {
      const { validateWorkflowGeneration } = await import('../src/setup')

      const invalidWorkflow = `
# Missing required fields
steps:
  - run: echo "test"
`

      const result = await validateWorkflowGeneration(invalidWorkflow)
      expect(result.success).toBe(false)
      expect(result.errors.length).toBeGreaterThan(0)
    })

    it('failure case - reads the workflow rather than looking for words in it', async () => {
      const { validatePipelineFile } = await import('../src/setup')
      const check = (content: string, file = '.github/workflows/buddy.yml') => validatePipelineFile(file, content).then(({ errors }) => errors.join('\n'))
      const job = '\n    runs-on: x\n    steps:\n      - run: bunx @buddysh/buddy scan'

      expect(await check(`name: a: b\non: push\njobs:\n  a:${job}`)).toContain('not valid YAML')
      expect(await check(`# name: on: jobs:\nname: x\non: push\n# bunx @buddysh/buddy`)).toContain('"jobs"')
      expect(await check(`name: x\non: push\njobs:\n  a:\n    needs: setup${job}`)).toContain('needs "setup"')
      expect(await check('a: [', '.gitlab/buddy.yml')).toContain('.gitlab/buddy.yml is not valid YAML')
      expect(await check('include:\n  - local: .gitlab/buddy.yml', '.gitlab-ci.yml')).toBe('')
    })

    it('should validate repository access', async () => {
      const { validateRepositoryAccess } = await import('../src/setup')

      // Stubbed rather than live: this used to call api.github.com for a
      // repository that does not exist, so the assertions passed on whatever
      // the network happened to return — and failed outright when it returned
      // nothing.
      const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async () => new Response(
        JSON.stringify({
          archived: false,
          private: false,
          has_issues: true,
          permissions: { push: true },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as any)

      try {
        const repoInfo = { owner: 'test-org', name: 'test-repo' }
        const result = await validateRepositoryAccess(repoInfo)

        expect(result).toBeDefined()
        expect(result.success).toBe(true)
        expect(Array.isArray(result.errors)).toBe(true)
        expect(Array.isArray(result.warnings)).toBe(true)
        expect(Array.isArray(result.suggestions)).toBe(true)
        expect(fetchSpy).toHaveBeenCalled()
      }
      finally {
        fetchSpy.mockRestore()
      }
    })

    it('should report a missing repository as an error', async () => {
      const { validateRepositoryAccess } = await import('../src/setup')

      const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async () =>
        new Response('{}', { status: 404 })) as any)

      try {
        const result = await validateRepositoryAccess({ owner: 'test-org', name: 'nope' })

        expect(result.success).toBe(false)
        expect(result.errors.join(' ')).toMatch(/not found/i)
      }
      finally {
        fetchSpy.mockRestore()
      }
    })
  })

  describe('Project Analysis', () => {
    it('should analyze project structure correctly', async () => {
      const { analyzeProject } = await import('../src/setup')

      // Create additional files to test detection
      await fs.writeFile('bun.lockb', '')
      await fs.writeFile('composer.json', '{}')
      await fs.mkdir('.github/workflows', { recursive: true })
      await fs.writeFile('.github/workflows/ci.yml', 'name: CI\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest')

      const analysis = await analyzeProject()

      expect(analysis).toBeDefined()
      expect(typeof analysis.type).toBe('string')
      expect(typeof analysis.packageManager).toBe('string')
      expect(typeof analysis.hasLockFile).toBe('boolean')
      expect(typeof analysis.hasDependencyFiles).toBe('boolean')
      expect(typeof analysis.hasGitHubActions).toBe('boolean')
      expect(typeof analysis.recommendedPreset).toBe('string')
      expect(Array.isArray(analysis.recommendations)).toBe(true)
    })
  })

  describe('Preflight Checks', () => {
    it('should run preflight checks without errors', async () => {
      const { runPreflightChecks } = await import('../src/setup')

      const result = await runPreflightChecks()

      expect(result).toBeDefined()
      expect(typeof result.success).toBe('boolean')
      expect(Array.isArray(result.errors)).toBe(true)
      expect(Array.isArray(result.warnings)).toBe(true)
      expect(Array.isArray(result.suggestions)).toBe(true)
    })
  })

  describe('Final Instructions Display', () => {
    it('should display final instructions without errors', async () => {
      const { showFinalInstructions } = await import('../src/setup')

      const repoInfo = { owner: 'test-org', name: 'test-repo' }

      // Should not throw when called
      expect(() => showFinalInstructions(repoInfo, false)).not.toThrow()
      expect(() => showFinalInstructions(repoInfo, true)).not.toThrow()
    })
  })

  describe('IgnorePaths Configuration', () => {
    it('should generate config file with ignorePaths examples', async () => {
      const { generateConfigFile } = await import('../src/setup')

      const repoInfo = { owner: 'test-org', name: 'test-repo' }
      await generateConfigFile(repoInfo, false)

      const configContent = await fs.readFile('buddy.config.ts', 'utf-8')
      expect(configContent).toContain('ignorePaths: [')
      expect(configContent).toContain('// Add file/directory paths to ignore using glob patterns')
      expect(configContent).toContain('// Example: \'packages/test-*/**\', \'**/*test-envs/**\', \'apps/legacy/**\'')
    })

    it('should handle config with ignorePaths in TypeScript format', async () => {
      const { generateConfigFile } = await import('../src/setup')

      const repoInfo = { owner: 'test-org', name: 'test-repo' }
      await generateConfigFile(repoInfo, true)

      // Verify the generated config includes ignorePaths
      const configExists = await fs.access('buddy.config.ts').then(() => true).catch(() => false)
      expect(configExists).toBe(true)

      const configContent = await fs.readFile('buddy.config.ts', 'utf-8')
      expect(configContent).toContain('ignorePaths')
      expect(configContent).toContain('BuddyConfig')
    })
  })
})
