# Configuration

Buddy can be configured using a `buddy.config.ts` _(or `buddy.config.js`)_ file and it will be automatically loaded when running buddy commands.

Buddy automatically detects and updates multiple dependency file formats including `package.json`, pkgx dependency files (`deps.yaml`, `pkgx.yaml`), Launchpad dependency files that use the same registry format, and GitHub Actions workflow dependencies.

## Basic Configuration

```typescript
// buddy.config.ts
import type { BuddyConfig } from '@buddysh/buddy'

const config: BuddyConfig = {
  // Enable verbose logging
  verbose: true,

  // Repository configuration (required for PR creation)
  repository: {
    provider: 'github',
    owner: 'your-org',
    name: 'your-repo',
    baseBranch: 'main', // optional, defaults to the repository's default branch
  },

  // Package update configuration
  packages: {
    strategy: 'patch', // 'major' | 'minor' | 'patch' | 'all'
    ignore: [
      '@types/node', // Ignore specific packages
      'eslint', // Keep manual control
      'actions/checkout', // Ignore specific GitHub Actions
    ],
    pin: {
      react: '^18.0.0', // Pin to specific version ranges
    },
  },

  // Pull request configuration
  pullRequest: {
    reviewers: ['team-lead', 'senior-dev'],
    assignees: ['maintainer'],
    labels: ['dependencies', 'automated'],
    autoMerge: {
      enabled: true,
      strategy: 'squash',
      conditions: ['patch-only'],
    },
  },

  // Scheduling configuration
  schedule: {
    cron: '0 2 * * 1', // Weekly on Monday at 2 AM
    timezone: 'UTC',
  },
}

export default config
```

## Advanced Configuration

### Dependency File Support

Buddy automatically scans your project for various dependency file formats:

```typescript
// Buddy automatically detects these file types:
const supportedFiles = [
  'package.json', // npm dependencies
  'deps.yaml', // Launchpad/pkgx dependencies
  'deps.yml', // Launchpad/pkgx dependencies (alternative extension)
  'dependencies.yaml', // Alternative dependency format
  'dependencies.yml', // Alternative dependency format
  'pkgx.yaml', // pkgx-specific dependencies
  'pkgx.yml', // pkgx-specific dependencies
  '.deps.yaml', // Hidden dependency configuration
  '.deps.yml', // Hidden dependency configuration
]
```

All dependency files are parsed using the `ts-pantry` library and updates are applied while preserving formatting, comments, and version prefixes (`^`, `~`, `>=`, etc.).

### Package Groups

Organize related packages for coordinated updates:

```typescript
const config: BuddyConfig = {
  packages: {
    strategy: 'all',
    groups: [
      {
        name: 'React Ecosystem',
        patterns: ['react', 'react-dom', '@types/react'],
        strategy: 'minor',
      },
      {
        name: 'Build Tools',
        patterns: ['typescript', 'vite', 'rollup'],
        strategy: 'patch',
      },
      {
        name: 'Testing',
        patterns: ['jest', '@types/jest', 'testing-library/*'],
        strategy: 'minor',
      },
    ],
  },
}
```

### Package Rules

Groups handle "these packages travel together". Rules handle everything else:
conditional labels, reviewers, auto-merge, priorities and holds, matched on any
combination of package name, ecosystem, dependency type, file path, update type
and installed version.

Rules are evaluated in order. Later matches override earlier ones **per field**,
so a broad rule can set a default and a narrow one refine it. List effects —
labels, reviewers, assignees — accumulate instead of replacing, because a
package matching both a "security" and a "frontend" rule should carry both sets
rather than whichever happened to be last.

#### Matchers

All matchers present on a rule must match (AND within a rule).

| Matcher               | Matches on                                              |
| --------------------- | ------------------------------------------------------- |
| `matchPackages`       | Package names or globs (`@types/*`)                     |
| `matchEcosystems`     | `npm`, `composer`, `github-actions`, `docker`, `pkgx`, `zig`, `python`, `rust`, `go`, `ruby` |
| `matchDepTypes`       | `dependencies`, `devDependencies`, `peerDependencies`, … |
| `matchUpdateTypes`    | `major`, `minor`, `patch`                               |
| `matchFiles`          | Globs on the manifest path, for monorepo directories    |
| `matchCurrentVersion` | Semver range the _installed_ version must satisfy       |

A rule with no matchers applies to every update. Configuration validation
rejects that unless you write an explicit catch-all matcher, because a
matcherless rule is almost always a typo'd matcher — and a typo does not
disable a rule, it widens it.

Write that catch-all as `matchPackages: ['*']`. A `*` also matches the `/` in a
scoped name, so it covers `@types/node` as well as `react`. `['@scope/*']`
targets one scope, and a leading `!` excludes.

#### Effects

| Effect              | Does                                                     |
| ------------------- | -------------------------------------------------------- |
| `enabled: false`    | Drops matching updates entirely                          |
| `schedule`          | Cron window in which updates may be proposed and merged; with `enabled: false`, the window in which they are dropped |
| `scheduleTimezone`  | IANA time zone `schedule` is written in                  |
| `strategy`          | Narrows what may be proposed, independent of the global   |
| `groupName`         | Puts matching updates in a named group                    |
| `labels`            | Adds labels to the pull request                           |
| `reviewers`         | Requests review, unioned with `pullRequest.reviewers`     |
| `assignees`         | Assigns, unioned with `pullRequest.assignees`             |
| `autoMerge`         | Allows unattended merge — see the caveat below            |
| `autoMigrate`       | Attempts the migration for matching majors                |
| `minimumReleaseAge` | Minutes a version must have been published                |
| `engines`           | Propose bumps to the runtimes under `engines` (default off). `node` moves between long-term support releases |
| `prPriority`        | Ordering within `maxPRsPerRun`; higher goes first         |

`prPriority` is applied **before** the per-run cap, so a high-priority group
survives a cap that would otherwise have cut it.

`autoMerge` resolves conservatively across a group: **every** update in the pull
request must allow it. One package that must not merge unattended holds back the
whole PR containing it. `autoMigrate` resolves the other way — one package
opting in is enough, since migrating what can be migrated leaves everything else
exactly as it would have been.

#### Cookbook

**Hold back majors on one package** while everything else updates normally:

```typescript
rules: [
  { matchPackages: ['react', 'react-dom'], matchUpdateTypes: ['major'], enabled: false },
]
```

**Auto-merge types-only patches**, keeping everything else manual:

```typescript
rules: [
  {
    matchPackages: ['@types/*'],
    matchUpdateTypes: ['patch'],
    autoMerge: true,
    labels: ['types', 'automerge'],
  },
]
```

**Per-workspace reviewers** in a monorepo:

```typescript
rules: [
  { matchFiles: ['packages/api/**'], reviewers: ['backend-team'] },
  { matchFiles: ['packages/web/**'], reviewers: ['frontend-team'] },
]
```

**Weekend-only majors** — the schedule is a _window_, not a firing minute, so a
Tuesday run holds these back and a Saturday run lets them through:

```typescript
rules: [
  {
    matchUpdateTypes: ['major'],
    schedule: '* * * * 6,0',
    scheduleTimezone: 'Europe/Berlin',
  },
]
```

**Hold a legacy version series** while letting the modern one move:

```typescript
rules: [
  { matchPackages: ['vue'], matchCurrentVersion: '<3.0.0', enabled: false },
]
```

**Prioritise security-relevant dependencies** so they survive the per-run cap:

```typescript
rules: [
  { matchPackages: ['**'], prPriority: 0 },
  { matchDepTypes: ['dependencies'], prPriority: 10, labels: ['runtime'] },
]
```

#### Migrating from Renovate

`buddy setup` converts Renovate `packageRules` automatically.
`matchPackageNames`, `matchPackagePrefixes`, `matchDepTypes`, `matchFileNames`,
`matchManagers`, `matchCurrentVersion`, `automerge`, `labels`, `reviewers`,
`assignees`, `groupName`, `prPriority` and `minimumReleaseAge` all map across.

Three things do not, and the migration report names each one rather than
approximating it:

- **Schedules in natural language** (`"after 10pm every weekday"`); buddy rules

  take cron, and translating prose would be guessing. A cron schedule keeps its
  days and loses its hours, which your workflow decides.

- **Update types** Renovate has and buddy does not — `digest`, `pin`,

  `lockFileMaintenance`, `rollback`, `replacement`.

- **`matchPackagePatterns` that use real regex features.** Anchored prefixes

  (`^@types/`) convert exactly; anything else is copied verbatim with a warning,
  because a rule that silently matches the wrong packages is worse than one you
  have to rewrite.

### Custom PR Templates

Customize pull request formatting:

```typescript
const config: BuddyConfig = {
  pullRequest: {
    titleFormat: 'chore(deps): {updateType} {packages}',
    commitMessageFormat: 'chore(deps): update {packages}',
    bodyTemplate: `
# 🤖 Automated Dependency Update

{updateTable}

## 📋 Changes
{releaseNotes}

## 🔧 Configuration

- Strategy: {strategy}
- Packages: {packageCount}
- Labels: {labels}

    `,
  },
}
```

### Workflow Generation

Configure GitHub Actions workflow generation:

```typescript
const config: BuddyConfig = {
  workflows: {
    enabled: true,
    outputDir: '.github/workflows',
    templates: {
      daily: true,
      weekly: true,
      monthly: false,
      comprehensive: true,
      docker: false,
      monorepo: false,
    },
    custom: [
      {
        name: 'Security Updates',
        schedule: '0 */6 * * *', // Every 6 hours
        strategy: 'patch',
        autoMerge: true,
        reviewers: ['security-team'],
        labels: ['security', 'dependencies'],
      },
    ],
  },
}
```

## Configuration Options

### Repository Settings

| Option | Type | Description | Default |
|--------|------|-------------|---------|
| `provider` | `'github' \| 'gitlab' \| 'bitbucket'` | Where the repository is hosted | Required |
| `owner` | `string` | Repository owner/organization | Required |
| `name` | `string` | Repository name | Required |
| `baseBranch` | `string` | Base branch for PRs | The repository's default branch |
| `token` | `string` | Access token (use env var) | `undefined` |
| `apiUrl` | `string` | REST API base URL, for GitHub Enterprise Server | `$GITHUB_API_URL`, else `<https://api.github.com>` |
| `serverUrl` | `string` | Web base URL used for links | `$GITHUB_SERVER_URL`, else `<https://github.com>` |

### Package Settings

| Option | Type | Description | Default |
|--------|------|-------------|---------|
| `strategy` | `'major' \| 'minor' \| 'patch' \| 'all'` | Update strategy | `'all'` |
| `ignore` | `string[]` | Package names to ignore, matched exactly | `[]` |
| `pin` | `Record<string, string>` | Pin packages to versions | `{}` |
| `groups` | `PackageGroup[]` | Package groupings | `undefined` |

The strategy selects which semver impacts are proposed: `all` admits every
update, `major` majors only, `minor` minors and patches, `patch` patches only.

`ignore` is compared by exact package name — `@types/*` matches nothing and
silently ignores nothing. Use a [package rule](#package-rules) with
`matchPackages` when you want a pattern. (`ignorePaths`, which takes file
paths, does use globs.)

### Logging

| Option | Type | Description | Default |
|--------|------|-------------|---------|
| `verbose` | `boolean` | Shorthand for `logLevel: 'debug'` | `false` |
| `logLevel` | `'silent' \| 'error' \| 'warn' \| 'info' \| 'debug'` | How much output to emit. Overrides `verbose` | `'info'` |

A setting Buddy does not have is named when the configuration is loaded, along
with the one you probably meant. A value of the wrong type stops the run.

Set `logLevel: 'silent'` when embedding Buddy in another tool that owns its
own output. `BUDDY_LOG_LEVEL` sets the same value from the environment.

### Registry Settings

For private or self-hosted package registries. When unset, Buddy reads
`registry=` and `@scope:registry=` from the project and home `.npmrc`, matching
what npm itself would resolve, and `[install] registry` and `[install.scopes]`
from the project's `bunfig.toml`.

Credentials come from the same files and are sent only to the registry they are
written for:

```ini
@acme:registry=https://npm.acme.com
//npm.acme.com/:_authToken=${NPM_TOKEN}
```

Pass the variable to the workflow step that runs Buddy. Buddy's own secrets,
such as `GITHUB_TOKEN` and AI provider keys, are never expanded here, except
that GitHub's and GitLab's tokens may be used for their own package registries
(`//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}`). A user-level file set
through `NPM_CONFIG_USERCONFIG`, as `actions/setup-node` does, is read too.

| Option | Type | Description | Default |
|--------|------|-------------|---------|
| `registries.npm` | `string` | npm registry base URL | `.npmrc`, else `<https://registry.npmjs.org>` |
| `registries.npmScopes` | `Record<string, string>` | Per-scope registry overrides, keyed by scope including `@` | `.npmrc` |
| `registries.composer` | `string` | Composer/Packagist base URL | `<https://packagist.org>` |

```typescript
const config: BuddyConfig = {
  registries: {
    npm: 'https://npm.internal.acme.com',
    npmScopes: {
      '@acme': 'https://npm.acme.com',
    },
  },
}
```

### Security Settings

Buddy checks every dependency against the [OSV.dev](https://osv.dev)
advisory database and annotates updates that resolve a known vulnerability.

| Option | Type | Description | Default |
|--------|------|-------------|---------|
| `security.enabled` | `boolean` | Query OSV for known vulnerabilities | `true` |
| `security.prioritize` | `boolean` | Put advisory fixes in their own PR, created first | `true` |
| `security.label` | `string` | Label applied to PRs that resolve an advisory | `'security'` |
| `security.minimumSeverity` | `'low' \| 'moderate' \| 'high' \| 'critical'` | Ignore advisories below this severity | `'low'` |

With `prioritize` on (the default), vulnerable dependencies are grouped into a
single `fix(deps): update vulnerable dependencies` PR that is created before any
routine update, so a `maxPRsPerRun` cap can never starve a security fix. The PR
body and the dependency dashboard both list the advisory ID, severity, and the
version that fixes it.

Set `security.enabled: false` for fully offline runs.

### Pull Request Settings

| Option | Type | Description | Default |
|--------|------|-------------|---------|
| `reviewers` | `string[]` | GitHub usernames for review | `[]` |
| `assignees` | `string[]` | GitHub usernames to assign | `[]` |
| `labels` | `string[]` | Labels to add, on top of the automatic set | `[]` |
| `autoMerge` | `AutoMergeConfig` | Auto-merge configuration, see [Auto-Merge](/features/auto-merge) | `undefined` |

### Pull Request Templates

`titleFormat`, `commitMessageFormat` and `bodyTemplate` accept `{token}` placeholders. Unknown tokens are left as-is rather than blanked, so a typo is visible instead of silently dropping content.

| Token | Available in | Value |
|---|---|---|
| `{title}` | title | The generated title |
| `{message}` | commit message | The generated commit message |
| `{group}` | all | Update group name, e.g. `Non-Major Updates` |
| `{count}`, `{package_count}` | all | Number of packages in the PR |
| `{strategy}` | all | Configured update strategy |
| `{update_type}` | all | Highest semver impact in the group |
| `{packages}` | all | Comma-separated package names |
| `{updates_table}` | body | The generated dependency tables and release notes |
| `{footer}` | body | The rebase/retry checkbox |

```ts
pullRequest: {
  titleFormat: '[deps] {title}',
  commitMessageFormat: 'deps: {message}',
  bodyTemplate: '# {group}\n\n{updates_table}\n\n{footer}',
}
```

A custom `bodyTemplate` replaces the generated prose, but the rebase checkbox and the machine-readable manifest are always appended — rebasing and auto-closing read the manifest, so a template cannot break the PR lifecycle.

### Resolution Drift

`packages.detectResolutionDrift` (default `true`) reports packages held below their latest version by a range declared elsewhere in the dependency tree. They appear on the [dependency dashboard](/features/dependency-dashboard) rather than as pull requests, because no change to this repository can move them.

### Pinning Packages

`packages.pin` holds a package at an exact version. Every declaration is compared with the pin, whether or not a newer release is out. One that says anything else, `^5.8.2` included, gets an update to exactly the pinned version: `5.8.2` in a `package.json`, `==5.8.2` for Python, `=5.8.2` for Cargo. Peer ranges stay as they are, and so do requirements with hashes and Zig dependencies, which Buddy asks you to move by hand.

```ts
packages: {
  strategy: 'all',
  pin: {
    'typescript': '5.8.2',
    '@types/node': '20.11.0',
  },
}
```

Use `packages.ignore` instead when you want a package left alone entirely.

## Environment Variables

Buddy uses these environment variables:

```bash
# Required for GitHub operations
GITHUB_TOKEN=ghp_xxxxxxxxxxxx

# Optional: the workflow token, a PAT with `repo` and `workflow` scopes. Also the
# last fallback for API operations, used only when GITHUB_TOKEN is unset
BUDDY_TOKEN=ghp_xxxxxxxxxxxx

# Optional: fallback for read-only calls (registry lookups, release notes)
GH_TOKEN=ghp_xxxxxxxxxxxx

# Optional: GitHub Enterprise Server. GitHub Actions sets both automatically
GITHUB_API_URL=https://github.acme.com/api/v3
GITHUB_SERVER_URL=https://github.acme.com

# Optional: custom npm registry (also read from .npmrc)
NPM_CONFIG_REGISTRY=https://npm.acme.com

# Optional: Composer registry
COMPOSER_REGISTRY_URL=https://packagist.acme.com

# Optional: lifts Docker Hub's anonymous rate limit
DOCKERHUB_TOKEN=dckr_pat_xxxxxxxxxxxx

# Optional: output verbosity (silent|error|warn|info|debug)
BUDDY_LOG_LEVEL=info

# Optional: per-request HTTP timeout in milliseconds (default: 30000)
BUDDY_HTTP_TIMEOUT_MS=30000

# Optional: Bun configuration
BUN_CONFIG_NO_CACHE=false
```

### Token precedence

For git and pull request operations the token is resolved in this order:
`repository.token` from your config, then `GITHUB_TOKEN`, then `BUDDY_TOKEN`.
The ambient CI token deliberately comes first: it attributes pull requests to
the CI bot rather than to whoever's personal token happens to be in the
environment.

Because GitHub Actions always injects `GITHUB_TOKEN`, `BUDDY_TOKEN` never wins
that lookup on a runner. It has a different job there — it is picked up
separately as the _workflow_ token, which is what lets Buddy commit changes to
files under `.github/workflows/`. Set both: `GITHUB_TOKEN` for the API and PR
work, `BUDDY_TOKEN` for the elevated `workflow` scope.

## GitHub Enterprise Server

Buddy runs unmodified against GitHub Enterprise Server. On a GHES runner,
GitHub Actions exports `GITHUB_API_URL` and `GITHUB_SERVER_URL` automatically,
so no configuration is needed. Outside Actions, set them explicitly:

```typescript
const config: BuddyConfig = {
  repository: {
    provider: 'github',
    owner: 'acme',
    name: 'app',
    apiUrl: 'https://github.acme.com/api/v3',
    serverUrl: 'https://github.acme.com',
  },
}
```

On GHE.com, `apiUrl` is `https://api.<your-subdomain>.ghe.com`. `serverUrl` follows
from `apiUrl` when you leave it out.

Release notes and Zig packages on github.com are read from github.com, and so is
any action your server does not have. Your Enterprise token is never sent there.
Those requests are anonymous, which GitHub limits to 60 an hour; set
`GITHUB_COM_TOKEN` to a github.com token without any scopes to raise that. The
same goes for a project on GitLab or Bitbucket, whose own token is not one
GitHub knows.

## Configuration Validation

Buddy validates your configuration when it loads, before any network or git
work happens, and reports every problem it finds at once:

```bash
buddy scan
```

```text
Invalid buddy configuration (2 issues):
  • packages.strategy: expected one of "major", "minor", "patch", "all", got "minr"
  • packages.groups[0].patterns: expected a non-empty array of patterns, got []
```

Validation covers update strategies, package groups, cron expressions, registry
and API URLs, severities, log levels, and the numeric bounds on
`maxPRsPerRun`, `minimumReleaseAge`, and the release-notes limits.

You can also run it yourself:

```typescript
import { formatConfigIssues, validateConfig } from '@buddysh/buddy'

const issues = validateConfig(config)
if (issues.length > 0)
  console.error(formatConfigIssues(issues))
```

## Multiple Configurations

For different environments or workflows:

```typescript
// buddy.config.ts
const isDev = process.env.NODE_ENV === 'development'
const isCI = process.env.CI === 'true'

const config: BuddyConfig = {
  verbose: isDev,
  packages: {
    strategy: isCI ? 'patch' : 'all',
    ignore: isDev ? [] : ['@types/node'],
  },
  pullRequest: {
    autoMerge: {
      enabled: isCI,
      strategy: 'squash',
    },
  },
}

export default config
```

## TypeScript Support

Full TypeScript support with type checking:

```typescript
import type { BuddyConfig, PackageGroup } from '@buddysh/buddy'

// Type-safe configuration
const config: BuddyConfig = {
  // TypeScript will validate all options
  packages: {
    strategy: 'patch', // ✅ Valid
    // strategy: 'invalid', // ❌ TypeScript error
  },
}

// Custom package groups with types
const groups: PackageGroup[] = [
  {
    name: 'Frontend',
    patterns: ['react', 'vue'],
    strategy: 'minor',
  },
]
```

## Configuration Examples

### Conservative Project

```typescript
export default {
  packages: {
    strategy: 'patch',
    ignore: ['react', 'vue'], // Keep frameworks stable
  },
  pullRequest: {
    reviewers: ['tech-lead'],
    autoMerge: { enabled: false }, // Manual review required
  },
} satisfies BuddyConfig
```

### Aggressive Updates

```typescript
export default {
  packages: {
    strategy: 'all',
    groups: [
      {
        name: 'Core Dependencies',
        patterns: ['react*', 'vue*'],
        strategy: 'minor', // More conservative for core
      },
    ],
  },
  pullRequest: {
    autoMerge: {
      enabled: true,
      strategy: 'squash',
      conditions: ['patch-only'],
    },
  },
} satisfies BuddyConfig
```

_Then run:_

```bash
buddy update
```

## Supported Dependency Types

Buddy provides comprehensive dependency management across four categories:

### Package Dependencies

#### npm Ecosystem

- **package.json** - Traditional npm, Bun, yarn, pnpm dependencies
- Managed via `bun outdated` for accurate version detection

#### PHP/Composer Ecosystem

- **composer.json** - PHP dependencies from Packagist
- **composer.lock** - Lock file with exact versions
- Managed via `composer outdated` and Packagist API integration

#### pkgx/Launchpad Ecosystem

- **deps.yaml**/**deps.yml** - Launchpad/pkgx dependency declarations
- **dependencies.yaml**/**dependencies.yml** - Alternative format
- **pkgx.yaml**/**pkgx.yml** - pkgx-specific files
- **.deps.yaml**/**.deps.yml** - Hidden configuration files
- Managed via `ts-pantry` library integration

### GitHub Actions

#### Workflow Files

- **.github/workflows/*.yml** - GitHub Actions workflow files
- **.github/workflows/*.yaml** - Alternative YAML extension
- Managed via GitHub releases API

#### Action Detection

Buddy automatically detects `uses:` statements in workflow files:

```yaml
# All these formats are supported
steps:

  - uses: actions/checkout@v4 # Standard format
  - uses: oven-sh/setup-bun@v2 # Quoted
  - uses: actions/cache@v4.1.0 # Single quoted
  - uses: crazy-max/ghaction-docker@v3 # Third-party

```

#### Excluded Actions

- Local actions: `./local-action`
- Actions without versions: `actions/checkout`

### Configuration Examples

#### Ignore Specific Packages

```typescript
const config: BuddyConfig = {
  packages: {
    ignore: [
      // npm packages
      'react', // Keep React version stable
      '@types/node', // Manual Node.js type updates

      // Composer packages
      'laravel/framework', // Skip Laravel updates
      'php', // Platform requirement (auto-skipped)

      // GitHub Actions
      'actions/checkout', // Skip action updates
      'oven-sh/setup-bun', // Keep specific version
    ],
  },
}
```

Every entry is an exact package name. To exclude a whole family, match it with
a rule instead:

```typescript
const config: BuddyConfig = {
  packages: {
    rules: [
      { matchPackages: ['@types/*'], enabled: false },
    ],
  },
}
```

#### Strategy Application

Update strategies apply to all dependency types:

```typescript
const config: BuddyConfig = {
  packages: {
    strategy: 'patch', // Patch updates only, across npm, pkgx, AND GitHub Actions
  },
}
```

#### Pull Request Integration

All three dependency types appear in separate tables within pull requests, providing clear organization and appropriate metadata for each ecosystem.

To learn more, head over to the [documentation](https://buddy.sh/).
