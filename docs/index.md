---
layout: home

hero:
  name: "buddy"
  text: "Code review, security, updates — and Stacks"
  tagline: "Review pull requests, audit transitive vulnerabilities, and manage dependency updates in your own CI with your own keys. Works with any Git repository — and runs every Stacks project on your machine from the same install."
  announcement:
    tag: "buddy.sh"
    text: "Install via Pantry (pantry install buddy), Bun, npm, or standalone binary"
    link: /install
  actions:
    - theme: brand
      text: Install Buddy
      link: /install
    - theme: alt
      text: Set up CI
      link: /guide/getting-started
    - theme: alt
      text: Stacks CLI
      link: /cli/stacks
  code:
    - file: "review"
      lang: "ascii"
      content: |
        $ buddy review

                     __
            (\,------'()'--o    buddy
             (_    ___    /~"   fetch. read. speak up.
              (_)_)  (_)_)

          analyzers  secrets, actionlint, shellcheck
          diff       14 files, 412 changed lines

          src/auth/session.ts:82  major  correctness
            Token refresh drops the error, so an
            expired session reads as a good login.

          .github/workflows/ci.yml:19  minor  security
            Interpolates a PR title into `run:`.

          2 findings. 1 inline, 1 already reported.
    - file: "audit"
      lang: "ascii"
      content: |
        $ buddy audit --fail-on high

          lockfiles  bun.lock, Cargo.lock, pantry.lock
          scanned    318 packages (direct + transitive)

          HIGH  GHSA-xxxx-xxxx-xxxx  (CVSS 7.5)
            path  app → express → qs@6.11.0
            fix   >= 6.14.1  (run `buddy audit --fix`)

          1 high vulnerability found.
          Tip: export --format sarif for GitHub Code Scanning.
    - file: "in the thread"
      lang: "ascii"
      content: |
        @buddy review        new changes since last time
        @buddy full-review   re-read the whole diff
        @buddy summary       a summary, no inline notes
        @buddy pause         stop reviewing this PR
        @buddy resume        start again
        @buddy fix-ci        diagnose the failing checks
        @buddy rebase        rebase a dependency update
        @buddy merge         re-check auto-merge now
        @buddy dismiss ...   reject a finding, and why
        @buddy remember ...  keep a note for future runs
        @buddy help          show the table

        ...anything else is treated as a question,
        and answered in the thread.
    - file: "Stacks"
      lang: "ascii"
      content: |
        $ buddy stacks projects
          shop  ~/Code/shop
          blog  ~/Code/blog

        $ buddy stacks dev --project shop

        $ buddy stacks daemon:status
          Generation  2 watched, 0 queued

features:
  - title: "Reviews like a colleague, not a linter"
    icon: "🔍"
    span: 2
    details: "Inline findings anchored to the lines you actually changed, each with the failure it causes rather than a style opinion. Buddy remembers what it already said, so a second push gets new findings — not the same ones again."
  - title: "Talks back in the thread"
    icon: "💬"
    details: "Mention @buddy to re-review, summarise, pause on a noisy PR, or just ask a question about the diff."
  - title: "Works without an API key"
    icon: "🦴"
    details: "buddy review --light runs secret scanning, actionlint, shellcheck, hadolint and syntax checks with no model and no network. Fast enough for a pre-commit hook."
  - title: "Audits the whole dependency tree"
    icon: "🛡️"
    details: "buddy audit parses 12+ lockfile formats, traces transitive dependency paths, scores with CVSS v3 and OSV/GHSA, exports SARIF for GitHub Code Scanning, and injects minimal overrides with --fix."
  - title: "Stands at the gate"
    icon: "🚦"
    details: "Pre-merge gates publish a real check run: title format, description quality, linked issue, and dependency policy. Merge is blocked by a check, not by a comment nobody reads."
  - title: "Fixes the build it broke"
    icon: "🛠️"
    details: "buddy fix-ci reads a failing workflow run across ecosystems, classifies the failure, and opens the repair when the fix is unambiguous."
  - title: "Also minds the dependencies"
    icon: "📦"
    details: "The whole Renovate/Dependabot job — scanning, grouping, real changelogs, a pinned dashboard, auto-merge — across npm, Bun, Yarn, pnpm, Composer, Docker, Actions, pkgx/Pantry, Zig, Go, Rust, Python and Ruby."
  - title: "Your CI, your keys, your model"
    icon: "🏠"
    span: 2
    details: "Buddy runs as a step in your own GitHub, GitLab, or Bitbucket pipeline. Point it at Anthropic, OpenAI, Google, OpenRouter or any OpenAI-compatible endpoint — or at nothing at all and keep the analyzers. No third-party app on your repository, no diff leaving your pipeline."
---

## Bring Buddy into your workflow

<div class="BuddyWorkflow">
  <a href="/guide/getting-started">
    <strong>Pull requests &amp; CI <span aria-hidden="true">→</span></strong>
    <span>Set up AI code review, merge gates, CI repair, and dependency updates in any Git repository.</span>
    <code>buddy setup</code>
  </a>
  <a href="/features/workflow-security">
    <strong>Security &amp; audits <span aria-hidden="true">→</span></strong>
    <span>Audit transitive lockfiles with OSV/GHSA and catch workflow supply-chain footguns offline.</span>
    <code>buddy audit</code>
  </a>
  <a href="/cli/stacks">
    <strong>Stacks projects <span aria-hidden="true">→</span></strong>
    <span>Run every project on its pinned Stacks runtime and keep migrations, routes, and auto-imports fresh.</span>
    <code>buddy stacks projects</code>
  </a>
</div>

## One binary across the whole lifecycle

| | Code Review | Security | Dependencies |
| --- | --- | --- | --- |
| On a pull request | Inline findings, summary, `@buddy` commands, merge gates | Workflow audit, secret scan, license & advisory gates | Grouped update PRs with real changelogs |
| Before you push | `buddy review` on the working tree | `buddy audit` & `buddy security` locally | `buddy scan` |
| When CI fails | `buddy fix-ci` diagnoses and repairs | `--format sarif` & `--format github` annotations | Lock files regenerated on rebase |
| Ongoing | Findings tracked, threads resolved | Transitive overrides with `buddy audit --fix` | Pinned dashboard issue & `buddy report` |

## Bring Buddy home

Install once via Pantry, Bun, npm, or a standalone binary — then run `buddy setup`:

::: code-group

```bash [Pantry]
pantry install buddy
buddy setup
```

```bash [Bun]
bun add -g @buddysh/buddy
buddy setup
```

```bash [npm]
npm install -g @buddysh/buddy
buddy setup
```

```bash [Binary (macOS arm64)]
curl -fsSL https://github.com/stacksjs/buddy/releases/latest/download/buddy-darwin-arm64.zip -o buddy.zip
unzip -o buddy.zip && chmod +x buddy-darwin-arm64 && mv buddy-darwin-arm64 /usr/local/bin/buddy
buddy setup
```

:::

`buddy setup` reads your repository, spots the package managers you actually use, migrates a Renovate or Dependabot config if it finds one, writes `buddy.config.ts` (or `config/buddy-bot.ts` inside a Stacks project), and generates validated CI workflows. It asks before it writes anything.

## Review before anyone else has to

The fastest review is the one that happens before the pull request exists:

```bash
buddy review                     # working tree, staged changes included
buddy review --staged --light    # analyzers only — no key, no network
buddy review --branch --fail-on major
```

`--light` skips the model entirely and runs the analyzers Buddy ships with — secret scanning, `actionlint`, `shellcheck`, `hadolint`, `markdownlint`, Oxlint, Biome, and YAML/JSON validation — so it works in a pre-commit hook, offline, on a machine with no API key. `--fail-on <severity>` exits non-zero, turning it into a real gate.

Piping the findings straight to a coding agent works too:

```bash
buddy review --format agent | claude
```

Formats: `pretty`, `json`, `github` (Actions annotations) and `agent`. Everything except `pretty` owns stdout completely, so no log line lands in the middle of your JSON.

Full detail in [local review](/cli/review) and [the agent runtime](/ai/agent).

## Audit every dependency — direct and transitive

Most dependency scanners stop at top-level manifests. `buddy audit` parses your lockfiles across ecosystems, traces the full path to every vulnerable transitive package, and plugs straight into CI or GitHub Code Scanning:

```bash
buddy audit                                                    # direct + transitive advisories
buddy audit --format sarif --output buddy-audit.sarif --fail-on high
buddy audit --format github --fail-on moderate                 # inline workflow annotations
buddy audit --fix                                              # inject minimal overrides/resolutions
```

Supported lockfiles include `bun.lock`, `package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `Cargo.lock`, `composer.lock`, `go.sum`, `uv.lock`, `poetry.lock`, `Pipfile.lock`, `Gemfile.lock`, and `pantry.lock`. Combine it with `buddy security` to catch GitHub Actions bash injection, `pull_request_target` abuse, excessive permissions, and unpinned actions offline.

## Then talk to it

Once Buddy is on a pull request, it answers to its name:

```text
@buddy full-review
@buddy why is this a race condition?
@buddy fix-ci
@buddy pause
```

Commands are permission-checked, so a drive-by comment cannot make Buddy act. See [the CLI overview](/cli/overview) for the full table.

## Pick your model — or none

```ts
ai: { provider: 'anthropic', model: 'claude-opus-5-6' }
```

Anthropic, OpenAI, Google, OpenRouter and any OpenAI-compatible endpoint are supported. Model aliases (`opus`, `sonnet`, `haiku`) resolve to current Anthropic models; every other provider takes a concrete ID. Nothing is sent anywhere until you configure a provider, and a scan never blocks on the model being available. See [AI providers](/ai/providers) and [headless runs](/ai/headless).

## Works with Stacks — and without it

Buddy is built to complement **both** sides of your workspace:

- **Any Git repository (no Stacks required):** Runs in GitHub Actions, GitLab CI, or Bitbucket Pipelines across monorepos and polyglot codebases. Buddy for Mac tracks arbitrary local Git checkouts alongside your review queue, outdated dependencies, and vulnerability audits.
- **Stacks projects:** The exact same `buddy` binary routes `buddy stacks` commands to each project's pinned Stacks runtime, runs background file generation (`buddy stacks daemon:start`), audits `pantry.lock`, and stores Buddy config in `config/buddy-bot.ts` so your Stacks `config/buddy.json` stays clean.

See the [Stacks CLI guide](/cli/stacks) for multi-project switching and background generation.

## And the dependency half

Buddy does not open a pull request titled "Bump lodash". It opens one you can review:

| Package | Change | Age | Adoption | Passing | Confidence |
| --- | --- | --- | --- | --- | --- |
| [typescript](https://www.typescriptlang.org/) | `^5.8.2` → `^5.8.3` | 📅 | 📈 | ✅ | 🔒 |
| [@types/node](https://github.com/DefinitelyTyped/DefinitelyTyped) | `^22.1.0` → `^22.4.0` | 📅 | 📈 | ✅ | 🔒 |

Underneath sits the release notes for every version in the range, a compare link, anything the maintainers flagged as breaking, and a checkbox that rebases the branch on demand.

| Ecosystem | Manifests it reads | Lock files it maintains & audits |
| --- | --- | --- |
| JavaScript / TypeScript | `package.json`, workspace catalogs | `bun.lock`, `package-lock.json`, `yarn.lock`, `pnpm-lock.yaml` |
| PHP | `composer.json` | `composer.lock` |
| pkgx / Pantry | `deps.yaml`, `dependencies.yaml`, `pkgx.yaml` | `pantry.lock` |
| GitHub Actions | `.github/workflows/*.yml` | — |
| Docker | `Dockerfile` | — |
| Zig | `build.zig.zon` | — |
| Go & Rust | `go.mod`, `Cargo.toml` | `go.sum`, `Cargo.lock` |
| Python & Ruby | `pyproject.toml`, `requirements.txt`, `Pipfile`, `Gemfile` | `uv.lock`, `poetry.lock`, `Pipfile.lock`, `Gemfile.lock` |

More in [pull request generation](/features/pull-requests), [the dashboard](/features/dependency-dashboard) and [ecosystems](/advanced/ecosystems).

## Compared to the alternatives

| | Buddy | CodeRabbit | Renovate | Dependabot |
| --- | --- | --- | --- | --- |
| AI code review | Yes | Yes | — | — |
| Dependency updates | Yes | — | Yes | Yes |
| Transitive vulnerability audit (`SARIF` + `--fix`) | Yes | — | Partial | GitHub only |
| Workflow security audit | Yes | — | — | — |
| CI auto-repair | Yes | — | — | — |
| Runs on | Your CI, your keys | Hosted app | Hosted or self-hosted | GitHub-hosted |
| Git providers | GitHub, GitLab, Bitbucket | GitHub, GitLab | Multi-platform | GitHub only |
| Works with no API key | Analyzers & audit | — | n/a | n/a |
| Local pre-push review | Yes | — | — | — |
| Config | TypeScript, JavaScript or JSON | YAML | JSON / JS | YAML |
| Migration in | From Renovate and Dependabot | — | — | — |

The full matrix — including Greptile, Qodo Merge, Graphite, Sourcery and Snyk —
is in [the comparisons](/compare/), where each page also says plainly where the
other tool is the better choice.

## Find your own situation

[Open source maintainers](/use-cases/open-source) · [startups](/use-cases/startups) ·
[platform teams](/use-cases/platform-teams) · [agencies](/use-cases/agencies) ·
[monorepos](/use-cases/monorepos) · [security and compliance](/use-cases/security-compliance) ·
[migrating off Renovate](/use-cases/migrating) · [working with AI coding agents](/use-cases/ai-coding-agents)

## Coming from Renovate or Dependabot

You do not have to rewrite the configuration you already tuned. Setup finds it
and reads it:

```bash
buddy setup   # detects renovate.json / .github/dependabot.yml and migrates it
```

From a `renovate.json`, your schedule, package rules, ignored dependencies,
auto-merge preference, assignees and reviewers all carry across. Two things
cannot: `extends` presets, because Buddy has no preset registry to resolve them
against, and `regexManagers`, which has no equivalent at all. From a
`dependabot.yml` there is simply less to read — an update interval and an
ignore list is most of what the format holds.

Whatever happens, the migration report names it: what carried over, what did
not, and how confident the conversion is. Nothing is changed quietly, and
nothing is dropped without being listed.

Read the details for [Renovate](/advanced/migration/renovate) or
[Dependabot](/advanced/migration/dependabot) before you run it.

---

<figure class="BuddySignoff">

```
 |\_/|
 |q p|   /}
 ( 0 )"""\
 |"^"`    |
 ||_/=\__|
```

<figcaption>

Buddy is free, MIT licensed, and happy to see you —
[buddy.sh](https://buddy.sh) · [github.com/stacksjs/buddy](https://github.com/stacksjs/buddy)

</figcaption>

</figure>
