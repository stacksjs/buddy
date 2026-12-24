import type { Logger } from './logger'
import { existsSync, rmSync } from 'node:fs'
import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { formatError } from './errors'
import { NO_HOOKS, runGit } from './git'

/**
 * Registry credentials a project usually keeps out of version control.
 *
 * A fresh worktree holds tracked files only, so without these a package manager
 * running in one cannot reach a private registry the checkout can.
 */
const CREDENTIAL_FILES = ['.npmrc', '.yarnrc', '.yarnrc.yml', 'auth.json'] as const

/**
 * Git flags that leave large files as the pointers git itself stores.
 *
 * No update needs their content, and every checkout would download all of it.
 */
const NO_LFS: readonly string[] = ['-c', 'filter.lfs.smudge=', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.required=false']

/** A throwaway checkout. */
export interface Worktree {
  /** Its root directory */
  root: string
  /** Delete it, and the repository's record of it */
  remove: () => Promise<void>
}

/** The project as it stands on the base branch. */
export interface BaseSnapshot {
  /** Directory holding the snapshot */
  path: string
  /** Whether `path` is a throwaway checkout rather than the caller's own directory */
  isolated: boolean
  /** Discard everything written since the snapshot was taken */
  reset: () => Promise<void>
}

/**
 * Copy registry credentials a checkout has and a worktree of it lacks.
 *
 * @param from - The checkout
 * @param to - The worktree
 */
export async function copyRegistryCredentials(from: string, to: string): Promise<void> {
  for (const name of CREDENTIAL_FILES) {
    if (existsSync(join(from, name)) && !existsSync(join(to, name)))
      await copyFile(join(from, name), join(to, name))
  }
}

/** Open worktrees, and the project each belongs to. */
const openWorktrees = new Map<string, string>()

/** Ctrl-C ends the process without running any `finally`, so clean up first. */
function removeOnSignal(signal: NodeJS.Signals): void {
  for (const [root, projectPath] of openWorktrees) {
    Bun.spawnSync(['git', 'worktree', 'remove', '--force', root], { cwd: projectPath, stdout: 'ignore', stderr: 'ignore' })
    rmSync(root, { recursive: true, force: true })
  }
  openWorktrees.clear()
  process.off(signal, removeOnSignal)
  process.kill(process.pid, signal)
}

/**
 * Check a commit out into a new temporary directory.
 *
 * Submodules come along when the project has them checked out, because a
 * workspace can be one. The caller has to `remove` the worktree.
 *
 * @param projectPath - Project directory, at or below a repository root
 * @param commit - What to check out
 * @param logger - Destination for progress output
 * @param git - Runs git in a directory, for a caller with its own credentials
 * @returns The worktree
 */
export async function openWorktree(
  projectPath: string,
  commit: string,
  logger: Logger,
  git: (args: string[], cwd: string) => Promise<string> = runGit,
): Promise<Worktree> {
  const root = await mkdtemp(join(tmpdir(), 'buddy-worktree-'))
  if (openWorktrees.size === 0) {
    process.on('SIGINT', removeOnSignal)
    process.on('SIGTERM', removeOnSignal)
  }
  openWorktrees.set(root, projectPath)

  const remove = async (): Promise<void> => {
    // Removed by name rather than pruned: pruning would also drop entries for
    // other people's worktrees whose directories happen to be away.
    await git(['worktree', 'remove', '--force', root], projectPath)
      .catch(error => logger.debug(`Could not remove the worktree at ${root}: ${formatError(error)}`))
    await rm(root, { recursive: true, force: true })
    openWorktrees.delete(root)
    if (openWorktrees.size === 0) {
      process.off('SIGINT', removeOnSignal)
      process.off('SIGTERM', removeOnSignal)
    }
  }

  try {
    await git([...NO_HOOKS, ...NO_LFS, 'worktree', 'add', '--quiet', '--detach', '--force', root, commit], projectPath)
    const checkout = (await git(['rev-parse', '--show-toplevel'], projectPath)).trim()
    await copySubmodules(checkout, root, logger)
  }
  catch (error) {
    await remove()
    throw error
  }
  return { root, remove }
}

/**
 * Fill in the submodules a new worktree leaves empty.
 *
 * Cloned from the checkout's own copies, which needs neither the network nor
 * the credentials for it. `git submodule update` would also write to the
 * configuration the worktree shares with the checkout.
 */
async function copySubmodules(checkout: string, worktree: string, logger: Logger): Promise<void> {
  if (!existsSync(join(worktree, '.gitmodules')))
    return

  const index = await runGit(['ls-files', '--stage', '-z'], worktree)
  for (const entry of index.split('\0')) {
    const [, commit, path] = /^160000 (\w+) \d\t([\s\S]+)$/.exec(entry) ?? []
    if (!commit || !path || !existsSync(join(checkout, path, '.git')))
      continue

    const source = join(checkout, path)
    const target = join(worktree, path)
    try {
      await runGit(['cat-file', '-e', `${commit}^{commit}`], source)
        .catch(() => runGit(['fetch', '--quiet', 'origin', commit], source))
      await runGit([...NO_HOOKS, 'clone', '--quiet', '--no-checkout', '--shared', source, target], worktree)
      await runGit([...NO_HOOKS, ...NO_LFS, 'checkout', '--quiet', '--detach', commit], target)
      await copySubmodules(source, target, logger)
    }
    catch (error) {
      logger.warn(`⚠️ Could not check out the submodule ${path}: ${formatError(error)}`)
    }
  }
}

/**
 * Resolve the commit the base branch points at, preferring the remote.
 *
 * @returns A commit, or null when the directory has no usable history
 */
async function resolveBaseCommit(projectPath: string, baseBranch: string, logger: Logger): Promise<string | null> {
  if (!baseBranch || baseBranch.startsWith('-'))
    throw new Error(`Invalid base branch name: ${baseBranch}`)

  const hasOrigin = await runGit(['remote', 'get-url', 'origin'], projectPath).then(() => true, () => false)
  if (hasOrigin) {
    // An explicit refspec, because a single-branch clone does not map every
    // branch to a remote-tracking ref.
    await runGit(['fetch', '--quiet', 'origin', `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`], projectPath)
      .catch(error => logger.warn(`⚠️ Could not fetch ${baseBranch}; using the last known state: ${formatError(error)}`))
  }

  for (const ref of [`refs/remotes/origin/${baseBranch}`, `refs/heads/${baseBranch}`, 'HEAD']) {
    const commit = await runGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], projectPath).catch(() => '')
    if (commit.trim())
      return commit.trim()
  }

  return null
}

/**
 * Run `use` against a throwaway checkout of the base branch.
 *
 * Generating a pull request means reading manifests as the base branch has them
 * and letting package managers write beside them. Doing that in the caller's
 * checkout destroyed uncommitted work, and read a base as old as the last pull.
 *
 * Outside a git repository there is no base branch to read, so the directory
 * itself is used and `isolated` is false.
 *
 * @param options - Where the project is and which branch to snapshot
 * @param options.projectPath - Project directory, at or below a repository root
 * @param options.baseBranch - Branch pull requests target
 * @param options.logger - Destination for progress output
 * @param use - Work to do; the snapshot is removed when it settles
 * @returns Whatever `use` returns
 * @example
 * ```ts
 * const updates = await withBaseSnapshot(
 *   { projectPath: process.cwd(), baseBranch: 'main', logger },
 *   snapshot => readManifests(snapshot.path),
 * )
 * ```
 */
export async function withBaseSnapshot<T>(
  options: { projectPath: string, baseBranch: string, logger: Logger },
  use: (snapshot: BaseSnapshot) => Promise<T>,
): Promise<T> {
  const { projectPath, baseBranch, logger } = options
  const prefix = await runGit(['rev-parse', '--show-prefix'], projectPath).then(output => output.trim(), () => null)
  const commit = prefix === null ? null : await resolveBaseCommit(projectPath, baseBranch, logger)

  if (prefix === null || !commit) {
    logger.debug(`${projectPath} has no git history; reading it in place`)
    return use({ path: projectPath, isolated: false, reset: async () => {} })
  }

  const { root, remove } = await openWorktree(projectPath, commit, logger)
  try {
    const path = join(root, prefix)
    await copyRegistryCredentials(projectPath, path)

    return await use({
      path,
      isolated: true,
      reset: async () => {
        await runGit([...NO_LFS, 'reset', '--quiet', '--hard', commit], root)
        await runGit(['clean', '-fdq'], root)
        await copyRegistryCredentials(projectPath, path)
      },
    })
  }
  finally {
    await remove()
  }
}
