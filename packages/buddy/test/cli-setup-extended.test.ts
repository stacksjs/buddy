import { describe, expect, it } from 'bun:test'

describe('CLI Setup - Extended Tests', () => {
  describe('Unified Workflow Generation', () => {
    it('should generate unified workflow with different token configurations', async () => {
      const { generateUnifiedWorkflow } = await import('../src/setup')

      // Test with custom token
      const workflowWithCustomToken = generateUnifiedWorkflow(true)
      expect(workflowWithCustomToken).toContain('name: Buddy')
      expect(workflowWithCustomToken).toContain('pull_request:') // Rebase checkbox via PR edit event
      // Standard puts updates and the dashboard on one expression, so one
      // cron entry starts both jobs.
      expect(workflowWithCustomToken).toContain('cron: \'0 9 * * 1,3,5\'')
      expect(workflowWithCustomToken).toContain('BUDDY_TOKEN')

      // Test with default token
      const workflowWithDefaultToken = generateUnifiedWorkflow(false)
      expect(workflowWithDefaultToken).toContain('name: Buddy')
      expect(workflowWithDefaultToken).toContain('pull_request:') // Rebase checkbox via PR edit event
      expect(workflowWithDefaultToken).toContain('cron: \'0 9 * * 1,3,5\'')
      // eslint-disable-next-line no-template-curly-in-string
      expect(workflowWithDefaultToken).toContain('${{ secrets.GITHUB_TOKEN }}')
      // Should not use BUDDY_TOKEN in the actual token environment variable
      expect(workflowWithDefaultToken).not.toContain('secrets.BUDDY_TOKEN ||')
    })

    it('should include all required workflow jobs and elements', async () => {
      const { generateUnifiedWorkflow } = await import('../src/setup')

      const workflow = generateUnifiedWorkflow(true)

      // Check all jobs are present
      expect(workflow).toContain('determine-jobs:')
      expect(workflow).toContain('check:')
      expect(workflow).toContain('dependency-update:')
      expect(workflow).toContain('dashboard-update:')

      // Check workflow structure
      expect(workflow).toContain('workflow_dispatch:')
      expect(workflow).toContain('strategy:')
      expect(workflow).toContain('dry_run:')
      expect(workflow).toContain('packages:')
      expect(workflow).toContain('verbose:')
      expect(workflow).toContain('bunx @buddysh/buddy scan')
      expect(workflow).toContain('bunx @buddysh/buddy update')
      expect(workflow).toContain('bunx @buddysh/buddy update-check')
      expect(workflow).toContain('bunx @buddysh/buddy dashboard')
      // Without an input the configuration decides whether it is pinned.
      expect(workflow).toContain('PIN: ${{ github.event.inputs.pin }}\n')
      expect(workflow).toContain('elif [ "$PIN" = "false" ]; then')
      expect(workflow).toContain('permissions:')
      expect(workflow).toContain('contents: write')
      expect(workflow).toContain('pull-requests: write')
    })
  })

  describe('All Preset Types', () => {
    it('should return correct configuration for all preset types', async () => {
      const { getWorkflowPreset } = await import('../src/setup')

      // Standard preset
      const standard = getWorkflowPreset('standard')
      expect(standard.name).toBe('Standard Project')
      expect(standard.templates?.daily).toBe(true)
      expect(standard.templates?.weekly).toBe(true)
      expect(standard.templates?.monthly).toBe(true)

      // High frequency preset
      const highFreq = getWorkflowPreset('high-frequency')
      expect(highFreq.name).toBe('High Frequency Updates')
      expect(highFreq.custom).toBeDefined()
      expect(Array.isArray(highFreq.custom)).toBe(true)

      // Security preset
      const security = getWorkflowPreset('security')
      expect(security.name).toBe('Security Focused')
      expect(security.custom?.some(c => c.name === 'weekly-minor')).toBe(true)

      // Minimal preset
      const minimal = getWorkflowPreset('minimal')
      expect(minimal.name).toBe('Minimal Updates')
      expect(minimal.templates?.weekly).toBe(true)
      expect(minimal.templates?.monthly).toBe(true)

      // Testing preset
      const testing = getWorkflowPreset('testing')
      expect(testing.name).toBe('Development/Testing')
      expect(testing.schedules.updates).toBe('*/20 * * * *')
      expect(testing.dryRun).toBe(true)

      // Custom preset
      const custom = getWorkflowPreset('custom')
      expect(custom.name).toBe('Custom Configuration')
      expect(custom.templates).toEqual({})
      expect(custom.custom).toEqual([])

      // Unknown preset (should fallback to standard)
      const unknown = getWorkflowPreset('unknown-preset')
      expect(unknown.name).toBe('Standard Project')
    })
  })

  describe('Token Environment Variables', () => {
    it('should generate correct token environment variables in unified workflow', async () => {
      const { generateUnifiedWorkflow } = await import('../src/setup')

      // With custom token — GITHUB_TOKEN is always the built-in token,
      // BUDDY_TOKEN is passed separately for workflow file permissions
      const workflowWithCustom = generateUnifiedWorkflow(true)
      // eslint-disable-next-line no-template-curly-in-string
      expect(workflowWithCustom).toContain('GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}')
      // eslint-disable-next-line no-template-curly-in-string
      expect(workflowWithCustom).toContain('BUDDY_TOKEN: ${{ secrets.BUDDY_TOKEN }}')
      // Should NOT override GITHUB_TOKEN with BUDDY_TOKEN (that causes personal contribution pollution)
      expect(workflowWithCustom).not.toContain('BUDDY_TOKEN || secrets.GITHUB_TOKEN')

      // With default token only — same output (hasCustomToken no longer changes token env)
      const workflowWithDefault = generateUnifiedWorkflow(false)
      // eslint-disable-next-line no-template-curly-in-string
      expect(workflowWithDefault).toContain('GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}')
    })
  })

  describe('Workflow Structure Validation', () => {
    it('should generate valid YAML workflow structure', async () => {
      const { generateUnifiedWorkflow } = await import('../src/setup')

      const workflow = generateUnifiedWorkflow(true)
      expect(workflow).toContain('name: Buddy')
      expect(workflow).toContain('on:')
      expect(workflow).toContain('schedule:')
      expect(workflow).toContain('workflow_dispatch:')
      expect(workflow).toContain('env:')
      expect(workflow).toContain('permissions:')
      expect(workflow).toContain('jobs:')
      expect(workflow).toContain('runs-on: ubuntu-latest')
      expect(workflow).toContain('steps:')
    })

    it('should include proper GitHub Actions setup steps', async () => {
      const { generateUnifiedWorkflow } = await import('../src/setup')

      const workflow = generateUnifiedWorkflow(true)
      expect(workflow).toContain('uses: actions/checkout@v4')
      expect(workflow).toContain('uses: oven-sh/setup-bun@v2')
      expect(workflow).toContain('bun install')
      expect(workflow).toContain('fetch-depth: 0')
      expect(workflow).toContain('persist-credentials: true')
      expect(workflow).toContain('git config --global user.name')
      // TODO: Cache was removed from workflow optimization - no longer needed since each job sets up independently. Properly implement this in the future.
      // expect(workflow).toContain('uses: actions/cache/save@v4')
      // Note: cache/restore was removed from individual jobs to prevent bunx command not found errors
      // Should not contain build step since repos may not have build scripts
      expect(workflow).not.toContain('bun run build')
    })
  })

  describe('Configuration File Generation Logic', () => {
    it('should create valid configuration structure', () => {
      // Test the configuration structure that would be generated
      const repoInfo = { owner: 'test-owner', name: 'test-repo' }

      // Simulate the configuration content generation
      const configStructure = {
        repository: {
          owner: repoInfo.owner,
          name: repoInfo.name,
          provider: 'github' as const,
          token: undefined,
        },
        dashboard: {
          enabled: true,
          pin: false,
          title: 'Dependency Dashboard',
          issueNumber: undefined,
        },
        workflows: {
          enabled: true,
          outputDir: '.github/workflows',
          templates: {
            daily: true,
            weekly: true,
            monthly: true,
          },
          custom: [],
        },
        packages: {
          strategy: 'all',
          ignore: [],
        },
        verbose: false,
      }

      expect(configStructure.repository.owner).toBe('test-owner')
      expect(configStructure.repository.name).toBe('test-repo')
      expect(configStructure.repository.provider).toBe('github')
      expect(configStructure.dashboard.enabled).toBe(true)
      expect(configStructure.workflows.enabled).toBe(true)
      expect(configStructure.packages.strategy).toBe('all')
      expect(Array.isArray(configStructure.packages.ignore)).toBe(true)
    })
  })
})

describe('Unified Workflow - newer commands', () => {
  it('should give every CLI command a trigger', async () => {
    // A command with no workflow job is unreachable for anyone who just runs
    // `buddy setup` — the feature exists but nothing invokes it.
    const { generateUnifiedWorkflow } = await import('../src/setup')
    const workflow = generateUnifiedWorkflow(false)

    for (const command of ['gate', 'touch', 'post-merge', 'handle-issue', 'report'])
      expect(workflow).toContain(`bunx @buddysh/buddy ${command}`)
  })

  it('should guard post-merge on the merged flag', async () => {
    // `closed` also fires for a pull request somebody abandoned.
    const { generateUnifiedWorkflow } = await import('../src/setup')

    expect(generateUnifiedWorkflow(false)).toContain('github.event.pull_request.merged == true')
  })

  it('should parse as YAML with every job present', async () => {
    const { generateUnifiedWorkflow } = await import('../src/setup')
    const parsed = Bun.YAML.parse(generateUnifiedWorkflow(true)) as { jobs?: Record<string, unknown> }

    for (const job of ['gate', 'touch', 'post-merge', 'issue-links', 'report'])
      expect(parsed.jobs?.[job]).toBeTruthy()
  })

  it('should not override the workflow-level token in the new jobs', async () => {
    // GITHUB_TOKEN is primary for bot attribution; BUDDY_TOKEN rides
    // alongside it for elevated scopes. The `||` pattern breaks that.
    const { generateUnifiedWorkflow } = await import('../src/setup')

    expect(generateUnifiedWorkflow(true)).not.toContain('BUDDY_TOKEN || secrets.GITHUB_TOKEN')
  })
})
