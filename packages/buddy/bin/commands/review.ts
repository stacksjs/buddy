import type { CLI } from '@stacksjs/clapp'
import type { CLIOptions } from './shared'
import type { DiffFile } from '../../src/review/diff'
import type { ReviewFinding } from '../../src/review/findings'
import type { ReviewFormat } from '../../src/review/local'
import fs from 'node:fs'
import process from 'node:process'
import { confirm } from '@stacksjs/clapp'
import { emitEvent } from '../../src/events'
import { findPullRequest } from '../../src/git/lookup'
import { supports } from '../../src/git/provider'
import { applyFixes } from '../../src/review/apply'
import { lineRange } from '../../src/review/findings'
import { REVIEW_FORMATS } from '../../src/review/local'
import { baseBranchOf } from '../../src/utils/base-branch'
import { formatError } from '../../src/utils/errors'
import { isRefusedToFork } from '../../src/utils/job-summary'
import { Logger } from '../../src/utils/logger'
import { resolveConfig, providerFor } from './shared'

/**
 * Apply a review's suggestions to the working tree.
 *
 * Confirmation is per finding unless `--yes`, because a suggestion is a
 * proposal: applying a batch unseen is how a review turns into an unreviewed
 * commit.
 */
async function applyReviewFixes(findings: ReviewFinding[], reviewed: DiffFile[], assumeYes: boolean, logger: Logger): Promise<number> {
  return await applyFixes(findings, reviewed, {
    root: process.cwd(),
    logger,
    // A cancelled prompt answers with a symbol, which is not a yes.
    approve: async finding => assumeYes || await confirm({
      message: `${finding.path}:${lineRange(finding)} — ${finding.message}\n  ${finding.suggestion || '(delete)'}\nApply?`,
      initialValue: false,
    }) === true,
  })
}

/** Commands that have a model read or change code. */
export function registerReviewCommands(cli: CLI): void {
  cli
    .command('review [pr-number]', 'Review a pull request, or local changes when no PR is given')
    .option('--verbose, -v', 'Enable verbose logging')
    .option('--base <branch>', 'Base branch to diff against for a local review')
    .option('--staged', 'Review staged changes only')
    .option('--branch', 'Review this branch against its base, rather than the working tree')
    .option('--light', 'Analyzers only — no AI call, fast enough for a pre-commit hook')
    .option('--format <pretty|json|github|agent>', 'Output format', { default: 'pretty' })
    .option('--fix', 'Apply committable suggestions to the working tree')
    .option('--yes', 'Apply fixes without confirming each one')
    .option('--fail-on <critical|major|minor|nit>', 'Exit non-zero when a finding at or above this severity is found')
    .option('--profile <chill|assertive>', 'Review profile')
    .option('--summary-only', 'Post only the summary, without inline findings')
    .option('--auto', 'Treat this as an automatic trigger, honouring the ai.review filters')
    .option('--dry-run', 'Print the review instead of posting it')
    .option('--preview-fixes', 'Print the PR review and proposed patches without applying or posting them')
    .example('buddy review 42')
    .example('buddy review --staged --light')
    .example('buddy review --format agent | claude')
    .action(async (prNumber: string | undefined, options: CLIOptions & {
      base?: string
      staged?: boolean
      branch?: boolean
      light?: boolean
      format?: string
      fix?: boolean
      yes?: boolean
      failOn?: string
      profile?: 'chill' | 'assertive'
      summaryOnly?: boolean
      dryRun?: boolean
      previewFixes?: boolean
    }) => {
      const logger = options.verbose ? Logger.verbose() : Logger.quiet()
      const config = await resolveConfig(options)

      const format = (options.format ?? 'pretty') as ReviewFormat

      // Machine-readable formats own stdout: a log line in the middle of a JSON
      // document or an agent prompt breaks whatever is consuming it.
      const quiet = format !== 'pretty'
      const log = quiet ? Logger.silent() : logger
      // What `--fix` did is worth knowing with any format, so it goes elsewhere.
      const fixLog = quiet ? new Logger(options.verbose, undefined, true) : logger
      const dryRun = Boolean(options.dryRun || options.previewFixes)

      if (options.previewFixes && (!prNumber || options.light || options.fix || format !== 'pretty')) {
        logger.error('--preview-fixes requires a PR number and the default review format. It cannot be combined with --light or --fix.')
        process.exit(1)
      }

      // Its questions would end up in the middle of the output.
      if (options.fix && quiet && !options.yes) {
        logger.error(`❌ --fix asks before each change, which --format ${format} has no room for. Add --yes to apply them all.`)
        process.exit(1)
      }

      try {
        const { createAiClient } = await import('../../src/ai')
        let ai = options.light ? null : createAiClient(config, log)
        const desktopFallback = !!prNumber && process.env.BUDDY_DESKTOP_CODEX === '1' && config.ai?.enabled !== false && !config.ai?.provider
        if (!ai && !options.light && desktopFallback) {
          const { createCodexCliClient } = await import('../../src/ai/providers/codex-cli')
          ai = createCodexCliClient()
          if (ai) log.info('Using the signed-in Codex CLI for this review.')
        }

        // Without a model the analyzers still find secrets, broken workflows and
        // syntax errors, so a missing key narrows the review rather than ending
        // it. Only a request that cannot be met without one is an error.
        if (!ai && !options.light) {
          if (options.previewFixes) {
            logger.error('❌ --preview-fixes needs an AI provider. See https://buddy.sh/ai/providers')
            process.exit(1)
          }
          if (config.ai?.provider && config.ai.enabled !== false && !options.auto) {
            logger.error(`❌ No API key for the configured provider, ${config.ai.provider}. Set one, or use --light for analyzers only. See https://buddy.sh/ai/providers`)
            process.exit(1)
          }
          log.warn('⚠️ No AI provider is available, so only the analyzers run. See https://buddy.sh/ai/providers')
        }

        const { composeInstructions, findingsAboutChange, reviewDiff } = await import('../../src/review')
        const { collectLocalDiff, emptyReview, formatReview, repositoryRoot, shouldFail } = await import('../../src/review/local')
        const { analyzeRevision, runAnalyzers } = await import('../../src/analysis')

        // A pull request review goes through the shared path, which is also what
        // `@buddy review` uses. It used to be reimplemented here and had drifted:
        // this command skipped analyzers outright for a pull request and never
        // read learnings at all, so the automatic review the generated workflow
        // runs was the one path missing both.
        if (prNumber) {
          const gitProvider = await providerFor(config, 'reviewing a pull request', log)
          const { reviewPullRequest } = await import('../../src/review/run')

          const { status, result, fixPreview, openFindings, hasFailed } = await reviewPullRequest({
            config,
            provider: gitProvider,
            prNumber: Number(prNumber),
            // `--auto` is what the generated workflow passes. Without it this is
            // someone at a terminal, who has already decided they want a review.
            trigger: options.auto ? 'automatic' : 'requested',
            // The workflow fires on every edited event, so without this the
            // same head commit would be reviewed again each time the PR body
            // changes. A person re-running the command still gets their review.
            ...(options.auto ? { skipIfReviewed: true } : {}),
            logger: log,
            dryRun: dryRun || Boolean(options.light),
            previewFixes: options.previewFixes,
            ai,
            ...(options.summaryOnly ? { summaryOnly: true } : {}),
            ...(options.profile ? { profile: options.profile as 'chill' | 'assertive' } : {}),
          })

          const previewFile = process.env.BUDDY_DESKTOP_REVIEW_PREVIEW_FILE
          if (fixPreview && previewFile && process.env.BUDDY_DESKTOP_CODEX === '1')
            fs.writeFileSync(previewFile, JSON.stringify(fixPreview), { mode: 0o600 })

          if (hasFailed)
            throw new Error(status)
          log.success(status)
          if (!dryRun && !options.light) {
            await emitEvent(config.notifications as Parameters<typeof emitEvent>[0], 'review.completed', {
              number: Number(prNumber),
              findings: (result?.findings.length ?? 0) + (result?.unplaced?.length ?? 0),
            })
          }

          // `--format` and `--fail-on` were accepted on this path and applied
          // only on the local one, so a pull request review could not be
          // rendered as JSON or made to fail a pipeline. The review is posted
          // regardless; these govern what the terminal sees and the exit code.
          // The exit code reflects every finding still open, not only this run's:
          // otherwise running again on the same commit would turn the check green.
          if (quiet)
            process.stdout.write(formatReview(result ?? emptyReview(status), format))

          if (options.failOn && shouldFail(openFindings, options.failOn as 'critical'))
            process.exit(1)

          return
        }

        // Paths in a diff are relative to the repository's root, so everything
        // that opens them has to run there too.
        process.chdir(await repositoryRoot())

        const base = options.base || await baseBranchOf(config)
        const mode = options.staged ? 'staged' : options.branch ? 'branch' : 'working'
        log.info(`🔍 Reviewing ${mode} changes${mode === 'branch' ? ` against ${base}` : ''}...`)
        const diff = await collectLocalDiff(mode, base)

        if (!diff.trim()) {
          if (quiet)
            process.stdout.write(formatReview(emptyReview('No changes to review.'), format))
          else
            logger.success('✅ No changes to review')
          return
        }

        // Analyzers run locally against the working tree, so a local review gets
        // the same secret scanning and linting a pull request review does — with
        // no token. The `|| prNumber` that used to sit in this condition is why
        // a pull request review got none of it.
        const { parseUnifiedDiff } = await import('../../src/review/diff')
        const { openRepository } = await import('../../src/utils/repository-view')
        const changedFiles = parseUnifiedDiff(diff).files
        if (changedFiles.length === 0)
          throw new Error('git reported changes in a format this version cannot read')
        const analysisOptions = {
          files: changedFiles.filter(file => file.status !== 'deleted').map(file => file.path),
          root: process.cwd(),
          ...(config.analysis?.tools ? { enabled: config.analysis.tools } : {}),
          logger: log,
        }
        const analysis = config.analysis?.enabled === false
          ? { findings: [], ran: [], skipped: [] }
          : mode === 'working'
            ? await runAnalyzers(analysisOptions)
            : await analyzeRevision({ ...analysisOptions, revision: mode === 'staged' ? 'index' : 'HEAD' })
        const analyzed = findingsAboutChange(analysis.findings, changedFiles, config.ai?.review?.pathFilters)

        const isSummaryOnly = options.summaryOnly ?? config.ai?.review?.summaryOnly

        // A local review has no provider to read the base branch through, so it
        // runs without repository guidelines. Reading them from the working tree
        // would be a different thing: guidelines are trusted context, and the
        // working tree is whatever the person running this has edited.
        const reviewed = ai && await reviewDiff(ai, {
          diff,
          profile: options.profile ?? config.ai?.review?.profile,
          summaryOnly: isSummaryOnly,
          instructions: composeInstructions({ global: config.ai?.review?.instructions }),
          pathFilters: config.ai?.review?.pathFilters,
          pathInstructions: config.ai?.review?.pathInstructions,
          maxPasses: config.ai?.review?.maxPasses,
          repository: openRepository(process.cwd(), mode === 'staged' ? 'index' : mode === 'branch' ? { commit: 'HEAD' } : 'working-tree'),
          maxLookups: config.ai?.review?.maxLookups,
          logger: log,
        }).catch((error) => {
          if (isSummaryOnly)
            throw error
          // Still worth having what the analyzers found.
          console.error(`❌ The AI review failed; reporting static analysis only: ${formatError(error)}`)
          return null
        })

        if (!reviewed) {
          const result = {
            summary: `${ai ? 'The AI review could not run. ' : ''}Static analysis of ${changedFiles.length} changed file(s).`,
            walkthrough: [],
            findings: analyzed.anchored,
            unplaced: analyzed.unplaced,
            effort: 1,
            omittedFiles: analysis.skipped.map(entry => `${entry.name} (${entry.reason})`),
          }

          process.stdout.write(formatReview(result, format))

          // `--fix` was accepted here and silently ignored: the light branch
          // returned before the block that applies suggestions, so the flag
          // worked everywhere except the one mode fast enough for a hook.
          if (options.fix) {
            const applied = await applyReviewFixes(result.findings, changedFiles, Boolean(options.yes), fixLog)
            fixLog.success(`🔧 Applied ${applied} suggestion(s)`)
          }

          if (options.failOn && shouldFail([...result.findings, ...result.unplaced], options.failOn as 'critical'))
            process.exit(1)
          return
        }

        // Analyzer findings join the model's, so one review reports everything
        // rather than the user having to run two commands and merge them.
        const result = {
          ...reviewed,
          findings: [...analyzed.anchored, ...reviewed.findings],
          unplaced: [...analyzed.unplaced, ...reviewed.unplaced],
          omittedFiles: [...reviewed.omittedFiles, ...analysis.skipped.map(entry => `${entry.name} (${entry.reason})`)],
        }

        process.stdout.write(formatReview(result, format))

        if (options.fix) {
          const applied = await applyReviewFixes(result.findings, changedFiles, Boolean(options.yes), fixLog)
          fixLog.success(`🔧 Applied ${applied} suggestion(s)`)
        }

        if (options.failOn && shouldFail([...result.findings, ...result.unplaced], options.failOn as 'critical'))
          process.exit(1)
      }
      catch (error) {
        logger.error('Review failed:', error)
        if (!dryRun && !options.light)
          await emitEvent(config.notifications as Parameters<typeof emitEvent>[0], 'run.failed', { command: 'review', error: error instanceof Error ? error.message : String(error) })
        process.exit(1)
      }
    })

  cli
    .command('touch <pr-number>', 'Run a finishing touch ticked on a pull request, as a stacked PR')
    .option('--name <touch>', 'Run a specific touch rather than reading the checkboxes')
    .option('--offer', 'Post the checkboxes on the pull request rather than running one')
    .option('--test-command <command>', 'Command that verifies the change')
    .option('--dry-run', 'Report what would run without acting')
    .option('--verbose, -v', 'Enable verbose logging')
    .example('buddy touch 42')
    .example('buddy touch 42 --offer')
    .example('buddy touch 42 --name unit-tests')
    .action(async (prNumber: string, options: CLIOptions & {
      name?: string
      offer?: boolean
      testCommand?: string
      dryRun?: boolean
    }) => {
      const logger = options.verbose ? Logger.verbose() : Logger.quiet()
      const config = await resolveConfig(options)

      try {
        const number = Number(prNumber)
        const provider = await providerFor(config, 'finishing touches', logger)

        const pullRequest = await findPullRequest(provider, number)
        if (!pullRequest) {
          logger.error(`❌ Pull request #${number} is not open`)
          process.exit(1)
        }

        const { clearTouchSelections, FINISHING_TOUCHES, getFinishingTouch, hasTouchOffer, parseTouchSelections, withTouchOffer }
          = await import('../../src/agent/tasks')

        // Posting the offer is what makes the checkboxes exist. `renderTouchOffer`
        // had no production caller, so `buddy touch` read ticks from a body that
        // nothing ever wrote them into — the documented "tick a box" flow could
        // not start.
        if (options.offer) {
          if (hasTouchOffer(pullRequest.body)) {
            logger.info(`ℹ️ PR #${pullRequest.number} already carries the finishing-touch offer`)
            return
          }

          const body = withTouchOffer(pullRequest.body)

          if (options.dryRun) {
            logger.info(`🔍 [DRY RUN] Would offer finishing touches on PR #${pullRequest.number}`)
            return
          }

          try {
            await provider.updatePullRequest(pullRequest.number, { body })
          }
          catch (error) {
            if (!await isRefusedToFork(error))
              throw error
            logger.warn('⚠️ GitHub does not let a run for a fork edit the pull request, so no finishing touches are offered')
            return
          }
          logger.success(`✅ Offered finishing touches on PR #${pullRequest.number}`)
          return
        }

        // The checkboxes are the request. A touch named on the command line is
        // the manual path, for a maintainer who did not want to tick a box.
        const { newlyTicked } = await import('../../src/commands')
        const payloadPath = process.env.GITHUB_EVENT_PATH
        const event = payloadPath
          ? await Bun.file(payloadPath).json().catch(() => undefined) as Record<string, any> | undefined
          : undefined
        const isAboutThis = event?.pull_request?.number === number
        const selected = options.name
          ? [options.name]
          : (isAboutThis ? newlyTicked(event, 'pull_request', parseTouchSelections) : null) ?? parseTouchSelections(pullRequest.body)

        if (selected.length === 0) {
          logger.info('ℹ️ No finishing touches are ticked on this pull request')
          return
        }

        const { createAiClient } = await import('../../src/ai')
        const ai = createAiClient(config, logger)
        if (!ai) {
          logger.error('❌ Finishing touches need an API key. See https://buddy.sh/ai/providers')
          process.exit(1)
        }

        if (options.dryRun) {
          logger.info(`🔍 [DRY RUN] Would run: ${selected.join(', ')}`)
          return
        }

        const clearBoxes = async (): Promise<void> => {
          // Read again, so that an edit made in the meantime is not lost.
          const freshPr = await findPullRequest(provider, number).catch(() => undefined) ?? pullRequest
          const cleared = clearTouchSelections(freshPr.body)
          if (cleared !== freshPr.body)
            await provider.updatePullRequest(number, { body: cleared })
        }

        // In CI, verify the triggering actor has write access before running write/shell agents.
        if (process.env.CI || process.env.GITHUB_ACTIONS) {
          const actorLogin = String(process.env.GITHUB_ACTOR ?? '')
          const actorIsBot = actorLogin.endsWith('[bot]')
          const canWrite = !actorIsBot
            && Boolean(actorLogin)
            && supports(provider, 'permissionLookup', 'hasWriteAccess')
            && await provider.hasWriteAccess(actorLogin)
          if (!canWrite) {
            logger.warn(`🚫 Refusing finishing touch from @${actorLogin || 'unknown'} without repository write access`)
            await clearBoxes()
            return
          }
        }

        const { runStackedTouch, testCommandOf } = await import('../../src/agent/stacked')

        for (const [index, name] of selected.entries()) {
          if (!FINISHING_TOUCHES[name]) {
            logger.warn(`⚠️ Unknown finishing touch '${name}', skipping`)
            continue
          }

          const result = await runStackedTouch({
            provider,
            pullRequest,
            touch: getFinishingTouch(name),
            ai,
            workspace: process.cwd(),
            hasNext: index < selected.length - 1,
            testCommand: testCommandOf(config, options.testCommand),
            ...(config.ai?.allowUnisolatedCommands ? { allowUnisolatedCommands: true } : {}),
            logger,
          })

          const { neutralizeMarkers } = await import('../../src/review/marker')
          await provider.createComment(number, neutralizeMarkers(result.comment))
          logger.success(`✅ ${name}: ${result.mode}`)
        }

        await clearBoxes()
      }
      catch (error) {
        logger.error('Finishing touch failed:', error)
        process.exit(1)
      }
    })

  cli
    .command('run', 'Run a prompt headlessly, with optional schema-validated output')
    .option('--prompt <text>', 'The prompt to run')
    .option('--prompt-file <path>', 'Read the prompt from a file')
    .option('--output-schema <json>', 'JSON Schema the output must satisfy')
    .option('--output-schema-file <path>', 'Read the schema from a file')
    .option('--model <name>', 'Model override')
    .option('--retries <n>', 'Schema retries before failing', { default: '2' })
    .option('--verbose, -v', 'Enable verbose logging')
    .example('buddy run --prompt "Summarize this week\'s dependency updates"')
    .example('buddy run --prompt-file p.txt --output-schema \'{"type":"object"}\'')
    .action(async (options: CLIOptions & {
      prompt?: string
      promptFile?: string
      outputSchema?: string
      outputSchemaFile?: string
      model?: string
      retries?: string
    }) => {
      // stdout carries the result, which a pipeline step parses; diagnostics go
      // to stderr via the logger so they cannot corrupt it.
      const logger = options.verbose ? Logger.verbose(true) : Logger.silent()
      const config = await resolveConfig(options)

      try {
        const prompt = options.promptFile
          ? await Bun.file(options.promptFile).text()
          : options.prompt

        if (!prompt?.trim()) {
          process.stderr.write('❌ Provide --prompt or --prompt-file\n')
          process.exit(1)
        }

        const schemaText = options.outputSchemaFile
          ? await Bun.file(options.outputSchemaFile).text()
          : options.outputSchema

        let schema: Record<string, unknown> | undefined
        if (schemaText) {
          try {
            const parsedSchema = JSON.parse(schemaText)
            if (typeof parsedSchema !== 'object' || parsedSchema === null || Array.isArray(parsedSchema)) {
              process.stderr.write('❌ --output-schema must be a JSON object\n')
              process.exit(1)
            }
            schema = parsedSchema as Record<string, unknown>
          }
          catch (error) {
            process.stderr.write(`❌ --output-schema is not valid JSON: ${formatError(error)}\n`)
            process.exit(1)
          }
        }

        const { createAiClient } = await import('../../src/ai')
        const ai = createAiClient(
          options.model ? { ...config, ai: { ...config.ai, model: options.model } } : config,
          logger,
        )

        if (!ai) {
          process.stderr.write('❌ No AI provider configured. See https://buddy.sh/ai/providers\n')
          process.exit(1)
        }

        const { publishOutput, runHeadless } = await import('../../src/headless/run')

        const outcome = await runHeadless({
          prompt,
          ai,
          ...(schema ? { schema } : {}),
          maxRetries: Number(options.retries ?? 2),
          logger,
        })

        if (!outcome.valid) {
          // The contract a pipeline depends on: a nonconforming output fails the
          // step rather than emitting something shaped differently than promised.
          process.stderr.write(`❌ Output did not satisfy the schema after ${outcome.attempts} attempt(s):\n${outcome.error}\n`)
          process.exit(1)
        }

        const wrote = await publishOutput(outcome.result, process.env.GITHUB_OUTPUT)

        const serialized = typeof outcome.result === 'string'
          ? outcome.result
          : JSON.stringify(outcome.result, null, 2)

        process.stdout.write(`${serialized}\n`)

        if (wrote)
          logger.info('📤 Wrote `result` to $GITHUB_OUTPUT')
      }
      catch (error) {
        process.stderr.write(`❌ ${formatError(error)}\n`)
        process.exit(1)
      }
    })
}
