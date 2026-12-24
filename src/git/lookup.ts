import type { Issue, PullRequest } from '../types'
import type { GitProvider } from './provider'

type State = 'open' | 'all'

/**
 * Read one pull request, without listing the others where the platform can.
 *
 * @param provider - Provider to read through
 * @param number - Pull request to read
 * @param state - Which ones count
 * @returns The pull request, or undefined when there is none in that state
 */
export async function findPullRequest(provider: GitProvider, number: number, state: State = 'open'): Promise<PullRequest | undefined> {
  const pullRequest = provider.getPullRequest
    ? await provider.getPullRequest(number) ?? undefined
    : (await provider.getPullRequests(state)).find(candidate => candidate.number === number)
  return state === 'open' && pullRequest?.state !== 'open' ? undefined : pullRequest
}

/**
 * Read one issue, without listing the others where the platform can.
 *
 * @param provider - Provider to read through
 * @param number - Issue to read
 * @param state - Which ones count
 * @returns The issue, or undefined when there is none in that state
 */
export async function findIssue(provider: GitProvider, number: number, state: State = 'open'): Promise<Issue | undefined> {
  const issue = provider.getIssue
    ? await provider.getIssue(number) ?? undefined
    : (await provider.getIssues(state)).find(candidate => candidate.number === number)
  return state === 'open' && issue?.state !== 'open' ? undefined : issue
}
