/**
 * Run each workspace package's test suite from inside the package.
 *
 * Uses the active runtime (`process.execPath`, i.e. `home` under Home or `bun`
 * under Bun, overridable via `BUDDY_RUNTIME` or `HARNESS_RUNTIME`) so every
 * workspace suite runs under the same runtime that launched this script.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import process from 'node:process'

const args = process.argv.slice(2)
const filterIdx = args.indexOf('--filter')
const filter = filterIdx >= 0 ? args[filterIdx + 1] : undefined
const noConfig = args.includes('--no-config')
const runtime = process.env.BUDDY_RUNTIME || process.env.HARNESS_RUNTIME || process.execPath
const runtimeLabel = basename(runtime)

let failed = false
let passedPackages = 0
let totalPackages = 0

for (const name of readdirSync('packages').sort()) {
  if (filter && name !== filter) continue
  const dir = join('packages', name)
  if (!existsSync(join(dir, 'test'))) continue

  totalPackages++
  console.log(`\n-- ${dir} (${runtimeLabel} test)`)
  const testArgs = noConfig ? ['test', '--no-config'] : ['test']
  const result = spawnSync(runtime, testArgs, { cwd: dir, stdio: 'inherit' })
  if (result.status === 0) {
    passedPackages++
    continue
  }
  failed = true
  const reason = result.error?.message ?? (result.signal ? `terminated by ${result.signal}` : `exited with code ${result.status}`)
  console.error(`${dir}: ${runtimeLabel} test ${reason}`)
}

console.log(`\nPackages: ${passedPackages}/${totalPackages} passed (${runtimeLabel})`)
process.exit(failed ? 1 : 0)
