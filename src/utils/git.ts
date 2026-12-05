import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { redact } from '../ai/redact'
import { normalizeRepositoryPath } from './file-changes'

export interface SimpleFileUpdate { path: string, content: string }

async function runGit(args: string[], cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { stdio: 'pipe', cwd })
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    child.stdout?.on('data', d => stdoutChunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)))
    child.stderr?.on('data', d => stderrChunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)))
    child.on('close', (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8')
      const stderr = Buffer.concat(stderrChunks).toString('utf8')
      if (code === 0)
        resolve(stdout)
      else reject(new Error(redact(stderr) || `git exited with code ${code}`))
    })
    child.on('error', reject)
  })
}

/**
 * Compare generated file updates with the current content on a branch.
 * Returns true if any file differs, false if all are identical.
 *
 * Checks `origin/<branch>` first (the remote truth), then the local branch.
 */
export async function hasBranchDifferences(fileUpdates: SimpleFileUpdate[], branchName: string, cwd?: string): Promise<boolean> {
  for (const update of fileUpdates) {
    const cleanPath = normalizeRepositoryPath(update.path)

    // Try remote branch first, then local branch using git plumbing (cat-file blob)
    let matched = false
    for (const ref of [`refs/remotes/origin/${branchName}`, `refs/heads/${branchName}`]) {
      try {
        const content = await runGit(['cat-file', 'blob', `${ref}:${cleanPath}`], cwd)
        if (content !== update.content)
          return true
        matched = true
        break
      }
      catch {}
    }

    if (!matched) {
      // If neither ref exists, conservatively treat as changed
      return true
    }
  }
  return false
}

/**
 * Commit the given paths and push them to the current (or specified) branch.
 *
 * Used by the mechanical CI repair, which runs in a job that has already
 * checked the failing branch out with credentials. Deliberately not
 * `GitProvider.commitChanges`: that recreates a branch from its base, which is
 * right for a dependency update Buddy owns end to end and catastrophic here,
 * where the branch carries someone else's commits.
 *
 * @param paths - Repository-relative paths to stage
 * @param message - Commit message
 * @param cwd - Repository root (default: the current directory)
 * @param branch - Explicit target branch name (required when checked out on detached HEAD)
 * @returns Whether a commit was made and pushed
 * @example
 * ```ts
 * const pushed = await commitAndPush(['bun.lock'], 'fix(deps): regenerate the lock file')
 * ```
 */
export async function commitAndPush(paths: string[], message: string, cwd?: string, branch?: string): Promise<boolean> {
  if (paths.length === 0)
    return false

  await runGit(['add', '--', ...paths], cwd)

  // Nothing staged means the regeneration produced an identical file, which is
  // a success with nothing to record rather than a failure.
  const staged = await runGit(['diff', '--cached', '--name-only'], cwd)
  if (!staged.trim())
    return false

  const targetBranch = branch?.trim() || (await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], cwd)).trim()
  if (!targetBranch || targetBranch === 'HEAD')
    throw new Error('Cannot push from a detached HEAD without an explicit target branch name')

  await runGit(['commit', '-m', message], cwd)

  // Pushing HEAD to refs/heads/<branch> works on detached HEAD checkouts
  // (standard in GitHub Actions `pull_request` and GitLab CI) and avoids
  // ambiguity with tags sharing the branch name.
  await runGit(['push', 'origin', `HEAD:refs/heads/${targetBranch}`], cwd)

  return true
}
