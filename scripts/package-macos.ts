/**
 * Build the installable Mac app and its disk image.
 *
 *   bun --config=/dev/null scripts/package-macos.ts
 *
 * `storage/framework/desktop-dmg` receives `Harness-<version>.dmg` and the
 * `update.json` an installed copy reads to find the next version. Without a
 * Developer ID the app is signed for this Mac only, and Gatekeeper stops it on
 * others. `DESKTOP_SIGNING_IDENTITY` signs it, and `DESKTOP_NOTARIZE=1` with an
 * App Store Connect API key (`APP_STORE_CONNECT_API_KEY_ID`, `_ISSUER_ID`, and
 * `_PATH`) has Apple notarize it.
 */
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'

/** Bun and Craft take 34 MB of it compressed. A jump means something new got in. */
const MAX_DMG_MEGABYTES = 80

if (process.platform !== 'darwin') throw new Error('The Mac app is built on a Mac.')

const root = resolve(import.meta.dir, '..')
const output = join(root, 'storage/framework/desktop-dmg')
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }
const dmg = join(output, `Harness-${version}.dmg`)

function run(...command: string[]): void {
  const { exitCode } = Bun.spawnSync(command, {
    cwd: root, stdio: ['ignore', 'inherit', 'inherit'],
    // The app runs on Bun, so Bun builds it, whichever runtime `buddy` prefers.
    env: { ...process.env, HARNESS_RUNTIME: 'bun' },
  })
  if (exitCode !== 0) throw new Error(`${command.join(' ')} exited with ${exitCode}.`)
}

run(process.execPath, '--config=/dev/null', 'scripts/stage-desktop-app.ts')
// An earlier build must not pass for this one.
rmSync(join(root, 'storage/framework/desktop-dist'), { recursive: true, force: true })
for (const file of [dmg, join(output, 'update.json')]) rmSync(file, { force: true })
run('./buddy', 'build:dmg')

if (!existsSync(dmg) || !existsSync(join(output, 'update.json'))) throw new Error(`buddy build:dmg left no installer at ${dmg}.`)
run('codesign', '--verify', '--deep', '--strict', join(root, 'storage/framework/desktop-dist/Harness.app'))
const megabytes = statSync(dmg).size / 1024 / 1024
if (megabytes > MAX_DMG_MEGABYTES) throw new Error(`The installer is ${megabytes.toFixed(0)} MB, over its ${MAX_DMG_MEGABYTES} MB limit.`)
console.log(`Built ${dmg}, ${megabytes.toFixed(0)} MB`)
