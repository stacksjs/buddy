# Local Review

`buddy review` reviews your changes before you push them. With no pull
request number it reads the working tree, so there is nothing to open and
nothing to wait for.

```bash
buddy review
```

## What gets reviewed

| Flag       | Reviews                                                        |
| ---------- | -------------------------------------------------------------- |
| *(none)*   | Working tree against `HEAD`, staged changes included           |
| `--staged` | Staged changes only                                            |
| `--branch` | This branch against its base (`--base`, default `main`)        |

The default includes staged changes deliberately: a pre-commit review that
ignored what you just staged would miss the very changes you are about to
commit.

## Reviewing a pull request

Pass a number to review a pull request instead of local changes:

```bash
buddy review 123
```

Add `--auto` when Buddy is choosing to review rather than being asked — which
is what the generated workflow does. It honours the filters under
`ai.review`, so a draft or a `wip` pull request is skipped before the diff is
fetched, costing one API call rather than a full review:

| Setting | Skips when |
|---|---|
| `enabled: false` | Always — including an explicit `@buddy review` |
| `autoReview: false` | The trigger is automatic; asking still works |
| `drafts` | The pull request is a draft and this is not `true` |
| `ignoreTitleKeywords` | The title contains one of them, case-insensitively |
| `ignoreUsernames` | The author is listed |
| `baseBranches` | It does not merge into one of these branches. Globs work, and `!` excludes: `['main', 'release/*']` |
| `labels` | It has none of these labels, or one with `!` in front: `['needs-review', '!wip']` |
| `paths` | Nothing it changes matches these globs |

`paths` decides whether a pull request is reviewed at all, and `pathFilters`
which of its files are. With `labels`, the workflow `buddy setup` generates also
runs when a label is added, so run setup again after setting it.

Without `--auto` none of these apply except `enabled`, because a person at a
terminal has already decided they want the review.

`--format` and `--fail-on` apply here too. The review is posted to the pull
request regardless; they govern what the terminal sees and the exit code, so
`buddy review 123 --fail-on major` can gate a pipeline.

The exit code reflects every finding still open on the pull request, not only
those of the latest run, so running it again on the same commit does not turn it
green. A finding is closed when a later push fixes it, or when somebody with
write access resolves its thread. The author of a pull request resolving a thread
does not close it.

Buddy remembers this in the reviews and comments it writes itself. Each push
sends the model only the files that changed since the last review.

Analyzers read the files of the pull request, wherever the command runs. Linters
that execute repository code, such as ESLint with its config, only run when the
pull request is checked out.

A pull request review runs the same path as [`@buddy review`](/features/pr-conversations),
so both assemble the same context: the analyzers, the guidelines and the
learnings `@buddy remember` has recorded — all read from the base branch, never
from the pull request's own, so a branch cannot rewrite the rules its code is
reviewed against.

### What the model can see

The model gets the diff, and can look at the rest of the repository when a
finding depends on it: search the files, read them and list directories. That is
how it notices a caller that a changed function breaks. It sees the pull
request's own version, whatever is checked out, and never a file git ignores.

It may look up ten things for every part of a review. `ai.review.maxLookups`
changes that, and `0` limits it to the diff. A model that cannot use tools
reviews the diff alone.

The pull request's commit is fetched when the checkout does not have it. Where
that fails, the diff is all there is to go by.

## Without an API key

With no provider configured, `buddy review` runs the analyzers and says so. That
goes for the generated workflow too: pull requests still get secret scanning and
workflow auditing.

`--light` asks for that explicitly. It runs the analyzers and skips the model entirely — secret scanning,
workflow auditing, YAML/JSON validation, and whatever linters the machine has
installed. It needs no key and no network, which makes it usable in a
pre-commit hook:

```bash
buddy review --staged --light --fail-on major
```

`--fail-on <severity>` exits non-zero when something at or above that severity
is found, so the hook blocks the commit.

A full review adds the model's findings to the analyzers', so one command
reports everything rather than you running two and merging them by hand.

## Output formats

```bash
buddy review --format json     # machine-readable
buddy review --format github   # ::error annotations for Actions
buddy review --format agent    # a prompt block for a coding agent
```

Every format except `pretty` owns stdout completely — diagnostics are
suppressed — so the output can be piped without a log line landing in the
middle of a JSON document.

### Piping to an agent

`--format agent` emits an instruction rather than a report:

```bash
buddy review --format agent | claude
```

The block tells the agent to change only what each finding asks for, and
explicitly gives it permission to disagree and leave the code alone — an agent
that mechanically applies a wrong finding is worse than one that pushes back.

## Applying suggestions

```bash
buddy review --fix          # confirm each suggestion
buddy review --fix --yes    # apply without asking
```

Findings are applied bottom-up within each file, so replacing one line cannot
shift the line numbers of the ones still to be applied. A suggestion whose line
no longer matches — because the file changed since the review — is skipped
rather than written, since applying it would corrupt an unrelated line.

Confirmation is per finding by default. A suggestion is a proposal; applying a
batch unseen is how a review turns into an unreviewed commit.

## Reviewing a pull request

Pass a number to review a PR and post the result:

```bash
buddy review 42
buddy review 42 --dry-run    # print it instead of posting
```

This needs a token; local review does not.

## Diagnosing setup

```bash
buddy doctor
```

Reports credentials, git state, configuration validity and which analyzer
tools are installed. Every problem it finds comes with the command or setting
that fixes it.

Missing credentials and missing analyzer binaries are **warnings**, not
failures — dependency updates and static analysis both work without them.
`doctor` exits non-zero only when something is genuinely broken.
