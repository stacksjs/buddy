import type { FileChange } from '../types'
import type { Logger } from '../utils/logger'
import { join } from 'node:path'
import { fileChangeBytes } from '../utils/file-changes'
import { NO_HOOKS, runGit } from '../utils/git'
import { openWorktree } from '../utils/worktree'

/** What to rebuild, and how to reach the remote. */
export interface RebuildBranchOptions {
  /** Checkout of the repository, with it as `origin` */
  projectPath: string
  branchName: string
  /** Commit the branch is at now; the push is refused if it has moved on */
  expectedHead: string
  baseBranch: string
  message: string
  /** Every file of the change, lock files included, with normalised paths */
  files: FileChange[]
  /** `git -c` arguments that authenticate against the remote */
  auth: readonly string[]
  logger: Logger
}

/**
 * Replace a branch with one commit on top of its base.
 *
 * For hosts whose API can add to a branch but not move it: committing on top
 * keeps the old base, so a conflict stays one however often it is refreshed.
 *
 * @param options - What to rebuild
 * @returns Whether anything was pushed; a change the base already has is not
 * @throws When the push is refused, for one because somebody pushed meanwhile
 */
export async function rebuildBranch(options: RebuildBranchOptions): Promise<boolean> {
  const { projectPath, branchName, expectedHead, baseBranch, message, files, auth, logger } = options
  const targetRef = `refs/heads/${branchName}`
  await runGit([...auth, 'fetch', '--quiet', 'origin', `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`, `+${targetRef}:refs/remotes/origin/${branchName}`], projectPath)

  const base = `refs/remotes/origin/${baseBranch}`
  const worktree = await openWorktree(projectPath, base, logger)
  try {
    for (const file of files) {
      if (file.type === 'delete') {
        await runGit(['rm', '--quiet', '--ignore-unmatch', '--', file.path], worktree.root)
        continue
      }
      await Bun.write(join(worktree.root, file.path), fileChangeBytes(file))
      await runGit(['add', '--force', '--', file.path], worktree.root)
    }

    // A branch equal to its base has nothing to merge, and closes its pull request.
    if (!(await runGit(['diff', '--cached', '--name-only'], worktree.root)).trim()) {
      logger.info(`ℹ️ ${baseBranch} already has every change of ${branchName}; leaving the branch as it is`)
      return false
    }

    // Whoever the host credited with the first commit gets this one too.
    const authors = await runGit(['log', '--reverse', '--format=%an%x00%ae', `${base}..${expectedHead}`], projectPath)
    const [name, email] = authors.split('\n')[0]!.split('\0')
    const identity = name && email ? ['-c', `user.name=${name}`, '-c', `user.email=${email}`] : []
    await runGit([...NO_HOOKS, ...identity, '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', message], worktree.root)
    const commit = (await runGit(['rev-parse', 'HEAD'], worktree.root)).trim()
    await runGit([...NO_HOOKS, ...auth, 'push', '--quiet', `--force-with-lease=${targetRef}:${expectedHead}`, 'origin', `${commit}:${targetRef}`], projectPath)
    return true
  }
  finally {
    await worktree.remove()
  }
}
