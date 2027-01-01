import type { UpdateGroup } from '../src/types'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { PullRequestGenerator } from '../src/pr/pr-generator'
import { stripManifest } from '../src/pr/pr-manifest'
import { ReleaseNotesFetcher } from '../src/services/release-notes-fetcher'

describe('Composer Non-Major PR', () => {
  let prGenerator: PullRequestGenerator
  let spies: { mockRestore: () => void }[] = []

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore()
  })

  beforeEach(() => {
    const _mockConfig = {
      repository: {
        owner: 'test-owner',
        name: 'test-repo',
        baseBranch: 'main',
      },
    }
    prGenerator = new PullRequestGenerator()

    // The npm packages these groups also name are not what is tested here.
    spies.push(spyOn(globalThis, 'fetch').mockImplementation((async () => Response.json({}, { status: 404 })) as unknown as typeof fetch))

    // Mock the fetchComposerPackageInfo to avoid real network calls
    spies.push(spyOn(ReleaseNotesFetcher.prototype, 'fetchComposerPackageInfo').mockImplementation(async (packageName: string) => {
      // Return mock data based on package name
      const mockPackageInfos: Record<string, any> = {
        'monolog/monolog': {
          name: 'monolog/monolog',
          description: 'Sends your logs to files, sockets, inboxes, databases and various web services',
          homepage: 'https://github.com/Seldaek/monolog',
          repository: { url: 'https://github.com/Seldaek/monolog' },
          license: 'MIT',
        },
        'phpunit/phpunit': {
          name: 'phpunit/phpunit',
          description: 'The PHP Unit Testing framework',
          homepage: 'https://phpunit.de/',
          repository: { url: 'https://github.com/sebastianbergmann/phpunit' },
          license: 'BSD-3-Clause',
        },
        'psr/log': {
          name: 'psr/log',
          description: 'Common interface for logging libraries',
          homepage: 'https://github.com/php-fig/log',
          repository: { url: 'https://github.com/php-fig/log' },
          license: 'MIT',
        },
        'symfony/http-foundation': {
          name: 'symfony/http-foundation',
          description: 'Defines an object-oriented layer for the HTTP specification',
          homepage: 'https://symfony.com',
          repository: { url: 'https://github.com/symfony/http-foundation' },
          license: 'MIT',
        },
        'phpstan/phpstan': {
          name: 'phpstan/phpstan',
          description: 'PHP Static Analysis Tool',
          homepage: 'https://phpstan.org/',
          repository: { url: 'https://github.com/phpstan/phpstan' },
          license: 'MIT',
        },
      }

      return mockPackageInfos[packageName] || {
        name: packageName,
        description: `Mock package ${packageName}`,
        homepage: `https://packagist.org/packages/${packageName}`,
        repository: { url: `https://github.com/mock/${packageName.split('/')[1]}` },
        license: 'MIT',
      }
    }))

    // Mock generateComposerBadges to avoid any additional network calls
    spies.push(spyOn(ReleaseNotesFetcher.prototype, 'generateComposerBadges').mockImplementation(() => {
      return {
        age: '[![age](https://developer.mend.io/api/mc/badges/age/packagist/mock/mock/3.7.0?slim=true)](https://docs.renovatebot.com/merge-confidence/)',
        adoption: '[![adoption](https://developer.mend.io/api/mc/badges/adoption/packagist/mock/mock/3.7.0?slim=true)](https://docs.renovatebot.com/merge-confidence/)',
        passing: '[![passing](https://developer.mend.io/api/mc/badges/compatibility/packagist/mock/mock/3.7.0/3.8.0?slim=true)](https://docs.renovatebot.com/merge-confidence/)',
        confidence: '[![confidence](https://developer.mend.io/api/mc/badges/confidence/packagist/mock/mock/3.7.0/3.8.0?slim=true)](https://docs.renovatebot.com/merge-confidence/)',
      }
    }))
  })

  it('should include Composer updates in non-major grouped PR', async () => {
    // Create a mixed non-major update group that includes Composer packages
    const nonMajorGroup: UpdateGroup = {
      name: 'Non-Major Updates',
      updates: [
        // npm packages
        {
          name: '@types/bun',
          currentVersion: '1.2.17',
          newVersion: '1.2.19',
          updateType: 'patch',
          dependencyType: 'devDependencies',
          file: 'package.json',
        },
        {
          name: 'cac',
          currentVersion: '6.7.13',
          newVersion: '6.7.14',
          updateType: 'patch',
          dependencyType: 'dependencies',
          file: 'package.json',
        },
        // Composer packages (non-major)
        {
          name: 'monolog/monolog',
          currentVersion: '3.7.0',
          newVersion: '3.8.0',
          updateType: 'minor',
          dependencyType: 'require',
          file: 'composer.json',
        },
        {
          name: 'phpunit/phpunit',
          currentVersion: '10.5.0',
          newVersion: '10.5.2',
          updateType: 'patch',
          dependencyType: 'require-dev',
          file: 'composer.json',
        },
        // GitHub Actions
        {
          name: 'actions/checkout',
          currentVersion: 'v4',
          newVersion: 'v4.2.2',
          updateType: 'patch',
          dependencyType: 'github-actions',
          file: '.github/workflows/ci.yml',
        },
      ],
      updateType: 'minor',
      title: 'chore(deps): update all non-major dependencies',
      body: '',
    }

    const prBody = await prGenerator.generateBody(nonMajorGroup)

    // Should include npm dependencies section
    expect(prBody).toContain('## 📦 npm Dependencies')
    expect(prBody).toContain('@types/bun')
    expect(prBody).toContain('cac')

    // Should include Composer dependencies section
    expect(prBody).toContain('## 🐘 PHP/Composer Dependencies')
    expect(prBody).toContain('monolog/monolog')
    expect(prBody).toContain('phpunit/phpunit')

    // Should include GitHub Actions section
    expect(prBody).toContain('## 🚀 GitHub Actions')
    expect(prBody).toContain('actions/checkout')

    // Verify Composer package links - they now go to homepage/source, not packagist
    expect(prBody).toContain('([source](https://redirect.github.com/Seldaek/monolog))')
    expect(prBody).toContain('([source](https://redirect.github.com/sebastianbergmann/phpunit))')

    // Verify constraint-style version changes in Composer section
    expect(prBody).toContain('`^3.7.0 -> ^3.8.0`')
    expect(prBody).toContain('`^10.5.0 -> ^10.5.2`')
  })

  it('should handle non-major PR with only Composer updates', async () => {
    // Test a non-major group with only Composer packages
    const composerOnlyGroup: UpdateGroup = {
      name: 'Non-Major Updates',
      updates: [
        {
          name: 'psr/log',
          currentVersion: '3.0.0',
          newVersion: '3.0.2',
          updateType: 'patch',
          dependencyType: 'require',
          file: 'composer.json',
        },
      ],
      updateType: 'patch',
      title: 'chore(deps): update all non-major dependencies',
      body: '',
    }

    const prBody = await prGenerator.generateBody(composerOnlyGroup)

    // Single package updates use simplified format - no section header
    expect(prBody).not.toContain('## 🐘 PHP/Composer Dependencies')
    expect(prBody).toContain('![composer](https://img.shields.io/badge/composer-885630') // Should have composer badge
    expect(prBody).toContain('psr/log')

    // Should NOT have npm or GitHub Actions sections
    expect(prBody).not.toContain('### npm Dependencies')
    expect(prBody).not.toContain('### GitHub Actions')
  })

  it('should show correct status for require vs require-dev packages', async () => {
    const mixedComposerGroup: UpdateGroup = {
      name: 'Non-Major Updates',
      updates: [
        {
          name: 'symfony/http-foundation',
          currentVersion: '6.4.0',
          newVersion: '6.4.12',
          updateType: 'patch',
          dependencyType: 'require',
          file: 'composer.json',
        },
        {
          name: 'phpstan/phpstan',
          currentVersion: '1.10.0',
          newVersion: '1.12.0',
          updateType: 'minor',
          dependencyType: 'require-dev',
          file: 'composer.json',
        },
      ],
      updateType: 'minor',
      title: 'chore(deps): update all non-major dependencies',
      body: '',
    }

    const prBody = await prGenerator.generateBody(mixedComposerGroup)

    // Both should appear in Composer section
    expect(prBody).toContain('symfony/http-foundation')
    expect(prBody).toContain('phpstan/phpstan')
    expect(prBody).toContain('## 🐘 PHP/Composer Dependencies')

    // Should have the same format as npm dependencies (no file column)
    expect(prBody).toContain('| Package | Change | Age | Adoption | Passing | Confidence |')

    // Should have the same columns as npm dependencies
    expect(prBody).toContain('| Package | Change | Age | Adoption | Passing | Confidence |')
    expect(prBody).toContain('|---|---|---|---|---|---|')

    // Should have the new table format with dependency and update type columns
    expect(prBody).toContain('| Package | Change | Age | Adoption | Passing | Confidence | Type | Update |')
    expect(prBody).toContain('|---|---|---|---|---|---|---|---|')

    // Should show constraint-style changes for actual test packages
    expect(prBody).toContain('^6.4.0 -> ^6.4.12')
    expect(prBody).toContain('^1.10.0 -> ^1.12.0')

    // Should have confidence badges
    expect(prBody).toContain('[![age](https://developer.mend.io/api/mc/badges/age/packagist/')
    expect(prBody).toContain('[![adoption](https://developer.mend.io/api/mc/badges/adoption/packagist/')
    expect(prBody).toContain('[![passing](https://developer.mend.io/api/mc/badges/compatibility/packagist/')
    expect(prBody).toContain('[![confidence](https://developer.mend.io/api/mc/badges/confidence/packagist/')

    // Should show dependency types
    expect(prBody).toContain('require')
    expect(prBody).toContain('require-dev')
  })

  it('should deduplicate composer packages and show enhanced links', async () => {
    // Create a group with duplicate composer packages
    const duplicateComposerGroup: UpdateGroup = {
      name: 'Non-Major Updates',
      updates: [
        {
          name: 'monolog/monolog',
          currentVersion: '3.7.0',
          newVersion: '3.8.0',
          updateType: 'minor',
          dependencyType: 'require',
          file: 'composer.json',
          metadata: {
            name: 'monolog/monolog',
            repository: 'https://github.com/Seldaek/monolog',
            description: 'Sends your logs to files, sockets, inboxes, databases and various web services',
            latestVersion: '3.8.0',
            versions: ['3.7.0', '3.8.0'],
          },
        },
        {
          name: 'monolog/monolog', // Duplicate package
          currentVersion: '3.7.0',
          newVersion: '3.8.0',
          updateType: 'minor',
          dependencyType: 'require',
          file: 'composer.json',
          metadata: {
            name: 'monolog/monolog',
            repository: 'https://github.com/Seldaek/monolog',
            description: 'Sends your logs to files, sockets, inboxes, databases and various web services',
            latestVersion: '3.8.0',
            versions: ['3.7.0', '3.8.0'],
          },
        },
        {
          name: 'phpunit/phpunit',
          currentVersion: '10.5.0',
          newVersion: '10.5.2',
          updateType: 'patch',
          dependencyType: 'require-dev',
          file: 'composer.json',
        },
      ],
      updateType: 'minor',
      title: 'chore(deps): update all non-major dependencies',
      body: '',
    }

    const prBody = await prGenerator.generateBody(duplicateComposerGroup)

    // Should only show monolog/monolog once (deduplicated). Counted against
    // the rendered prose only: the metadata manifest names every updated
    // package by design, which is not a display duplicate.
    const monologMatches = (stripManifest(prBody).match(/monolog\/monolog/g) || []).length
    // Should appear: table (1) + release notes (1) + package stats (1) + URLs (~1) = ~4 times total
    expect(monologMatches).toBeLessThanOrEqual(5) // Allow some flexibility for URLs

    // Should show enhanced link with source repository
    expect(prBody).toContain('[View Release Notes](https://github.com/Seldaek/monolog/releases)')
    expect(prBody).toContain('([source](')
    expect(prBody).toContain('github.com/Seldaek/monolog')

    // Should still show phpunit
    expect(prBody).toContain('phpunit/phpunit')
  })

  it('should format links exactly like npm packages', async () => {
    const testGroup: UpdateGroup = {
      name: 'Non-Major Updates',
      updates: [
        {
          name: 'monolog/monolog',
          currentVersion: '3.7.0',
          newVersion: '3.8.0',
          updateType: 'minor',
          dependencyType: 'require',
          file: 'composer.json',
          metadata: {
            name: 'monolog/monolog',
            repository: 'https://github.com/Seldaek/monolog',
            description: 'Sends your logs to files, sockets, inboxes, databases and various web services',
            latestVersion: '3.8.0',
            versions: ['3.7.0', '3.8.0'],
          },
        },
      ],
      updateType: 'minor',
      title: 'chore(deps): update all non-major dependencies',
      body: '',
    }

    const prBody = await prGenerator.generateBody(testGroup)

    // Should format like Renovate: [packageName](homepage) ([source](redirect.github.com))
    expect(prBody).toContain('[monolog/monolog](https://github.com/Seldaek/monolog) ([source](https://redirect.github.com/Seldaek/monolog))')

    // Should have the new table format with dependency and update type columns
    expect(prBody).toContain('| Package | Change | Age | Adoption | Passing | Confidence | Type | Update |')
    expect(prBody).toContain('|---|---|---|---|---|---|---|---|')

    // Should show constraint-style changes
    expect(prBody).toContain('^3.7.0 -> ^3.8.0')

    // Should have confidence badges with normalized versions
    expect(prBody).toContain('[![age](https://developer.mend.io/api/mc/badges/age/packagist/')
    expect(prBody).toContain('[![adoption](https://developer.mend.io/api/mc/badges/adoption/packagist/')
    expect(prBody).toContain('[![passing](https://developer.mend.io/api/mc/badges/compatibility/packagist/')
    expect(prBody).toContain('[![confidence](https://developer.mend.io/api/mc/badges/confidence/packagist/')

    // Should show dependency type
    expect(prBody).toContain('| require | minor |')
  })
})
