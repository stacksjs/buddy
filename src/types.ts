import type { GitProviderName } from './git/provider'
import type { Drift } from './scanner/resolution-drift'
import type { LogLevel } from './utils/logger'

// The provider contract lives beside its implementations in `src/git/`, and is
// re-exported here so `import type { GitProvider } from '@buddysh/buddy'` keeps
// working. `IMPLEMENTED_PROVIDERS` — not the type — is what gates a name from
// reaching a workflow run.
export type {
  CheckRunResult,
  GitProvider,
  GitProviderName,
  ListWorkflowRunsOptions,
  ProviderBranch,
  ProviderCapabilities,
  ReviewSubmission,
  ReviewThread,
  ReviewSubmissionResult,
  WorkflowRun,
} from './git/provider'

/** Advisory severity, ordered from least to most severe. */
export type VulnerabilitySeverity = 'low' | 'moderate' | 'high' | 'critical'

// Core configuration types
export interface BuddyConfig {
  /** Enable verbose logging. Equivalent to `logLevel: 'debug'`. */
  verbose?: boolean

  /**
   * How much output to emit. Overrides {@link verbose} when both are set.
   *
   * Use `'silent'` when embedding buddy in another tool that owns its own
   * output. Can also be set with `BUDDY_LOG_LEVEL`.
   */
  logLevel?: LogLevel

  /** Repository settings */
  repository?: {
    /**
     * Git provider. Only `github` is implemented; `gitlab` and `bitbucket`
     * type-check but are rejected at validation with a link to the issue
     * tracking them, so a config typo cannot reach a workflow run.
     */
    provider: GitProviderName
    /** Repository owner/organization */
    owner: string
    /** Repository name */
    name: string
    /** Base branch for PRs */
    baseBranch?: string
    /** Access token for API operations */
    token?: string
    /**
     * REST API base URL. Defaults to `GITHUB_API_URL` when set (GitHub Actions
     * exports it on both github.com and Enterprise Server runners), otherwise
     * `https://api.github.com`. Set explicitly for GitHub Enterprise Server,
     * e.g. `https://github.acme.com/api/v3`.
     */
    apiUrl?: string
    /**
     * Web base URL used for links in PR bodies and the dashboard. Defaults to
     * `GITHUB_SERVER_URL`, otherwise `https://github.com`.
     */
    serverUrl?: string
  }

  /** Package registry endpoints, for private or self-hosted mirrors */
  registries?: {
    /** npm registry base URL (default: `.npmrc` `registry=`, else registry.npmjs.org) */
    npm?: string
    /** Per-scope npm registry overrides, keyed by scope including the `@` */
    npmScopes?: Record<string, string>
    /** Composer/Packagist base URL (default: packagist.org) */
    composer?: string
    /**
     * Per-host container registry credentials, keyed by host
     * (`ghcr.io`, `quay.io`, `123.dkr.ecr.us-east-1.amazonaws.com`).
     *
     * Secrets are referenced by environment variable name, never inlined, so
     * a registry can be committed to the repository without committing the
     * credential that reaches it. `ghcr.io` falls back to `GITHUB_TOKEN`
     * automatically, so private GHCR images work in Actions with no config.
     */
    docker?: Record<string, {
      username?: string
      /** Environment variable holding the password */
      passwordEnv?: string
      /** Environment variable holding a pre-issued bearer token */
      tokenEnv?: string
    }>
  }

  /** Security advisory settings */
  security?: {
    /**
     * Query the OSV.dev advisory database and flag dependencies with known
     * vulnerabilities (default: true). Disable for fully offline runs.
     */
    enabled?: boolean
    /**
     * Move updates that resolve a known advisory to the front of the queue so
     * they survive the `maxPRsPerRun` cap (default: true).
     */
    prioritize?: boolean
    /** Label applied to PRs that resolve an advisory (default: `security`) */
    label?: string
    /** Minimum severity to act on (default: `low`, i.e. everything) */
    minimumSeverity?: VulnerabilitySeverity
  }

  /** Update scheduling and strategies */
  schedule?: {
    /** Cron expression for scheduled runs */
    cron?: string
    /** Time zone for scheduling */
    timezone?: string
  }

  /** Package update configuration */
  packages?: {
    /** Update strategy for dependencies */
    strategy: 'major' | 'minor' | 'patch' | 'all'
    /** Packages to ignore */
    ignore?: string[]
    /** File/directory paths to ignore using glob patterns */
    ignorePaths?: string[]
    /** Packages to pin to specific versions */
    pin?: Record<string, string>
    /** Group related packages together */
    groups?: PackageGroup[]
    /** Include prerelease versions (alpha, beta, rc, etc.) */
    includePrerelease?: boolean
    /** Exclude major version updates (even if strategy allows them) */
    excludeMajor?: boolean
    /** Respect "latest" and "*" version indicators (default: true) */
    respectLatest?: boolean
    /**
     * Propose bumps to the runtimes declared under `engines` (default: false).
     *
     * Off by default because an engine constraint is a deployment decision
     * rather than a dependency one: raising `node: '>=20'` to `'>=22'` is a
     * statement about every environment the project runs in, not just the
     * lockfile. The constraint's shape is preserved — a floor stays a floor.
     */
    engines?: boolean
    /** Minimum age in minutes that a package version must have before installation (default: 0) */
    minimumReleaseAge?: number
    /** Package names to exclude from minimum release age requirement */
    minimumReleaseAgeExclude?: string[]
    /**
     * Conditional rules applied to matching updates.
     *
     * Rules are evaluated in order and later matches override earlier ones
     * per field, so a broad rule can set a default and a narrow one refine it.
     * See https://buddy.sh/config#package-rules
     */
    rules?: import('./rules/engine').PackageRule[]
    /**
     * Report packages held below their latest version by a range declared
     * elsewhere in the dependency tree (default: true).
     *
     * These cannot be fixed by updating this repository — somebody has to
     * widen a range in the dependant — so they are surfaced on the dashboard
     * rather than turned into pull requests.
     */
    detectResolutionDrift?: boolean
  }

  /**
   * Pre-merge gates and post-merge actions.
   *
   * The deterministic gates need no AI; the assertion gates degrade to a
   * neutral result rather than a pass when no provider is configured, so a
   * check that could not run never reads as one that succeeded.
   */
  gates?: {
    /** Require a conventional-commit pull request title */
    titleFormat?: 'off' | 'warning' | 'error'
    /** Require a description, optionally with named sections */
    description?: { mode: 'off' | 'warning' | 'error', requireSections?: string[] }
    /** Block dependencies by licence, advisory or deprecation */
    dependencyGate?: {
      mode: 'off' | 'warning' | 'error'
      licenseAllowlist?: string[]
      blockVulnerable?: boolean
      blockDeprecated?: boolean
      /** Block base images whose release cycle no longer gets security fixes */
      blockEol?: boolean
    }
    /** Check that a change addresses the issue it says it closes */
    linkedIssue?: 'off' | 'warning' | 'error'
    /** Repository-specific natural-language assertions */
    custom?: Array<{
      name: string
      assertion: string
      mode?: 'off' | 'warning' | 'error'
    }>
    /** What to do once a pull request merges */
    postMerge?: {
      changelog?: { enabled?: boolean, path?: string }
      commentOnIssues?: boolean
      refreshDashboard?: boolean
    }
  }

  /**
   * Comment posted on newly opened issues, offering Buddy's help.
   *
   * Both actions are opt-in checkboxes: an issue is a request for a
   * conversation as often as for code, and a bot that opens a pull request
   * against every new issue is one a maintainer turns off in a week.
   */
  issues?: {
    /** Post the quick-links comment on new issues (default: false) */
    quickLinks?: boolean
    /** Include dependency context when the issue names a known package */
    dependencyContext?: boolean
  }

  /**
   * Scheduled dependency-health and activity reports.
   *
   * The report is computed from scan results and pull request history, so it
   * works with no AI provider. A configured provider adds a narrative around
   * the numbers; it never produces them.
   */
  reports?: {
    /**
     * Publish the scheduled report (default: false).
     *
     * Governs only the run the generated workflow starts: a cron trigger
     * cannot read this file, so the workflow passes `--scheduled` and the
     * command declines to publish unless this is `true`. A person running
     * `buddy report --publish` by hand has already decided.
     *
     * The cadence itself lives in the workflow's `schedule:` block — there
     * is no config key for it, because nothing at trigger time could read one.
     */
    enabled?: boolean
    /** Reporting window (default: `30d`) */
    period?: '7d' | '30d' | '90d'
    /** What the AI narrative should emphasise */
    prompt?: string
    /** Title of the report issue (default: `Dependency Report`) */
    title?: string
    /** Labels applied to the report issue */
    labels?: string[]
  }

  /**
   * Static analysis settings.
   *
   * Analyzers run whether or not an AI provider is configured, so a repository
   * with no key still gets secret scanning, workflow auditing and whatever
   * external linters the runner has installed.
   */
  analysis?: {
    /** Turn all analyzers off (default: true, they are cheap and local) */
    enabled?: boolean
    /**
     * Per-analyzer switches, keyed by name: `secrets`, `github-actions`,
     * `syntax`, `linter`, `actionlint`, `shellcheck`, `hadolint`,
     * `markdownlint`. Absent means enabled.
     */
    tools?: Record<string, boolean>
  }

  /**
   * AI provider settings.
   *
   * Every AI-powered feature is off unless a provider key is available, and
   * degrades to a no-op rather than failing the run — the dependency bot works
   * exactly as before with no AI configured.
   */
  ai?: {
    /** Turn all AI features off even when a key is present */
    enabled?: boolean
    /**
     * Which provider to use. Omitted, the first provider with an available API
     * key is chosen, in the order anthropic, openai, google, openrouter.
     */
    provider?: 'anthropic' | 'openai' | 'google' | 'openrouter' | 'openai-compatible'
    /**
     * Model alias or concrete ID. Aliases (`opus`, `sonnet`, `haiku`) resolve
     * to current Anthropic models; every other provider needs a concrete ID.
     * Overridable per run with `BUDDY_MODEL`.
     */
    model?: string
    /** Reasoning depth to request (default: provider default) */
    effort?: 'low' | 'medium' | 'high'
    /** Environment variable holding the API key, when not the provider default */
    apiKeyEnv?: string
    /** Base URL override, for gateways and OpenAI-compatible endpoints */
    baseUrl?: string
    /**
     * Hard ceiling on output tokens generated per run. Once reached, further
     * requests fail rather than spending more.
     */
    maxTokensPerRun?: number
    /**
     * Hard ceiling on input tokens sent per run, not counting those a provider's
     * cache served. A review mostly reads, so this is the larger part of its bill.
     */
    maxInputTokensPerRun?: number
    /**
     * Let the agent run commands where they cannot be isolated from Buddy's
     * own credentials (default: false).
     *
     * Isolation needs Linux namespaces: GitHub-hosted runners have them, macOS
     * and most containers do not. Without it a command can read the API keys
     * and tokens Buddy was started with, so by default none is run.
     */
    allowUnisolatedCommands?: boolean
    /**
     * Shell command that runs the tests, for checking whatever an agent wrote
     * (default: the `test` script in package.json).
     */
    testCommand?: string

    /** AI-assisted major version upgrades */
    majorUpgrades?: {
      /** Analyse major updates (default: false — opt in, it costs tokens) */
      enabled?: boolean
      /**
       * Attempt the migration rather than only analysing it (default: false).
       * A wrong migration is far more expensive than a missing one.
       */
      autoMigrate?: boolean
      /** Open as a draft below this confidence (default: `high`) */
      draftBelowConfidence?: 'high' | 'medium'
      /** Maximum agent attempts per upgrade */
      maxAttempts?: number
      /** Globs limiting which packages are analysed; empty means all majors */
      packages?: string[]
    }

    /** AI pull request review settings */
    review?: {
      /**
       * Set to `false` to switch AI review off for this repository, including
       * when someone asks with `@buddy review`.
       *
       * Leaving it unset does not mean off: review already requires both a
       * workflow trigger and a provider key, so this is the override, not the
       * opt-in.
       */
      enabled?: boolean
      /**
       * How thorough to be. `chill` reports only confident defects;
       * `assertive` also reports lower-confidence findings, marked so they can
       * be filtered downstream.
       */
      profile?: 'chill' | 'assertive'
      /** Review draft pull requests on an automatic trigger (default: false) */
      drafts?: boolean
      /** Review automatically on open and push (default: true) */
      autoReview?: boolean
      /**
       * Skip pull requests whose title contains any of these, e.g. `wip`.
       * Matched case-insensitively as a substring.
       */
      ignoreTitleKeywords?: string[]
      /** Skip pull requests opened by these users */
      ignoreUsernames?: string[]
      /** Only review pull requests into these branches, e.g. `['main', 'release/*']`; `!` excludes */
      baseBranches?: string[]
      /** Only review pull requests with one of these labels; `!` in front rules one out, e.g. `!wip` */
      labels?: string[]
      /** Only review pull requests that change something matching these globs; `!` excludes */
      paths?: string[]
      /** Request changes at this severity, or never (default: never) */
      requestChangesOn?: 'never' | 'critical'
      /**
       * How many requests one review may take. A pull request too large for one
       * is reviewed in parts, and what is left over by the next review.
       * (default: 4)
       */
      maxPasses?: number
      /**
       * How many times the model may search or read the rest of the repository
       * for each of those requests. 0 shows it the diff only. (default: 10)
       */
      maxLookups?: number
      /** Post only the summary and walkthrough, no inline findings */
      summaryOnly?: boolean
      /**
       * Gitignore-style path filters, applied on top of the built-in
       * exclusions for lock files and build output. `!` excludes.
       */
      pathFilters?: string[]
      /**
       * Guidance applied when reviewing files matching a glob, e.g.
       * `{ path: 'src/security/**', instructions: 'Flag any new network call' }`.
       */
      pathInstructions?: Array<{ path: string, instructions: string }>
      /**
       * Files describing the repository's conventions, read from the base
       * branch. Set to `false` to disable, or list paths to override the
       * defaults (CLAUDE.md, AGENTS.md, .cursorrules and similar).
       */
      guidelineFiles?: string[] | false
      /** Global guidance prepended to every review */
      instructions?: string
    }
  }

  /**
   * Where to send notifications about what buddy did.
   *
   * Credentials are referenced by environment variable name, never inlined,
   * so a destination can be committed without committing its credential.
   */
  notifications?: {
    slack?: { webhookEnv?: string, events?: string[] }
    discord?: { webhookEnv?: string, events?: string[] }
    /** Signed JSON POSTs to your own endpoints */
    webhooks?: Array<{ url: string, secretEnv?: string, events?: string[] }>
  }

  /** Maximum number of PRs to create per workflow run (default: 10) */
  maxPRsPerRun?: number

  /** PR generation settings */
  pullRequest?: {
    /** Commit message format */
    commitMessageFormat?: string
    /** PR title format */
    titleFormat?: string
    /** PR body template */
    bodyTemplate?: string
    /** Auto-merge settings */
    autoMerge?: {
      enabled: boolean
      strategy: 'merge' | 'squash' | 'rebase'
      /**
       * Which updates may merge without review: `patch-only`, `minor-only`,
       * `security-only` or `all`. A PR qualifies when any listed condition
       * accepts it.
       *
       * An empty or missing list means nothing auto-merges — the safe reading
       * of a half-written config.
       */
      conditions?: string[]
      /**
       * Require passing checks before merging (default: true).
       *
       * Only meaningful on repositories without branch protection, where
       * buddy merges directly instead of handing the PR to GitHub's own
       * auto-merge queue.
       */
      requireGreenCI?: boolean
      /** Label that suppresses auto-merge on a PR (default: `no-auto-merge`) */
      optOutLabel?: string
    }
    /** Reviewers to assign */
    reviewers?: string[]
    /**
     * GitHub teams to request review from, by team slug (without the
     * organisation prefix).
     */
    teamReviewers?: string[]
    /** Assignees to assign */
    assignees?: string[]
    /** Labels to add */
    labels?: string[]
  }

  /** Release notes configuration */
  releaseNotes?: {
    /** Enable release notes in PRs (default: true) */
    enabled?: boolean
    /** Sanitize GitHub references (#123, issue/PR URLs) to prevent spam notifications (default: true) */
    sanitizeReferences?: boolean
    /** Maximum number of releases to show per package (default: 3) */
    maxReleases?: number
    /** Maximum character length per release body (default: 1000) */
    maxBodyLength?: number
    /** Include compare links between versions (default: true) */
    includeCompareLinks?: boolean
  }

  /** Workflow generation settings */
  workflows?: {
    /** Enable workflow generation */
    enabled?: boolean
    /** Output directory for workflows */
    outputDir?: string
    /** Workflow templates to generate */
    templates?: {
      /** Generate comprehensive multi-strategy workflow */
      comprehensive?: boolean
      /** Generate daily patch updates workflow */
      daily?: boolean
      /** Generate weekly minor updates workflow */
      weekly?: boolean
      /** Generate monthly major updates workflow */
      monthly?: boolean
      /** Generate Docker-based workflow */
      docker?: boolean
      /** Generate monorepo workflow */
      monorepo?: boolean
    }
    /** Custom workflow configurations */
    custom?: {
      /** Workflow name */
      name: string
      /** Cron schedule */
      schedule: string
      /** Update strategy */
      strategy?: 'major' | 'minor' | 'patch' | 'all'
      /** Auto-merge enabled */
      autoMerge?: boolean
      /** Reviewers */
      reviewers?: string[]
      /** Assignees */
      assignees?: string[]
      /** Labels */
      labels?: string[]
    }[]
  }

  /** Dependency Dashboard settings */
  dashboard?: {
    /** Enable dependency dashboard */
    enabled?: boolean
    /** Dashboard title */
    title?: string
    /** Dashboard body template */
    bodyTemplate?: string
    /** Labels to add to dashboard issue */
    labels?: string[]
    /** Assignees to assign to dashboard issue */
    assignees?: string[]
    /** Include package.json dependencies */
    includePackageJson?: boolean
    /** Include dependency files (deps.yaml, etc.) */
    includeDependencyFiles?: boolean
    /** Include GitHub Actions */
    includeGitHubActions?: boolean
    /** Show open PRs section */
    showOpenPRs?: boolean
    /** Show detected dependencies section */
    showDetectedDependencies?: boolean
    /** Show deprecated dependencies section */
    showDeprecatedDependencies?: boolean
    /** Issue number to update (if it exists) */
    issueNumber?: number
    /**
     * Pin the dashboard issue to the top of the repository's issue list
     * (default: false).
     *
     * GitHub allows at most three pinned issues per repository; when that
     * limit is already reached the dashboard is still created, just unpinned.
     */
    pin?: boolean
  }
}

export type BuddyOptions = Partial<BuddyConfig>

export interface PackageGroup {
  /** Group name */
  name: string
  /** Package patterns to include */
  patterns: string[]
  /** Update strategy for this group */
  strategy?: 'major' | 'minor' | 'patch' | 'all'
}

// Package management types
export interface PackageFile {
  /** File path relative to repository root */
  path: string
  /** Type of package file */
  type: 'package.json' | 'bun.lock' | 'bun.lockb' | 'package-lock.json' | 'yarn.lock' | 'pnpm-lock.yaml' | 'deps.yaml' | 'deps.yml' | 'dependencies.yaml' | 'dependencies.yml' | 'pkgx.yaml' | 'pkgx.yml' | '.deps.yaml' | '.deps.yml' | 'composer.json' | 'composer.lock' | 'github-actions' | 'Dockerfile' | 'compose' | 'build.zig.zon' | 'pantry.lock' | 'python' | 'rust' | 'go' | 'ruby'
  /** Raw file content */
  content: string
  /** Parsed dependencies */
  dependencies: Dependency[]
}

export interface Dependency {
  /** Package name */
  name: string
  /** Current version or range */
  currentVersion: string
  /** Dependency type */
  type: 'dependencies' | 'devDependencies' | 'peerDependencies' | 'optionalDependencies' | 'require' | 'require-dev' | 'github-actions' | 'docker-image' | 'zig-dependencies' | 'python' | 'rust' | 'go' | 'ruby' | 'engines' | 'catalog'
  /** File where dependency is defined */
  file: string
  /** Line number in file */
  line?: number
  /** Additional metadata (e.g., URL, hash for Zig dependencies) */
  metadata?: Record<string, string>
}

export interface PackageUpdate {
  /** Package name */
  name: string
  /** Current version */
  currentVersion: string
  /** New version available */
  newVersion: string
  /** Update type */
  updateType: 'major' | 'minor' | 'patch'
  /** Dependency type */
  dependencyType: Dependency['type']
  /** Source file */
  file: string
  /** Package metadata from registry */
  metadata?: PackageMetadata
  /**
   * Ecosystem-specific values resolved while detecting the update, for
   * ecosystems whose manifests record more than a version.
   *
   * Zig pins a tarball URL alongside a content-addressed hash, and both have
   * to change together or `zig build` fails verification. pnpm catalogs need
   * the catalog name, because two catalogs may name the same package at
   * different versions and each has to keep its own.
   */
  resolved?: {
    /** Replacement source URL */
    url?: string
    /** Replacement integrity hash */
    hash?: string
    /** pnpm catalog the entry belongs to */
    catalog?: string
    /**
     * Commit a SHA-pinned GitHub Action moves to: the commit `newVersion`
     * tags. The pin stays a SHA; only its `# vX.Y.Z` comment names the tag.
     */
    sha?: string
    /** Artifact hashes of {@link newVersion}, for requirements that pin them */
    hashes?: string[]
    /** What to write as it is, for `packages.pin`, in place of keeping the declared operator */
    constraint?: string
  }
  /** Release notes URL */
  releaseNotesUrl?: string
  /** Changelog URL */
  changelogUrl?: string
  /** Homepage URL */
  homepage?: string
  /**
   * Known advisories affecting {@link currentVersion} that {@link newVersion}
   * resolves. Populated by the advisory service when `security.enabled`.
   */
  securityAdvisories?: SecurityAdvisory[]
}

/**
 * A known vulnerability affecting a specific dependency version, as reported
 * by the OSV.dev aggregated advisory database.
 */
export interface SecurityAdvisory {
  /** Primary advisory identifier, e.g. `GHSA-xxxx-yyyy-zzzz` */
  id: string
  /** Related identifiers such as CVE numbers */
  aliases: string[]
  /** One-line summary of the vulnerability */
  summary: string
  /** Normalized severity */
  severity: VulnerabilitySeverity
  /** Advisory detail page */
  url?: string
  /** Direct GitHub Security Advisory URL when a GHSA identifier is present */
  ghsaUrl?: string
  /** First version that is not affected, when the advisory states one */
  fixedVersion?: string
  /** Human-readable affected version range, e.g. `>= 4.0.0, < 4.13.24` */
  vulnerableRange?: string
  /** Numeric CVSS v3 base score (0.0 - 10.0) when available */
  cvssScore?: number
  /** Raw CVSS vector string when available */
  cvssVector?: string
  /** Associated CWE identifiers, e.g. `['CWE-352']` */
  cweIds?: string[]
  /** ISO-8601 publication timestamp */
  publishedAt?: string
  /** ISO-8601 last-modified timestamp */
  modifiedAt?: string
}

export interface PackageMetadata {
  /** Package name */
  name: string
  /** Package description */
  description?: string
  /** Repository URL */
  repository?: string
  /** Homepage URL */
  homepage?: string
  /** License */
  license?: string
  /** Author information */
  author?: string | { name: string, email?: string }
  /** Keywords */
  keywords?: string[]
  /** Latest version */
  latestVersion: string
  /** All available versions */
  versions: string[]
  /** Versions by the tag they are published under, such as `next` */
  distTags?: Record<string, string>
  /** Versions the maintainers have deprecated */
  deprecatedVersions?: string[]
  /** Weekly download count */
  weeklyDownloads?: number
  /** Dependencies */
  dependencies?: Record<string, string>
  /** Dev dependencies */
  devDependencies?: Record<string, string>
  /** Peer dependencies */
  peerDependencies?: Record<string, string>
}

export interface FileChange {
  /** File path */
  path: string
  /** File content */
  content: string
  /** Change type */
  type: 'create' | 'update' | 'delete'
  /** How `content` is written; plain text when absent */
  encoding?: 'base64'
  /**
   * Text `content` was worked out from, null when there was no file. A commit
   * straight to a branch is refused when the file no longer reads like this.
   */
  previous?: string | null
  /** Whether the file can be run; as it was when absent */
  executable?: boolean
}

export interface PullRequestOptions {
  /** PR title */
  title: string
  /** PR body/description */
  body: string
  /** Head branch (source) */
  head: string
  /** Base branch (target) */
  base: string
  /** Draft status */
  draft?: boolean
  /** Reviewers to assign */
  reviewers?: string[]
  /** Team reviewers to assign */
  teamReviewers?: string[]
  /** Assignees to assign */
  assignees?: string[]
  /** Labels to add */
  labels?: string[]
  /** Milestone to assign */
  milestone?: number
}

export interface PullRequest {
  /** PR number */
  number: number
  /** PR title */
  title: string
  /** PR body/description */
  body: string
  /** Head branch */
  head: string
  /** Base branch */
  base: string
  /** PR state */
  state: 'open' | 'closed' | 'merged'
  /** PR URL */
  url: string
  /** Creation date */
  createdAt: Date
  /** Last update date */
  updatedAt: Date
  /** Merge date (if merged) */
  mergedAt?: Date
  /** When it was closed, merged or not, where the provider says so */
  closedAt?: Date
  /** Author */
  author: string
  /** Reviewers */
  reviewers: string[]
  /** Assignees */
  assignees: string[]
  /** Labels */
  labels: string[]
  /** Is draft */
  draft: boolean
  /** Whether the pull request originates from a fork repository */
  isFromFork?: boolean
  /** Head commit SHA when reported by the provider */
  headSha?: string
  /** Whether it is queued to merge by itself, when reported by the provider */
  isQueuedToMerge?: boolean
}

export interface IssueOptions {
  /** Issue title */
  title: string
  /** Issue body/description */
  body: string
  /** Assignees to assign */
  assignees?: string[]
  /** Labels to add */
  labels?: string[]
  /** Milestone to assign */
  milestone?: number
}

/** A version pinned in a place Buddy does not update. */
export interface UnmanagedVersion {
  file: string
  name: string
  version: string
}

export interface Issue {
  /** Issue number */
  number: number
  /** Issue title */
  title: string
  /** Issue body/description */
  body: string
  /** Issue state */
  state: 'open' | 'closed'
  /** Issue URL */
  url: string
  /** Creation date */
  createdAt: Date
  /** Last update date */
  updatedAt: Date
  /** Close date (if closed) */
  closedAt?: Date
  /** Author */
  author: string
  /** Set when the provider says the author is an app or belongs to the repository */
  isAuthorTrusted?: boolean
  /** Assignees */
  assignees: string[]
  /** Labels */
  labels: string[]
  /** Is pinned */
  pinned?: boolean
}

// Update scanning and processing types
/** Which sizes of update to propose. */
export type UpdateStrategy = 'major' | 'minor' | 'patch' | 'all'

/** The part of a repository's updates one run looks at. */
export interface UpdateSelection {
  /** Strategy for this run, instead of `packages.strategy` */
  strategy?: UpdateStrategy
  /** Only these packages */
  packages?: string[]
}

export interface UpdateScanResult {
  /** Total packages scanned */
  totalPackages: number
  /** Available updates */
  updates: PackageUpdate[]
  /** Grouped updates */
  groups: UpdateGroup[]
  /** Scan timestamp */
  scannedAt: Date
  /** Scan duration in milliseconds */
  duration: number
  /** Dependencies whose latest version could not be looked up, sorted by name */
  unchecked?: string[]
  /**
   * Groups as they would be under another strategy, for every package. An open
   * pull request may carry updates this run did not look for.
   */
  atStrategy?: (strategy: UpdateStrategy) => Promise<UpdateGroup[]>
}

export interface UpdateGroup {
  /** Group name */
  name: string
  /** Updates in this group */
  updates: PackageUpdate[]
  /** Group update type (highest severity) */
  updateType: 'major' | 'minor' | 'patch'
  /** PR title for this group */
  title: string
  /** PR body for this group */
  body: string
}

/**
 * A single dependency change recorded in a pull request's metadata manifest.
 *
 * Field names are deliberately short: the manifest is embedded in every PR
 * body and competes with release notes for GitHub's 65,536 character limit.
 */
export interface PRManifestUpdate {
  /** Package name */
  name: string
  /** Version or range before the update */
  current: string
  /** Version or range the PR moves to */
  target: string
  /** Semver impact of the change. Omitted from size-reduced manifests. */
  type?: 'major' | 'minor' | 'patch'
  /** Manifest file the change applies to */
  file: string
  /**
   * Where in the manifest the dependency is declared. Omitted from
   * size-reduced manifests.
   */
  dependencyType?: string
}

/**
 * Machine-readable description of what a buddy pull request changes,
 * embedded in the PR body as an HTML comment.
 *
 * Rebasing and auto-closing read this instead of re-parsing the rendered
 * markdown tables, so PR body formatting can change freely without breaking
 * PR lifecycle logic.
 */
export interface PRManifest {
  /** Manifest schema version, for forward compatibility */
  schemaVersion: number
  /** Dependency changes contained in the PR */
  updates: PRManifestUpdate[]
  /** Update group that produced the PR */
  group?: string
  /** Update strategy in effect when the PR was generated */
  strategy?: string
  /** Head branch the PR was opened from */
  branch?: string
  /** ISO timestamp of generation */
  generatedAt?: string
  /**
   * Set when the update list was shortened to keep the manifest within its
   * size ceiling. Consumers that need the complete set — rebase group
   * matching, for one — must treat a truncated manifest as unusable rather
   * than acting on a partial view.
   */
  truncated?: boolean
}

export interface DashboardData {
  /** Open pull requests */
  openPRs: PullRequest[]
  /** Detected package files and their dependencies */
  detectedDependencies: {
    /** Package.json files */
    packageJson: PackageFile[]
    /** Dependency files (deps.yaml, etc.) */
    dependencyFiles: PackageFile[]
    /** GitHub Actions files */
    githubActions: PackageFile[]
  }
  /** Deprecated dependencies found */
  deprecatedDependencies?: DeprecatedDependency[]
  /** Dependencies with known, unresolved security advisories */
  vulnerableDependencies?: VulnerableDependency[]
  /** Why the security check could not finish; nothing listed then means nothing */
  securityCheckIncomplete?: string
  /**
   * Packages held below their latest version by a range declared elsewhere in
   * the dependency tree. Reported rather than turned into pull requests: the
   * fix belongs in another repository.
   */
  cappedDependencies?: Drift[]
  /** Versions pinned where Buddy does not write */
  unmanagedVersions?: UnmanagedVersion[]
  /** Repository information */
  repository: {
    owner: string
    name: string
    provider: string
  }
  /** Last update timestamp */
  lastUpdated: Date
}

/** A dependency version with one or more known advisories against it. */
export interface VulnerableDependency {
  /** Package name */
  name: string
  /** Version currently declared or resolved in the repository */
  currentVersion: string
  /** Ecosystem the advisory database matched, e.g. `npm` */
  ecosystem: string
  /** File where the dependency is declared or locked */
  file: string
  /** Advisories affecting {@link currentVersion} */
  advisories: SecurityAdvisory[]
  /** Whether the dependency is pulled in transitively via a lockfile */
  isTransitive?: boolean
  /** Dependency chain from a direct dependency to this package, e.g. `['@modelcontextprotocol/sdk@1.32.2', 'hono@4.13.23']` */
  dependencyPath?: string[]
  /** Every version of the package its lock file holds */
  installedVersions?: string[]
  /** Minimum version that resolves all fixable advisories for this package */
  recommendedVersion?: string
  /** Actionable remediation guidance */
  remediation?: string
  /** The override that fixes it, where one can */
  override?: SuggestedOverride
}

/** An entry that makes a package manager install a fixed version. */
export interface SuggestedOverride {
  /** The package, or `name@3` for one major */
  key: string
  range: string
  /** File the package manager reads overrides from */
  file: string
  /** Where in it, such as `resolutions` or `pnpm.overrides` */
  field: string
}

/** Aggregated counts across a repository vulnerability audit. */
export interface VulnerabilityAuditSummary {
  totalVulnerabilities: number
  vulnerablePackages: number
  critical: number
  high: number
  moderate: number
  low: number
  directPackages: number
  transitivePackages: number
  fixableVulnerabilities: number
  unfixableVulnerabilities: number
  scannedPackages: number
  scannedLockfiles: string[]
  /**
   * Declared packages nothing could be said about: no lockfile or version says
   * which release is used, or they come from a private registry
   */
  uncheckedPackages?: string[]
}

/** Full result of a repository-wide dependency security audit. */
export interface VulnerabilityAuditReport {
  auditedAt: string
  rootDir: string
  minimumSeverity: VulnerabilitySeverity
  summary: VulnerabilityAuditSummary
  vulnerabilities: VulnerableDependency[]
}

export interface DeprecatedDependency {
  /** Package name */
  name: string
  /** Current version being used */
  currentVersion: string
  /** Datasource (npm, bun, composer, etc.) */
  datasource: string
  /** File where dependency is defined */
  file: string
  /** Dependency type */
  type: string
  /** Whether a replacement PR is available */
  replacementAvailable: boolean
  /** Suggested replacement package (if available) */
  suggestedReplacement?: string
  /** Deprecation message from registry */
  deprecationMessage?: string
}

// CLI and command types
export interface BuddyCommand {
  /** Command name */
  name: string
  /** Command description */
  description: string
  /** Command options */
  options?: CommandOption[]
  /** Command action */
  action: (args: any) => Promise<void>
}

export interface CommandOption {
  /** Option name */
  name: string
  /** Option description */
  description: string
  /** Option type */
  type: 'string' | 'boolean' | 'number'
  /** Default value */
  default?: any
  /** Is required */
  required?: boolean
  /** Option alias */
  alias?: string
}

// Utility types
export interface Logger {
  info: (message: string, ...args: any[]) => void
  warn: (message: string, ...args: any[]) => void
  error: (message: string, ...args: any[]) => void
  debug: (message: string, ...args: any[]) => void
  success: (message: string, ...args: any[]) => void
}

export interface VersionRange {
  /** Raw version string */
  raw: string
  /** Parsed version range */
  range: string
  /** Is exact version */
  isExact: boolean
  /** Satisfies version */
  satisfies: (version: string) => boolean
  /** Get latest version that satisfies range */
  getLatest: (versions: string[]) => string | null
}

// Error types
export class BuddyError extends Error {
  constructor(
    message: string,
    public code?: string,
    public details?: any,
  ) {
    super(message)
    this.name = 'BuddyError'
  }
}

export class PackageRegistryError extends BuddyError {
  constructor(message: string, public packageName?: string) {
    super(message, 'REGISTRY_ERROR')
    this.name = 'PackageRegistryError'
  }
}

export class GitProviderError extends BuddyError {
  constructor(message: string, public operation?: string) {
    super(message, 'GIT_PROVIDER_ERROR')
    this.name = 'GitProviderError'
  }
}

export class ConfigurationError extends BuddyError {
  constructor(message: string, public configKey?: string) {
    super(message, 'CONFIG_ERROR')
    this.name = 'ConfigurationError'
  }
}
