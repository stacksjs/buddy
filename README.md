<p align="center"><img src="https://github.com/stacksjs/buddy/blob/main/.github/art/cover.jpg?raw=true" alt="Buddy social card"></p>

# Buddy

Buddy runs coding agents, reviews pull requests and local changes, gates merges, repairs failing CI, and keeps dependencies current, all from one unified codebase.

Start a thread in a project, pick the agent and account, and follow the work from a desktop window, a browser, or a phone. Run `@buddysh/buddy` locally or in CI for AI code reviews, merge gates, CI repair, and multi-ecosystem dependency updates. Your code, credentials, and history stay on your own machines and runners.

Built with [Stacks](https://github.com/stacksjs/stacks), [stx](https://github.com/stacksjs/stx), and [Craft](https://github.com/craft-native/craft). Docs live at [buddy.sh](https://buddy.sh).

## What Buddy does

### Agent workspace & host (Desktop, Web, Phone)

- **Agents:** Claude Code, Codex, OpenCode, Cursor, Grok, Kiro, Pi, GitHub Copilot, Antigravity, Muse Code, and fx. Buddy drives the CLI you already installed with the account you signed in to.
- **Threads:** queue or steer messages, answer approvals and questions, fork, compact, undo a turn together with its file changes, and export a thread.
- **Projects:** separate worktrees per thread, multi-tab code editor with git gutter, file and diff review, commits and pull requests, a terminal, and live dev server previews.
- **Buddies Board & Overseer:** unified view of native threads and external reporting agents across focus lanes, standing rules, and workday progress.
- **Profiles & other devices:** keep projects, accounts, and colors apart, and pair a phone or another computer over your local network, Tailscale, SSH, or a relay.
- **Automation:** scheduled tasks, webhooks, and [workflows](./docs/buddy-workflows.md).

What each agent supports is tracked on [the parity page](./docs/buddy-parity.md) and [the Buddy checklist](./docs/buddy-checklist.md).

### AI code review & dependency updates (`@buddysh/buddy` CLI & GitHub Action)

- **Code review:** inline PR and local working tree findings anchored to changed lines, repository-wide lookups beyond the diff, `@buddy` conversational commands, and `--light` static analyzers (`actionlint`, `shellcheck`, `hadolint`, `markdownlint`, secret scanning) with no API key required.
- **Merge gates & CI repair:** publish merge gates as check runs, diagnose and repair failing workflow runs, and run finishing touches in stacked PRs.
- **Dependency management:** scans npm, Bun, yarn, pnpm, Composer, Docker, GitHub Actions, pkgx, Pantry, Go, Rust, Python, Ruby, and Zig, checks OSV advisories, groups updates, and maintains a pinned Dependency Dashboard.
- **Headless pipeline step:** run `uses: stacksjs/buddy/action@v0.13.1` with schema-validated output.

See [packages/buddy/README.md](./packages/buddy/README.md) or [buddy.sh](https://buddy.sh) for the complete CLI and configuration reference.

## Quick start

### Install the `@buddysh/buddy` CLI

```sh
bun add -g @buddysh/buddy
buddy setup
buddy review
buddy scan
```

### Run the Buddy host and app from source

You need macOS or Linux, [Pantry](https://pantry.dev), and at least one signed-in agent CLI.

```sh
git clone https://github.com/stacksjs/buddy.git
cd buddy
pantry install
./buddy migrate
./buddy host:doctor
```

| Command | What it opens |
| --- | --- |
| `./buddy host:serve` | The host, at <http://127.0.0.1:3789> |
| `./buddy host:desktop` | A desktop window with its own host unless one is already running (needs [Craft](https://github.com/craft-native/craft)) |
| `./buddy host:serve --remote` | The host for paired devices, printing a pairing code |
| `./buddy host:run "<prompt>"` | One turn in the terminal |

Useful commands while running:

- `./buddy host:pair` creates another pairing code, and `./buddy host:devices` lists paired devices.
- `./buddy host:usage` shows tokens and cost by agent and model.
- `./buddy host:health` and `./buddy host:storage` report on the machine and the database.
- `./buddy host:service install` writes a launchd or systemd unit.
- `./buddy list` prints every project command.

> [!NOTE]
> Buddy was previously developed across `stacksjs/harness` and `stacksjs/buddy`. `BUDDY_*` environment variables are preferred, and legacy `HARNESS_*` variables continue to work as fallbacks.

## Phone app

The native phone app talks to paired hosts from `resources/native/mobile` via stx and Craft:

```sh
./buddy build:ios
open storage/framework/mobile/ios/Buddy.xcodeproj

./buddy build:android
```

[Mobile development builds](https://github.com/stacksjs/buddy/actions/workflows/mobile-build.yml) builds both apps and runs them against a local host.

## Workspace layout

| Path | Contents |
| --- | --- |
| `packages/buddy` | `@buddysh/buddy` CLI, AI code reviewer, static analyzers, dependency updater, OSV security audit, and `@buddysh/buddy/runs` |
| `packages/contract` | Commands, events, environment helpers, and wire codec shared by the server and its clients |
| `packages/engine` | Event-sourced session engine and SQLite log |
| `packages/drivers` | One driver per coding agent |
| `packages/server` | HTTP, WebSockets, Git, terminals, previews, Buddies Board, project tools, and inbox |
| `packages/client`, `packages/ansi` | Client connection supervisor and ANSI/VT terminal emulator |
| `action/` | Composite GitHub Action (`stacksjs/buddy/action`) |
| `resources/` | Desktop, web, and native mobile interfaces written in stx |
| `app/Commands/` | Host and operational CLI commands |
| `docs/` | Documentation site published to [buddy.sh](https://buddy.sh) |
| `scripts/drive-*.ts` | Headless browser verification scripts |

## Develop

```sh
./buddy lint
bun run build:cli
bun run typecheck
bun run check:types
bun run check:docs
bun run test:packages
```

Models describe the database. After changing one, run `./buddy generate:migrations` and commit the migration.

Browser checks need Chromium or WebKit from Playwright, or a path in `BUDDY_BROWSER_PATH` (or `HARNESS_BROWSER_PATH`):

```sh
bun --config=/dev/null scripts/drive-page.ts
```

[PLAN.md](./PLAN.md) explains the host architecture, and [AGENTS.md](./AGENTS.md) lists repository conventions.

## Credits

Buddy's agent workspace follows [T3 Code](https://github.com/pingdotgg/t3code), and several parts are ported or adapted from it. Those files name their source. T3 Code is MIT licensed, and its notice is in [packages/drivers/T3CODE-LICENSE.md](./packages/drivers/T3CODE-LICENSE.md).

## License

[MIT](./LICENSE.md)
