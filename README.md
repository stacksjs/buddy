# Harness

Harness runs coding agents from one place. Start a thread in a project, pick the agent and the account, and follow the work from a desktop window, a browser, or a phone. Your code, credentials, and history stay on the machine that runs the host.

It is built with [Stacks](https://github.com/stacksjs/stacks), [stx](https://github.com/stacksjs/stx), and [Craft](https://github.com/craft-native/craft).

> [!NOTE]
> Harness is in active development and runs from a checkout for now. Expect breaking changes.

## What it does

- **Agents:** Claude Code, Codex, OpenCode, Cursor, Grok, Kiro, Pi, GitHub Copilot, Antigravity, Muse Code, and fx. Harness drives the CLI you already installed, with the account you signed in to.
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

`pantry install` provides Bun, Git, SQLite, and the packages. `./buddy migrate` creates the database, and applies new migrations after an update. Then check which agents Harness can find:

```sh
./buddy harness:doctor
```

## Run

| Command | What it opens |
| --- | --- |
| `./buddy harness:serve` | The host, at <http://127.0.0.1:3789> |
| `./buddy harness:desktop` | A desktop window, with its own host unless one is already running. Needs [Craft](https://github.com/craft-native/craft). |
| `./buddy harness:serve --remote` | The host for paired devices too. It prints a pairing code. |
| `./buddy harness:run "<prompt>"` | One turn in the terminal |

One host uses a database at a time. If a second one starts, it names the first instead of opening the same data twice.

Useful while it runs:

- `./buddy harness:pair` creates another pairing code, and `./buddy harness:devices` lists paired devices.
- `./buddy harness:usage` shows tokens and cost by agent and model.
- `./buddy harness:health` and `./buddy harness:storage` report on the machine and the database.
- `./buddy harness:service install` writes a launchd or systemd unit. Load it yourself with `launchctl` or `systemctl`.

Run `./buddy list` for every command.

## Data and access

- Everything is stored in `database/stacks.sqlite` and the attachment folders next to it.
- Without `--remote`, the host only listens on this machine. With it, every connection needs a paired token, including local ones.
- Agents run with your user account. The access mode you pick for a thread decides what they may do without asking.
- An administrator can restrict features with a policy file. `./buddy harness:policy` shows what applies.

## Build a mobile development app

Start the local Harness host with `./buddy harness:serve`, then set `HARNESS_MOBILE_URL` to its address as seen from the device. The address can include a start path, such as a fixture thread. Enter pairing codes in the running app so they stay out of the build.

```sh
HARNESS_MOBILE_URL=http://127.0.0.1:3789 ./buddy build:ios
open storage/framework/mobile/ios/Harness.xcodeproj

adb reverse tcp:3789 tcp:3789
HARNESS_MOBILE_URL=http://127.0.0.1:3789 ./buddy build:android
```

Run the iOS project in the Simulator from Xcode. For Android, attach an emulator or a device with USB debugging and install the generated debug APK. For a phone connecting over the network, provide the reachable HTTPS address of a pairing-enabled Harness host.

Buddy writes the projects and their build manifests under `storage/framework/mobile/`. Both development shells load the same Harness UI through Craft's WebView. iOS uses Xcode and Android uses the Android SDK and Gradle.

Run the installed iOS offline attachment fixture with a Debug Simulator build and the project's Pantry XcodeGen installed. The driver creates a disposable simulator and a synthetic Harness host. It saves the XCTest result, the queue and reconnect screenshots, and the delivery checks to the artifact directory.

```sh
CRAFT_IOS_DRIVER_SRC=/path/to/craft/packages/ios/src/testing.ts \
  bun --config=/dev/null scripts/drive-ios-offline.ts /path/to/Harness.app /path/to/ios-offline-artifacts
```

To verify unpublished Craft Android changes in Harness, dispatch [Mobile development builds](https://github.com/stacksjs/harness/actions/workflows/mobile-build.yml) with the Craft commit SHA. This builds the Android app from that source and runs the system file picker and offline attachment checks against the installed APK.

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

Harness follows [T3 Code](https://github.com/pingdotgg/t3code), and several parts are ported or adapted from it. Those files name their source. T3 Code is MIT licensed, and its notice is in [packages/drivers/T3CODE-LICENSE.md](./packages/drivers/T3CODE-LICENSE.md).

## License

[MIT](./LICENSE.md)
