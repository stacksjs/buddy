import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import process from 'node:process'
import { redact } from '../ai/redact'
import { normalizeRepositoryPath } from './file-changes'

export interface SimpleFileUpdate { path: string, content: string }

const GIT_TIMEOUT_MS = 120_000

/**
 * Git flags for operations buddy does on its own account.
 *
 * The repository's hooks belong to the people working in it: they expect
 * installed dependencies and an interactive author, and buddy has neither.
 */
export const NO_HOOKS: readonly string[] = ['-c', 'core.hooksPath=/dev/null']

function isValidBranchRef(branch: string): boolean {
  if (!branch || branch.startsWith('-') || branch.startsWith('/') || branch.endsWith('/') || branch.endsWith('.') || branch.endsWith('.lock'))
    return false
  if (/\.\.|\/\/|@\{|[\s~^:?*[\\\0-\x1F\x7F]/.test(branch))
    return false
  return true
}

/**
 * Run git without ever prompting, and return its stdout.
 *
 * @param args - Arguments, passed without a shell
 * @param cwd - Directory to run in
 * @param timeoutMs - When to give up
 * @throws When git exits non-zero, with its stderr redacted
 */
export async function runGit(args: string[], cwd?: string, timeoutMs: number = GIT_TIMEOUT_MS): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    })
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let finished = false
    let killTimer: ReturnType<typeof setTimeout> | undefined

    const timer = setTimeout(() => {
      if (finished)
        return
      child.kill('SIGTERM')
      killTimer = setTimeout(() => {
        if (!finished)
          child.kill('SIGKILL')
      }, 5_000)
    }, timeoutMs)

    child.stdout?.on('data', d => stdoutChunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)))
    child.stderr?.on('data', d => stderrChunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)))
    child.on('close', (code, signal) => {
      finished = true
      clearTimeout(timer)
      if (killTimer)
        clearTimeout(killTimer)
      const stdout = Buffer.concat(stdoutChunks).toString('utf8')
      const stderr = Buffer.concat(stderrChunks).toString('utf8')
      if (code === 0)
        resolve(stdout)
      else
        reject(new Error(redact(stderr).trim() || (signal ? `git killed by signal ${signal}` : `git exited with code ${code}`)))
    })
    child.on('error', (error) => {
      finished = true
      clearTimeout(timer)
      if (killTimer)
        clearTimeout(killTimer)
      reject(error)
    })
  })
}

/**
 * List the files git tracks, relative to `cwd`.
 *
 * @param cwd - Directory inside the repository
 * @returns Tracked paths, or an empty list outside a repository
 */
export async function listTrackedFiles(cwd: string): Promise<string[]> {
  const output = await runGit(['ls-files', '-z'], cwd).catch(() => '')
  return output.split('\0').filter(Boolean)
}

async function resolveAuthoritativeBranchRef(branchName: string, cwd?: string): Promise<string | null> {
  if (!isValidBranchRef(branchName))
    return null
  for (const ref of [`refs/remotes/origin/${branchName}`, `refs/heads/${branchName}`]) {
    try {
      await runGit(['rev-parse', '--verify', '--quiet', ref], cwd)
      return ref
    }
    catch {
      // Try next candidate ref.
    }
  }
  return null
}

/**
 * Compare generated file updates with the current content on a branch.
 * Returns true if any file differs, false if all are identical.
 *
 * Resolves the authoritative branch ref (`origin/<branch>` when present, else
 * local `<branch>`) once so a file missing on remote never falls back to a
 * stale local branch.
 */
export async function hasBranchDifferences(fileUpdates: SimpleFileUpdate[], branchName: string, cwd?: string): Promise<boolean> {
  const ref = await resolveAuthoritativeBranchRef(branchName, cwd)
  if (!ref)
    return true

  for (const update of fileUpdates) {
    const cleanPath = normalizeRepositoryPath(update.path)
    try {
      const content = await runGit(['cat-file', 'blob', `${ref}:${cleanPath}`], cwd)
      if (content !== update.content)
        return true
    }
    catch {
      // File does not exist on the authoritative branch -> treat as changed.
      return true
    }
  }
  return false
}

async function ensureGitAuthorArgs(cwd?: string): Promise<string[]> {
  if ((process.env.GIT_AUTHOR_NAME && process.env.GIT_AUTHOR_EMAIL) || (process.env.GIT_COMMITTER_NAME && process.env.GIT_COMMITTER_EMAIL))
    return []
  try {
    const name = (await runGit(['config', 'user.name'], cwd)).trim()
    const email = (await runGit(['config', 'user.email'], cwd)).trim()
    if (name && email)
      return []
  }
  catch {
    // Missing git identity on a clean CI runner -> supply Buddy bot fallback.
  }
  return ['-c', 'user.name=buddy', '-c', 'user.email=buddy@buddy.sh']
}

/**
 * Commit the given paths and push them to the current (or specified) branch.
 *
 * @param paths - Repository-relative paths, deleted ones included
 * @param message - Commit message
 * @param cwd - Checkout to commit in
 * @param branch - Branch to push to, the current one by default
 * @param options - How to commit
 * @param options.onto - Commit to build on, dropping any made on top of it since
 * @returns Whether there was anything to push
 */
export async function commitAndPush(
  paths: string[],
  message: string,
  cwd?: string,
  branch?: string,
  options: { onto?: string } = {},
): Promise<boolean> {
  if (paths.length === 0)
    return false

  const cleanPaths = paths.map(path => normalizeRepositoryPath(path))
  if (options.onto)
    await runGit(['reset', '--quiet', options.onto], cwd)
  await runGit(['add', '--', ...cleanPaths], cwd)

  // Nothing staged for the requested paths means regeneration produced identical files.
  const staged = await runGit(['diff', '--cached', '--name-only', '--', ...cleanPaths], cwd)
  if (!staged.trim())
    return false

  const targetBranch = branch?.trim() || (await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], cwd)).trim()
  if (!targetBranch || targetBranch === 'HEAD' || !isValidBranchRef(targetBranch))
    throw new Error('Cannot push without a valid target branch name')

  const authorArgs = await ensureGitAuthorArgs(cwd)
  await runGit([...NO_HOOKS, ...authorArgs, 'commit', '-m', message, '--', ...cleanPaths], cwd)

  // Pushing HEAD to refs/heads/<branch> works on detached HEAD checkouts
  // (standard in GitHub Actions `pull_request` and GitLab CI) and avoids
  // ambiguity with tags sharing the branch name.
  await runGit([...NO_HOOKS, 'push', 'origin', `HEAD:refs/heads/${targetBranch}`], cwd)

  return true
}
