import type { Learning } from '../ai/learnings'
import type { GitProvider } from '../git/provider'
import type { Logger } from '../utils/logger'
import { createLearning } from '../ai/learnings'
import { redact } from '../ai/redact'
import { supports } from '../git/provider'
import { escapeGlob } from '../utils/globs'
import { getDefaultLogger } from '../utils/logger'
import { parseFindingMarker } from './marker'
import { isBuddyLogin } from './resolve'
import { loadReviewState } from './tracking'

/** Which finding to dismiss, and why. */
export interface DismissFindingOptions {
  provider: GitProvider
  prNumber: number
  /** Comment that opened the thread */
  threadId: number
  /** File the thread is on */
  path: string
  /** What the maintainer said about it; without one, nothing is learned */
  reason: string
  logger?: Logger
}

/** What came of dismissing a finding. */
export interface Dismissal {
  /** Whether the thread is one of Buddy's findings */
  isFinding: boolean
  /** Whether its thread is closed now, which is what stops it being raised again here */
  isClosed: boolean
  /** What later reviews should know, when there was a reason */
  learning?: Learning
}

/**
 * Close a finding a maintainer disagrees with, and put why into words.
 *
 * Closing a thread alone teaches nothing. It is as likely to mean that the
 * finding was fixed as that it was wrong, so only a stated reason is learned.
 *
 * @param options - The thread, and the reason
 * @returns What was closed, and what there is to record
 */
export async function dismissFinding(options: DismissFindingOptions): Promise<Dismissal> {
  const { provider, prNumber, threadId, path } = options
  const logger = options.logger ?? getDefaultLogger()

  const opener = (await provider.listConversation?.(prNumber, threadId))?.find(comment => comment.id === threadId)
  const id = opener && isBuddyLogin(opener.author) ? parseFindingMarker(opener.body) : null
  if (!opener || !id)
    return { isFinding: false, isClosed: false }

  const isClosed = await closeThreads(provider, prNumber, id)
  if (!isClosed)
    logger.warn(`⚠️ Could not close the thread of finding ${id} on #${prNumber}`)

  const reason = redact(options.reason).replace(/\s+/g, ' ').trim()
  if (!reason)
    return { isFinding: true, isClosed }

  const finding = (await loadReviewState(provider, prNumber))?.findings.find(tracked => tracked.id === id)
  const subject = finding ? `The finding "${finding.message}" (${finding.category})` : 'A finding'
  return {
    isFinding: true,
    isClosed,
    learning: createLearning(`${subject} was dismissed: ${reason}`, {
      kind: 'dismissal',
      paths: [escapeGlob(finding?.path ?? path)],
      source: { pr: prNumber, comment: threadId },
    }),
  }
}

/** Close every thread about a finding, and say whether none is left open. */
async function closeThreads(provider: GitProvider, prNumber: number, id: string): Promise<boolean> {
  if (!supports(provider, 'reviewThreads', 'listReviewThreads') || !supports(provider, 'reviewThreads', 'resolveReviewThread'))
    return false
  const threads = (await provider.listReviewThreads(prNumber))
    .filter(({ authorLogins, body }) => isBuddyLogin(authorLogins[0] ?? '') && body && parseFindingMarker(body) === id)

  let isClosed = threads.length > 0
  for (const thread of threads) {
    if (!thread.isResolved)
      isClosed = await provider.resolveReviewThread(prNumber, thread.id) && isClosed
  }
  return isClosed
}
