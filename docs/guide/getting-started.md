# Getting Started

Buddy is a Bun-native dependency manager, AI code reviewer, security auditor, and CI repair assistant for modern polyglot repositories — built to complement both [Stacks](https://stacksjs.com) and non-Stacks projects across GitHub, GitLab, and Bitbucket. This guide will help you get started in minutes.

## Installation

Install Buddy globally, or download a standalone binary from [GitHub Releases](https://github.com/stacksjs/buddy/releases):

::: code-group

```bash [bun]
bun add -g @buddysh/buddy
```

```bash [npm]
npm install -g @buddysh/buddy
```

```bash [pantry]
pantry install buddy
```

:::

## Quick Start

### Interactive Setup (Recommended)

The easiest way to get started:

```bash
buddy setup
```

This wizard will guide you through:

- Detecting your project type and package manager
- Migrating from Renovate or Dependabot (if applicable)
- Setting up GitHub Actions workflows
- Configuring update schedules

### Non-Interactive Setup

For CI/CD pipelines:

```bash
# Basic setup with defaults
buddy setup --non-interactive

# With specific preset
buddy setup --non-interactive --preset security --verbose
```

**Available presets:**

- `standard` - Balanced updates (default)
- `high-frequency` - Multiple daily checks
- `security` - Prioritize security patches
- `minimal` - Weekly checks
- `testing` - For development/testing

## Basic Usage

### Scan for Updates

Check for outdated dependencies:

```bash
# Basic scan
buddy scan

# Verbose output
buddy scan --verbose

# Specific packages
buddy scan --packages "react,typescript,@types/node"

# Pattern matching
buddy scan --pattern "@types/*"
```

### Update Dependencies

Create pull requests for updates:

```bash
# Dry run first
buddy update --dry-run

# Apply updates
buddy update

# Specific strategy
buddy update --strategy minor
```

### Check for Rebase Requests

Process PR update requests:

```bash
buddy update-check
buddy update-check --verbose
```

## Update Strategies

| Strategy | Description |
|----------|-------------|
| `all` | All updates regardless of semver impact |
| `major` | Only major version updates |
| `minor` | Minor and patch updates (no majors) |
| `patch` | Only patch updates (most conservative) |

## Supported Ecosystems

Buddy automatically detects and updates:

### Package Managers & Lockfiles

- **Bun** (`bun.lock`, `bun.lockb`)
- **npm** (`package-lock.json`)
- **yarn** (`yarn.lock`)
- **pnpm** (`pnpm-lock.yaml`)
- **Composer** (`composer.json`, `composer.lock`)
- **Pantry / pkgx** (`deps.yaml`, `dependencies.yaml`, `pkgx.yaml`, `.deps.yaml`, `pantry.lock`)
- **Go** (`go.mod`, `go.sum`)
- **Rust** (`Cargo.toml`, `Cargo.lock`)
- **Python** (`pyproject.toml`, `requirements.txt`, `Pipfile`, `uv.lock`, `poetry.lock`, `Pipfile.lock`)
- **Ruby** (`Gemfile`, `Gemfile.lock`)
- **Zig** (`build.zig.zon`)
- **Docker** (`Dockerfile`)

### CI & Workflows

- **GitHub Actions** (`.github/workflows/*.yml`)

## Generated Workflows

After setup, Buddy creates two workflows:

### `buddy.yml`

One unified workflow covering checks, updates and the dashboard:

- Scans for updates on the schedule your [preset](/cli/setup#preset-details) sets, refreshing the dashboard on the same or its own tick
- Rebase and dashboard checkboxes are event-driven, so ticking a box triggers a run immediately
- Runs a daily cleanup pass at 4 AM UTC and a weekly dependency report Monday at 9 AM UTC
- Answers `@buddy` comments and supports manual triggers

### `buddy-security.yml`

Audits your GitHub Actions workflows:

- Runs on pushes and PRs that touch `.github/workflows/**`
- Weekly drift check Monday at 6 AM UTC
- Supports manual triggers

## CLI Reference

```bash
# Setup
buddy setup                    # Interactive setup
buddy setup --non-interactive  # CI/CD mode

# Scanning
buddy scan                     # Scan for updates
buddy scan --verbose           # Detailed output
buddy scan --strategy minor    # Specific strategy

# Updating
buddy update                   # Create update PRs
buddy update --dry-run         # Preview changes

# Maintenance
buddy update-check             # Process rebase requests
buddy dashboard                # Update dashboard issue

# Help
buddy --help
buddy --version
```

## Environment Variables

| Variable | Description |
|----------|-------------|
| `GITHUB_TOKEN` | GitHub API token (required for GitHub PRs, reviews, and dashboards) |
| `BUDDY_TOKEN` | GitHub PAT with `workflow` scope for workflow file updates |
| `GITLAB_TOKEN` | GitLab API token (`api` scope) for GitLab merge requests |
| `BITBUCKET_TOKEN` | Bitbucket repository/workspace token for Bitbucket pull requests |
| `ANTHROPIC_API_KEY` | Anthropic API key for AI code reviews and major-upgrade migrations |
| `OPENAI_API_KEY` | OpenAI API key (when using `ai.provider: 'openai'`) |
| `GOOGLE_API_KEY` | Google AI API key (also supports `GEMINI_API_KEY`) |
| `OPENROUTER_API_KEY` | OpenRouter API key (when using `ai.provider: 'openrouter'`) |

## Next Steps

- Learn about [Configuration](/guide/configuration) options
- Explore [PR Generation](/guide/pr-generation) customization
- See [Usage Examples](/usage) for advanced patterns
