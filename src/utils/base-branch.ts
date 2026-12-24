import type { BuddyConfig } from '../types'
import process from 'node:process'
import { runGit } from './git'

/** What the payload of a GitHub Actions event says about the repository. */
interface EventPayload { repository?: { default_branch?: string } }

async function fromPlatform(): Promise<string | undefined> {
  if (process.env.CI_DEFAULT_BRANCH)
    return process.env.CI_DEFAULT_BRANCH
  if (!process.env.GITHUB_EVENT_PATH)
    return undefined
  const payload = await Bun.file(process.env.GITHUB_EVENT_PATH).json().catch(() => null) as EventPayload | null
  return payload?.repository?.default_branch
}

/**
 * The default branch of the repository a directory is a checkout of.
 *
 * @param projectPath - Directory inside the checkout
 * @returns What the clone, the CI platform or the remote says, and `main` when none of them does
 * @example
 * ```ts
 * await detectDefaultBranch('/path/to/project') // 'master'
 * ```
 */
export async function detectDefaultBranch(projectPath: string = process.cwd()): Promise<string> {
  // A full clone records it. A CI checkout does not, but its platform knows.
  const cloned = await runGit(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], projectPath).catch(() => '')
  const recorded = cloned.trim().replace(/^origin\//, '') || await fromPlatform()
  if (recorded)
    return recorded

  const remote = await runGit(['ls-remote', '--symref', 'origin', 'HEAD'], projectPath, 15_000).catch(() => '')
  return /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(remote)?.[1] ?? 'main'
}

const detected = new Map<string, Promise<string>>()

/**
 * The branch pull requests target: the configured one, or the default branch.
 *
 * @param config - Buddy configuration
 * @param projectPath - Directory inside the checkout
 */
export function baseBranchOf(config: BuddyConfig, projectPath: string = process.cwd()): Promise<string> {
  if (config.repository?.baseBranch)
    return Promise.resolve(config.repository.baseBranch)

  const known = detected.get(projectPath) ?? detectDefaultBranch(projectPath)
  detected.set(projectPath, known)
  return known
}
