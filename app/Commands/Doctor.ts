import type { DriverKind } from '@harness/contract'
import type { CLI } from '@stacksjs/types'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { driverKinds, formatConformance, resolveDriver, runConformance } from '@harness/drivers'
import { formatToolchainSummary, probeRuntimeToolchain } from '@harness/server'
import { ExitCode } from '@stacksjs/types'

/**
 * Probe the Home/Pantry toolchain and every agent driver, and optionally run
 * the conformance suite against them.
 */
export default function (cli: CLI) {
  cli
    .command('host:doctor', 'Probe the Home/Pantry toolchain and agent drivers against the conformance spec')
    .alias('harness:doctor')
    .option('--conformance', 'Run the full conformance suite (spends tokens on ready drivers)', { default: false })
    .option('--driver [kind]', 'Check a single driver instead of all of them')
    .option('--toolchain', 'Only check the Home runtime, home tsc, and Pantry toolchain', { default: false })
    .action(async (options: { conformance: boolean, driver?: string, toolchain?: boolean }) => {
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
      const scratch = await mkdtemp(join(tmpdir(), 'harness-doctor-'))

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

      if (failed) process.exit(ExitCode.FatalError)
    })
}
