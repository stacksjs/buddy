# Auto-Merge

Buddy can merge its own dependency PRs without review once they qualify, so routine patch updates stop needing a human click.

## Enabling

```ts
// buddy.config.ts
import type { BuddyConfig } from '@buddysh/buddy'

const config: BuddyConfig = {
  pullRequest: {
    autoMerge: {
      enabled: true,
      strategy: 'squash',
      conditions: ['patch-only'],
    },
  },
}

export default config
```

Auto-merge is **off** unless `enabled` is `true` *and* at least one condition is listed. An empty condition list merges nothing — the safe reading of a half-written config, rather than silently merging everything.

## Conditions

A PR qualifies when **any** listed condition accepts it.

| Condition | Merges when |
|---|---|
| `patch-only` | Every update in the PR is a patch bump |
| `minor-only` | Every update is minor or patch (no majors) |
| `security-only` | The PR carries the configured `security.label` (default `security`) |
| `all` | Any Buddy PR, including major upgrades |

`security-only` reads a label, and Buddy applies it to any pull request whose updates resolve a published advisory — matched against OSV.dev, not against package names that merely sound security-related. Rename it with `security.label`. You can also add that label by hand or through a package rule, and the condition treats it the same way.

Unknown condition names are rejected by config validation rather than ignored, so a typo like `patch_only` fails loudly instead of widening what merges unreviewed.

Update types are read from the metadata manifest embedded in each PR body, not from the PR title. A retitled or hand-edited PR therefore cannot talk its way past a `patch-only` policy. A PR whose manifest is missing (opened before manifests existed) or truncated (a very large group whose manifest had to drop rows) is never auto-merged, because neither case proves what the PR actually changes.

## How it merges

Two mechanisms, picked automatically:

1. **GitHub's own auto-merge queue** — used when the PR is created. GitHub waits for required checks and merges without another workflow run. This needs auto-merge enabled on the repository and at least one required check via branch protection.
2. **Direct merge during `update-check`** — repositories without required checks cannot use the queue, so `buddy update-check` re-evaluates open PRs once their checks have reported and merges the ones that pass.

Nothing is required of you to choose between them: if GitHub refuses to queue a PR, `update-check` picks it up on its next run.

A queued merge is taken back when the pull request stops qualifying: it gains an update your conditions exclude, somebody adds the opt-out label, or a rule changes. Buddy only takes back merges it queued itself, never one a person queued.

```bash
buddy update-check --dry-run --verbose
```

`--dry-run` reports what would merge and why, without merging.

## Safety rails

A PR is skipped when any of these hold:

- it wasn't opened by Buddy (branch not under `buddy/`)
- it is a draft
- it carries the opt-out label (`no-auto-merge` by default)
- its checks are failing, still running or absent, unless `requireGreenCI` is off
- its manifest is missing or truncated

A pull request with **no** checks is not merged either. A push made with `GITHUB_TOKEN` starts no workflow, so missing checks can mean the CI that would have failed never ran. Set `requireGreenCI: false` if the repository has no CI.

The merge is pinned to the commit whose checks were read. If something is pushed in between, the merge is refused and the next run looks again.

## Options

| Option | Type | Description | Default |
|---|---|---|---|
| `enabled` | `boolean` | Turn auto-merge on | `false` |
| `strategy` | `'merge' \| 'squash' \| 'rebase'` | Merge method. On GitLab, `'rebase'` rebases the merge request first; whether merging then adds a merge commit is a setting of the project | `'squash'` |
| `conditions` | `string[]` | Which updates qualify (see table above) | `[]` (nothing merges) |
| `requireGreenCI` | `boolean` | Require passing checks before a direct merge | `true` |
| `optOutLabel` | `string` | Label that suppresses auto-merge on a PR | `'no-auto-merge'` |

## Opting a single PR out

Add the opt-out label to any PR you want to review by hand:

```bash
gh pr edit 123 --add-label no-auto-merge
```

## Permissions

The token needs `contents: write` and `pull-requests: write`. To let GitHub queue merges itself, enable **Allow auto-merge** in repository settings and require at least one status check on the base branch.
