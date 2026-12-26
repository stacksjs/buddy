/**
 * Package, sign, notarize, and verify the macOS Harness.dmg installer.
 *
 * Enforces the PLAN.md §11 15 MB artifact size budget and writes a SHA-256
 * provenance manifest beside the .dmg.
 *
 * Usage:
 *   bun --config=/dev/null scripts/package-macos-dmg.ts --check-prereqs
 *   bun --config=/dev/null scripts/package-macos-dmg.ts --dry-run
 *   APPLE_SIGNING_IDENTITY="Developer ID Application: ..." bun --config=/dev/null scripts/package-macos-dmg.ts
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'

const MAX_DMG_BYTES = 15 * 1024 * 1024
const root = resolve(import.meta.dir, '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }
const args = new Set(process.argv.slice(2))
const dryRun = args.has('--dry-run')
const checkPrereqs = args.has('--check-prereqs')

function findCraftBinary(): string | null {
  const candidates = [
    process.env.CRAFT_BIN,
    join(root, 'node_modules/.bin/craft'),
    join(homedir(), 'Documents/Projects/craft/packages/zig/zig-out/bin/craft'),
    join(homedir(), 'Code/Tools/craft/packages/zig/zig-out/bin/craft'),
  ].filter((c): c is string => Boolean(c))
  return candidates.find(c => existsSync(c)) ?? Bun.which('craft')
}

function findSigningIdentities(): string[] {
  if (process.platform !== 'darwin') return []
  const result = spawnSync('security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8' })
  if (result.status !== 0) return []
  return result.stdout
    .split('\n')
    .map(line => /"([^"]+)"/.exec(line)?.[1])
    .filter((id): id is string => Boolean(id))
}

function infoPlist(version: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleExecutable</key>
  <string>Harness</string>
  <key>CFBundleIdentifier</key>
  <string>com.stacksjs.harness</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Harness</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${version}</string>
  <key>CFBundleVersion</key>
  <string>${version}</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
`
}

function run(cmd: string, cmdArgs: string[]): void {
  if (dryRun) {
    console.log(`[dry-run] ${cmd} ${cmdArgs.join(' ')}`)
    return
  }
  const res = spawnSync(cmd, cmdArgs, { stdio: 'inherit' })
  if (res.status !== 0) {
    throw new Error(`${cmd} exited with status ${res.status ?? 'unknown'}`)
  }
}

const craftBin = findCraftBinary()
const identities = findSigningIdentities()
const developerId = process.env.APPLE_SIGNING_IDENTITY
  ?? identities.find(id => id.startsWith('Developer ID Application:'))
  ?? null
const notaryProfile = process.env.APPLE_NOTARY_PROFILE ?? null

if (checkPrereqs) {
  console.log(JSON.stringify({
    platform: process.platform,
    version: pkg.version,
    craftBinary: craftBin,
    craftSizeBytes: craftBin ? statSync(craftBin).size : null,
    developerIdIdentity: developerId,
    notaryProfileConfigured: Boolean(notaryProfile),
    budgetBytes: MAX_DMG_BYTES,
  }, null, 2))
  process.exit(0)
}

if (process.platform !== 'darwin' && !dryRun) {
  console.error('macOS .dmg packaging must run on darwin (use --dry-run to inspect steps).')
  process.exit(1)
}

const distDir = join(root, 'dist', 'macos')
const appDir = join(distDir, 'Harness.app')
const macOsDir = join(appDir, 'Contents', 'MacOS')
const resourcesDir = join(appDir, 'Contents', 'Resources')
const dmgPath = join(distDir, `Harness-${pkg.version}-${process.arch}.dmg`)

if (!dryRun) {
  if (!craftBin) throw new Error('Craft binary not found. Set CRAFT_BIN or install craft-native.')
  rmSync(distDir, { recursive: true, force: true })
  mkdirSync(macOsDir, { recursive: true })
  mkdirSync(resourcesDir, { recursive: true })
  copyFileSync(craftBin, join(macOsDir, 'Harness'))
  writeFileSync(join(appDir, 'Contents', 'Info.plist'), infoPlist(pkg.version), 'utf8')
}

if (developerId) {
  run('codesign', ['--force', '--deep', '--options', 'runtime', '--timestamp', '--sign', developerId, appDir])
}
run('hdiutil', ['create', '-volname', 'Harness', '-srcfolder', appDir, '-ov', '-format', 'UDZO', dmgPath])

if (developerId) {
  run('codesign', ['--force', '--timestamp', '--sign', developerId, dmgPath])
}
if (notaryProfile) {
  run('xcrun', ['notarytool', 'submit', dmgPath, '--keychain-profile', notaryProfile, '--wait'])
  run('xcrun', ['stapler', 'staple', dmgPath])
}

if (!dryRun) {
  const bytes = readFileSync(dmgPath)
  if (bytes.byteLength > MAX_DMG_BYTES) {
    throw new Error(`DMG size ${bytes.byteLength} exceeds 15 MB budget (${MAX_DMG_BYTES} bytes).`)
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const manifest = {
    version: pkg.version,
    target: `darwin-${process.arch}`,
    file: `Harness-${pkg.version}-${process.arch}.dmg`,
    sizeBytes: bytes.byteLength,
    sha256,
    signed: Boolean(developerId),
    notarized: Boolean(developerId && notaryProfile),
    builtAt: new Date().toISOString(),
  }
  writeFileSync(dmgPath + '.json', JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  console.log(`Built ${dmgPath} (${(bytes.byteLength / 1024 / 1024).toFixed(2)} MB, sha256=${sha256})`)
}
