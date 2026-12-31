import { appendFile } from 'node:fs/promises'
import process from 'node:process'
import { GitHubApiError } from './errors'

interface PullRequestPayload {
  repository?: { full_name?: string }
  pull_request?: { head?: { repo?: { full_name?: string } | null } }
}

/**
 * Whether GitHub refused a write because this run is for a fork's pull request.
 *
 * GitHub gives such a run a token that can only read, whatever permissions the
 * workflow asks for. Nobody did anything wrong, so it is no reason to fail.
 *
 * @param error - What the write threw
 */
export async function isRefusedToFork(error: unknown): Promise<boolean> {
  if (!(error instanceof GitHubApiError) || !error.isForbidden || /rate limit/i.test(`${error.message} ${error.responseBody ?? ''}`))
    return false
  if (process.env.GITHUB_EVENT_NAME !== 'pull_request' || !process.env.GITHUB_EVENT_PATH)
    return false

  const payload = await Bun.file(process.env.GITHUB_EVENT_PATH).json().catch(() => null) as PullRequestPayload | null
  // The head has no repository when the fork was deleted.
  return payload?.pull_request !== undefined
    && payload.pull_request.head?.repo?.full_name !== payload.repository?.full_name
}

/**
 * Add Markdown to the summary page of the running GitHub Actions job.
 *
 * @param markdown - What to show
 * @returns Whether there was a job to add it to
 */
export async function writeJobSummary(markdown: string): Promise<boolean> {
  const path = process.env.GITHUB_STEP_SUMMARY
  if (!path)
    return false
  await appendFile(path, `${markdown.trimEnd()}\n\n`)
  return true
}
