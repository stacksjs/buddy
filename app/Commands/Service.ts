import type { CLI } from '@stacksjs/types'
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import process from 'node:process'
import { ExitCode } from '@stacksjs/types'
import {
  generateBackgroundService,
  loadEffectivePolicy,
} from '@harness/server'

/**
 * Operations CLI commands: background service management and managed policy
 * inspection. Supports `--json` for
 * machine-readable output.
 */
export default function (cli: CLI) {
  cli
    .command('host:policy', 'Show effective managed/user policy and precedence sources')
    .alias('harness:policy')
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
    .command('host:service <action>', 'Manage background service unit (install, uninstall, status)')
    .alias('harness:service')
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
