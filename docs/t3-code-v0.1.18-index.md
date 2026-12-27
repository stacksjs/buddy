# T3 Code v0.1.12 to v0.1.18

The [parity inventory](harness-parity.md) is pinned to v0.1.11 and `431da7f`. This page tracks what [T3 Code](https://github.com/pingdotgg/t3code) released after that pin, through [v0.1.18](https://github.com/pingdotgg/t3code/releases/tag/v0.1.18) at [`54edf6a`](https://github.com/pingdotgg/t3code/tree/54edf6af83e72fefa86c2977afdd762b9075101c). Those releases contain 201 feature entries. The lists below cover the ones with a visible effect in Harness and leave out release tooling, marketing pages, and the reference's own mobile rewrite.

Code adapted from the reference names its source file and commit in a header comment and is used under the [MIT license](../packages/drivers/T3CODE-LICENSE.md).

## Shipped

Status uses the same words as the parity inventory. `scripts/drive-workspace-tools.ts` checks the first features here. Copilot has driver tests, `scripts/drive-agent-picker.ts` covers Muse Code, `scripts/drive-thread-notifications.ts` covers notifications, and later rows name their own check. The Browser parity workflow runs all of these in Chromium and WebKit, light and dark, and passed on [`76245fb4`](https://github.com/stacksjs/harness/commit/76245fb4). macOS Craft and installed phone apps remain open for every row.

| Feature | Status | Notes | Reference | Harness |
| --- | --- | --- | --- | --- |
| GitHub Copilot as an agent | partial | Runs `copilot` over ACP with streaming, tools, and approvals. Checked with a fixture CLI only. A signed-out CLI is reported when a thread starts, not in Settings. MCP servers that run as local processes are left out because Copilot refuses them from a client. A model list, forking, compaction, steering, plan limits, and history import from the reference SDK driver remain open. | v0.1.18 | [`38e82907`](https://github.com/stacksjs/harness/commit/38e82907) |
| Muse Code as an agent | partial | Runs `muse serve` with streaming, tools, approvals, questions, steering, sub-agents, compaction, resume, images, MCP servers, and a choice of model, effort, and access. Tests replay recorded sessions, and `scripts/drive-agent-picker.ts` runs a thread against a stand-in CLI. Not yet run against the real CLI. Muse Code does not report whether it is signed in, so a signed-out account shows up on the first message. Plan limits, generated commit text, and the task list from the reference driver remain open. Muse Code has no native fork or rewind. | v0.1.18 | [`c568b63d`](https://github.com/stacksjs/harness/commit/c568b63d) |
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
| Memory, disk, and event loop warnings | implemented | A warning appears in the toolbar when the host runs low. Memory uses what macOS reports as available. | [#44713](https://github.com/pingdotgg/t3code/pull/44713), [#44714](https://github.com/pingdotgg/t3code/pull/44714) | [`2f43f50b`](https://github.com/stacksjs/harness/commit/2f43f50b) |
| Ask before reading agent usage history | implemented | Usage asks once, and declining stops the reads. `./buddy harness:usage` prints the same totals. | [#13920](https://github.com/pingdotgg/t3code/pull/13920), [#43948](https://github.com/pingdotgg/t3code/pull/43948) | [`3347d8e4`](https://github.com/stacksjs/harness/commit/3347d8e4), [`702c1f9b`](https://github.com/stacksjs/harness/commit/702c1f9b) |
| Suggested next messages | implemented | Offered only when the last turn failed, changed files, or belongs to a pull request. | [#55495](https://github.com/pingdotgg/t3code/pull/55495), [#57956](https://github.com/pingdotgg/t3code/pull/57956) | [`ab68928d`](https://github.com/stacksjs/harness/commit/ab68928d) |
| Draw on an image before sending | implemented | Pen, arrow, text, and eraser with undo. `scripts/drive-composer-images.ts` covers it. | [#44657](https://github.com/pingdotgg/t3code/pull/44657) | [`beeefe30`](https://github.com/stacksjs/harness/commit/beeefe30) |
| Copy a table as an image | implemented | Next to the text formats in the table's copy menu. | [#43435](https://github.com/pingdotgg/t3code/pull/43435) | [`46010677`](https://github.com/stacksjs/harness/commit/46010677) |
| Share a read-only link | implemented | Opens one thread without signing in, for an hour, a day, or a week. `scripts/drive-shared-thread.ts` covers it. | v0.1.19 | [`74e19111`](https://github.com/stacksjs/harness/commit/74e19111) |
| Mention a folder | implemented | `@` finds project folders as well as files. A dropped folder says how to mention it. | [#33261](https://github.com/pingdotgg/t3code/pull/33261) | [`d8cc19c9`](https://github.com/stacksjs/harness/commit/d8cc19c9) |
| Threads page: filter, group, tag, and change threads together | partial | `scripts/drive-threads.ts` covers it. It also covers send-and-next: `Cmd+Enter` or `Ctrl+Enter` in an idle thread sends and opens the next one. `scripts/drive-thread-windows.ts` covers a thread in its own window, from the thread menu or `Cmd+Option+O`, and all three ways back. The same flow was started in a covered window of the real desktop app; the visible desktop window has not been checked. | [#51000](https://github.com/pingdotgg/t3code/pull/51000), [#49694](https://github.com/pingdotgg/t3code/pull/49694), [#51939](https://github.com/pingdotgg/t3code/pull/51939), [#49032](https://github.com/pingdotgg/t3code/pull/49032), [#49756](https://github.com/pingdotgg/t3code/pull/49756) | [`752bcdda`](https://github.com/stacksjs/harness/commit/752bcdda) |
| Read a reply aloud | implemented | Uses the browser's own voice, so nothing is sent anywhere. | [#35910](https://github.com/pingdotgg/t3code/pull/35910) | [`82fc3202`](https://github.com/stacksjs/harness/commit/82fc3202) |
| Edit files, and read Markdown, notebooks, and books | partial | `scripts/drive-file-editor.ts` covers it. Narrating a book remains open. | [#30027](https://github.com/pingdotgg/t3code/pull/30027), [#44015](https://github.com/pingdotgg/t3code/pull/44015) | [`cf046d80`](https://github.com/stacksjs/harness/commit/cf046d80) |
| Comment on local changes | implemented | A comment on changed lines goes into the next message. `scripts/drive-diff-comments.ts` covers it. | v0.1.18 | [`3df742e8`](https://github.com/stacksjs/harness/commit/3df742e8) |
| MCP servers in Settings and per thread | partial | Add, sign in to, and turn off servers, or choose them for one thread. `scripts/drive-mcp-servers.ts` covers it. MCP apps and choosing skills per thread remain open. | [#45175](https://github.com/pingdotgg/t3code/pull/45175) | [`17391eea`](https://github.com/stacksjs/harness/commit/17391eea), [`82fc3202`](https://github.com/stacksjs/harness/commit/82fc3202) |
| Secrets in a message | implemented | The key button, `/secret`, or pasting a known API key saves the value in a private file for a day. The message carries its path. 1Password references work on the host itself. `scripts/drive-composer-secrets.ts` covers it. | [#60929](https://github.com/pingdotgg/t3code/pull/60929) | `composer-secrets.ts` |
| Sign in to an agent's MCP server from its thread | partial | Codex and Claude Code, on the host's own computer. `scripts/drive-mcp-sign-in.ts` covers it. The Codex sign-in also ran with the real CLI, 0.141.0, against a local server. Claude Code's has only run against a stand-in. | [#39921](https://github.com/pingdotgg/t3code/pull/39921) | `mcp-sign-in.ts` |
| Voice dictation | partial | The microphone button or `Alt+Shift+M` uses the browser's own speech recognition, and the `allowVoiceDictation` policy turns it off. The desktop app does not offer it yet. T3 Code's own transcription, cleanup, and dictionary remain open. `scripts/drive-dictation.ts` covers it with a stand-in for the speech service. | v0.1.18 | `browser-voice-dictation.ts` |
| Command menu | implemented | `/` lists the commands and skills the agent reports. | v0.1.18 | [`13ab685f`](https://github.com/stacksjs/harness/commit/13ab685f) |
| Continue when a usage limit resets | implemented | A thread stopped by a limit can send its message again when the limit ends. | v0.1.19 | [`35a64475`](https://github.com/stacksjs/harness/commit/35a64475) |
| Message a thread when its pull request changes | partial | `scripts/drive-pull-request-watch.ts` covers it with fixture replies. Not yet run against GitHub. | v0.1.19 | [`2f794fc8`](https://github.com/stacksjs/harness/commit/2f794fc8) |
| Add your own agent | partial | Any command that speaks the Agent Client Protocol. `scripts/drive-custom-agent.ts` covers it with a stand-in program. | v0.1.18 | [`a0c05a6b`](https://github.com/stacksjs/harness/commit/a0c05a6b) |
| Triage queue | implemented | A toolbar button opens the next thread that needs attention. `./buddy harness:triage` prints the queue. | v0.1.19 | [`42ba8e5e`](https://github.com/stacksjs/harness/commit/42ba8e5e) |
| Harness Wrapped | implemented | A summary of 7 days to a year in Usage and `./buddy harness:usage --wrapped`. | v0.1.19 | [`702c1f9b`](https://github.com/stacksjs/harness/commit/702c1f9b) |
| Feedback report | implemented | Removes secrets and saves the report on this host. | v0.1.19 | [`48ad3fb9`](https://github.com/stacksjs/harness/commit/48ad3fb9) |
| Host resilience | partial | Response caching, heartbeats, and the event loop monitor are in use. The delta coalescer and idle compaction planner are not. | v0.1.19 | [`a430398d`](https://github.com/stacksjs/harness/commit/a430398d), [`f899d089`](https://github.com/stacksjs/harness/commit/f899d089) |
| v0.1.19 nightly fixes: F# diff tests, Next.js/Wrangler/Room/Unity/Gradle/Maven generated diffs, GitHub/Bitbucket non-root clone URLs, webhook filter dot validation, macOS Option+Shift glyph mapping, terminal history trimming, private LAN HTTP linking, GitHub form blank options, notebook damaged chart fallback, Windows PowerShell ZIP folders, batched incremental SQLite vacuum, and retrying multi-machine updates | implemented | Covered by `t3-v0119-fixes.test.ts`, `review-guide-and-v0119.test.ts`, `annotate-frontend-epub.test.ts`, `checkpoint-size.test.ts`, and existing suites. | [#66158](https://github.com/pingdotgg/t3code/pull/66158), [#66157](https://github.com/pingdotgg/t3code/pull/66157), [#66227](https://github.com/pingdotgg/t3code/pull/66227), [#61565](https://github.com/pingdotgg/t3code/pull/61565), [#61567](https://github.com/pingdotgg/t3code/pull/61567), [#66162](https://github.com/pingdotgg/t3code/pull/66162), [#66129](https://github.com/pingdotgg/t3code/pull/66129), [#66130](https://github.com/pingdotgg/t3code/pull/66130), [#66131](https://github.com/pingdotgg/t3code/pull/66131), [#66132](https://github.com/pingdotgg/t3code/pull/66132), [#66212](https://github.com/pingdotgg/t3code/pull/66212), [#66241](https://github.com/pingdotgg/t3code/pull/66241), [#66343](https://github.com/pingdotgg/t3code/pull/66343), [#66665](https://github.com/pingdotgg/t3code/pull/66665), [#52416](https://github.com/pingdotgg/t3code/pull/52416), [#50132](https://github.com/pingdotgg/t3code/pull/50132), [#66787](https://github.com/pingdotgg/t3code/pull/66787), [#64432](https://github.com/pingdotgg/t3code/pull/64432) | [`10777a45`](https://github.com/stacksjs/harness/commit/10777a45), [`4aa0e1ab`](https://github.com/stacksjs/harness/commit/4aa0e1ab), [`3e2f1592`](https://github.com/stacksjs/harness/commit/3e2f1592), [`694f094e`](https://github.com/stacksjs/harness/commit/694f094e) |

Scheduled tasks landed separately in [#69](https://github.com/stacksjs/harness/pull/69).

## Written but not reachable

These modules have tests, but no page, route, or command uses them. They do not count as features yet.

| Feature | Module | Reference |
| --- | --- | --- |
| Jira Cloud issues | `jira-issues.ts` | [#38003](https://github.com/pingdotgg/t3code/pull/38003) |
| Several Linear workspaces | `linear-accounts.ts` | [#39179](https://github.com/pingdotgg/t3code/pull/39179) |
| GitLab CI jobs and Forgejo auto-merge | `forge-ci-automerge.ts` | [#45027](https://github.com/pingdotgg/t3code/pull/45027), [#38773](https://github.com/pingdotgg/t3code/pull/38773) |
| GitLab, Forgejo, and Bitbucket pull requests, and combined pull requests | `forge-adapters.ts` | v0.1.18 |
| Pull request review guides | `pr-review-guide.ts` | v0.1.19 |
| Interface translations | `i18n-catalog.ts`, `settings-i18n.ts` | [#41463](https://github.com/pingdotgg/t3code/pull/41463) |
| Custom frontend folder | `custom-frontend.ts` | [#51214](https://github.com/pingdotgg/t3code/pull/51214) |
| MCP apps | `mcp-apps.ts` | v0.1.18 |
| Password-protected previews and preview access policy | `preview-auth.ts`, `preview-policy.ts` | [#44008](https://github.com/pingdotgg/t3code/pull/44008) |
| Browser profiles for previews | `browser-profile-import.ts` | v0.1.19 |
| Thread tools an agent can call | `agent-self-mcp.ts` | v0.1.19 |
| Home widgets and the milestone feed | `home-widgets.ts`, `milestones.ts` | v0.1.19 |
| Projects with several repositories | `subagents-and-multirepo.ts` | [#49751](https://github.com/pingdotgg/t3code/pull/49751) |
| Hosted relay | `hosted-relay.ts` | v0.1.18 |
| Context budget advice | `context-budget.ts` | v0.1.19 |
| Live delta coalescing and idle compaction | `stream-and-compaction.ts` | v0.1.19 |
| Cross-environment search and environment rename | `workspace-parity.ts`, `thread-capabilities.ts` | [#49799](https://github.com/pingdotgg/t3code/pull/49799) |

## Missing

Voice recordings for models that accept audio ([#55091](https://github.com/pingdotgg/t3code/pull/55091)): no driver sends audio yet.

Installed desktop and phone apps have not been checked against any row above.
