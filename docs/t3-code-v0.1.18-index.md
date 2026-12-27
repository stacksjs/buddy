# T3 Code v0.1.12 to v0.1.18

The [parity inventory](harness-parity.md) is pinned to v0.1.11 and `431da7f`. This page tracks what [T3 Code](https://github.com/pingdotgg/t3code) released after that pin, through [v0.1.18](https://github.com/pingdotgg/t3code/releases/tag/v0.1.18) at [`54edf6a`](https://github.com/pingdotgg/t3code/tree/54edf6af83e72fefa86c2977afdd762b9075101c). Those releases contain 201 feature entries. The lists below cover the ones with a visible effect in Harness and leave out release tooling, marketing pages, and the reference's own mobile rewrite.

Code adapted from the reference names its source file and commit in a header comment and is used under the [MIT license](../packages/drivers/T3CODE-LICENSE.md).

## Shipped

Status uses the same words as the parity inventory. `scripts/drive-workspace-tools.ts` checks these in Chromium in both appearances, except for Copilot, which has driver tests, and notifications, which `scripts/drive-thread-notifications.ts` covers. WebKit, macOS Craft, and installed phone apps remain open for every row.

| Feature | Status | Notes | Reference | Harness |
| --- | --- | --- | --- | --- |
| GitHub Copilot as an agent | partial | Runs `copilot` over ACP with streaming, tools, and approvals. Checked with a fixture CLI only. A signed-out CLI is reported when a thread starts, not in Settings. MCP servers that run as local processes are left out because Copilot refuses them from a client. A model list, forking, compaction, steering, plan limits, and history import from the reference SDK driver remain open. | v0.1.18 | [`38e82907`](https://github.com/stacksjs/harness/commit/38e82907) |
| Chinese and Korean text encodings | implemented | GB18030 and EUC-KR text opens in previews and Changes. Unit tests cover truncated characters and patches. | v0.1.18 | [`7cbff102`](https://github.com/stacksjs/harness/commit/7cbff102) |
| Copy paths from Files | implemented | Each file and folder row and the open file have a copy button. | [#43360](https://github.com/pingdotgg/t3code/pull/43360) | [`5dd9b712`](https://github.com/stacksjs/harness/commit/5dd9b712) |
| Quote selected file lines | implemented | A selection or chosen line becomes a file link and a code block in the draft. | v0.1.18 | [`5dd9b712`](https://github.com/stacksjs/harness/commit/5dd9b712) |
| Search the terminal | implemented | Starts from the newest match and keeps its place while output arrives. Cmd+F on Apple keyboards and Alt+Shift+F elsewhere. | v0.1.18 | [`aa4a3a99`](https://github.com/stacksjs/harness/commit/aa4a3a99) |
| Copy a table for chat apps | implemented | Aligned columns in a code fence, with a code block for apps that accept rich text. | [#44055](https://github.com/pingdotgg/t3code/pull/44055) | [`2f2a0796`](https://github.com/stacksjs/harness/commit/2f2a0796) |
| Snooze without a wake time | implemented | Choose Until I wake it from the Snooze menu. | [#39122](https://github.com/pingdotgg/t3code/pull/39122) | [`879de700`](https://github.com/stacksjs/harness/commit/879de700) |
| Switch between recent threads | partial | Tap to go back or hold Ctrl for a list. Ctrl+Tab is the default in the desktop app and any chord can be assigned in a browser. Not yet run in macOS Craft. | [#36480](https://github.com/pingdotgg/t3code/pull/36480) | [`e10634ed`](https://github.com/stacksjs/harness/commit/e10634ed) |
| Quiet notifications for finished turns | implemented | Failures and requests still alert. | [#61466](https://github.com/pingdotgg/t3code/pull/61466) | [`c8b1b38a`](https://github.com/stacksjs/harness/commit/c8b1b38a) |
| Search archived threads | implemented | Filters titles in Settings > Archived threads. | [#55246](https://github.com/pingdotgg/t3code/pull/55246) | [`6cbad510`](https://github.com/stacksjs/harness/commit/6cbad510) |
| Reasoning effort shortcuts | implemented | Ctrl+Shift+comma lowers it and Ctrl+Shift+period raises it. | [#55478](https://github.com/pingdotgg/t3code/pull/55478) | [`650c8e8f`](https://github.com/stacksjs/harness/commit/650c8e8f) |
| Host CPU, memory, disk telemetry and overload warnings | partial | `sampleHostTelemetry` and `evaluateHostWarnings` served at `GET /api/host/health` with unit and HTTP tests. Thread details UI badge remains open. | [#44713](https://github.com/pingdotgg/t3code/pull/44713), [#44714](https://github.com/pingdotgg/t3code/pull/44714) | [`2f43f50b`](https://github.com/stacksjs/harness/commit/2f43f50b) |
| Usage CLI and native history/sign-in consent gate | partial | `./buddy harness:usage` CLI command plus SQLite `NativeHistoryConsentStore` at `GET/POST /api/usage/consent`. In-app consent modal remains open. | [#13920](https://github.com/pingdotgg/t3code/pull/13920), [#43948](https://github.com/pingdotgg/t3code/pull/43948) | [`3347d8e4`](https://github.com/stacksjs/harness/commit/3347d8e4) |
| Secret message injection, bounded folder attach, voice audio validation, and next-prompt suggestions | partial | Server modules and host endpoints (`/api/composer/secrets`, `/api/composer/attach-folder`, `/api/composer/suggestions`) with redaction, traversal bounds, and human-turn gating. Browser composer UI controls remain open. | [#60929](https://github.com/pingdotgg/t3code/pull/60929), [#33261](https://github.com/pingdotgg/t3code/pull/33261), [#55091](https://github.com/pingdotgg/t3code/pull/55091), [#55495](https://github.com/pingdotgg/t3code/pull/55495), [#57956](https://github.com/pingdotgg/t3code/pull/57956) | [`b29286e4`](https://github.com/stacksjs/harness/commit/b29286e4) |
| Cross-project thread groups, send-and-next, last-message anchor, standalone window URLs, and bulk thread actions | partial | SQLite `ThreadGroupStore`, `pickNextActionableThread`, `threadOpenHref`, and `planBulkThreadActions` served at `/api/thread-groups`, `/api/threads/next`, and `/api/threads/bulk`. Sidebar and mobile UI wiring remain open. | [#51000](https://github.com/pingdotgg/t3code/pull/51000), [#49032](https://github.com/pingdotgg/t3code/pull/49032), [#54974](https://github.com/pingdotgg/t3code/pull/54974), [#49694](https://github.com/pingdotgg/t3code/pull/49694), [#49756](https://github.com/pingdotgg/t3code/pull/49756) | [`c1fff73b`](https://github.com/stacksjs/harness/commit/c1fff73b) |
| Read Aloud, table SVG export, duplicate preview tabs, Markdown preview, and password-protected preview unlock | partial | `duplicatePreviewTab`, `prepareReadAloudSegments`, `renderTableAsSvgImage`, `renderMarkdownFilePreview`, and `PreviewAuthVault` wired at `/api/preview/unlock`, `/api/files/markdown-preview`, `/api/transcript/read-aloud`, and `/api/transcript/table-image`. Browser toolbar controls remain open. | [#35910](https://github.com/pingdotgg/t3code/pull/35910), [#43435](https://github.com/pingdotgg/t3code/pull/43435), [#29681](https://github.com/pingdotgg/t3code/pull/29681), [#30027](https://github.com/pingdotgg/t3code/pull/30027), [#44008](https://github.com/pingdotgg/t3code/pull/44008) | [`45b2bc3e`](https://github.com/stacksjs/harness/commit/45b2bc3e) |
| Per-thread MCP/skills selection, Jira Cloud client, GitLab CI jobs read/retry, Forgejo auto-merge, question topic pills, and environment rename | partial | `ThreadCapabilitiesStore`, `JiraCloudClient`, GitLab CI jobs/retry, Forgejo auto-merge, `normalizeQuestionTopic`, and `renameEnvironmentEverywhere` wired at `/api/threads/capabilities`, `/api/jira/issues`, `/api/forges/gitlab/ci`, and `/api/forges/forgejo/auto-merge`. Browser UI drawers remain open. | [#45175](https://github.com/pingdotgg/t3code/pull/45175), [#38003](https://github.com/pingdotgg/t3code/pull/38003), [#45027](https://github.com/pingdotgg/t3code/pull/45027), [#38773](https://github.com/pingdotgg/t3code/pull/38773), [#53322](https://github.com/pingdotgg/t3code/pull/53322), [#49799](https://github.com/pingdotgg/t3code/pull/49799) | [`9403d88d`](https://github.com/stacksjs/harness/commit/9403d88d) |
| v0.1.19 nightly fixes: F# diff test classification, GitHub/Bitbucket non-root clone URLs, webhook filter dot validation, macOS Option+Shift glyph mapping, and terminal history memory trimming | implemented | Unit tests in `packages/server/test/t3-v0119-fixes.test.ts` plus existing diff, keybinding, and scheduled task suites. | [#66158](https://github.com/pingdotgg/t3code/pull/66158), [#66157](https://github.com/pingdotgg/t3code/pull/66157), [#66227](https://github.com/pingdotgg/t3code/pull/66227), [#61565](https://github.com/pingdotgg/t3code/pull/61565), [#61567](https://github.com/pingdotgg/t3code/pull/61567), [#66162](https://github.com/pingdotgg/t3code/pull/66162) | [`10777a45`](https://github.com/stacksjs/harness/commit/10777a45) |

Scheduled tasks landed separately in [#69](https://github.com/stacksjs/harness/pull/69).

## Missing

A search of the Harness source found no implementation of these.

### Composer and transcript

- Draw on an image before sending ([#44657](https://github.com/pingdotgg/t3code/pull/44657))

### Workspace and host

- Load a custom frontend ([#51214](https://github.com/pingdotgg/t3code/pull/51214))
- Read EPUB files with captions and narration ([#44015](https://github.com/pingdotgg/t3code/pull/44015))

## Needs an audit

Harness has related code. Compare the behavior before starting work.

- Localize the interface ([#41463](https://github.com/pingdotgg/t3code/pull/41463))
- Several repositories in one project ([#35925](https://github.com/pingdotgg/t3code/pull/35925))
- Several Linear accounts and teams ([#39179](https://github.com/pingdotgg/t3code/pull/39179))
- Sign in to an agent's MCP server from its warning ([#39921](https://github.com/pingdotgg/t3code/pull/39921))
- Subagents panel ([#49751](https://github.com/pingdotgg/t3code/pull/49751))
