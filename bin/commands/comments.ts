import type { CLI } from '@stacksjs/clapp'
import type { CLIOptions } from './shared'
import type { BuddyConfig } from '../../src/types'
import process from 'node:process'
import { redact } from '../../src/ai/redact'
import { findIssue } from '../../src/git/lookup'
import { supports } from '../../src/git/provider'
import { baseBranchOf } from '../../src/utils/base-branch'
import { formatError } from '../../src/utils/errors'
import { Logger } from '../../src/utils/logger'
import { inertText } from '../../src/utils/markdown'
import { resolveConfig, providerFor } from './shared'

/**
 * Collect what buddy knows about this repository's dependencies.
 *
 * Used to enrich an issue that names a package. Failures are swallowed: the
 * context is an extra, and losing it must not stop the quick-links comment
 * that carries the actions.
 *
 * @param config - Resolved configuration
 * @param logger - Where to report a failure
 * @returns One entry per declared dependency
 */
async function collectPackageContext(
  config: BuddyConfig,
  logger: Logger,
): Promise<Array<{ name: string, declaredVersion?: string }>> {
  try {
    const { PackageScanner } = await import('../../src/scanner/package-scanner')
    const files = await new PackageScanner(process.cwd(), logger, config.packages?.ignorePaths).scanProject()

    const seen = new Map<string, string>()
    for (const file of files) {
      for (const dependency of file.dependencies) {
        if (!seen.has(dependency.name))
          seen.set(dependency.name, dependency.currentVersion)
      }
    }

    return [...seen].map(([name, declaredVersion]) => ({ name, declaredVersion }))
  }
  catch (error) {
    logger.debug(`Could not collect dependency context: ${formatError(error)}`)
    return []
  }
}

/** Commands the generated workflow runs when somebody writes on GitHub. */
export function registerCommentsCommands(cli: CLI): void {
  cli
    .command('handle-comment', 'Handle an @buddy command from a GitHub event payload')
    .option('--verbose, -v', 'Enable verbose logging')
    .option('--payload <path>', 'Path to the event payload (default: GITHUB_EVENT_PATH)')
    .option('--dry-run', 'Report what would run without acting')
    .example('buddy handle-comment')
    .action(async (options: CLIOptions & { payload?: string, dryRun?: boolean }) => {
      const { Buddy } = await import('../../src/buddy')
      const logger = options.verbose ? Logger.verbose() : Logger.quiet()
      const config = await resolveConfig(options.config)

      try {
        const payloadPath = options.payload || process.env.GITHUB_EVENT_PATH
        if (!payloadPath) {
          logger.error('❌ No event payload. Pass --payload or run inside GitHub Actions.')
          process.exit(1)
        }

        const event = await Bun.file(payloadPath).json()
        const comment = event.comment
        const target = event.issue ?? event.pull_request

        if (!comment?.body || !target?.number) {
          logger.info('ℹ️ Event carries no comment; nothing to do')
          return
        }

        const { mentionsBot, parseCommand } = await import('../../src/commands')
        if (!mentionsBot(comment.body)) {
          logger.info('ℹ️ Comment does not mention buddy; nothing to do')
          return
        }

        const command = parseCommand(comment.body)
        if (!command) {
          // The workflow guard is deliberately looser than the parser, so a
          // mention inside a code fence lands here and stops.
          logger.info('ℹ️ Mention is not a command (quoted or inside code); nothing to do')
          return
        }

        const provider = await providerFor(config, 'this command', logger)

        const login = comment.user?.login ?? ''
        const isBot = comment.user?.type === 'Bot' || login.endsWith('[bot]')

        const actor = {
          login,
          isBot,
          // Resolved rather than assumed: public repositories accept comments
          // from anyone, and this is what separates a maintainer from a stranger.
          // A provider that cannot resolve permissions is treated as granting
          // none: assuming write access from a stranger's comment is the one
          // failure mode worth being paranoid about.
          canWrite: !isBot && supports(provider, 'permissionLookup', 'hasWriteAccess')
            ? await provider.hasWriteAccess(login)
            : false,
        }

        const isPullRequest = Boolean(event.pull_request ?? event.issue?.pull_request)

        logger.info(`🤖 Handling \`${command.name}\` from @${login} on #${target.number}`)

        if (options.dryRun) {
          logger.info(`🔍 [DRY RUN] Would run ${command.name} (canWrite: ${actor.canWrite})`)
          return
        }

        // Only a comment on a line of the diff has a path.
        const isInDiff = Boolean(event.pull_request && comment.path)
        const threadId: number = comment.in_reply_to_id ?? comment.id
        const react = async (reaction: 'eyes' | 'rocket' | 'confused'): Promise<void> => {
          if (supports(provider, 'commentReactions', 'reactToComment'))
            await provider.reactToComment(comment.id, reaction, isInDiff)
        }
        const reply = async (text: string): Promise<void> => {
          // Reviews read their state from the main conversation, so a command
          // that changes it is answered there.
          const changesState = ['pause', 'resume', 'ignore'].includes(command.name)
          if (isInDiff && !changesState && provider.replyToThread)
            await provider.replyToThread(target.number, threadId, text)
          else if (!isPullRequest && provider.createIssueComment)
            await provider.createIssueComment(target.number, text)
          else
            await provider.createComment(target.number, text)
        }

        await react('eyes')

        const { createHandlers, dispatchCommand } = await import('../../src/commands')
        const { runReviewForPR } = await import('../../src/review/run')

        const outcome = await dispatchCommand(
          {
            command,
            actor,
            number: target.number,
            isPullRequest,
            commentId: comment.id,
            subject: { title: target.title ?? '', body: target.body ?? '' },
            ...(isInDiff
              ? { thread: { rootId: threadId, path: comment.path, line: comment.line ?? undefined, diffHunk: comment.diff_hunk } }
              : {}),
            logger,
          },
          createHandlers({
            config,
            provider,
            review: async (prNumber, reviewOptions) =>
              await runReviewForPR({ config, provider, prNumber, logger, ...reviewOptions }),
            rebase: async (prNumber) => {
              const { spawn } = await import('node:child_process')
              const rebaseArgs = ['@buddysh/buddy', 'rebase', String(prNumber)]
              if (options.config)
                rebaseArgs.push('--config', options.config)
              if (options.verbose)
                rebaseArgs.push('--verbose')
              await new Promise<void>((resolve, reject) => {
                const child = spawn('bunx', rebaseArgs, { stdio: 'inherit' })
                child.on('error', reject)
                child.on('close', code => (code === 0 ? resolve() : reject(new Error(`rebase exited ${code}`))))
              })
              return 'Rebased.'
            },
            merge: async (prNumber) => await new Buddy(config).mergeEligiblePullRequests(false, prNumber),
            // `analysisOnly` because this job checks out the default branch, not
            // the pull request's. A lock-file rewrite or an agent edit here would
            // change the wrong tree; re-running a flake is an API call and still
            // works. The fix-ci job, which does check out the branch, repairs.
            fixCi: async (prNumber) => {
              const { runFixCi } = await import('../../src/ci')
              return await runFixCi({ config, provider, prNumber, analysisOnly: true, logger })
            },
            plan: async (number, isPullRequest, request) => {
              const { runPlan } = await import('../../src/agent')
              return await runPlan({ config, provider, number, isPullRequest, request, logger })
            },
            resolve: async (prNumber) => {
              const { resolveBuddyThreads } = await import('../../src/review')
              return await resolveBuddyThreads({ provider, prNumber, logger })
            },
            remember: async (text, context) => {
              const { addLearning, createLearning, loadLearnings, serializeLearnings, DEFAULT_LEARNINGS_FILE }
                = await import('../../src/ai')

              const baseBranch = await baseBranchOf(config)
              const existingRaw = await provider.getFileContent(DEFAULT_LEARNINGS_FILE, baseBranch)
              const existing = await loadLearnings(
                async () => existingRaw,
                baseBranch,
                DEFAULT_LEARNINGS_FILE,
                logger,
              )

              const learning = createLearning(text, {
                source: context.isPullRequest ? { pr: context.number } : { issue: context.number },
              })

              // Committed on a branch and opened as a PR rather than pushed to
              // the base: a learning changes how future reviews behave, so it
              // gets the same review a code change would.
              const branch = `buddy/learning-${learning.id}`
              await provider.commitChanges(
                branch,
                `chore(buddy): record a learning`,
                [{
                  path: DEFAULT_LEARNINGS_FILE,
                  content: serializeLearnings(addLearning(existing, learning)),
                  type: existingRaw === null ? 'create' : 'update',
                }],
                baseBranch,
              )
              await provider.createPullRequest({
                title: 'chore(buddy): record a learning',
                body: `Recorded from #${context.number}:\n\n> ${inertText(text)}`,
                head: branch,
                base: baseBranch,
                draft: false,
              })

              return `Noted. I opened a pull request adding it to \`${DEFAULT_LEARNINGS_FILE}\` so it gets reviewed like any other change.`
            },
          }),
        ).catch(async (error) => {
          // Without this, all the person sees is a 👀 that nothing came of.
          await react('confused')
          await reply(`I could not do that: ${redact(formatError(error)).split('\n')[0]}`)
          throw error
        })

        if (outcome.reply)
          await reply(outcome.reply)
        await react(outcome.handled ? 'rocket' : 'confused')

        logger.success(outcome.handled ? `✅ Handled \`${command.name}\`` : `ℹ️ Did not run: ${outcome.refusal}`)
      }
      catch (error) {
        logger.error('handle-comment failed:', error)
        process.exit(1)
      }
    })

  cli
    .command('handle-issue', 'Post Buddy quick-links on a new issue, or run a ticked action')
    .option('--payload <path>', 'Path to the event payload (default: GITHUB_EVENT_PATH)')
    .option('--issue <number>', 'Act on an issue directly rather than reading an event')
    .option('--dry-run', 'Report what would happen without acting')
    .option('--verbose, -v', 'Enable verbose logging')
    .example('buddy handle-issue')
    .action(async (options: CLIOptions & {
      payload?: string
      issue?: string
      dryRun?: boolean
    }) => {
      const logger = options.verbose ? Logger.verbose() : Logger.quiet()
      const config = await resolveConfig(options.config)

      if (config.issues?.quickLinks !== true) {
        logger.info('ℹ️ Issue quick-links are off (set issues.quickLinks to enable)')
        return
      }

      try {
        let issueNumber = options.issue ? Number.parseInt(options.issue, 10) : Number.NaN
        let event: Record<string, any> | undefined

        const payloadPath = options.payload || process.env.GITHUB_EVENT_PATH
        if (payloadPath) {
          try {
            event = await Bun.file(payloadPath).json() as Record<string, any>
          }
          catch {
            if (Number.isNaN(issueNumber))
              throw new Error(`Could not read event payload: ${payloadPath}`)
          }
        }

        if (Number.isNaN(issueNumber)) {
          if (!event) {
            logger.error('❌ No event payload. Pass --issue or --payload, or run inside CI.')
            process.exit(1)
          }

          issueNumber = Number(event?.issue?.number)

          if (Number.isNaN(issueNumber)) {
            logger.info('ℹ️ Event carries no issue; nothing to do')
            return
          }
        }

        const provider = await providerFor(config, 'issue quick-links', logger)
        const commentOnIssue = (num: number, body: string): Promise<void> =>
          provider.createIssueComment
            ? provider.createIssueComment(num, body)
            : provider.createComment(num, body)
        const issue = await findIssue(provider, issueNumber)

        if (!issue) {
          logger.info(`ℹ️ Issue #${issueNumber} is not open`)
          return
        }

        const {
          clearQuickSelection,
          parseQuickSelection,
          QUICK_LINKS_MARKER,
          renderQuickLinks,
        } = await import('../../src/issues')

        const { newlyTicked } = await import('../../src/commands')
        const isAboutThis = event?.issue?.number === issueNumber
        const actions = (isAboutThis ? newlyTicked(event, 'issue', body => parseQuickSelection(body).actions) : null)
          ?? parseQuickSelection(issue.body).actions
        // What was asked for is the issue as it read then.
        const requested = isAboutThis
          ? { ...issue, title: event?.issue?.title ?? issue.title, body: event?.issue?.body ?? issue.body }
          : issue

        // A ticked box is a request; an issue without quick-links yet gets the offer.
        if (actions.length > 0) {
          logger.info(`🤖 Requested: ${actions.join(', ')}`)

          if (options.dryRun)
            return

          // Guard against untrusted contributors ticking quick-link boxes in a
          // public repository to invoke write/shell agent modes. Whenever an
          // event payload or CI actor is present, require verified write access.
          const actorLogin = String(event?.sender?.login ?? process.env.GITHUB_ACTOR ?? '')
          const actorIsBot = event?.sender?.type === 'Bot' || actorLogin.endsWith('[bot]')
          if (event || process.env.CI || process.env.GITHUB_ACTIONS) {
            const canWrite = !actorIsBot
              && Boolean(actorLogin)
              && supports(provider, 'permissionLookup', 'hasWriteAccess')
              && await provider.hasWriteAccess(actorLogin)

            if (!canWrite) {
              logger.warn(`🚫 Refusing quick-link action(s) from @${actorLogin || 'unknown'} without repository write access`)
              await provider.updateIssue(issueNumber, { body: clearQuickSelection(issue.body) })
              return
            }
          }

          const { createAiClient } = await import('../../src/ai')
          const ai = createAiClient(config, logger)

          if (!ai) {
            await commentOnIssue(issueNumber, 'Buddy needs an AI provider configured to act on this. See https://buddy.sh/ai/providers')
            return
          }

          // Cleared first, so a long-running action cannot be triggered twice by
          // a second poll arriving before the first finishes.
          await provider.updateIssue(issueNumber, { body: clearQuickSelection(issue.body) })

          for (const action of actions) {
            if (action === 'plan') {
              const { runPlan } = await import('../../src/agent')
              const plan = await runPlan({ config, provider, number: issueNumber, isPullRequest: false, logger })

              await commentOnIssue(issueNumber, plan)
              logger.success('✅ Ran plan')
              continue
            }

            const { runBuild } = await import('../../src/agent')
            const { testCommandOf } = await import('../../src/agent/stacked')
            const { comment } = await runBuild({
              provider,
              issue: requested,
              ai,
              workspace: process.cwd(),
              baseBranch: await baseBranchOf(config),
              testCommand: testCommandOf(config),
              ...(config.ai?.allowUnisolatedCommands ? { allowUnisolatedCommands: true } : {}),
              logger,
            })
            await commentOnIssue(issueNumber, comment)
            logger.success(`✅ Ran ${action}`)
          }

          return
        }

        if (issue.body.includes(QUICK_LINKS_MARKER)) {
          logger.debug('Quick-links already posted on this issue')
          return
        }

        // Dependency context is added only when the issue names a package this
        // repository actually depends on.
        const packages = config.issues?.dependencyContext
          ? await collectPackageContext(config, logger)
          : []

        const block = renderQuickLinks({ title: issue.title, body: issue.body, packages })

        if (options.dryRun) {
          logger.info(block)
          return
        }

        // Append quick-links onto the issue body so `QUICK_LINKS_MARKER` dedup,
        // `parseQuickSelection(issue.body)`, and `clearQuickSelection(issue.body)`
        // all operate on the same canonical store.
        const updatedBody = issue.body.trimEnd()
          ? `${issue.body.trimEnd()}\n\n${block}`
          : block
        await provider.updateIssue(issueNumber, { body: updatedBody })
        logger.success(`✅ Added quick-links on #${issueNumber}`)
      }
      catch (error) {
        logger.error('handle-issue failed:', error)
        process.exit(1)
      }
    })
}
