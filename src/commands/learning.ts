import type { GitProvider } from '../git/provider'
import type { Learning } from '../ai/learnings'
import type { PullRequest } from '../types'
import { proposeChange } from '../agent/publish'
import { DEFAULT_LEARNINGS_FILE, parseLearnings, recordLearning } from '../ai/learnings'
import { inertText } from '../utils/markdown'

/** Where to propose a learning, and what it came from. */
export interface ProposeLearningOptions {
  provider: GitProvider
  /** Branch reviews read their learnings from */
  baseBranch: string
  learning: Learning
  /** Issue or pull request it was recorded on */
  source: number
}

/**
 * Open a pull request that records a learning.
 *
 * Not pushed to the base branch: a learning changes what later reviews say, so
 * it gets the review a code change would. Everything learned on one pull
 * request goes into one, because separate ones would conflict on the last line
 * of the file.
 *
 * @param options - What to record, and where
 * @returns The pull request, and whether it was open already
 */
export async function proposeLearning(options: ProposeLearningOptions): Promise<{ pullRequest: PullRequest, updated: boolean }> {
  const { provider, baseBranch, learning, source } = options
  const branch = `buddy/learnings-${source}`
  const file = DEFAULT_LEARNINGS_FILE

  // What a closed pull request left behind was turned down.
  const isOpen = (await provider.getPullRequests('open')).some(pr => pr.head === branch && !pr.isFromFork)
  const [recorded, proposed] = await Promise.all([
    provider.getFileContent(file, baseBranch),
    isOpen ? provider.getFileContent(file, branch) : null,
  ])
  const known = new Set(parseLearnings(recorded).map(({ id }) => id))
  const added = [
    ...parseLearnings(proposed).filter(({ id }) => !known.has(id) && id !== learning.id),
    learning,
  ]

  return await proposeChange(provider, {
    branch,
    base: baseBranch,
    message: 'chore(buddy): record what reviews should know',
    files: [{ path: file, content: added.reduce<string | null>(recordLearning, recorded) ?? '', type: recorded === null ? 'create' : 'update' }],
    pullRequest: {
      title: `chore(buddy): record what reviews should know (from #${source})`,
      body: [
        `Recorded from #${source}. Once this is merged, reviews take it into account:`,
        ...added.map(({ text, paths }) => `> ${inertText(text)}${paths?.length ? `\n>\n> For ${paths.map(path => `\`${path}\``).join(', ')}` : ''}`),
        'Change the `text` or `paths` of a line to widen or narrow what it applies to.',
      ].join('\n\n'),
      draft: false,
    },
  })
}
