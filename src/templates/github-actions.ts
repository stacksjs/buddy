import type { NotificationConfig } from '../events/sinks'
import type { BuddyConfig } from '../types'
import { notificationEnvEntries } from '../events/sinks'
import { bunInstallStep, updateSetupSteps } from './steps'
import { expandCron } from '../scheduler/cron'

export interface WorkflowConfig {
  name: string
  schedule: string
  strategy?: 'major' | 'minor' | 'patch' | 'all'
  timezone?: string
  autoMerge?: boolean | {
    enabled: boolean
    strategy: 'merge' | 'squash' | 'rebase'
    conditions?: string[]
  }
  reviewers?: string[]
  assignees?: string[]
  labels?: string[]
  /** Notification settings, whose credentials the steps need */
  notifications?: BuddyConfig['notifications']
}

/** Quote text that YAML would read as something else, such as `Deps: weekly`. */
function yamlString(text: string): string {
  return /^[A-Z][\w ().-]*$/i.test(text) ? text : JSON.stringify(text)
}

function notificationEnv(notifications: BuddyConfig['notifications'], indent: number): string {
  return notificationEnvEntries(notifications as NotificationConfig | undefined, indent)
}

export class GitHubActionsTemplate {
  /**
   * Generate GitHub Actions workflow
   */
  static generateWorkflow(config: WorkflowConfig): string {
    // Reviewers, assignees and labels travel as flags. The workflow runs
    // `./buddy update` against whatever buddy.config.ts the checkout carries,
    // so a per-workflow override can only reach it through the command line —
    // these fields were accepted and silently dropped before this.
    const list = (values?: string[]): string =>
      (values ?? []).map(value => value.replace(/'/g, '')).filter(Boolean).join(',')
    const prFlags = [
      list(config.reviewers) ? ` --reviewers '${list(config.reviewers)}'` : '',
      list(config.assignees) ? ` --assignees '${list(config.assignees)}'` : '',
      list(config.labels) ? ` --labels '${list(config.labels)}'` : '',
    ].join('')
    const autoMergeEnabled = typeof config.autoMerge === 'boolean'
      ? config.autoMerge
      : Boolean(config.autoMerge?.enabled)

    const workflow = `name: ${yamlString(config.name)}

on:
  schedule:
    - cron: '${expandCron(config.schedule)}'
  workflow_dispatch: # Allow manual triggering
    inputs:
      strategy:
        description: 'Update strategy'
        required: false
        default: '${config.strategy || 'all'}'
        type: choice
        options:
          - all
          - major
          - minor
          - patch
      dry_run:
        description: 'Dry run (preview only)'
        required: false
        default: false
        type: boolean

env:
  GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}${notificationEnv(config.notifications, 2)}

permissions:
  contents: write
  pull-requests: write
  issues: write
  actions: read
  checks: read
  statuses: read

concurrency:
  group: \${{ github.workflow }}-\${{ github.ref }}
  cancel-in-progress: false

jobs:
  dependency-updates:
    runs-on: ubuntu-latest
    timeout-minutes: 30

    steps:
      - name: Checkout repository
        uses: actions/checkout@v4
        with:
          token: \${{ secrets.GITHUB_TOKEN }}
${updateSetupSteps()}
      - name: Run Buddy dependency updates
        env:
          STRATEGY: \${{ github.event.inputs.strategy || '${config.strategy || 'all'}' }}
          DRY_RUN: \${{ github.event.inputs.dry_run || 'false' }}
        run: |
          if [ "\$DRY_RUN" = "true" ]; then
            bunx @buddysh/buddy update --strategy "\$STRATEGY" --dry-run --verbose${prFlags}
          else
            bunx @buddysh/buddy update --strategy "\$STRATEGY" --verbose${prFlags}
          fi

      - name: Auto-merge eligible PRs
        if: \${{ ${autoMergeEnabled ? 'true' : 'false'} }}
        run: bunx @buddysh/buddy update-check --verbose
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
`

    return workflow
  }

  /**
   * Generate workflow for different scheduling strategies
   */
  static generateScheduledWorkflows(config?: BuddyConfig): Record<string, string> {
    // Global reviewers and labels are deliberately not baked in: the runtime
    // reads `pullRequest` from buddy.config.ts on every run, and freezing
    // today's values into the YAML would shadow every later config edit.
    const autoMergeConfig = config?.pullRequest?.autoMerge

    // Determine auto-merge settings based on configuration
    const dailyAutoMerge = autoMergeConfig?.enabled && autoMergeConfig.conditions?.includes('patch-only')
      ? autoMergeConfig
      : autoMergeConfig?.enabled ?? true // Default to enabled for daily patch updates

    const weeklyAutoMerge = autoMergeConfig?.enabled && !autoMergeConfig.conditions?.includes('patch-only')
      ? autoMergeConfig
      : false // Conservative for minor updates

    const monthlyAutoMerge = false // Never auto-merge major updates

    return {
      'dependency-updates-daily.yml': this.generateWorkflow({
        name: 'Daily Dependency Updates',
        schedule: config?.schedule?.cron || '0 2 * * *', // 2 AM daily
        strategy: 'patch',
        autoMerge: dailyAutoMerge,
        notifications: config?.notifications,
      }),

      'dependency-updates-weekly.yml': this.generateWorkflow({
        name: 'Weekly Dependency Updates',
        schedule: '0 2 * * 1', // 2 AM Monday
        strategy: 'minor',
        autoMerge: weeklyAutoMerge,
        notifications: config?.notifications,
      }),

      'dependency-updates-monthly.yml': this.generateWorkflow({
        name: 'Monthly Dependency Updates',
        schedule: '0 2 1 * *', // 2 AM first of month
        strategy: 'major',
        autoMerge: monthlyAutoMerge,
        notifications: config?.notifications,
      }),
    }
  }

  /**
   * Generate comprehensive workflow with multiple strategies
   */
  static generateComprehensiveWorkflow(config?: BuddyConfig): string {
    return `name: Buddy Dependency Updates

on:
  schedule:
    # Patch updates daily at 2 AM
    - cron: '0 2 * * *'
    # Minor updates twice weekly at 2 AM (Monday, Thursday)
    - cron: '0 2 * * 1,4'
    # Major updates monthly at 2 AM (first of month)
    - cron: '0 2 1 * *'

  workflow_dispatch:
    inputs:
      strategy:
        description: 'Update strategy'
        required: true
        default: 'all'
        type: choice
        options:
          - all
          - major
          - minor
          - patch
      dry_run:
        description: 'Dry run (preview only)'
        required: false
        default: false
        type: boolean
      packages:
        description: 'Specific packages (comma-separated)'
        required: false
        type: string

env:
  GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}${notificationEnv(config?.notifications, 2)}

permissions:
  contents: write
  pull-requests: write
  issues: write
  actions: read
  checks: read
  statuses: read

concurrency:
  group: \${{ github.workflow }}-\${{ github.ref }}
  cancel-in-progress: false

jobs:
  determine-strategy:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    outputs:
      strategy: \${{ steps.strategy.outputs.strategy }}
      auto_merge: \${{ steps.strategy.outputs.auto_merge }}
    steps:
      - name: Determine update strategy
        id: strategy
        env:
          INPUT_STRATEGY: \${{ github.event.inputs.strategy }}
          EVENT_SCHEDULE: \${{ github.event.schedule }}
        run: |
          if [ "\${{ github.event_name }}" = "workflow_dispatch" ]; then
            echo "strategy=\$INPUT_STRATEGY" >> \$GITHUB_OUTPUT
            echo "auto_merge=false" >> \$GITHUB_OUTPUT
          elif [ "\$EVENT_SCHEDULE" = "0 2 * * *" ]; then
            echo "strategy=patch" >> \$GITHUB_OUTPUT
            echo "auto_merge=true" >> \$GITHUB_OUTPUT
          elif [ "\$EVENT_SCHEDULE" = "0 2 * * 1,4" ]; then
            echo "strategy=minor" >> \$GITHUB_OUTPUT
            echo "auto_merge=false" >> \$GITHUB_OUTPUT
          else
            echo "strategy=major" >> \$GITHUB_OUTPUT
            echo "auto_merge=false" >> \$GITHUB_OUTPUT
          fi

  dependency-updates:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    needs: determine-strategy

    steps:
      - name: Checkout repository
        uses: actions/checkout@v4
        with:
          token: \${{ secrets.GITHUB_TOKEN }}
${updateSetupSteps()}
      - name: Scan for updates
        env:
          STRATEGY: \${{ needs.determine-strategy.outputs.strategy }}
          PACKAGES: \${{ github.event.inputs.packages || '' }}
        run: |
          if [ "\$PACKAGES" != "" ]; then
            bunx @buddysh/buddy scan --packages "\$PACKAGES" --verbose
          else
            bunx @buddysh/buddy scan --strategy "\$STRATEGY" --verbose
          fi

      - name: Apply updates
        if: \${{ github.event.inputs.dry_run != 'true' }}
        env:
          STRATEGY: \${{ needs.determine-strategy.outputs.strategy }}
          PACKAGES: \${{ github.event.inputs.packages || '' }}
        run: |
          if [ "\$PACKAGES" != "" ]; then
            bunx @buddysh/buddy update --packages "\$PACKAGES" --verbose
          else
            bunx @buddysh/buddy update --strategy "\$STRATEGY" --verbose
          fi

      - name: Dry run mode
        if: \${{ github.event.inputs.dry_run == 'true' }}
        env:
          STRATEGY: \${{ needs.determine-strategy.outputs.strategy }}
          PACKAGES: \${{ github.event.inputs.packages || '' }}
        run: |
          echo "🔍 Dry run mode - showing what would be updated"
          if [ "\$PACKAGES" != "" ]; then
            bunx @buddysh/buddy update --packages "\$PACKAGES" --dry-run --verbose
          else
            bunx @buddysh/buddy update --strategy "\$STRATEGY" --dry-run --verbose
          fi

      - name: Auto-merge eligible updates
        if: \${{ needs.determine-strategy.outputs.auto_merge == 'true' && github.event.inputs.dry_run != 'true' }}
        run: bunx @buddysh/buddy update-check --verbose
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
`
  }

  /**
   * Generate Docker-based workflow for complex setups
   */
  static generateDockerWorkflow(config?: BuddyConfig): string {
    return `name: Buddy Dependencies (Docker)

on:
  schedule:
    - cron: '0 2 * * 1' # Weekly on Monday
  workflow_dispatch:

concurrency:
  group: \${{ github.workflow }}-\${{ github.ref }}
  cancel-in-progress: false

permissions:
  contents: write
  pull-requests: write
  issues: write

jobs:
  dependency-updates:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    container:
      image: oven/bun:latest

    steps:
      # The image has no git, without which there is nothing to compare with.
      - name: Install git
        run: apt-get update && apt-get install --yes --no-install-recommends git ca-certificates

      - name: Checkout
        uses: actions/checkout@v4
        with:
          fetch-depth: 0

      # The checkout belongs to the runner's user, and this container is root.
      - name: Trust the checkout
        run: git config --global --add safe.directory "\$GITHUB_WORKSPACE"
${bunInstallStep()}
      - name: Run Buddy updates
        run: bunx @buddysh/buddy update --verbose
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}${notificationEnv(config?.notifications, 10)}
`
  }

  /**
   * Generate workflow for monorepos
   */
  static generateMonorepoWorkflow(config?: BuddyConfig): string {
    return `name: Buddy Monorepo Updates

on:
  schedule:
    - cron: '0 2 * * 1'
  workflow_dispatch:

concurrency:
  group: \${{ github.workflow }}-\${{ github.ref }}
  cancel-in-progress: false

permissions:
  contents: write
  pull-requests: write
  issues: write

jobs:
  # One run for all of them: Buddy finds every package itself, and a run per
  # package would have them overwrite each other's branches.
  update-workspaces:
    runs-on: ubuntu-latest
    timeout-minutes: 30

    steps:
      - name: Checkout repository
        uses: actions/checkout@v4
        with:
          fetch-depth: 0
${updateSetupSteps()}
      - name: Update every workspace
        run: bunx @buddysh/buddy update --verbose
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}${notificationEnv(config?.notifications, 10)}
`
  }

  /**
   * Generate custom workflow from configuration
   */
  static generateCustomWorkflow(
    customConfig: {
      name: string
      schedule: string
      strategy?: 'major' | 'minor' | 'patch' | 'all'
      autoMerge?: boolean | { enabled: boolean, strategy: 'merge' | 'squash' | 'rebase', conditions?: string[] }
      reviewers?: string[]
      assignees?: string[]
      labels?: string[]
    },
    config?: BuddyConfig,
  ): string {
    // Determine auto-merge configuration
    let autoMergeConfig: boolean | { enabled: boolean, strategy: 'merge' | 'squash' | 'rebase', conditions?: string[] } = false

    if (customConfig.autoMerge !== undefined) {
      // Use explicit custom config
      autoMergeConfig = customConfig.autoMerge
    }
    else if (config?.pullRequest?.autoMerge) {
      // Use global auto-merge config, respecting conditions
      const autoMerge = config.pullRequest.autoMerge
      if (autoMerge.enabled) {
        // Check if strategy matches conditions
        if (autoMerge.conditions?.includes('patch-only') && customConfig.strategy === 'patch') {
          autoMergeConfig = autoMerge
        }
        else if (!autoMerge.conditions?.includes('patch-only')) {
          autoMergeConfig = autoMerge
        }
      }
    }

    return this.generateWorkflow({
      name: customConfig.name,
      schedule: customConfig.schedule,
      strategy: customConfig.strategy || 'all',
      autoMerge: autoMergeConfig,
      // Only the per-workflow overrides are baked in; global `pullRequest`
      // settings are read from config at runtime, and freezing them into the
      // YAML would shadow every later edit.
      reviewers: customConfig.reviewers ?? [],
      assignees: customConfig.assignees ?? [],
      labels: customConfig.labels ?? [],
      notifications: config?.notifications,
    })
  }

  /**
   * Generate the security-audit workflow that runs `buddy security`
   * against `.github/workflows/*` on push, PR, schedule, and manual
   * dispatch. Output is emitted as inline annotations via the `github`
   * reporter when running on a runner.
   *
   * Driver: protect against supply-chain attack patterns (Shai-Hulud-class
   * worms) by failing CI on workflow misconfiguration.
   *
   * @param defaultBranch - Branch whose pushes to audit
   */
  static generateSecurityAuditWorkflow(defaultBranch: string = 'main'): string {
    return `name: GH Actions Security Audit

on:
  push:
    branches: [${yamlString(defaultBranch)}]
    paths:
      - '.github/workflows/**'
  pull_request:
    paths:
      - '.github/workflows/**'
  schedule:
    - cron: '0 6 * * 1' # Monday 06:00 UTC — weekly drift check
  workflow_dispatch:

permissions:
  contents: read

jobs:
  audit:
    name: Audit GitHub Actions workflows
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - name: Checkout repository
        uses: actions/checkout@v4

      - name: Setup Bun
        uses: oven-sh/setup-bun@v2

      - name: Run buddy security
        run: bunx --bun @buddysh/buddy security
`
  }
}
