import type { AiClient } from '../ai/types'
import type { GitProvider } from '../git/provider'
import type { BuddyConfig } from '../types'
import type { CommandContext, CommandHandler, CommandOutcome, ReviewThreadContext } from './dispatcher'
import { createAiClient } from '../ai'
import { findPullRequest } from '../git/lookup'
import { inertText } from '../utils/markdown'

/** Everything the built-in handlers need to act. */
export interface HandlerDeps {
  config: BuddyConfig
  provider: GitProvider
  /** Review a pull request and post the result */
  review: (prNumber: number, options: { full?: boolean, summaryOnly?: boolean }) => Promise<string>
  /** Rebase a dependency update pull request */
  rebase: (prNumber: number) => Promise<string>
  /** Re-evaluate auto-merge conditions (scoped to `prNumber` when provided) */
  merge: (prNumber?: number) => Promise<number[]>
  /** Diagnose the failing checks on a pull request */
  fixCi: (prNumber: number) => Promise<string>
  /** Turn an issue or pull request into an implementation plan */
  plan: (number: number, isPullRequest: boolean, request: string) => Promise<string>
  /** Close the review threads Buddy opened on a pull request */
  resolve: (prNumber: number) => Promise<string>
  /** Client that answers questions; omitted means build one from config */
  ai?: AiClient | null
  /** Close the finding a thread is about, and learn from the reason */
  dismiss: (prNumber: number, thread: ReviewThreadContext, reason: string) => Promise<CommandOutcome>
  /** Record a durable note */
  remember: (text: string, context: CommandContext) => Promise<string>
}

/**
 * Build the built-in command handlers.
 *
 * Handlers are thin: each routes to machinery that already exists and is
 * tested on its own, so the command layer stays a dispatch concern rather than
 * a second implementation of every feature.
 *
 * @param deps - Configuration, provider and the operations to route to
 * @returns Handlers keyed by canonical command name
 */
export function createHandlers(deps: HandlerDeps): Record<string, CommandHandler> {
  return {
    async review(context): Promise<CommandOutcome> {
      if (!context.isPullRequest)
        return { handled: false, reply: 'There is nothing to review — this is an issue, not a pull request.' }

      const summary = await deps.review(context.number, {})
      return { handled: true, reply: summary }
    },

    async 'full-review'(context): Promise<CommandOutcome> {
      if (!context.isPullRequest)
        return { handled: false, reply: 'There is nothing to review — this is an issue, not a pull request.' }

      // A full review deliberately ignores previously-reported findings, which
      // is the only way to get a finding back after dismissing it.
      const summary = await deps.review(context.number, { full: true })
      return { handled: true, reply: summary }
    },

    async summary(context): Promise<CommandOutcome> {
      if (!context.isPullRequest)
        return { handled: false, reply: 'There is nothing to summarize — this is an issue, not a pull request.' }

      const summary = await deps.review(context.number, { summaryOnly: true })
      return { handled: true, reply: summary }
    },

    async pause(context): Promise<CommandOutcome> {
      if (!context.isPullRequest)
        return { handled: false, reply: 'There is no pull request to pause — this is an issue.' }

      const reply = await pauseReply(deps, context.number, true, 'Paused. I will not review this pull request again until you say `@buddy resume`.')
      if (!reply)
        return { handled: false, reply: `Could not find open pull request #${context.number} to pause.` }
      return { handled: true, reply }
    },

    async resume(context): Promise<CommandOutcome> {
      if (!context.isPullRequest)
        return { handled: false, reply: 'There is no pull request to resume — this is an issue.' }

      const reply = await pauseReply(deps, context.number, false, 'Resumed. I will review the next push.')
      if (!reply)
        return { handled: false, reply: `Could not find open pull request #${context.number} to resume.` }
      return { handled: true, reply }
    },

    async ignore(context): Promise<CommandOutcome> {
      if (!context.isPullRequest)
        return { handled: false, reply: 'There is no pull request to ignore — this is an issue.' }

      const reply = await pauseReply(deps, context.number, true, 'Understood — I will leave this pull request alone.')
      if (!reply)
        return { handled: false, reply: `Could not find open pull request #${context.number} to ignore.` }
      return { handled: true, reply }
    },

    async rebase(context): Promise<CommandOutcome> {
      if (!context.isPullRequest)
        return { handled: false, reply: 'There is nothing to rebase — this is an issue, not a pull request.' }

      const result = await deps.rebase(context.number)
      return { handled: true, reply: result }
    },

    async merge(context): Promise<CommandOutcome> {
      if (!context.isPullRequest)
        return { handled: false, reply: 'There is nothing to merge — this is an issue, not a pull request.' }

      const merged = await deps.merge(context.number)

      return {
        handled: true,
        reply: merged.includes(context.number)
          ? 'Merged.'
          : 'This pull request does not currently qualify for auto-merge. '
            + 'Check the conditions in your config and whether its checks have passed.',
      }
    },

    async 'fix-ci'(context): Promise<CommandOutcome> {
      // A comment cannot name a run, so this used to refuse outright. It can
      // now find one: the newest failing run at the pull request's head.
      if (!context.isPullRequest) {
        return {
          handled: false,
          reply: 'There are no checks to look at — this is an issue, not a pull request.',
        }
      }

      // The diagnosis is posted as its own comment by the run itself, which is
      // where the evidence and the log excerpt belong. Repeating it here would
      // put the same wall of text on the thread twice.
      const status = await deps.fixCi(context.number)
      return { handled: true, reply: status }
    },

    async remember(context): Promise<CommandOutcome> {
      const text = firstParagraph(context.command.args)
      if (!text)
        return { handled: false, reply: 'Tell me what to remember, e.g. `@buddy remember we pin react to 17`.' }

      const reply = await deps.remember(text, context)
      return { handled: true, reply }
    },

    async dismiss(context): Promise<CommandOutcome> {
      if (!context.isPullRequest || !context.thread)
        return { handled: false, reply: 'Reply to the finding you want to dismiss, e.g. `@buddy dismiss the caller already checks this`.' }

      return await deps.dismiss(context.number, context.thread, firstParagraph(context.command.args))
    },

    async resolve(context): Promise<CommandOutcome> {
      if (!context.isPullRequest) {
        return {
          handled: false,
          reply: 'There are no review threads here — this is an issue, not a pull request.',
        }
      }

      const status = await deps.resolve(context.number)
      return { handled: true, reply: status }
    },

    async plan(context): Promise<CommandOutcome> {
      // Answered as the reply rather than posted separately: the plan *is* the
      // response to the comment, and `handle-comment` already posts one.
      const plan = await deps.plan(context.number, context.isPullRequest, context.command.args.trim())
      return { handled: true, reply: inertText(plan) }
    },

    async chat(context): Promise<CommandOutcome> {
      const ai = deps.ai === undefined ? createAiClient(deps.config, context.logger) : deps.ai
      if (!ai) {
        return {
          handled: false,
          reply: 'I need an AI provider configured to answer questions. See https://buddy.sh/ai/providers',
        }
      }

      const { answerQuestion } = await import('./chat')
      const reply = await answerQuestion({ ai, provider: deps.provider, context, logger: context.logger })
      if (!reply) {
        return {
          handled: false,
          reply: 'I could not generate a response for that question.',
        }
      }

      // The question can ask for anything, including text shaped like the state
      // Buddy keeps in its own comments, or a mention of the whole team.
      return { handled: true, reply: inertText(reply) }
    },
  }
}

/** A note is one paragraph, however the comment was wrapped. */
function firstParagraph(text: string): string {
  return text.split(/\n\s*\n/)[0]!.replace(/\s+/g, ' ').trim()
}

/**
 * Build the reply that pauses or resumes reviews of a pull request.
 *
 * The reply carries the state itself: reviews read it from Buddy's newest
 * comment, which nobody without access to Buddy's account can write.
 *
 * @returns The reply, or null when the pull request is not open
 */
async function pauseReply(deps: HandlerDeps, prNumber: number, isPaused: boolean, text: string): Promise<string | null> {
  if (!await findPullRequest(deps.provider, prNumber))
    return null

  const { emptyReviewState, serializeReviewState } = await import('../review/marker')
  const { loadReviewState } = await import('../review/tracking')
  const { paused: _paused, schemaVersion: _version, ...state } = await loadReviewState(deps.provider, prNumber)
    ?? { ...emptyReviewState(), schemaVersion: 0 }

  return `${text}\n\n${serializeReviewState({ ...state, ...(isPaused ? { paused: true } : {}) })}`
}
