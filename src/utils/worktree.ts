import type { Logger } from './logger'
import { existsSync } from 'node:fs'
import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatError } from './errors'
import { runGit } from './git'

/**
 * Git flags for operations in a throwaway worktree.
 *
 * The repository's hooks belong to the people working in it: they expect
 * installed dependencies and an interactive author, and a worktree has neither.
 */
export const NO_HOOKS: readonly string[] = ['-c', 'core.hooksPath=/dev/null']

/**
 * Registry credentials a project usually keeps out of version control.
 *
 * A fresh worktree holds tracked files only, so without these a package manager
 * running in one cannot reach a private registry the checkout can.
 */
const CREDENTIAL_FILES = ['.npmrc', '.yarnrc', '.yarnrc.yml', 'auth.json'] as const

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

  const root = await mkdtemp(join(tmpdir(), 'buddy-base-'))
  try {
    await runGit([...NO_HOOKS, 'worktree', 'add', '--quiet', '--detach', '--force', root, commit], projectPath)
    const path = join(root, prefix)
    await copyRegistryCredentials(projectPath, path)

    return await use({
      path,
      isolated: true,
      reset: async () => {
        await runGit(['reset', '--quiet', '--hard', commit], root)
        await runGit(['clean', '-fdq'], root)
        await copyRegistryCredentials(projectPath, path)
      },
    })
  }
  finally {
    // Removed by name rather than pruned: pruning would also drop entries for
    // other people's worktrees whose directories happen to be away.
    await runGit(['worktree', 'remove', '--force', root], projectPath)
      .catch(error => logger.debug(`Could not remove the worktree at ${root}: ${formatError(error)}`))
    await rm(root, { recursive: true, force: true })
  }
}
