# Buddy checklist

Harness and the first Buddy become one app, called Buddy. It keeps everything both of them do. The first Buddy's Mac app (`stacksjs/buddy`, `sh.buddy.desktop`) is replaced only when every box here is ticked, and a box is ticked only when the feature works in this app and a test covers it.

What Harness does is tracked in [the parity page](./harness-parity.md). None of it goes away.

## Reviews

- [ ] Review a pull request with the project's AI provider, as a preview
- [ ] Use the Codex sign-in when a project has no provider set up
- [ ] Run the static checks alone, with no model
- [ ] Post a review on the pull request
- [ ] Review the local changes of a project
- [ ] Apply the suggested fixes of a local review

## Fixes from a review

- [ ] See each proposed patch, with its findings
- [ ] Apply a patch in a separate worktree at the reviewed commit
- [ ] Run the related tests in that worktree
- [ ] Commit it on a `review-fix/...` branch once the tests pass
- [ ] Copy the worktree path, and remove the worktree unless it holds other changes

## Pull requests

- [ ] Diagnose a failing workflow run
- [ ] Repair it
- [ ] Check the merge gates
- [ ] Publish the merge gates as a check
- [ ] Preview the finishing touches
- [ ] Run them as a stacked pull request
- [ ] Rebase a dependency pull request

## Issues

- [ ] Preview the triage of an issue
- [ ] Run the triage

## Dependencies

- [ ] Scan for updates and advisories
- [ ] Preview the update pull requests
- [ ] Create them
- [ ] Create or refresh the dependency dashboard
- [ ] Dependency health report
- [ ] Audit direct and transitive dependencies for vulnerabilities

## Repository care

- [ ] Audit the GitHub Actions workflows
- [ ] List the branches Buddy manages
- [ ] Preview the cleanup of stale branches
- [ ] Check a project's setup

## Inbox

- [ ] Issues and pull requests of every project in one list
- [ ] Filter by project, state, search, other people's work, and bots
- [ ] Read an item with its description, labels, and linked work, and open a linked item in the list
- [ ] The search, filters, selected item, page, and scroll position come back after a restart
- [ ] Projects registered with the Stacks CLI (`buddy stacks projects:scan`) appear without adding them again
- [ ] Add any other checkout with the folder picker, and remove one

## Runs

- [ ] The last 50 runs, with their repository, item, state, and output
- [ ] A readable review report: summary, findings, and test result
- [ ] Stop a run
- [ ] Ask before an action that changes something
- [ ] One run at a time in a repository
- [ ] Secrets are removed from saved output
- [ ] A run cut off by a restart says so
- [ ] Runs saved by the first Buddy's Mac app are carried over

## Command line

The `buddy` command stays its own package, `@buddysh/buddy`, and this app uses that same package, so both always do the same thing.

- [ ] Works with the app: `review`, `gate`, `touch`, `fix-ci`, `handle-comment`, `handle-issue`, `post-merge`, `run`
- [ ] Works with the app: `setup`, `scan`, `check`, `update`, `update-check`, `rebase`, `schedule`, `dashboard`, `report`, `audit`, `security`, `doctor`, `list-branches`, `cleanup`, `open-settings`, `generate-workflows`, `discord-alerts`
- [ ] Works with the app: `info`, `versions`, `latest`, `exists`, `deps`, `compare`, `search`
- [ ] Works with the app: `stacks`, and Stacks commands typed directly, such as `buddy dev`
- [ ] The app can put `buddy` on the PATH of a Mac that does not have it
