import type { CLI } from '@stacksjs/types'
import { resolve } from 'node:path'
import process from 'node:process'
import {
  buildTriagePrompt,
  buildTriageQueue,
  discoverLocalDevPorts,
  evaluateHostWarnings,
  formatHostTelemetrySummary,
  inspectStorage,
  loadWorkspacePromptTemplates,
  renderPromptTemplate,
  runStorageMaintenance,
  sampleHostTelemetry,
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
 * - `harness:health`: live host CPU, RAM, and disk telemetry + overload warnings
 * - `harness:storage`: SQLite footprint inspection, receipt pruning, and vacuum
 * - `harness:triage`: prioritized queue of threads awaiting approvals, input, or retry
 */
export default function (cli: CLI) {
  cli
    .command('harness:health', 'Inspect host CPU, memory, and disk telemetry plus overload warnings')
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
    .command('harness:storage', 'Inspect local Harness SQLite storage and run safe maintenance')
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
        console.log(`Harness storage: ${stats.databasePath}`)
        console.log(`  Total: ${formatBytes(stats.totalBytes)} (DB ${formatBytes(stats.databaseBytes)}, WAL ${formatBytes(stats.walBytes)}, attachments ${formatBytes(stats.attachmentsBytes)})`)
        if (maintenance) {
          console.log(`  Maintenance: reclaimed ${formatBytes(maintenance.reclaimedBytes)}, pruned ${maintenance.prunedReceipts} receipts, vacuumed=${maintenance.vacuumed}`)
        }
      }
      process.exit(ExitCode.Success)
    })

  cli
    .command('harness:triage', 'List active threads ranked by urgency (approvals, questions, failures)')
    .option('--profile [id]', 'Profile ID to inspect (defaults to first profile)')
    .option('--include-idle', 'Include idle threads in the queue', { default: false })
    .option('--prompt', 'Print a structured triage briefing prompt', { default: false })
    .option('--json', 'Output machine-readable JSON', { default: false })
    .action(async (options: { profile?: string, includeIdle: boolean, prompt: boolean, json: boolean }) => {
      const engine = await boot()
      const state = engine.current
      const profileId = options.profile ? Number(options.profile) : state.profiles.keys().next().value
      if (!profileId || !state.profiles.has(profileId)) {
        console.error('No matching Harness profile found.')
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
    .command('harness:ports', 'Discover localhost dev-server ports for quick previewing')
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
    .command('harness:prompts', 'List or render built-in and workspace prompt templates')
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
}
