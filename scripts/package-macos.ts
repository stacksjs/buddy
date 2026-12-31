/**
 * Build the installable Mac app and its disk image.
 *
 *   bun --config=/dev/null scripts/package-macos.ts
 *
 * `storage/framework/desktop-dmg` receives `Buddy-<version>.dmg` and the
 * `update.json` an installed copy reads to find the next version. Without a
 * Developer ID the app is signed for this Mac only, and Gatekeeper stops it on
 * others. `DESKTOP_SIGNING_IDENTITY` signs it, and `DESKTOP_NOTARIZE=1` with an
 * App Store Connect API key (`APP_STORE_CONNECT_API_KEY_ID`, `_ISSUER_ID`, and
 * `_PATH`) has Apple notarize it.
 */
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { installCraft } from './support/craft'

/** Bun and Craft are most of its 29 MB. A jump means something new got in. */
const MAX_DMG_MEGABYTES = 32

if (process.platform !== 'darwin') throw new Error('The Mac app is built on a Mac.')

const root = resolve(import.meta.dir, '..')
const output = join(root, 'storage/framework/desktop-dmg')
const { version, devDependencies } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  version: string
  devDependencies: Record<string, string>
}
const craftVersion = devDependencies['craft-native']!
const dmg = join(output, `Buddy-${version}.dmg`)

// CRAFT_BIN packages a Craft build of your own.
const craft = process.env.CRAFT_BIN
  || await installCraft({ version: craftVersion, arch: process.arch, directory: join(root, 'storage/framework/runtime') })

function run(...command: string[]): void {
  const { exitCode } = Bun.spawnSync(command, {
    cwd: root, stdio: ['ignore', 'inherit', 'inherit'],
    // The app runs on Bun, so Bun builds it, whichever runtime `buddy` prefers.
    env: { ...process.env, BUDDY_RUNTIME: 'bun', HARNESS_RUNTIME: 'bun', CRAFT_BIN: craft },
  })
  if (exitCode !== 0) throw new Error(`${command.join(' ')} exited with ${exitCode}.`)
}

run(process.execPath, '--config=/dev/null', 'scripts/stage-desktop-app.ts')
// An earlier build must not pass for this one.
rmSync(join(root, 'storage/framework/desktop-dist'), { recursive: true, force: true })
for (const file of [dmg, join(output, 'update.json')]) rmSync(file, { force: true })
run('./buddy', 'build:dmg')

if (!existsSync(dmg) || !existsSync(join(output, 'update.json'))) throw new Error(`buddy build:dmg left no installer at ${dmg}.`)
const app = join(root, 'storage/framework/desktop-dist/Buddy.app')
run('codesign', '--verify', '--deep', '--strict', app)
const packaged = Bun.spawnSync([join(app, 'Contents/MacOS/craft-runtime'), '--version']).stdout.toString()
if (!process.env.CRAFT_BIN && !packaged.includes(`craft version ${craftVersion}\n`))
  throw new Error(`The app carries ${packaged.split('\n')[0] || 'an unknown Craft'}, not ${craftVersion}.`)
const megabytes = statSync(dmg).size / 1024 / 1024
if (megabytes > MAX_DMG_MEGABYTES) throw new Error(`The installer is ${megabytes.toFixed(0)} MB, over its ${MAX_DMG_MEGABYTES} MB limit.`)
console.log(`Built ${dmg}, ${megabytes.toFixed(0)} MB`)
