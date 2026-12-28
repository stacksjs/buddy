import type { CLI } from '@stacksjs/types'
import { resolve } from 'node:path'
import process from 'node:process'
import { SqliteStore } from '@harness/engine'
import { computeHarnessWrapped, formatWrappedText, usageWorkspace, type WrappedPeriod } from '@harness/server'
import { ExitCode } from '@stacksjs/types'
import { boot } from '../Support/engine'

/**
 * CLI usage reporting command (T3 Code v0.1.18 #13920).
 *
 * Prints recorded cost, API-equivalent cost estimate, token totals, and per-
 * provider/model breakdowns in human-readable or machine-readable `--json` form.
 */
export default function (cli: CLI) {
  cli
    .command('host:usage', 'Show token and cost usage across providers and models')
    .alias('harness:usage')
    .option('--period [days]', 'Window in days: 1, 7, 30, or 90', { default: '30' })
    .option('--provider [kind]', 'Filter to a single provider kind')
    .option('--metric [metric]', 'Sort metric: cost or tokens', { default: 'cost' })
    .option('--wrapped', 'Show Buddy Wrapped activity summary and streaks', { default: false })
    .option('--db [path]', 'Database file path', { default: 'database/stacks.sqlite' })
    .option('--json', 'Output machine-readable JSON', { default: false })
    .action(async (options: {
      period: string
      provider?: string
      metric: string
      wrapped: boolean
      db: string
      json: boolean
    }) => {
      const engine = await boot()
      const store = new SqliteStore(resolve(options.db))
      try {
        if (options.wrapped) {
          const periodMap: Record<string, WrappedPeriod> = { '7': '7d', '30': '30d', '90': '90d', '365': '365d', 'all': 'all' }
          const wrappedPeriod = periodMap[options.period] ?? '30d'
          const report = computeHarnessWrapped(store, engine.current, { period: wrappedPeriod })
          console.log(options.json ? JSON.stringify(report, null, 2) : formatWrappedText(report))
          process.exit(ExitCode.Success)
        }
        const params = new URLSearchParams({
          period: options.period,
          metric: options.metric === 'tokens' ? 'tokens' : 'cost',
          ...(options.provider ? { provider: options.provider } : {}),
        })
        const summary = usageWorkspace(store, engine.current, params)
        if (options.json) {
          console.log(JSON.stringify({
            periodDays: summary.period,
            metric: summary.metric,
            total: summary.total,
            estimatedCost: summary.estimatedCost,
            estimatedCostMicros: summary.estimatedCostMicros,
            sessions: summary.sessions,
            turns: summary.turns,
            input: summary.input,
            output: summary.output,
            providers: summary.providerRows,
            models: summary.models,
          }, null, 2))
        }
        else {
          console.log(`Buddy usage (last ${summary.period}d)`)
          console.log(`  ${summary.totalLabel}: ${summary.total}${summary.estimatedCost ? ` (API est. ${summary.estimatedCost})` : ''}`)
          console.log(`  Sessions: ${summary.sessions} | Turns: ${summary.turns} | Input: ${summary.input} | Output: ${summary.output}`)
          if (summary.providerRows.length) {
            console.log('\nBy provider:')
            for (const row of summary.providerRows) {
              console.log(`  ${row.name.padEnd(18)} ${String(row.value).padStart(12)}  (${row.sessions} sessions)`)
            }
          }
          if (summary.models.length) {
            console.log('\nBy model:')
            for (const row of summary.models.slice(0, 15)) {
              console.log(`  ${row.provider.padEnd(16)} ${row.model.padEnd(32)} ${String(row.value).padStart(12)}`)
            }
          }
        }
        process.exit(ExitCode.Success)
      }
      finally {
        store.close()
      }
    })
}
