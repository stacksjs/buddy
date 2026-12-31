import type { DriverKind } from '@buddy/contract'
import type { CLI } from '@stacksjs/types'
import { diagnose, getConfig, renderDoctorReport } from '@buddysh/buddy'
import { driverKinds, formatConformance, resolveDriver, runConformance } from '@buddy/drivers'
import { formatToolchainSummary, probeRuntimeToolchain } from '@buddy/server'
import { ExitCode } from '@stacksjs/types'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

async function runBotDiagnostics(): Promise<boolean> {
  let configLoadError: string | undefined
  let config = {} as Awaited<ReturnType<typeof getConfig>>
  try {
    config = await getConfig()
  }
  catch (error) {
    configLoadError = error instanceof Error ? error.message : String(error)
  }
  const report = await diagnose(config, configLoadError ? { configLoadError } : {})
  console.log(renderDoctorReport(report))
  return report.healthy
}

/**
 * Probe the Home/Pantry toolchain, every agent driver, and the @buddysh/buddy
 * CLI environment (git, credentials, analyzers, Stacks watcher), and optionally
 * run the conformance suite against them.
 */
export default function (cli: CLI) {
  cli
    .command('host:doctor', 'Probe the toolchain, agent drivers, and Buddy CLI environment')
    .alias('harness:doctor')
    .option('--conformance', 'Run the full conformance suite (spends tokens on ready drivers)', { default: false })
    .option('--driver [kind]', 'Check a single driver instead of all of them')
    .option('--toolchain', 'Only check the Home runtime, home tsc, and Pantry toolchain', { default: false })
    .option('--bot', 'Only check the Buddy CLI environment (git, credentials, analyzers, watcher)', { default: false })
    .action(async (options: { conformance: boolean, driver?: string, toolchain?: boolean, bot?: boolean }) => {
      if (options.bot) {
        const healthy = await runBotDiagnostics()
        if (!healthy) process.exit(ExitCode.FatalError)
        return
      }

      const toolchain = probeRuntimeToolchain()
      const tcMark = toolchain.status === 'optimal' ? '●' : '○'
      console.log(`${tcMark} toolchain ${toolchain.status}  ${formatToolchainSummary(toolchain)}`)
      for (const note of toolchain.notes) console.log(`  note: ${note}`)
      if (options.toolchain) {
        if (toolchain.status !== 'optimal') process.exit(ExitCode.FatalError)
        return
      }

      const kinds = options.driver ? [options.driver as DriverKind] : driverKinds()
      let failed = false

      // A scratch workspace: a conforming driver may write into its workspace,
      // and the repo is not the place to find out which ones do.
      const scratch = await mkdtemp(join(tmpdir(), 'buddy-doctor-'))

      try {
        for (const kind of kinds) {
          const driver = resolveDriver(kind)
          if (!driver) {
            console.error(`unknown driver: ${kind}`)
            failed = true
            continue
          }

          const probe = await driver.probe({ workspacePath: scratch })
          const mark = probe.status === 'ready' ? '●' : '○'
          const detail = [probe.version, probe.message].filter(Boolean).join(' - ')
          console.log(`${mark} ${kind.padEnd(9)} ${probe.status}${detail ? `  ${detail}` : ''}`)

          if (!options.conformance) continue

          const report = await runConformance(driver, scratch)
          console.log(formatConformance(report).split('\n').map(l => `  ${l}`).join('\n'))
          if (!report.passed) failed = true
        }
      }
      finally {
        await rm(scratch, { recursive: true, force: true })
      }

      if (!options.driver && !options.conformance) {
        console.log('')
        const healthy = await runBotDiagnostics()
        if (!healthy) failed = true
      }

      if (failed) process.exit(ExitCode.FatalError)
    })
}
