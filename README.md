# Buddy

Buddy runs coding agents from one place. Start a thread in a project, pick the agent and the account, and follow the work from a desktop window, a browser, or a phone. Your code, credentials, and history stay on the machine that runs the host.

It is built with [Stacks](https://github.com/stacksjs/stacks), [stx](https://github.com/stacksjs/stx), and [Craft](https://github.com/craft-native/craft).

> [!NOTE]
> Buddy is in active development and runs from a checkout for now. Expect breaking changes.
>
> It was called Harness, so its variables (`HARNESS_*`), saved data, and Git refs keep that name, and `harness:` commands still work.

## What it does

- **Agents:** Claude Code, Codex, OpenCode, Cursor, Grok, Kiro, Pi, GitHub Copilot, Antigravity, Muse Code, and fx. Buddy drives the CLI you already installed, with the account you signed in to.
- **Threads:** queue or steer messages, answer approvals and questions, fork, compact, undo a turn together with its file changes, and export a thread.
- **Projects:** separate worktrees per thread, file and diff review, commits and pull requests, a terminal, and a live preview of your dev server.
- **Profiles:** keep projects, accounts, and colors apart, and swipe between them in the sidebar.
- **Other devices:** pair a phone or another computer with a one-time code, over your network, Tailscale, SSH, or a relay.
- **Automation:** scheduled tasks, webhooks, and [workflows](./docs/harness-workflows.md).

What each agent supports differs. [The parity page](./docs/harness-parity.md) lists what works, what is partial, and what is missing.

## Set up

You need macOS or Linux, [Pantry](https://pantry.dev), and at least one agent CLI that is signed in.

```sh
git clone https://github.com/stacksjs/harness.git
cd harness
pantry install
./buddy migrate
```

`pantry install` provides Bun, Git, SQLite, and the packages. `./buddy migrate` creates the database, and applies new migrations after an update. Then check which agents Buddy can find:

```sh
./buddy host:doctor
```

## Run

| Command | What it opens |
| --- | --- |
| `./buddy host:serve` | The host, at <http://127.0.0.1:3789> |
| `./buddy host:desktop` | A desktop window, with its own host unless one is already running. Needs [Craft](https://github.com/craft-native/craft). |
| `./buddy host:serve --remote` | The host for paired devices too. It prints a pairing code. |
| `./buddy host:run "<prompt>"` | One turn in the terminal |

One host uses a database at a time. If a second one starts, it names the first instead of opening the same data twice.

Useful while it runs:

- `./buddy host:pair` creates another pairing code, and `./buddy host:devices` lists paired devices.
- `./buddy host:usage` shows tokens and cost by agent and model.
- `./buddy host:health` and `./buddy host:storage` report on the machine and the database.
- `./buddy host:service install` writes a launchd or systemd unit. Load it yourself with `launchctl` or `systemctl`.

Run `./buddy list` for every command.

## Data and access

- Everything is stored in `database/stacks.sqlite` and the attachment folders next to it.
- Without `--remote`, the host only listens on this machine. With it, every connection needs a paired token, including local ones.
- Agents run with your user account. The access mode you pick for a thread decides what they may do without asking.
- An administrator can restrict features with a policy file. `./buddy host:policy` shows what applies.

## Phone app

The phone app reads and steers threads on the computers it is paired with. Its screens are native, drawn from `resources/native/mobile` by stx and Craft.

1. Start the host with remote access: `./buddy host:serve --remote`.
2. In the app, scan the QR code from Settings > Access, or enter the address and the code from `./buddy host:pair`.

From the phone you can follow replies, send and queue messages, answer questions and approvals, stop an agent, organize threads, and start new ones in projects the host trusts. Attaching files, reviewing changes, and other settings stay on the computer.

Notifications come from the phone checking its computers now and then in the background, so they can be late.

```sh
./buddy build:ios
open storage/framework/mobile/ios/Buddy.xcodeproj

./buddy build:android
```

iOS needs Xcode, Android the Android SDK and Gradle. An app on a phone reaches a computer on the same network over plain HTTP. Anywhere else, use an HTTPS address.

[Mobile development builds](https://github.com/stacksjs/harness/actions/workflows/mobile-build.yml) builds both apps and walks through them against a small host. To do the same here with a Debug Simulator build:

```sh
bun --config=/dev/null scripts/drive-companion-ios.ts /path/to/Buddy.app /path/to/artifacts
```

## Develop

```sh
./buddy lint
bun run typecheck
bun run test:packages
```

| Path | Contents |
| --- | --- |
| `packages/contract` | Commands and events shared by the host and its clients |
| `packages/engine` | The event log and the state built from it |
| `packages/drivers` | One driver per agent |
| `packages/server` | The host: HTTP, sockets, Git, terminals, previews |
| `packages/client`, `packages/ansi` | Client connection and terminal output |
| `resources` | The interface, written in stx |
| `app/Commands` | The `harness:*` commands |
| `scripts/drive-*.ts` | Checks that drive the real page in a browser |

Models describe the database. After changing one, run `./buddy generate:migrations` and commit the migration. CI fails without it.

Browser checks need Chromium or WebKit from Playwright, or a path in `HARNESS_BROWSER_PATH`:

```sh
bun --config=/dev/null scripts/drive-page.ts
```

[PLAN.md](./PLAN.md) explains the design, and [AGENTS.md](./AGENTS.md) has the conventions for coding agents.

## Credits

Buddy follows [T3 Code](https://github.com/pingdotgg/t3code), and several parts are ported or adapted from it. Those files name their source. T3 Code is MIT licensed, and its notice is in [packages/drivers/T3CODE-LICENSE.md](./packages/drivers/T3CODE-LICENSE.md).

## License

[MIT](./LICENSE.md)
