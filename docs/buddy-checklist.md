# Buddy checklist

Harness and the first Buddy become one app, called Buddy. It keeps everything both of them do. The first Buddy's Mac app (`stacksjs/buddy`, `sh.buddy.desktop`) is replaced only when every box here is ticked, and a box is ticked only when the feature works in this app and a test covers it.

`packages/server/test/buddy-cli.test.ts`, `project-tools.test.ts`, `project-inbox.test.ts`, and `buddy-command.test.ts` cover them, with `scripts/drive-project-tools.ts`, `drive-inbox.ts`, and `drive-app-update.ts` in a browser. The CLI commands themselves are tested in `packages/buddy/test`.

Everything the host app does is tracked in [the parity page](./buddy-parity.md). None of it goes away.

## Reviews

- [x] Review a pull request with the project's AI provider, as a preview
- [x] Use the Codex sign-in for a pull request when a project has no provider set up
- [x] Run the static checks alone, with no model
- [x] Post a review on the pull request
- [x] Review the local changes of a project
- [x] Apply the suggested fixes of a local review

## Fixes from a review

- [x] See each proposed patch, with its findings
- [x] Apply a patch in a separate worktree at the reviewed commit
- [x] Run the related tests in that worktree
- [x] Commit it on a `review-fix/...` branch once the tests pass
- [x] Copy the worktree path, and remove the worktree unless it holds other changes

## Pull requests

- [x] Diagnose a failing workflow run
- [x] Repair it
- [x] Check the merge gates
- [x] Publish the merge gates as a check
- [x] Preview the finishing touches
- [x] Run them as a stacked pull request
- [x] Rebase a dependency pull request

## Issues

- [x] Preview the triage of an issue
- [x] Run the triage

## Dependencies

- [x] Scan for updates and advisories
- [x] Preview the update pull requests
- [x] Create them
- [x] Create or refresh the dependency dashboard
- [x] Dependency health report
- [x] Audit direct and transitive dependencies for vulnerabilities

## Repository care

- [x] Audit the GitHub Actions workflows
- [x] List the branches Buddy manages
- [x] Preview the cleanup of stale branches
- [x] Check a project's setup

## Inbox

- [x] Issues and pull requests of every project in one list
- [x] Filter by project, state, search, other people's work, and bots
- [x] Read an item with its description, labels, and linked work, and open a linked item in the list
- [x] The search, filters, selected item, page, and scroll position come back after a restart
- [x] Projects registered with the Stacks CLI (`buddy stacks projects:scan`) appear without adding them again
- [x] Add any other checkout with the folder picker, and remove one

## Runs

- [x] The last 50 runs, with their repository, item, state, and output
- [x] A readable review report: summary, findings, and test result
- [x] Stop a run
- [x] Ask before an action that changes something
- [x] One run at a time in a repository
- [x] Secrets are removed from saved output
- [x] A run cut off by a restart says so
- [x] Runs saved by the first Buddy's Mac app are carried over

## Command line

The `buddy` command stays its own package, `@buddysh/buddy`, and this app uses that same package, so both always do the same thing.

- [x] Works with the app: `review`, `gate`, `touch`, `fix-ci`, `handle-comment`, `handle-issue`, `post-merge`, `run`
- [x] Works with the app: `setup`, `scan`, `check`, `update`, `update-check`, `rebase`, `schedule`, `dashboard`, `report`, `audit`, `security`, `doctor`, `list-branches`, `cleanup`, `open-settings`, `generate-workflows`, `discord-alerts`
- [x] Works with the app: `info`, `versions`, `latest`, `exists`, `deps`, `compare`, `search`
- [x] Works with the app: `buddy stacks`, which runs the Stacks CLI of the project
- [x] The app can put `buddy` on the PATH of a Mac that does not have it
