import type { BuddyConfig } from '../src/types'
import type { MigrationResult } from '../src/setup'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { validateConfig } from '../src/config-validation'
import { evaluateAutoMergeForUpdates } from '../src/pr/auto-merge'
import { ConfigurationMigrator, generateConfigFile, getWorkflowPreset, toMigratedConfig } from '../src/setup'

describe('Configuration Migration & Import System', () => {
  let migrator: ConfigurationMigrator
  let testDir: string
  let originalCwd: string

  beforeEach(() => {
    // Create a temporary directory for each test
    testDir = fs.mkdtempSync(join(tmpdir(), 'buddy-config-test-'))
    originalCwd = process.cwd()
    process.chdir(testDir)

    migrator = new ConfigurationMigrator()
  })

  afterEach(() => {
    // Always restore cwd first, before any cleanup
    try {
      process.chdir(originalCwd)
    }
    catch {
      // If we can't change back, try a safe directory
      try {
        process.chdir(tmpdir())
      }
      catch {
        process.chdir('/')
      }
    }

    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true })
    }
  })

  describe('Tool Detection', () => {
    it('should detect Renovate configuration files', async () => {
      // Create test renovate.json
      fs.writeFileSync(join(testDir, 'renovate.json'), JSON.stringify({
        schedule: ['before 6am'],
        automerge: true,
      }))

      const tools = await migrator.detectExistingTools()

      expect(tools).toHaveLength(1)
      expect(tools[0].name).toBe('renovate')
      expect(tools[0].configFile).toBe('renovate.json')
      expect(tools[0].active).toBe(true)
    })

    it('should detect Dependabot configuration files', async () => {
      // Create test dependabot.yml
      fs.mkdirSync(join(testDir, '.github'), { recursive: true })
      fs.writeFileSync(join(testDir, '.github/dependabot.yml'), `
version: 2
updates:
  - package-ecosystem: "npm"
    directory: "/"
    schedule:
      interval: "daily"
`)

      const tools = await migrator.detectExistingTools()

      expect(tools).toHaveLength(1)
      expect(tools[0].name).toBe('dependabot')
      expect(tools[0].configFile).toBe('.github/dependabot.yml')
      expect(tools[0].active).toBe(true)
    })

    it('should detect renovate config in package.json', async () => {
      // Create test package.json with renovate config
      fs.writeFileSync(join(testDir, 'test-package.json'), JSON.stringify({
        name: 'test-package',
        renovate: {
          schedule: ['every weekend'],
          automerge: false,
        },
      }))

      // Mock the file detection to look for our test file
      const originalExistsSync = fs.existsSync
      const existsSpy = spyOn(fs, 'existsSync')
      existsSpy.mockImplementation((path) => {
        if (path === 'package.json')
          return true
        return originalExistsSync(path)
      })

      const originalReadFileSync = fs.readFileSync
      const readSpy = spyOn(fs, 'readFileSync')
      readSpy.mockImplementation((...args: any[]): any => {
        const [path, encoding] = args
        if (path === 'package.json') {
          return originalReadFileSync(join(testDir, 'test-package.json'), encoding)
        }
        return originalReadFileSync(path, encoding)
      })

      const tools = await migrator.detectExistingTools()

      expect(tools).toHaveLength(1)
      expect(tools[0].name).toBe('renovate')
      expect(tools[0].configFile).toBe('package.json')

      // Clean up spies
      existsSpy.mockRestore()
      readSpy.mockRestore()
    })

    it('should detect multiple configuration tools', async () => {
      // Create both renovate and dependabot configs
      fs.writeFileSync(join(testDir, 'renovate.json'), JSON.stringify({ schedule: ['before 6am'] }))
      fs.mkdirSync(join(testDir, '.github'), { recursive: true })
      fs.writeFileSync(join(testDir, '.github/dependabot.yml'), 'version: 2\nupdates: []')

      const tools = await migrator.detectExistingTools()

      expect(tools).toHaveLength(2)
      const renovateTools = tools.filter(t => t.name === 'renovate')
      const dependabotTools = tools.filter(t => t.name === 'dependabot')
      expect(renovateTools).toHaveLength(1)
      expect(dependabotTools).toHaveLength(1)
    })

    it('should return empty array when no tools detected', async () => {
      const tools = await migrator.detectExistingTools()
      expect(tools).toHaveLength(0)
    })
  })

  describe('Renovate Migration', () => {
    it('should migrate basic Renovate configuration', async () => {
      const renovateConfig = {
        schedule: ['before 6am'],
        automerge: true,
        automergeStrategy: 'squash',
        ignoreDeps: ['@types/node'],
        assignees: ['team-lead'],
        reviewers: ['senior-dev'],
      }

      fs.writeFileSync(join(testDir, 'renovate.json'), JSON.stringify(renovateConfig))

      const result = await migrator.migrateFromRenovate('renovate.json')

      expect(result.source).toBe('renovate')
      expect(result.configFound).toBe(true)
      expect(result.confidence).toBe('high')
      expect(result.migratedSettings.schedule).toEqual({ preset: 'high-frequency' })
      expect(result.migratedSettings.ignore).toEqual(['@types/node'])
      expect(result.migratedSettings.autoMerge).toEqual({
        enabled: true,
        strategy: 'squash',
      })
      expect(result.migratedSettings.assignees).toEqual(['team-lead'])
      expect(result.migratedSettings.reviewers).toEqual(['senior-dev'])
    })

    it('should migrate Renovate package rules', async () => {
      const renovateConfig = {
        packageRules: [
          {
            groupName: 'React ecosystem',
            matchPackagePatterns: ['react*', '@types/react*'],
            updateTypes: ['minor', 'patch'],
          },
          {
            enabled: false,
            matchPackageNames: ['typescript', '@types/node'],
          },
        ],
      }

      fs.writeFileSync(join(testDir, 'renovate.json'), JSON.stringify(renovateConfig))

      const result = await migrator.migrateFromRenovate('renovate.json')

      expect(result.migratedSettings.packages).toBeDefined()

      // Rules migrate as rules. The old path flattened them into legacy
      // groups, which cannot express `matchUpdateTypes` — so a rule scoped to
      // minor and patch silently became one that also matched majors.
      expect(result.migratedSettings.packages!.rules).toHaveLength(1)
      expect(result.migratedSettings.packages!.rules[0]).toEqual({
        matchPackages: ['react*', '@types/react*'],
        matchUpdateTypes: ['minor', 'patch'],
        groupName: 'React ecosystem',
      })

      // `enabled: false` on a name-only rule is how Renovate spells "ignore",
      // and it reads better in buddy's own ignore list.
      expect(result.migratedSettings.packages!.ignore).toEqual(['typescript', '@types/node'])
    })

    it('keeps a pattern as a rule, since the ignore list holds exact names', async () => {
      fs.writeFileSync(join(testDir, 'renovate.json'), JSON.stringify({
        packageRules: [
          { matchPackageNames: ['*'], enabled: false },
          { matchPackageNames: ['left-pad'], enabled: false },
          { matchPackageNames: ['react'], enabled: true },
          { matchPackageNames: ['vue'], enabled: false },
        ],
      }))
      const { migratedSettings } = await migrator.migrateFromRenovate('renovate.json')

      // `left-pad` stays in line too: a later rule turns something back on.
      expect(migratedSettings.packages).toEqual({
        rules: [
          { matchPackages: ['*'], enabled: false },
          { matchPackages: ['left-pad'], enabled: false },
          { matchPackages: ['react'], enabled: true },
        ],
        ignore: ['vue'],
      })
    })

    it('success case - carries over what is set outside of packageRules', async () => {
      fs.writeFileSync(join(testDir, 'renovate.json'), JSON.stringify({
        minimumReleaseAge: '3 days',
        ignorePaths: ['**/fixtures/**'],
        prHourlyLimit: 2,
        baseBranches: ['develop'],
        major: { enabled: false },
        npm: { addLabels: ['js'] },
        packageRules: [{ matchPackageNames: ['react'], matchCurrentVersion: '!/^0/', automerge: true }],
      }))
      const migrated = toMigratedConfig([await migrator.migrateFromRenovate('renovate.json')])
      await generateConfigFile({ owner: 'o', name: 'r' }, false, getWorkflowPreset('standard'), { migrated })
      const config = (await import(join(testDir, 'buddy.config.ts'))).default as BuddyConfig

      expect(validateConfig(config)).toEqual([])
      expect(config).toMatchObject({
        repository: { baseBranch: 'develop' },
        maxPRsPerRun: 2,
        packages: {
          minimumReleaseAge: 4320,
          ignorePaths: ['**/fixtures/**'],
          rules: [
            { matchUpdateTypes: ['major'], enabled: false },
            { matchEcosystems: ['npm'], labels: ['js'] },
            { matchPackages: ['react'], matchCurrentVersion: '>=1.0.0', autoMerge: true },
          ],
        },
      })
    })

    it('failure case - names every setting it could not carry over', async () => {
      fs.writeFileSync(join(testDir, 'renovate.json'), JSON.stringify({
        $schema: 'https://docs.renovatebot.com/renovate-schema.json',
        prConcurrentLimit: 5,
        rangeStrategy: 'pin',
        lockFileMaintenance: { enabled: true },
        baseBranches: ['main', 'next'],
        packageRules: [{ matchPackageNames: ['react'], rangeStrategy: 'bump', enabled: true }],
      }))
      const { incompatibleFeatures } = await migrator.migrateFromRenovate('renovate.json')

      expect(incompatibleFeatures.map(note => note.split(':')[0])).toEqual([
        'packageRules[0]',
        'baseBranches',
        'prConcurrentLimit',
        'rangeStrategy',
        'lockFileMaintenance',
      ])
    })

    it.each([
      ['on the first day of the month', 'minimal'],
      ['every 12 months on the first day of the month', 'minimal'],
      ['* * * * 1', 'minimal'],
      ['* 0-5 * * *', 'standard'],
      ['after 10pm every weekday', 'standard'],
    ])('success case - %s becomes the %s preset', async (schedule, preset) => {
      fs.writeFileSync(join(testDir, 'renovate.json'), JSON.stringify({ schedule: [schedule] }))
      const { migratedSettings, warnings } = await migrator.migrateFromRenovate('renovate.json')

      expect(migratedSettings.schedule).toEqual({ preset })
      expect(warnings[0]).toContain(schedule)
    })

    it('should detect incompatible features', async () => {
      const renovateConfig = {
        extends: ['config:base'],
        regexManagers: [
          {
            fileMatch: ['Dockerfile'],
            matchStrings: ['ENV VERSION=(?<currentValue>.*?)\\n'],
          },
        ],
      }

      fs.writeFileSync(join(testDir, 'renovate.json'), JSON.stringify(renovateConfig))

      const result = await migrator.migrateFromRenovate('renovate.json')

      expect(result.incompatibleFeatures).toHaveLength(2)
      expect(result.incompatibleFeatures).toContain('extends: Renovate preset extensions not directly supported')
      expect(result.incompatibleFeatures).toContain('regexManagers: Custom regex managers not supported')
      expect(result.confidence).toBe('low')
    })

    it('should migrate from package.json renovate config', async () => {
      const packageJson = {
        name: 'test-package',
        renovate: {
          schedule: ['every weekend'],
          automerge: false,
          ignoreDeps: ['legacy-package'],
        },
      }

      fs.writeFileSync(join(testDir, 'test-package.json'), JSON.stringify(packageJson))

      // Mock fs to redirect package.json reads to our test file
      const originalReadFileSync = fs.readFileSync
      const readSpy = spyOn(fs, 'readFileSync')
      readSpy.mockImplementation((...args: any[]): any => {
        const [path, encoding] = args
        if (path === 'package.json') {
          return originalReadFileSync(join(testDir, 'test-package.json'), encoding)
        }
        return originalReadFileSync(path, encoding)
      })

      const result = await migrator.migrateFromRenovate('package.json')

      expect(result.configFound).toBe(true)
      expect(result.migratedSettings.schedule).toEqual({ preset: 'minimal' })
      expect(result.migratedSettings.autoMerge).toEqual({
        enabled: false,
        strategy: 'squash',
      })
      expect(result.migratedSettings.ignore).toEqual(['legacy-package'])

      // Clean up spy
      readSpy.mockRestore()
    })

    it('should handle parsing errors gracefully', async () => {
      fs.writeFileSync(join(testDir, 'renovate.json'), 'invalid json{')

      const result = await migrator.migrateFromRenovate('renovate.json')

      expect(result.configFound).toBe(false)
      expect(result.warnings).toHaveLength(1)
      expect(result.warnings[0]).toContain('Failed to parse Renovate config')
    })
  })

  describe('writing the config', () => {
    const repository = { owner: 'o', name: 'r' }

    it('success case - carries migrated settings into it', async () => {
      fs.writeFileSync(join(testDir, 'renovate.json'), `{
        // Renovate allows comments
        "schedule": ["every weekend"],
        "labels": ["deps"],
        "reviewers": ["octocat", "team:core"],
        "ignoreDeps": ["left-pad"],
        "automerge": true,
        "automergeStrategy": "merge-commit",
        "packageRules": [
          { "matchPackageNames": ["react"], "matchUpdateTypes": ["major"], "enabled": false },
          { "matchPackageNames": ["it's-odd"], "enabled": false },
        ],
      }`)
      const migrated = toMigratedConfig([await migrator.migrateFromRenovate('renovate.json')])
      await generateConfigFile(repository, false, getWorkflowPreset('security'), { migrated })
      const config = (await import(join(testDir, 'buddy.config.ts'))).default as BuddyConfig

      expect(validateConfig(config)).toEqual([])
      expect(migrated?.preset).toBe('minimal')
      expect(config.packages?.ignore).toEqual(['left-pad', 'it\'s-odd'])
      expect(config.packages?.rules).toEqual([{ matchPackages: ['react'], matchUpdateTypes: ['major'], enabled: false }])
      expect(config.pullRequest).toEqual({
        autoMerge: { enabled: true, strategy: 'merge', conditions: ['all'] },
        labels: ['deps'],
        reviewers: ['octocat'],
        teamReviewers: ['core'],
      })
    })

    it('success case - a tool that turned auto-merge off outranks the preset', async () => {
      fs.writeFileSync(join(testDir, 'renovate.json'), '{ "automerge": false }')
      const migrated = toMigratedConfig([await migrator.migrateFromRenovate('renovate.json')])

      expect(migrated?.pullRequest.autoMerge?.enabled).toBe(false)
    })

    it('success case - a rule that merges on its own still does', async () => {
      fs.writeFileSync(join(testDir, 'renovate.json'), '{ "automerge": false, "packageRules": [{ "matchPackageNames": ["left-pad"], "automerge": true }] }')
      const migrated = toMigratedConfig([await migrator.migrateFromRenovate('renovate.json')])!
      const { pullRequest } = migrated
      const packages = { strategy: 'all' as const, ...migrated.packages }
      const update = { currentVersion: '1.0.0', newVersion: '1.0.1', updateType: 'patch', dependencyType: 'dependencies', file: 'package.json' } as const

      expect(validateConfig({ pullRequest, packages })).toEqual([])
      expect(evaluateAutoMergeForUpdates([{ ...update, name: 'left-pad' }], [], { pullRequest, packages }).eligible).toBe(true)
      expect(evaluateAutoMergeForUpdates([{ ...update, name: 'react' }], [], { pullRequest, packages }).eligible).toBe(false)
    })

    it('failure case - nothing is migrated from a file that cannot be read', async () => {
      fs.writeFileSync(join(testDir, 'renovate.json'), '{ nope')

      expect(toMigratedConfig([await migrator.migrateFromRenovate('renovate.json')])).toBeUndefined()
    })

    it.each(['buddy.config.ts', '.config/buddy.json', 'config/buddy-bot.ts'])('failure case - keeps an existing %s', async (file) => {
      fs.mkdirSync(dirname(join(testDir, file)), { recursive: true })
      fs.writeFileSync(join(testDir, file), 'mine')

      expect(await generateConfigFile(repository, false)).toBe(false)
      expect(fs.readFileSync(join(testDir, file), 'utf8')).toBe('mine')
      expect(fs.existsSync(join(testDir, 'buddy.config.ts'))).toBe(file === 'buddy.config.ts')
    })

    it('success case - replaces an existing config where it is, when asked to', async () => {
      fs.mkdirSync(join(testDir, 'config'))
      fs.writeFileSync(join(testDir, 'config/buddy.ts'), 'mine')

      expect(await generateConfigFile(repository, false, undefined, { overwrite: true })).toBe(true)
      expect(fs.readFileSync(join(testDir, 'config/buddy.ts'), 'utf8')).toContain('owner: \'o\'')
    })
  })

  describe('Dependabot Migration', () => {
    it('should migrate basic Dependabot configuration', async () => {
      const dependabotYml = `
version: 2
updates:
  - package-ecosystem: "npm"
    directory: "/"
    schedule:
      interval: "weekly"
    ignore:
      - dependency-name: "@types/node"
      - dependency-name: "typescript"
`

      fs.mkdirSync(join(testDir, '.github'), { recursive: true })
      fs.writeFileSync(join(testDir, '.github/dependabot.yml'), dependabotYml)

      const result = await migrator.migrateFromDependabot('.github/dependabot.yml')

      expect(result.source).toBe('dependabot')
      expect(result.configFound).toBe(true)
      expect(result.migratedSettings.schedule).toEqual({ preset: 'standard' })
      expect(result.migratedSettings.ignore).toContain('@types/node')
      expect(result.migratedSettings.ignore).toContain('typescript')
    })

    it('reads each update block for what it says', async () => {
      fs.mkdirSync(join(testDir, '.github'), { recursive: true })
      fs.writeFileSync(join(testDir, '.github/dependabot.yml'), `
version: 2
updates:
  - package-ecosystem: npm
    directory: /
    schedule: { interval: weekly }
    labels: [deps]
    allow:
      - dependency-name: express
    ignore:
      - dependency-name: left-pad
      - dependency-name: "@types/*"
      - dependency-name: react
        update-types: ["version-update:semver-major"]
      - dependency-name: lodash
        versions: ["4.x"]
    groups:
      tooling:
        dependency-type: development
        patterns: ["eslint*"]
        exclude-patterns: ["eslint-plugin-x"]
  - package-ecosystem: gomod
    directory: /
    schedule: { interval: monthly }
    reviewers: [octocat, org/team]
`)

      const result = await migrator.migrateFromDependabot('.github/dependabot.yml')

      expect(result.migratedSettings).toEqual({
        schedule: { preset: 'standard' },
        // Not `express`, which the file allows, nor `lodash`, which is only
        // held back at some versions.
        ignore: ['left-pad'],
        packages: {
          ignore: [],
          rules: [
            { matchEcosystems: ['npm'], matchPackages: ['@types/*'], enabled: false },
            { matchEcosystems: ['npm'], matchPackages: ['react'], matchUpdateTypes: ['major'], enabled: false },
            { matchEcosystems: ['npm'], matchPackages: ['eslint*', '!eslint-plugin-x'], matchDepTypes: ['devDependencies'], groupName: 'tooling' },
          ],
        },
        labels: ['deps'],
        reviewers: ['octocat', 'org/team'],
      })
      expect(result.incompatibleFeatures).toEqual([
        'ignore: the versions of lodash to skip',
        'allow: Buddy updates every dependency that is not ignored',
      ])
    })

    it('success case - keeps directories apart, and waits as long after a release', async () => {
      fs.mkdirSync(join(testDir, '.github'), { recursive: true })
      fs.writeFileSync(join(testDir, '.github/dependabot.yml'), `
version: 2
updates:
  - package-ecosystem: npm
    directory: /
    schedule: { interval: yearly }
    ignore:
      - dependency-name: react
  - package-ecosystem: npm
    directory: /apps/web
    cooldown:
      default-days: 3
      semver-major-days: 30
      exclude: [next]
    open-pull-requests-limit: 5
`)
      const { migratedSettings, incompatibleFeatures } = await migrator.migrateFromDependabot('.github/dependabot.yml')
      const web = { matchEcosystems: ['npm' as const], matchFiles: ['apps/web/**'], matchPackages: ['*', '!next'] }

      expect(migratedSettings).toEqual({
        schedule: { preset: 'minimal' },
        packages: {
          ignore: [],
          rules: [
            { matchEcosystems: ['npm'], matchFiles: ['**', '!apps/web/**'], matchPackages: ['react'], enabled: false },
            { ...web, minimumReleaseAge: 4320 },
            { ...web, matchUpdateTypes: ['major'], minimumReleaseAge: 43200 },
          ],
        },
      })
      expect(incompatibleFeatures).toEqual([
        'schedule: yearly is less often than any preset; edit the cron lines in the generated workflow',
        'open-pull-requests-limit: maxPRsPerRun limits how many are opened per run instead',
      ])
    })

    it('success case - a limit of zero keeps an ecosystem turned off', async () => {
      fs.mkdirSync(join(testDir, '.github'), { recursive: true })
      fs.writeFileSync(join(testDir, '.github/dependabot.yml'), `
version: 2
updates:
  - { package-ecosystem: docker, directory: /, open-pull-requests-limit: 0 }
  - { package-ecosystem: npm, directory: / }
`)
      const { migratedSettings, incompatibleFeatures } = await migrator.migrateFromDependabot('.github/dependabot.yml')

      expect(migratedSettings.packages?.rules).toEqual([{ matchEcosystems: ['docker'], enabled: false }])
      expect(incompatibleFeatures.join()).toContain('turned docker updates off, security fixes included')
    })

    it('keeps the order of groups, and leaves unsupported ecosystems out', async () => {
      fs.mkdirSync(join(testDir, '.github'), { recursive: true })
      fs.writeFileSync(join(testDir, '.github/dependabot.yml'), `
version: 2
updates:
  - package-ecosystem: npm
    directory: /
    groups:
      react: { patterns: ["react*"] }
      everything: { patterns: ["*"] }
  - package-ecosystem: terraform
    directory: /
    ignore:
      - dependency-name: "*"
    groups:
      infra: { patterns: ["*"] }
`)
      const { migratedSettings, incompatibleFeatures } = await migrator.migrateFromDependabot('.github/dependabot.yml')

      // The last matching rule wins, so the first group has to come last.
      expect(migratedSettings.packages!.rules).toEqual([
        { matchEcosystems: ['npm'], matchPackages: ['*'], groupName: 'everything' },
        { matchEcosystems: ['npm'], matchPackages: ['react*'], groupName: 'react' },
      ])
      expect(incompatibleFeatures).toEqual(['package-ecosystem: terraform is not supported'])
    })

    it('should convert different schedule intervals', async () => {
      const dailyConfig = `
version: 2
updates:
  - package-ecosystem: "npm"
    directory: "/"
    schedule:
      interval: "daily"
`

      fs.mkdirSync(join(testDir, '.github'), { recursive: true })
      fs.writeFileSync(join(testDir, '.github/dependabot.yml'), dailyConfig)

      const result = await migrator.migrateFromDependabot('.github/dependabot.yml')

      expect(result.migratedSettings.schedule).toEqual({ preset: 'high-frequency' })
    })

    it('should handle parsing errors gracefully', async () => {
      fs.mkdirSync(join(testDir, '.github'), { recursive: true })
      fs.writeFileSync(join(testDir, '.github/dependabot.yml'), 'invalid: yaml: content: [')

      const result = await migrator.migrateFromDependabot('.github/dependabot.yml')

      expect(result.configFound).toBe(false)
      expect(result.migratedSettings).toEqual({})
      expect(result.warnings).toHaveLength(1)
      expect(result.warnings[0]).toStartWith('Failed to parse Dependabot config:')
    })
  })

  describe('Migration Report Generation', () => {
    it('should generate comprehensive migration report', async () => {
      const results: MigrationResult[] = [
        {
          source: 'renovate',
          configFound: true,
          migratedSettings: { schedule: { preset: 'standard' }, ignore: ['@types/node'] },
          warnings: ['Minor issue detected'],
          incompatibleFeatures: ['extends'],
          confidence: 'high',
        },
        {
          source: 'dependabot',
          configFound: true,
          migratedSettings: { schedule: { preset: 'high-frequency' } },
          warnings: [],
          incompatibleFeatures: [],
          confidence: 'medium',
        },
      ]

      const report = await migrator.generateMigrationReport(results)

      expect(report).toContain('Configuration Migration Report')
      expect(report).toContain('RENOVATE Migration')
      expect(report).toContain('DEPENDABOT Migration')
      expect(report).toContain('🟢 high')
      expect(report).toContain('🟡 medium')
      expect(report).toContain('**Config Found**: ✅ Yes')
      expect(report).toContain('**Migrated Settings**: schedule, ignore')
      expect(report).toContain('**Warnings**: 1')
      expect(report).toContain('**Incompatible Features**: 1')
    })

    it('should handle empty migration results', async () => {
      const report = await migrator.generateMigrationReport([])

      expect(report).toContain('Configuration Migration Report')
      expect(report.length).toBeGreaterThan(30) // Has header content
    })
  })
})
