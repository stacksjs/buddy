# Migrating from Renovate

This guide provides detailed instructions for migrating from Renovate to Buddy, including configuration mappings and best practices.

## Automated Migration

Buddy can automatically detect and migrate most Renovate configurations:

```bash
buddy setup
```

The migration process will:

- 🔍 Detect Renovate config files (`renovate.json`, `.renovaterc`, `package.json`)
- ⚙️ Convert settings to Buddy format
- ⚠️ Identify incompatible features
- 📋 Generate detailed migration report

## Configuration Mapping

### Basic Settings

| Renovate Setting | Buddy Equivalent | Notes |
|-----------------|---------------------|-------|
| `extends` | None | Reported; write out the settings you rely on |
| `schedule` | Workflow preset | The closest one; edit the workflow's cron lines for exact times |
| `automerge`, `automergeStrategy` | `pullRequest.autoMerge` | When only package rules merge, `conditions` is empty so that nothing else does |
| `ignoreDeps` | `packages.ignore` | |
| `ignorePaths` | `packages.ignorePaths` | |
| `minimumReleaseAge` | `packages.minimumReleaseAge` | `"3 days"` becomes minutes |
| `prHourlyLimit` | `maxPRsPerRun` | Counts per run |
| `baseBranches` | `repository.baseBranch` | One branch only |
| `labels`, `assignees`, `reviewers` | The same under `pullRequest` | |
| `packageRules` | `packages.rules` | See [package rules](/config#package-rules) |
| `major`, `minor`, `patch`, `npm`, `docker`, … | Rules matching that update type or ecosystem | |
| Anything else | None | Listed in the migration report by name |

### Schedule Conversion

Updates run when the generated workflow runs. `buddy setup` picks the preset
closest to the Renovate schedule; change the `cron` lines in
`.github/workflows/buddy.yml` for exact times.

| Renovate | Buddy preset | Runs |
|----------|--------------|------|
| `"before 6am"` | `high-frequency` | Several times a day |
| `"every weekday"` and other daily schedules | `standard` | Daily |
| One day a week, weekends, monthly and less often | `minimal` | Weekly |

### Package Rules Migration

**Simple Package Rules:**

```typescript
// Renovate
{
  "packageRules": [
    {
      "matchPackageNames": ["react", "react-dom"],
      "groupName": "React packages"
    }
  ]
}

// Buddy
{
  packages: {
    groups: [
      {
        name: 'React packages',
        patterns: ['react', 'react-dom'],
        strategy: 'all'
      }
    ]
  }
}
```

**Pattern-Based Rules:**

```typescript
// Renovate
{
  "packageRules": [
    {
      "matchPackagePatterns": ["^@types/"],
      "groupName": "TypeScript definitions",
      "schedule": ["before 6am on Monday"]
    }
  ]
}

// Buddy
{
  packages: {
    groups: [
      {
        name: 'TypeScript definitions',
        patterns: ['@types/*'],
        strategy: 'all'
      }
    ],
    rules: [
      {
        matchPackages: ['@types/*'],
        schedule: '* 0-5 * * 1' // Only before 6 AM on a Monday
      }
    ]
  }
}
```

**Update Type Rules:**

```typescript
// Renovate
{
  "packageRules": [
    {
      "matchUpdateTypes": ["major"],
      "enabled": false
    },
    {
      "matchUpdateTypes": ["patch"],
      "automerge": true
    }
  ]
}

// Buddy
{
  packages: {
    strategy: 'minor', // Excludes major updates
    groups: [
      {
        name: 'Patch Updates',
        patterns: ['*'],
        strategy: 'patch',
        autoMerge: true
      }
    ]
  }
}
```

### Advanced Features

**Dependency Dashboard:**

```typescript
// Renovate
{
  "dependencyDashboard": true,
  "dependencyDashboardTitle": "Dependency Updates"
}

// Buddy
{
  dashboard: {
    enabled: true,
    title: 'Dependency Updates',
    pin: true,
    labels: ['dependencies']
  }
}
```

**Auto-merge Configuration:**

```typescript
// Renovate
{
  "automerge": true,
  "automergeType": "pr",
  "automergeStrategy": "squash",
  "packageRules": [
    {
      "matchUpdateTypes": ["patch"],
      "automerge": true
    },
    {
      "matchUpdateTypes": ["major"],
      "automerge": false
    }
  ]
}

// Buddy
{
  pullRequest: {
    autoMerge: {
      enabled: true,
      strategy: 'squash'
    }
  },
  packages: {
    groups: [
      {
        name: 'Patch Updates',
        patterns: ['*'],
        strategy: 'patch',
        autoMerge: true
      },
      {
        name: 'Major Updates',
        patterns: ['*'],
        strategy: 'major',
        autoMerge: false
      }
    ]
  }
}
```

## Incompatible Features

Some Renovate features don't have direct equivalents in Buddy:

### ❌ Not Supported

- **Preset Extensions** (`extends`): Use explicit configuration
- **Regex Managers** (`regexManagers`): Manual configuration needed
- **Custom Datasources**: Limited to npm, Composer, GitHub Actions
- **Complex Scheduling Logic**: Use cron expressions instead
- **Branch Prefix Customization**: Fixed `buddy/` prefix

### ⚠️ Requires Manual Setup

- **Custom PR Templates**: Configure in `pullRequest.bodyTemplate`
- **Platform-specific Settings**: Adapt to GitHub Actions workflows
- **Complex Grouping Logic**: Simplify to pattern-based groups

## Migration Examples

### Conservative Setup

For teams wanting minimal changes:

```typescript
// Equivalent to Renovate's config:base
export default {
  schedule: {
    cron: '0 2 * * 1', // Weekly
    timezone: 'UTC'
  },
  packages: {
    strategy: 'minor', // No major updates
    ignore: [
      // Add packages you want to manage manually
    ]
  },
  pullRequest: {
    autoMerge: {
      enabled: false // Manual review required
    },
    reviewers: ['@team-leads'],
    labels: ['dependencies']
  }
} satisfies BuddyConfig
```

### Advanced Setup

For teams using complex Renovate configurations:

```typescript
export default {
  schedule: {
    cron: '0 2 * * *', // Daily
    timezone: 'America/New_York'
  },
  packages: {
    strategy: 'all',
    rules: [
      {
        matchPackages: ['@types/*', 'typescript'],
        groupName: 'TypeScript',
        autoMerge: true
      },
      {
        matchPackages: ['eslint*', '@typescript-eslint/*'],
        groupName: 'ESLint',
        strategy: 'minor',
        schedule: '0 2 * * 1' // Only proposed on a Monday run
      },
      {
        matchPackages: ['react', 'react-dom', '@types/react'],
        groupName: 'React Ecosystem',
        strategy: 'minor',
        autoMerge: false // Requires review
      },
      {
        matchUpdateTypes: ['patch'],
        groupName: 'Patch Updates',
        autoMerge: true,
        labels: ['auto-merge']
      }
    ]
  },
  pullRequest: {
    autoMerge: {
      enabled: true,
      strategy: 'squash',
      conditions: ['patch-only']
    },
    titleFormat: 'chore(deps): {action} {packages}',
    labels: ['dependencies', 'automated']
  },
  dashboard: {
    enabled: true,
    title: 'Dependency Dashboard',
    pin: true,
    includePackageJson: true,
    includeGitHubActions: true
  }
} satisfies BuddyConfig
```

## Step-by-Step Migration

### 1. Backup Current Configuration

```bash
# Backup Renovate config
cp renovate.json renovate.json.backup
# or for package.json config
jq '.renovate' package.json > renovate-config.backup.json
```

### 2. Run Automated Migration

```bash
buddy setup
```

Review the migration report and note any warnings or incompatible features.

### 3. Test Configuration

```bash
# Test scanning
buddy scan --verbose

# Test update process (dry run)
buddy update --dry-run
```

### 4. Validate Generated Workflows

Check the generated GitHub Actions workflows:

- `.github/workflows/buddy.yml` — the unified workflow: rebase checks, dependency updates and the dashboard
- `.github/workflows/buddy-security.yml` — the security audit, kept separate so it triggers on its own path filters

### 5. Gradual Transition

1. **Week 1**: Run both Renovate and Buddy in parallel
2. **Week 2**: Compare PR quality and timing
3. **Week 3**: Disable Renovate, monitor Buddy
4. **Week 4**: Remove Renovate configuration

### 6. Cleanup

```bash
# Remove Renovate files
rm renovate.json .renovaterc .renovaterc.json

# Remove package.json renovate config
npm pkg delete renovate

# Disable Renovate app in GitHub (if installed)
# Visit: https://github.com/settings/installations
```

## Troubleshooting

### Common Issues

**Complex scheduling not migrated correctly:**
```typescript
// Convert manually using cron expressions
// Use: https://crontab.guru/ for help
```

**Package rules too complex:**
```typescript
// Simplify to basic patterns and groups
// Use multiple groups instead of complex rules
```

**Custom managers not working:**
```typescript
// Buddy focuses on standard package managers
// For custom files, consider manual updates
```

### Getting Help

- 📖 Check the main [Migration Guide](/advanced/migration)
- 🔧 Review [Configuration](/config) options
- 💬 Ask in [Discord](https://stacksjs.com/discord)
- 🐛 Report issues on [GitHub](https://github.com/stacksjs/buddy/issues)

## Best Practices

### ✅ Do

- Start with automated migration
- Test thoroughly before removing Renovate
- Simplify complex configurations
- Use standard cron expressions
- Monitor PR quality during transition

### ❌ Don't

- Remove Renovate immediately
- Ignore migration warnings
- Use overly complex grouping
- Skip dry-run testing
- Forget to update team documentation

Renovate's flexibility comes with complexity. Buddy aims for simplicity while maintaining power - your migration might be a good opportunity to simplify your dependency management strategy.
