import type { GitProvider } from '../git/provider'
import type { FileChange, PullRequest, PullRequestOptions } from '../types'

/** A change to put in front of people. */
export interface ProposedChange {
  /** Branch to deliver it on; reused when an earlier run left it behind */
  branch: string
  /** Branch it starts from and targets */
  base: string
  message: string
  files: FileChange[]
  /** Details of the pull request */
  pullRequest: Pick<PullRequestOptions, 'title' | 'body' | 'draft' | 'labels'>
}

/**
 * Put a change on its own branch, with a pull request for it.
 *
 * Asking for the same thing twice replaces what the first run delivered.
 *
 * @param provider - Where to deliver it
 * @param change - What to deliver
 * @returns The pull request, and whether it was already open
 */
export async function proposeChange(
  provider: GitProvider,
  change: ProposedChange,
): Promise<{ pullRequest: PullRequest, updated: boolean }> {
  const { branch, base, message, files, pullRequest } = change

  if (!(await provider.branchExists(branch)))
    await provider.createBranch(branch, base)
  await provider.commitChanges(branch, message, files, base)

  const open = (await provider.getPullRequests('open')).find(pr => pr.head === branch && pr.base === base && !pr.isFromFork)
  return {
    pullRequest: open
      ? await provider.updatePullRequest(open.number, { body: pullRequest.body })
      : await provider.createPullRequest({ ...pullRequest, head: branch, base }),
    updated: Boolean(open),
  }
}
