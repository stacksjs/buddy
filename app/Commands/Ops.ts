import type { CLI } from '@stacksjs/types'
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import process from 'node:process'
import {
  buildTriagePrompt,
  buildTriageQueue,
  discoverLocalDevPorts,
  estimateTextTokens,
  evaluateContextBudget,
  evaluateHostWarnings,
  exportThread,
  formatHostTelemetrySummary,
  formatWorkspaceDiffSummary,
  inspectStorage,
  loadWorkspacePromptTemplates,
  renderPromptTemplate,
  renderThreadMarkdown,
  runStorageMaintenance,
  safeExportFilename,
  sampleHostTelemetry,
  summarizeWorkspaceDiff,
} from '@harness/server'
import { ExitCode } from '@stacksjs/types'
import { boot } from '../Support/engine'

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

/**
 * Operational Buddy CLI commands for headless and SSH workflows:
 * - `host:health`: live host CPU, RAM, and disk telemetry + overload warnings
 * - `host:storage`: SQLite footprint inspection, receipt pruning, and vacuum
 * - `host:triage`: prioritized queue of threads awaiting approvals, input, or retry
 */
export default function (cli: CLI) {
  cli
    .command('host:health', 'Inspect host CPU, memory, and disk telemetry plus overload warnings')
    .alias('harness:health')
    .option('--path [dir]', 'Directory whose filesystem free space to sample', { default: '.' })
    .option('--fail-on-critical', 'Exit with non-zero status if a critical overload warning is active', { default: false })
    .option('--json', 'Output machine-readable JSON', { default: false })
    .action(async (options: { path: string, failOnCritical: boolean, json: boolean }) => {
      const telemetry = sampleHostTelemetry(resolve(options.path))
      const warnings = evaluateHostWarnings(telemetry)
      const summary = formatHostTelemetrySummary(telemetry)
      if (options.json) {
        console.log(JSON.stringify({ telemetry, summary, warnings }, null, 2))
      }
      else {
        console.log(`Host health: ${summary}`)
        if (warnings.length === 0) {
          console.log('  Status: healthy (no active overload warnings)')
        }
        else {
          for (const warning of warnings) {
            console.log(`  [${warning.severity.toUpperCase()}] ${warning.kind}: ${warning.message}`)
          }
        }
      }
      const hasCritical = warnings.some(w => w.severity === 'critical')
      process.exit(options.failOnCritical && hasCritical ? ExitCode.FatalError : ExitCode.Success)
    })

  cli
    .command('host:storage', 'Inspect local Buddy SQLite storage and run safe maintenance')
    .alias('harness:storage')
    .option('--db [path]', 'Database file path', { default: 'database/stacks.sqlite' })
    .option('--vacuum', 'Checkpoint WAL and reclaim free database space', { default: false })
    .option('--prune-days [days]', 'Prune command receipts older than N days')
    .option('--json', 'Output machine-readable JSON', { default: false })
    .action(async (options: { db: string, vacuum: boolean, pruneDays?: string, json: boolean }) => {
      const dbPath = resolve(options.db)
      const pruneNum = options.pruneDays ? Number(options.pruneDays) : undefined
      const maintenance = (options.vacuum || (pruneNum !== undefined && Number.isFinite(pruneNum) && pruneNum >= 1))
        ? runStorageMaintenance(dbPath, {
            vacuum: options.vacuum,
            pruneReceiptsOlderThanDays: pruneNum && Number.isFinite(pruneNum) ? Math.floor(pruneNum) : undefined,
          })
        : null
      const stats = inspectStorage(dbPath)
      if (options.json) {
        console.log(JSON.stringify({ stats, maintenance }, null, 2))
      }
      else {
        console.log(`Buddy storage: ${stats.databasePath}`)
        console.log(`  Total: ${formatBytes(stats.totalBytes)} (DB ${formatBytes(stats.databaseBytes)}, WAL ${formatBytes(stats.walBytes)}, attachments ${formatBytes(stats.attachmentsBytes)})`)
        if (maintenance) {
          console.log(`  Maintenance: reclaimed ${formatBytes(maintenance.reclaimedBytes)}, pruned ${maintenance.prunedReceipts} receipts, vacuumed=${maintenance.vacuumed}`)
        }
      }
      process.exit(ExitCode.Success)
    })

  cli
    .command('host:triage', 'List active threads ranked by urgency (approvals, questions, failures)')
    .alias('harness:triage')
    .option('--profile [id]', 'Profile ID to inspect (defaults to first profile)')
    .option('--include-idle', 'Include idle threads in the queue', { default: false })
    .option('--prompt', 'Print a structured triage briefing prompt', { default: false })
    .option('--json', 'Output machine-readable JSON', { default: false })
    .action(async (options: { profile?: string, includeIdle: boolean, prompt: boolean, json: boolean }) => {
      const engine = await boot()
      const state = engine.current
      const profileId = options.profile ? Number(options.profile) : state.profiles.keys().next().value
      if (!profileId || !state.profiles.has(profileId)) {
        console.error('No matching Buddy profile found.')
        process.exit(ExitCode.FatalError)
      }
      const queue = buildTriageQueue(state, profileId, { includeIdle: options.includeIdle })
      if (options.json) {
        console.log(JSON.stringify(queue, null, 2))
      }
      else if (options.prompt) {
        console.log(buildTriagePrompt(queue.items))
      }
      else if (queue.items.length === 0) {
        console.log('No threads currently require triage.')
      }
      else {
        console.log(`Triage queue (profile ${profileId}):`)
        for (const item of queue.items) {
          console.log(`  #${String(item.sessionId).padEnd(5)} [${item.category.padEnd(12)}] ${item.title} - ${item.summary}`)
        }
      }
      process.exit(ExitCode.Success)
    })

  cli
    .command('host:ports', 'Discover localhost dev-server ports for quick previewing')
    .alias('harness:ports')
    .option('--all', 'Include non-HTTP services such as Postgres or Redis', { default: false })
    .option('--json', 'Output machine-readable JSON', { default: false })
    .action(async (options: { all: boolean, json: boolean }) => {
      const ports = discoverLocalDevPorts({ httpOnly: !options.all })
      if (options.json) {
        console.log(JSON.stringify({ ports }, null, 2))
      }
      else if (ports.length === 0) {
        console.log('No listening localhost dev servers detected.')
      }
      else {
        console.log('Listening localhost servers:')
        for (const p of ports) {
          console.log(`  :${String(p.port).padEnd(6)} ${p.url.padEnd(28)} ${p.label}`)
        }
      }
      process.exit(ExitCode.Success)
    })

  cli
    .command('host:prompts', 'List or render built-in and workspace prompt templates')
    .alias('harness:prompts')
    .option('--workspace [dir]', 'Workspace directory containing .harness/prompts/*.md', { default: '.' })
    .option('--render [id]', 'Render a template by ID using default values')
    .option('--json', 'Output machine-readable JSON', { default: false })
    .action(async (options: { workspace: string, render?: string, json: boolean }) => {
      const templates = loadWorkspacePromptTemplates(resolve(options.workspace))
      if (options.render) {
        const template = templates.find(t => t.id === options.render)
        if (!template) {
          console.error(`Prompt template not found: ${options.render}`)
          process.exit(ExitCode.FatalError)
        }
        const rendered = renderPromptTemplate(template)
        if (options.json) console.log(JSON.stringify({ rendered }, null, 2))
        else console.log(rendered.text)
        process.exit(ExitCode.Success)
      }
      if (options.json) {
        console.log(JSON.stringify({ templates }, null, 2))
      }
      else {
        console.log(`Prompt templates (${templates.length}):`)
        for (const tpl of templates) {
          console.log(`  ${tpl.shortcut.padEnd(18)} [${tpl.source.padEnd(9)}] ${tpl.title} - ${tpl.description}`)
        }
      }
      process.exit(ExitCode.Success)
    })

  cli
    .command('host:diff', 'Inspect workspace Git diff stats, risk flags, and conventional commit scope')
    .alias('harness:diff')
    .option('--workspace [dir]', 'Git workspace directory to inspect', { default: '.' })
    .option('--fail-on-warning', 'Exit non-zero if any warning-severity diff risk is detected', { default: false })
    .option('--json', 'Output machine-readable JSON', { default: false })
    .action(async (options: { workspace: string, failOnWarning: boolean, json: boolean }) => {
      const summary = summarizeWorkspaceDiff(resolve(options.workspace))
      if (options.json) {
        console.log(JSON.stringify(summary, null, 2))
      }
      else {
        console.log(formatWorkspaceDiffSummary(summary))
        for (const file of summary.files) {
          const counts = file.binary ? 'binary' : `+${file.insertions}/-${file.deletions}`
          console.log(`  [${file.status.padEnd(2)}] ${file.path} (${counts})`)
        }
        for (const risk of summary.risks) {
          console.log(`  [${risk.severity.toUpperCase()}] ${risk.kind}: ${risk.path} - ${risk.message}`)
        }
      }
      const hasWarning = summary.risks.some(r => r.severity === 'warning')
      process.exit(options.failOnWarning && hasWarning ? ExitCode.FatalError : ExitCode.Success)
    })

  cli
    .command('host:export', 'Export a saved Buddy thread as Markdown or JSON')
    .alias('harness:export')
    .option('--thread [id]', 'Thread/session ID to export')
    .option('--format [fmt]', 'Output format: md or json', { default: 'md' })
    .option('--out [file]', 'Write output to file path instead of stdout')
    .action(async (options: { thread?: string, format: string, out?: string }) => {
      const engine = await boot()
      const state = engine.current
      const sessionId = options.thread ? Number(options.thread) : state.sessions.keys().next().value
      const session = sessionId ? state.sessions.get(sessionId) : undefined
      if (!session) {
        console.error('No matching Buddy thread found.')
        process.exit(ExitCode.FatalError)
      }
      const workspace = state.workspaces.get(session.workspaceId)
      const bundle = exportThread(session, workspace?.path)
      const fmt = options.format === 'json' ? 'json' : 'md'
      const content = fmt === 'json' ? `${JSON.stringify(bundle, null, 2)}\n` : renderThreadMarkdown(bundle)
      if (options.out) {
        const dest = resolve(options.out === 'auto' ? safeExportFilename(bundle.thread.title, fmt) : options.out)
        writeFileSync(dest, content, 'utf8')
        console.log(`Exported thread #${session.id} to ${dest}`)
      }
      else {
        console.log(content)
      }
      process.exit(ExitCode.Success)
    })

  cli
    .command('host:budget', 'Evaluate model context-window budget for a saved Buddy thread')
    .alias('harness:budget')
    .option('--thread [id]', 'Thread/session ID to inspect')
    .option('--model [name]', 'Override model name for window lookup')
    .option('--json', 'Output machine-readable JSON', { default: false })
    .action(async (options: { thread?: string, model?: string, json: boolean }) => {
      const engine = await boot()
      const state = engine.current
      const sessionId = options.thread ? Number(options.thread) : state.sessions.keys().next().value
      const session = sessionId ? state.sessions.get(sessionId) : undefined
      if (!session) {
        console.error('No matching Buddy thread found.')
        process.exit(ExitCode.FatalError)
      }
      let conversationTokens = 0
      let toolOutputTokens = 0
      for (const turn of session.turns) {
        conversationTokens += estimateTextTokens(turn.prompt) + estimateTextTokens(turn.response)
        for (const call of turn.toolCalls) {
          toolOutputTokens += estimateTextTokens(call.detail ?? '')
        }
      }
      const report = evaluateContextBudget({
        model: options.model || session.model || 'claude-sonnet-4-6',
        conversationTokens,
        toolOutputTokens,
        turnCount: session.turns.length,
      })
      if (options.json) {
        console.log(JSON.stringify({ sessionId: session.id, report }, null, 2))
      }
      else {
        console.log(`Thread #${session.id} (${report.model}): ${report.usedPct}% of ${report.windowTokens} tokens [${report.status.toUpperCase()}]`)
        console.log(`  Used: ${report.usedTokens} | Headroom: ${report.headroomTokens} | Est. remaining turns: ${report.estimatedRemainingTurns ?? 'n/a'}`)
        for (const rec of report.recommendations) {
          console.log(`  - ${rec.label} (~${rec.estimatedSavingsTokens} tokens)`)
        }
      }
      process.exit(ExitCode.Success)
    })
}
