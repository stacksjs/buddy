import type { DashboardData, PackageFile, PullRequest } from '../src/types'
import { describe, expect, it } from 'bun:test'
import { DashboardGenerator } from '../src/dashboard/dashboard-generator'

describe('DashboardGenerator', () => {
  const generator = new DashboardGenerator()

  describe('generateDashboard', () => {
    const mockDashboardData: DashboardData = {
      repository: {
        owner: 'test-owner',
        name: 'test-repo',
        provider: 'github',
      },
      openPRs: [],
      detectedDependencies: {
        packageJson: [],
        dependencyFiles: [],
        githubActions: [],
      },
      lastUpdated: new Date('2024-01-01T00:00:00Z'),
    }

    it('should generate dashboard with default template', () => {
      const result = generator.generateDashboard(mockDashboardData)

      expect(result.title).toBe('Dependency Dashboard')
      expect(result.body).toContain('This issue lists Buddy updates and detected dependencies')
      expect(result.body).toContain('## Detected dependencies')
    })

    it('should include open PRs section when PRs exist', () => {
      const dataWithPRs: DashboardData = {
        ...mockDashboardData,
        openPRs: [
          {
            number: 123,
            title: 'chore(deps): update dependency react to v18',
            body: 'Test PR body',
            head: 'update-react',
            base: 'main',
            state: 'open',
            url: 'https://github.com/test-owner/test-repo/pull/123',
            createdAt: new Date(),
            updatedAt: new Date(),
            author: 'buddy',
            reviewers: [],
            assignees: [],
            labels: ['dependencies'],
            draft: false,
          },
        ],
      }

      const result = generator.generateDashboard(dataWithPRs)

      expect(result.body).toContain('## Open')
      expect(result.body).toContain('The following updates have all been created')
    })

    it('should include rebase all open PRs checkbox when PRs exist', () => {
      const dataWithPRs: DashboardData = {
        ...mockDashboardData,
        openPRs: [
          {
            number: 123,
            title: 'chore(deps): update dependency react to v18',
            body: 'Test PR body',
            head: 'update-react',
            base: 'main',
            state: 'open',
            url: 'https://github.com/test-owner/test-repo/pull/123',
            createdAt: new Date(),
            updatedAt: new Date(),
            author: 'buddy',
            reviewers: [],
            assignees: [],
            labels: ['dependencies'],
            draft: false,
          },
        ],
      }

      const result = generator.generateDashboard(dataWithPRs)

      expect(result.body).toContain('<!-- rebase-all-open-prs -->')
      expect(result.body).toContain('**Click on this checkbox to rebase all open PRs at once**')
    })

    it('should skip sections when showOpenPRs or showDetectedDependencies is false', () => {
      const dataWithPRs: DashboardData = {
        ...mockDashboardData,
        openPRs: [
          {
            number: 123,
            title: 'chore(deps): update dependency react to v18',
            body: 'Test PR body',
            head: 'update-react',
            base: 'main',
            state: 'open',
            url: 'https://github.com/test-owner/test-repo/pull/123',
            createdAt: new Date(),
            updatedAt: new Date(),
            author: 'buddy',
            reviewers: [],
            assignees: [],
            labels: ['dependencies'],
            draft: false,
          },
        ],
      }

      const result = generator.generateDashboard(dataWithPRs, {
        showOpenPRs: false,
        showDetectedDependencies: false,
      })

      expect(result.body).not.toContain('## Open')
      expect(result.body).not.toContain('## Detected dependencies')
    })

    it('should include deprecated dependencies section when deprecated dependencies exist', () => {
      const dataWithDeprecated: DashboardData = {
        ...mockDashboardData,
        deprecatedDependencies: [
          {
            name: '@types/minimatch',
            currentVersion: '3.0.5',
            datasource: 'bun',
            file: 'package.json',
            type: 'devDependencies',
            replacementAvailable: false,
            deprecationMessage: 'This package is deprecated, use minimatch instead',
          },
          {
            name: 'lodash',
            currentVersion: '4.17.21',
            datasource: 'npm',
            file: 'package.json',
            type: 'dependencies',
            replacementAvailable: true,
            suggestedReplacement: 'lodash-es',
            deprecationMessage: 'This package is deprecated, use lodash-es instead',
          },
        ],
      }

      const result = generator.generateDashboard(dataWithDeprecated)

      expect(result.body).toContain('> [!WARNING]')
      expect(result.body).toContain('> These dependencies are deprecated and should be updated to avoid potential security risks and compatibility issues.')
      expect(result.body).toContain('| Datasource | Name | What to do |')
      expect(result.body).toContain('| bun | `@types/minimatch` | `This package is deprecated, use minimatch instead` |')
      expect(result.body).toContain('| npm | `lodash` | `This package is deprecated, use lodash-es instead` |')
    })

    it('should not include deprecated dependencies section when no deprecated dependencies exist', () => {
      const result = generator.generateDashboard(mockDashboardData)

      expect(result.body).not.toContain('> [!WARNING]')
      expect(result.body).not.toContain('| Datasource | Name | What to do |')
    })

    it('edge case - a registry\'s message stays one cell of the table', () => {
      const { body } = generator.generateDashboard({
        ...mockDashboardData,
        deprecatedDependencies: [{ name: 'x', currentVersion: '1.0.0', datasource: 'npm', file: 'package.json', type: 'dependencies', replacementAvailable: false, deprecationMessage: 'gone | see `y`\nor ask @somebody' }],
      })
      expect(body).toContain('| npm | `x` | `gone \\| see \'y\' or ask @somebody` |')
    })

    it('failure case - says that the security check did not finish', () => {
      const { body } = generator.generateDashboard({ ...mockDashboardData, vulnerableDependencies: [], securityCheckIncomplete: 'OSV answered 503' })
      expect(body).toContain('The security check could not finish, so vulnerabilities may be missing here: `OSV answered 503`')
    })

    it('edge case - fits an issue however much there is to list', () => {
      const dependencies = Array.from({ length: 5000 }, (_, i) => ({ name: `package-${i}`, currentVersion: '1.0.0', type: 'dependencies' as const, file: 'package.json' }))
      const packageJson = [{ path: 'package.json', type: 'package.json' as const, content: '', dependencies }]
      const openPRs = Array.from({ length: 900 }, (_, i) => ({ number: i, title: `chore(deps): update dependency package-${i} to v2`, body: '', head: `buddy/update-package-${i}`, url: `https://github.com/o/r/pull/${i}` }) as unknown as PullRequest)
      for (const data of [{ ...mockDashboardData, detectedDependencies: { ...mockDashboardData.detectedDependencies, packageJson } }, { ...mockDashboardData, openPRs }]) {
        const { body } = generator.generateDashboard(data)
        expect(body.length).toBeLessThan(65_536)
        expect(body).toContain('Shortened')
        expect(body).toContain('<!-- manual job -->')
        expect(body).toContain('<!-- buddy:dashboard -->')
        expect(body.match(/<details>/g)?.length).toBe(body.match(/<\/details>/g)?.length)
      }
    })
  })

  describe('Open PRs section', () => {
    describe('package extraction from PR bodies', () => {
      it('should extract package names from enhanced PR table format', () => {
        const prWithTable: PullRequest = {
          number: 123,
          title: 'chore(deps): update all non-major dependencies',
          body: `This PR contains the following updates:

### npm Dependencies

| Package | Change | Age | Adoption | Passing | Confidence |
|---|---|---|---|---|---|
| [@types/bun](https://redirect.github.com/DefinitelyTyped/DefinitelyTyped/tree/master/types/bun) | [\`1.2.17\` -> \`1.2.19\`](https://renovatebot.com/diffs/npm/%40types%2Fbun/1.2.17/1.2.19) | [![age](badge)] | [![adoption](badge)] | [![passing](badge)] | [![confidence](badge)] |
| [cac](https://github.com/egoist/cac) | [\`6.7.13\` -> \`6.7.14\`](https://renovatebot.com/diffs/npm/cac/6.7.13/6.7.14) | [![age](badge)] | [![adoption](badge)] | [![passing](badge)] | [![confidence](badge)] |
| [ts-pkgx](https://github.com/stacksjs/ts-pkgx) | [\`0.4.4\` -> \`0.4.7\`](https://renovatebot.com/diffs/npm/ts-pkgx/0.4.4/0.4.7) | [![age](badge)] | [![adoption](badge)] | [![passing](badge)] | [![confidence](badge)] |

### GitHub Actions

| Action | Change | File | Status |
|---|---|---|---|
| [actions/checkout](https://github.com/actions/checkout) | \`v4\` -> \`v4.2.2\` | ci.yml | ✅ Available |

---`,
          head: 'update-deps',
          base: 'main',
          state: 'open',
          url: 'https://github.com/test-owner/test-repo/pull/123',
          createdAt: new Date(),
          updatedAt: new Date(),
          author: 'buddy',
          reviewers: [],
          assignees: [],
          labels: ['dependencies'],
          draft: false,
        }

        const dashboardData: DashboardData = {
          repository: { owner: 'test-owner', name: 'test-repo', provider: 'github' },
          openPRs: [prWithTable],
          detectedDependencies: { packageJson: [], dependencyFiles: [], githubActions: [] },
          lastUpdated: new Date(),
        }

        const result = generator.generateDashboard(dashboardData)

        // Should extract package names from table format (npm packages from URLs + GitHub Actions)
        expect(result.body).toContain('(`@types/bun`, `cac`, `ts-pkgx`, `actions/checkout`')
      })

      it('should extract package names from simple title patterns', () => {
        const prWithSimpleTitle: PullRequest = {
          number: 124,
          title: 'chore(deps): update dependency react to v18',
          body: 'Simple PR body without tables',
          head: 'update-react',
          base: 'main',
          state: 'open',
          url: 'https://github.com/test-owner/test-repo/pull/124',
          createdAt: new Date(),
          updatedAt: new Date(),
          author: 'buddy',
          reviewers: [],
          assignees: [],
          labels: ['dependencies'],
          draft: false,
        }

        const dashboardData: DashboardData = {
          repository: { owner: 'test-owner', name: 'test-repo', provider: 'github' },
          openPRs: [prWithSimpleTitle],
          detectedDependencies: { packageJson: [], dependencyFiles: [], githubActions: [] },
          lastUpdated: new Date(),
        }

        const result = generator.generateDashboard(dashboardData)

        // Should extract package name from title
        expect(result.body).toContain('(`react`)')
      })

      it('should fallback to backtick extraction when table format not available', () => {
        const prWithBackticks: PullRequest = {
          number: 125,
          title: 'chore(deps): update multiple dependencies',
          body: 'Update `lodash` and `react-dom` to latest versions',
          head: 'update-multiple',
          base: 'main',
          state: 'open',
          url: 'https://github.com/test-owner/test-repo/pull/125',
          createdAt: new Date(),
          updatedAt: new Date(),
          author: 'buddy',
          reviewers: [],
          assignees: [],
          labels: ['dependencies'],
          draft: false,
        }

        const dashboardData: DashboardData = {
          repository: { owner: 'test-owner', name: 'test-repo', provider: 'github' },
          openPRs: [prWithBackticks],
          detectedDependencies: { packageJson: [], dependencyFiles: [], githubActions: [] },
          lastUpdated: new Date(),
        }

        const result = generator.generateDashboard(dashboardData)

        // Should extract package names from backticks
        expect(result.body).toContain('(`lodash`, `react-dom`)')
      })

      it('should limit package names to 5 to keep clean', () => {
        const prWithManyPackages: PullRequest = {
          number: 126,
          title: 'chore(deps): update many dependencies',
          body: 'Update `pkg1`, `pkg2`, `pkg3`, `pkg4`, `pkg5`, `pkg6`, `pkg7` packages',
          head: 'update-many',
          base: 'main',
          state: 'open',
          url: 'https://github.com/test-owner/test-repo/pull/126',
          createdAt: new Date(),
          updatedAt: new Date(),
          author: 'buddy',
          reviewers: [],
          assignees: [],
          labels: ['dependencies'],
          draft: false,
        }

        const dashboardData: DashboardData = {
          repository: { owner: 'test-owner', name: 'test-repo', provider: 'github' },
          openPRs: [prWithManyPackages],
          detectedDependencies: { packageJson: [], dependencyFiles: [], githubActions: [] },
          lastUpdated: new Date(),
        }

        const result = generator.generateDashboard(dashboardData)

        // Should only show first 5 packages
        const packageMatch = result.body.match(/\(`([^`]+)`.*?\)/)?.[1]
        const packageCount = packageMatch?.split('`, `').length || 0
        expect(packageCount).toBeLessThanOrEqual(5)
      })

      it('should filter out version arrows and URLs from package extraction', () => {
        const prWithVersionInfo: PullRequest = {
          number: 127,
          title: 'chore(deps): update dependencies',
          body: 'Update `react 16.0.0 -> 18.0.0` and `https://example.com` and `Compare Source`',
          head: 'update-with-versions',
          base: 'main',
          state: 'open',
          url: 'https://github.com/test-owner/test-repo/pull/127',
          createdAt: new Date(),
          updatedAt: new Date(),
          author: 'buddy',
          reviewers: [],
          assignees: [],
          labels: ['dependencies'],
          draft: false,
        }

        const dashboardData: DashboardData = {
          repository: { owner: 'test-owner', name: 'test-repo', provider: 'github' },
          openPRs: [prWithVersionInfo],
          detectedDependencies: { packageJson: [], dependencyFiles: [], githubActions: [] },
          lastUpdated: new Date(),
        }

        const result = generator.generateDashboard(dashboardData)

        // Should not extract invalid package names - check if there are any packages extracted
        // The test PR body contains things that should be filtered out
        // If packages were extracted, they should be clean names only
        const packageMatch = result.body.match(/\]\)\s+\(([^)]+)\)/)
        if (packageMatch) {
          const extractedPackages = packageMatch[1]
          expect(extractedPackages).not.toContain('->')
          expect(extractedPackages).not.toContain('Compare Source')
          expect(extractedPackages).not.toMatch(/https?:\/\//)
        }
        else {
          // If no packages extracted (which is expected for this test), verify no invalid content in PR listing
          expect(result.body).toContain('](../pull/127)')
        }
      })

      it('should handle real-world PR body with version arrows like the user is seeing', () => {
        const realWorldPR: PullRequest = {
          number: 20,
          title: 'chore(deps): update all non-major dependencies',
          body: `This PR contains the following updates:

### Dependencies

- \`@stacksjs/eslint-config\`: \`4.10.2-beta.3\` -> \`4.14.0-beta.3\`
- \`@types/bun\`: \`1.2.17\` -> \`1.2.19\`
- \`cac\`: \`6.7.13\` -> \`6.7.14\`
- \`ts-pkgx\`: \`0.4.4\` -> \`0.4.8\`
- Check \`bun.com\` for details

### Summary
Updated several packages including \`@stacksjs/eslint-config\`, \`@types/bun\`, \`cac\`, and \`ts-pkgx\`.`,
          head: 'buddy/update-non-major-updates-1751575575536',
          base: 'main',
          state: 'open',
          url: 'https://github.com/test-owner/test-repo/pull/20',
          createdAt: new Date(),
          updatedAt: new Date(),
          author: 'buddy',
          reviewers: [],
          assignees: [],
          labels: ['dependencies'],
          draft: false,
        }

        const dashboardData: DashboardData = {
          repository: { owner: 'test-owner', name: 'test-repo', provider: 'github' },
          openPRs: [realWorldPR],
          detectedDependencies: { packageJson: [], dependencyFiles: [], githubActions: [] },
          lastUpdated: new Date(),
        }

        const result = generator.generateDashboard(dashboardData)

        // Should extract only clean package names, not version strings
        expect(result.body).toContain('(`@stacksjs/eslint-config`, `@types/bun`, `cac`, `ts-pkgx`, `bun.com`')
        expect(result.body).not.toContain('1.2.17')
        expect(result.body).not.toContain('1.2.19')
        expect(result.body).not.toContain('6.7.13')
        expect(result.body).not.toContain('6.7.14')
        expect(result.body).not.toContain('0.4.4')
        expect(result.body).not.toContain('0.4.8')
      })
    })

    describe('relative URL conversion', () => {
      it('should convert full GitHub URLs to relative format', () => {
        const prWithFullUrl: PullRequest = {
          number: 123,
          title: 'chore(deps): update dependency react to v18',
          body: 'Test PR body',
          head: 'update-react',
          base: 'main',
          state: 'open',
          url: 'https://github.com/test-owner/test-repo/pull/123',
          createdAt: new Date(),
          updatedAt: new Date(),
          author: 'buddy',
          reviewers: [],
          assignees: [],
          labels: ['dependencies'],
          draft: false,
        }

        const dashboardData: DashboardData = {
          repository: { owner: 'test-owner', name: 'test-repo', provider: 'github' },
          openPRs: [prWithFullUrl],
          detectedDependencies: { packageJson: [], dependencyFiles: [], githubActions: [] },
          lastUpdated: new Date(),
        }

        const result = generator.generateDashboard(dashboardData)

        // Should use relative URL format
        expect(result.body).toContain('](../pull/123)')
        expect(result.body).not.toContain('https://github.com/')
      })

      it('should preserve non-GitHub URLs as-is', () => {
        const prWithCustomUrl: PullRequest = {
          number: 124,
          title: 'chore(deps): update dependency react to v18',
          body: 'Test PR body',
          head: 'update-react',
          base: 'main',
          state: 'open',
          url: 'https://custom-git.company.com/pull/124',
          createdAt: new Date(),
          updatedAt: new Date(),
          author: 'buddy',
          reviewers: [],
          assignees: [],
          labels: ['dependencies'],
          draft: false,
        }

        const dashboardData: DashboardData = {
          repository: { owner: 'test-owner', name: 'test-repo', provider: 'github' },
          openPRs: [prWithCustomUrl],
          detectedDependencies: { packageJson: [], dependencyFiles: [], githubActions: [] },
          lastUpdated: new Date(),
        }

        const result = generator.generateDashboard(dashboardData)

        // Should preserve custom URL
        expect(result.body).toContain('](https://custom-git.company.com/pull/124)')
      })
    })

    describe('rebase branch format', () => {
      it('should include rebase-branch comment with PR head', () => {
        const pr: PullRequest = {
          number: 123,
          title: 'chore(deps): update dependency react to v18',
          body: 'Test PR body',
          head: 'buddy/update-react-123456',
          base: 'main',
          state: 'open',
          url: 'https://github.com/test-owner/test-repo/pull/123',
          createdAt: new Date(),
          updatedAt: new Date(),
          author: 'buddy',
          reviewers: [],
          assignees: [],
          labels: ['dependencies'],
          draft: false,
        }

        const dashboardData: DashboardData = {
          repository: { owner: 'test-owner', name: 'test-repo', provider: 'github' },
          openPRs: [pr],
          detectedDependencies: { packageJson: [], dependencyFiles: [], githubActions: [] },
          lastUpdated: new Date(),
        }

        const result = generator.generateDashboard(dashboardData)

        // Should include rebase-branch comment
        expect(result.body).toContain('<!-- rebase-branch=buddy/update-react-123456 -->')
      })
    })
  })

  describe('Detected Dependencies section', () => {
    describe('GitHub Actions deduplication', () => {
      it('should deduplicate identical actions within the same workflow file', () => {
        const githubActionsFile: PackageFile = {
          path: '.github/workflows/ci.yml',
          type: 'github-actions',
          content: 'workflow content',
          dependencies: [
            {
              name: 'actions/checkout',
              currentVersion: 'v4',
              type: 'github-actions',
              file: '.github/workflows/ci.yml',
            },
            {
              name: 'actions/checkout',
              currentVersion: 'v4',
              type: 'github-actions',
              file: '.github/workflows/ci.yml',
            },
            {
              name: 'actions/setup-node',
              currentVersion: 'v3',
              type: 'github-actions',
              file: '.github/workflows/ci.yml',
            },
            {
              name: 'actions/checkout',
              currentVersion: 'v4',
              type: 'github-actions',
              file: '.github/workflows/ci.yml',
            },
          ],
        }

        const dashboardData: DashboardData = {
          repository: { owner: 'test-owner', name: 'test-repo', provider: 'github' },
          openPRs: [],
          detectedDependencies: {
            packageJson: [],
            dependencyFiles: [],
            githubActions: [githubActionsFile],
          },
          lastUpdated: new Date(),
        }

        const result = generator.generateDashboard(dashboardData)

        // Should only show each action once
        const checkoutMatches = (result.body.match(/actions\/checkout v4/g) || []).length
        expect(checkoutMatches).toBe(1)

        const setupNodeMatches = (result.body.match(/actions\/setup-node v3/g) || []).length
        expect(setupNodeMatches).toBe(1)
      })

      it('should show different versions of the same action separately', () => {
        const githubActionsFile: PackageFile = {
          path: '.github/workflows/ci.yml',
          type: 'github-actions',
          content: 'workflow content',
          dependencies: [
            {
              name: 'actions/checkout',
              currentVersion: 'v4',
              type: 'github-actions',
              file: '.github/workflows/ci.yml',
            },
            {
              name: 'actions/checkout',
              currentVersion: 'v3',
              type: 'github-actions',
              file: '.github/workflows/ci.yml',
            },
          ],
        }

        const dashboardData: DashboardData = {
          repository: { owner: 'test-owner', name: 'test-repo', provider: 'github' },
          openPRs: [],
          detectedDependencies: {
            packageJson: [],
            dependencyFiles: [],
            githubActions: [githubActionsFile],
          },
          lastUpdated: new Date(),
        }

        const result = generator.generateDashboard(dashboardData)

        // Should show both versions
        expect(result.body).toContain('actions/checkout v4')
        expect(result.body).toContain('actions/checkout v3')
      })
    })

    describe('package.json dependencies', () => {
      it('should group and display package.json dependencies by type', () => {
        const packageJsonFile: PackageFile = {
          path: 'package.json',
          type: 'package.json',
          content: 'package content',
          dependencies: [
            {
              name: 'react',
              currentVersion: '^18.0.0',
              type: 'dependencies',
              file: 'package.json',
            },
            {
              name: 'typescript',
              currentVersion: '^5.0.0',
              type: 'devDependencies',
              file: 'package.json',
            },
            {
              name: 'react-dom',
              currentVersion: '^18.0.0',
              type: 'peerDependencies',
              file: 'package.json',
            },
          ],
        }

        const dashboardData: DashboardData = {
          repository: { owner: 'test-owner', name: 'test-repo', provider: 'github' },
          openPRs: [],
          detectedDependencies: {
            packageJson: [packageJsonFile],
            dependencyFiles: [],
            githubActions: [],
          },
          lastUpdated: new Date(),
        }

        const result = generator.generateDashboard(dashboardData)

        expect(result.body).toContain('<details><summary>npm</summary>')
        expect(result.body).toContain('<details><summary>package.json</summary>')
        expect(result.body).toContain('`react ^18.0.0`')
        expect(result.body).toContain('`typescript ^5.0.0`')
        expect(result.body).toContain('`react-dom ^18.0.0`')
      })
    })

    describe('dependency files', () => {
      it('should display dependency files with their dependencies', () => {
        const dependencyFile: PackageFile = {
          path: 'deps.yaml',
          type: 'deps.yaml',
          content: 'deps content',
          dependencies: [
            {
              name: 'bun.sh',
              currentVersion: '^1.2.16',
              type: 'dependencies',
              file: 'deps.yaml',
            },
            {
              name: 'ts-pkgx',
              currentVersion: '^0.4.4',
              type: 'dependencies',
              file: 'deps.yaml',
            },
          ],
        }

        const dashboardData: DashboardData = {
          repository: { owner: 'test-owner', name: 'test-repo', provider: 'github' },
          openPRs: [],
          detectedDependencies: {
            packageJson: [],
            dependencyFiles: [dependencyFile],
            githubActions: [],
          },
          lastUpdated: new Date(),
        }

        const result = generator.generateDashboard(dashboardData)

        expect(result.body).toContain('<details><summary>dependency-files</summary>')
        expect(result.body).toContain('<details><summary>deps.yaml</summary>')
        expect(result.body).toContain('`bun.sh ^1.2.16`')
        expect(result.body).toContain('`ts-pkgx ^0.4.4`')
      })
    })

    describe('composer dependencies', () => {
      it('should display composer.json dependencies in dedicated composer section', () => {
        const composerFile: PackageFile = {
          path: 'composer.json',
          type: 'composer.json',
          content: 'composer content',
          dependencies: [
            {
              name: 'laravel/framework',
              currentVersion: '^10.0',
              type: 'require',
              file: 'composer.json',
            },
            {
              name: 'phpunit/phpunit',
              currentVersion: '^10.0',
              type: 'require-dev',
              file: 'composer.json',
            },
          ],
        }

        const vendorComposerFile: PackageFile = {
          path: 'vendor/symfony/console/composer.json',
          type: 'composer.json',
          content: 'vendor composer content',
          dependencies: [
            {
              name: 'symfony/polyfill-mbstring',
              currentVersion: '~1.0',
              type: 'require',
              file: 'vendor/symfony/console/composer.json',
            },
          ],
        }

        const dashboardData: DashboardData = {
          repository: { owner: 'test-owner', name: 'test-repo', provider: 'github' },
          openPRs: [],
          detectedDependencies: {
            packageJson: [],
            dependencyFiles: [composerFile, vendorComposerFile],
            githubActions: [],
          },
          lastUpdated: new Date(),
        }

        const result = generator.generateDashboard(dashboardData)

        // Should have dedicated composer section for root composer.json
        expect(result.body).toContain('<details><summary>composer</summary>')
        expect(result.body).toContain('<details><summary>composer.json</summary>')
        expect(result.body).toContain('`laravel/framework ^10.0`')
        expect(result.body).toContain('`phpunit/phpunit ^10.0`')

        // Vendor composer files should still be in dependency-files section
        expect(result.body).toContain('<details><summary>dependency-files</summary>')
        expect(result.body).toContain('<details><summary>vendor/symfony/console/composer.json</summary>')
        expect(result.body).toContain('`symfony/polyfill-mbstring ~1.0`')
      })
    })
  })

  describe('template application', () => {
    it('should apply custom templates with variable replacement', () => {
      const customTemplate = `
# Custom Dashboard for {{repository.owner}}/{{repository.name}}

Open PRs: {{openPRs.count}}
Last Updated: {{lastUpdated}}

Package.json files: {{detectedDependencies.packageJson.count}}
GitHub Actions files: {{detectedDependencies.githubActions.count}}
Dependency files: {{detectedDependencies.dependencyFiles.count}}
`

      const dashboardData: DashboardData = {
        repository: { owner: 'test-owner', name: 'test-repo', provider: 'github' },
        openPRs: [
          {
            number: 123,
            title: 'Test PR',
            body: 'Test body',
            head: 'test-branch',
            base: 'main',
            state: 'open',
            url: 'https://github.com/test-owner/test-repo/pull/123',
            createdAt: new Date(),
            updatedAt: new Date(),
            author: 'buddy',
            reviewers: [],
            assignees: [],
            labels: [],
            draft: false,
          },
        ],
        detectedDependencies: {
          packageJson: [{} as PackageFile, {} as PackageFile],
          dependencyFiles: [{} as PackageFile],
          githubActions: [],
        },
        lastUpdated: new Date('2024-01-01T00:00:00Z'),
      }

      const result = generator.generateDashboard(dashboardData, {
        bodyTemplate: customTemplate,
      })

      expect(result.body).toContain('test-owner/test-repo')
      expect(result.body).toContain('Open PRs: 1')
      expect(result.body).toContain('2024-01-01T00:00:00.000Z')
      expect(result.body).toContain('Package.json files: 2')
      expect(result.body).toContain('GitHub Actions files: 0')
      expect(result.body).toContain('Dependency files: 1')
    })
  })

  it('should extract package names from Renovate PR title formats', () => {
    const mockPRs: PullRequest[] = [
      {
        number: 31,
        title: 'chore(deps): update require-dev phpunit/phpunit to v12',
        body: 'Updates phpunit...',
        head: 'renovate/phpunit-phpunit-12.x',
        base: 'main',
        state: 'open',
        url: 'https://github.com/test/repo/pull/31',
        createdAt: new Date(),
        updatedAt: new Date(),
        author: 'renovate[bot]',
        reviewers: [],
        assignees: [],
        labels: ['dependencies'],
        draft: false,
      },
      {
        number: 28,
        title: 'chore(deps): update require symfony/console to v7',
        body: 'Updates symfony/console...',
        head: 'renovate/symfony-console-7.x',
        base: 'main',
        state: 'open',
        url: 'https://github.com/test/repo/pull/28',
        createdAt: new Date(),
        updatedAt: new Date(),
        author: 'renovate[bot]',
        reviewers: [],
        assignees: [],
        labels: ['dependencies'],
        draft: false,
      },
    ]

    const dashboardData: DashboardData = {
      repository: { owner: 'test-owner', name: 'test-repo', provider: 'github' },
      openPRs: mockPRs,
      detectedDependencies: { packageJson: [], dependencyFiles: [], githubActions: [] },
      lastUpdated: new Date(),
    }

    const result = generator.generateDashboard(dashboardData)

    // Should extract package names from Renovate titles
    expect(result.body).toContain('(`phpunit/phpunit`)')
    expect(result.body).toContain('(`symfony/console`)')

    // Should include rebase branch comments
    expect(result.body).toContain('<!-- rebase-branch=renovate/phpunit-phpunit-12.x -->')
    expect(result.body).toContain('<!-- rebase-branch=renovate/symfony-console-7.x -->')
  })
})

/**
 * `includePackageJson`, `includeDependencyFiles` and `includeGitHubActions`
 * were declared, documented in the defaults table as `true`, and read by
 * nothing — every ecosystem was always listed whatever the config said.
 */
describe('per-ecosystem include toggles', () => {
  const generator = new DashboardGenerator()

  function file(path: string, type: PackageFile['type'], depType: PackageFile['dependencies'][number]['type']): PackageFile {
    return {
      path,
      type,
      content: '',
      dependencies: [{ name: `dep-in-${path}`, currentVersion: '1.0.0', type: depType, file: path }],
    }
  }

  const data: DashboardData = {
    repository: { owner: 'o', name: 'r', provider: 'github' },
    openPRs: [],
    detectedDependencies: {
      packageJson: [file('package.json', 'package.json', 'dependencies')],
      dependencyFiles: [file('deps.yaml', 'deps.yaml', 'dependencies')],
      githubActions: [file('.github/workflows/ci.yml', 'github-actions', 'github-actions')],
    },
    lastUpdated: new Date('2024-01-01T00:00:00Z'),
  }

  it('success case - everything is listed by default', () => {
    const { body } = generator.generateDashboard(data)

    expect(body).toContain('<summary>npm</summary>')
    expect(body).toContain('<summary>github-actions</summary>')
    expect(body).toContain('<summary>dependency-files</summary>')
  })

  it('success case - includePackageJson: false drops the npm section only', () => {
    const { body } = generator.generateDashboard(data, { includePackageJson: false })

    expect(body).not.toContain('<summary>npm</summary>')
    expect(body).toContain('<summary>github-actions</summary>')
    expect(body).toContain('<summary>dependency-files</summary>')
  })

  it('success case - includeGitHubActions: false drops the actions section only', () => {
    const { body } = generator.generateDashboard(data, { includeGitHubActions: false })

    expect(body).not.toContain('<summary>github-actions</summary>')
    expect(body).toContain('<summary>npm</summary>')
  })

  it('success case - includeDependencyFiles: false drops the dependency-files section only', () => {
    const { body } = generator.generateDashboard(data, { includeDependencyFiles: false })

    expect(body).not.toContain('<summary>dependency-files</summary>')
    expect(body).toContain('<summary>npm</summary>')
  })

  it('edge case - all three off leaves the heading and nothing under it', () => {
    const { body } = generator.generateDashboard(data, {
      includePackageJson: false,
      includeDependencyFiles: false,
      includeGitHubActions: false,
    })

    expect(body).toContain('## Detected dependencies')
    expect(body).not.toContain('<summary>')
  })
})
