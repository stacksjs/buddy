import type { CLI } from '@stacksjs/types'
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import process from 'node:process'
import { ExitCode } from '@stacksjs/types'
import {
  generateBackgroundService,
  inspectStorage,
  loadEffectivePolicy,
  runStorageMaintenance,
} from '@harness/server'

/**
 * Operations CLI commands: background service management, managed policy
 * inspection, and SQLite storage maintenance. Supports `--json` for
 * machine-readable output.
 */
export default function (cli: CLI) {
  cli
    .command('harness:policy', 'Show effective managed/user policy and precedence sources')
    .option('--json', 'Output machine-readable JSON', { default: false })
    .action((options: { json: boolean }) => {
      const policy = loadEffectivePolicy()
      if (options.json) {
        console.log(JSON.stringify(policy, null, 2))
      }
      else {
        console.log(`Policy files loaded: ${policy.filesLoaded.length ? policy.filesLoaded.map(f => `${f.source}:${f.path}`).join(', ') : 'none (defaults)'}`)
        console.log(`  webhooks:        ${policy.allowWorkflowWebhooks} (${policy.sources.allowWorkflowWebhooks})`)
        console.log(`  remote access:   ${policy.allowRemoteAccess} (${policy.sources.allowRemoteAccess})`)
        console.log(`  voice dictation: ${policy.allowVoiceDictation} (${policy.sources.allowVoiceDictation})`)
        console.log(`  telemetry:       ${policy.allowTelemetry} (${policy.sources.allowTelemetry})`)
        console.log(`  text-gen model:  ${policy.textGenerationModel ?? 'default'} (${policy.sources.textGenerationModel})`)
      }
      process.exit(ExitCode.Success)
    })

  cli
    .command('harness:storage', 'Inspect local Harness SQLite storage and optionally run maintenance')
    .option('--db [path]', 'Database file path', { default: 'database/stacks.sqlite' })
    .option('--vacuum', 'Run WAL checkpoint and VACUUM', { default: false })
    .option('--prune-receipts-days [days]', 'Prune command receipts older than N days')
    .option('--json', 'Output machine-readable JSON', { default: false })
    .action((options: { db: string, vacuum: boolean, pruneReceiptsDays?: string, json: boolean }) => {
      const dbPath = resolve(options.db)
      if (options.vacuum || options.pruneReceiptsDays) {
        const days = options.pruneReceiptsDays ? Number(options.pruneReceiptsDays) : undefined
        const result = runStorageMaintenance(dbPath, {
          vacuum: options.vacuum,
          ...(days && Number.isFinite(days) ? { pruneReceiptsOlderThanDays: days } : {}),
        })
        console.log(options.json ? JSON.stringify(result, null, 2) : `Storage maintenance complete: reclaimed ${result.reclaimedBytes} bytes, pruned ${result.prunedReceipts} receipts.`)
        process.exit(ExitCode.Success)
      }
      const stats = inspectStorage(dbPath)
      console.log(options.json ? JSON.stringify(stats, null, 2) : `Database: ${stats.databasePath} (${stats.totalBytes} bytes total, ${Object.keys(stats.tables).length} tables)`)
      process.exit(ExitCode.Success)
    })

  cli
    .command('harness:service <action>', 'Manage background service unit (install, uninstall, status)')
    .option('--port [port]', 'Host port', { default: '3948' })
    .option('--host [host]', 'Bind address', { default: '127.0.0.1' })
    .option('--dry-run', 'Print the service unit without writing it', { default: false })
    .option('--json', 'Output machine-readable JSON', { default: false })
    .action((action: string, options: { port: string, host: string, dryRun: boolean, json: boolean }) => {
      const unit = generateBackgroundService({
        workingDirectory: process.cwd(),
        bunPath: process.execPath,
        port: Number(options.port) || 3948,
        host: options.host,
      })

      if (action === 'status') {
        const installed = existsSync(unit.path)
        const payload = { platform: unit.platform, path: unit.path, installed }
        console.log(options.json ? JSON.stringify(payload, null, 2) : `${installed ? 'installed' : 'not installed'} (${unit.path})`)
        process.exit(ExitCode.Success)
      }

      if (action === 'install') {
        if (!options.dryRun) {
          mkdirSync(dirname(unit.path), { recursive: true })
          writeFileSync(unit.path, unit.content, 'utf8')
        }
        const payload = { platform: unit.platform, path: unit.path, written: !options.dryRun, content: options.dryRun ? unit.content : undefined }
        console.log(options.json ? JSON.stringify(payload, null, 2) : options.dryRun ? unit.content : `Wrote background service unit to ${unit.path}`)
        process.exit(ExitCode.Success)
      }

      if (action === 'uninstall') {
        const existed = existsSync(unit.path)
        if (existed && !options.dryRun) unlinkSync(unit.path)
        const payload = { platform: unit.platform, path: unit.path, removed: existed && !options.dryRun }
        console.log(options.json ? JSON.stringify(payload, null, 2) : existed ? `Removed ${unit.path}` : `No service unit at ${unit.path}`)
        process.exit(ExitCode.Success)
      }

      console.error(`Unknown service action "${action}". Use install, uninstall, or status.`)
      process.exit(ExitCode.FatalError)
    })
}
