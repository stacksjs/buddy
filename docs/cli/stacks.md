---
title: Stacks CLI
description: Run Stacks commands from Buddy and keep generated files current across your projects.
---

# Stacks CLI

Install Buddy once via Pantry (`buddy.sh`) or Bun. The `buddy stacks` command uses each project's installed Stacks runtime — while the same `buddy` binary handles PR reviews, transitive security audits, and dependency updates in both Stacks and non-Stacks repositories.

```sh
pantry install buddy        # or: bun add -g @buddysh/buddy
buddy stacks projects:scan ~/Code
buddy stacks dev --project shop
```

If you already installed `@stacksjs/buddy` globally with Bun, first run `bun remove -g @stacksjs/buddy`. Keep the copy installed by each project's dependencies.

Inside a Stacks repository, `buddy setup` writes Buddy's CI/review/dependency config to `config/buddy-bot.ts` so `config/buddy.json` stays reserved for Stacks background generation.

## Use the runtime each project pins

Run `buddy stacks` from within a Stacks project or select one by name or path. Project commands run from its root on its installed framework version, so a machine can serve projects on different versions at the same time.

```sh
buddy stacks generate:migrations
buddy stacks generate:auto-imports --project ~/Code/shop
buddy stacks dashboard shop
```

The npm package also installs `stacks` and `bud` as shorthand. Use `buddy stacks` with the standalone Buddy binary and keep Bun on your PATH.

Use `--runtime <version>` before a Stacks command (or set `BUDDY_STACKS_RUNTIME`) to select the machine runtime. Installed project commands automatically prefer the project's local Stacks CLI runtime first.

```sh
buddy stacks --runtime 0.75.635 --version
```

## Generate files in the background

Automatic generation requires Stacks 0.75.636 or later in each project you want to watch. Enable watching for the current project (writes `config/buddy.json`, registers the project, and starts the background daemon):

```sh
buddy stacks daemon:watch
buddy stacks daemon:status
buddy stacks daemon:trigger
buddy stacks daemon:unwatch
```

Or add `config/buddy.json` manually:

```json
{
  "generation": {
    "enabled": true,
    "autoCommit": false
  }
}
```

Start or inspect the background process at any time:

```sh
buddy stacks daemon:start
buddy stacks daemon:status
```

Buddy listens for file changes in registered projects, batches saves, and runs one generator at a time. It refreshes auto-imports, migration SQL and snapshots, named routes, and database declarations. Background generation leaves potentially destructive schema changes for review with `buddy stacks generate:migrations`.

The generated files are available to review in your working tree. Set `autoCommit` to `true` if you want Buddy to commit eligible generated files. See the [Stacks project and generation guide](https://stacksjs.com/docs/guide/buddy/projects) for the individual generator switches.
