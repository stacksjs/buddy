import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createAndroidEmulator } from 'craft-native/android'
import { companionText, startCompanionHost } from './support/companion-host'

/** Walks the installed Android app through pairing, reading, approving, and starting a thread. */
const [apkArgument, artifactsArgument] = process.argv.slice(2)
if (!apkArgument || !artifactsArgument)
  throw new Error('Usage: bun --config=/dev/null scripts/drive-companion-android.ts <debug-apk> <artifacts-directory>')
const apk = resolve(apkArgument)
const artifacts = resolve(artifactsArgument)
const sdkRoot = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT
const sdkmanager = Bun.which('sdkmanager')
const avdmanager = Bun.which('avdmanager')
assert.ok(sdkRoot && sdkmanager && avdmanager, 'The Android SDK and command-line tools are required.')
mkdirSync(artifacts, { recursive: true })

const abort = new AbortController()
const stop = () => abort.abort()
process.once('SIGTERM', stop)
process.once('SIGINT', stop)
const appId = 'com.stacksjs.harness'
const host = await startCompanionHost()
try {
  const device = await createAndroidEmulator({
    sdkRoot, sdkmanager, avdmanager, artifactsDirectory: artifacts,
    image: 'system-images;android-35;default;' + (process.arch === 'arm64' ? 'arm64-v8a' : 'x86_64'),
    acceleration: 'hardware', signal: abort.signal,
  })
  try {
    const adb = (...args: string[]) => execFileSync(device.adb, ['-s', device.serial, ...args], { env: device.env, timeout: 30_000 })
    const nodes = (tree: string) => [...tree.matchAll(/<node\b[^>]*>/gu)].map(([node]) => node)
    const named = (tree: string, label: string) => nodes(tree).find(node => node.includes(`text="${label}"`) || node.includes(`content-desc="${label}"`))
    const containing = (tree: string, words: string) => nodes(tree).find(node => node.includes(words))
    const until = async (name: string, found: (tree: string) => string | undefined): Promise<string> => {
      const deadline = Date.now() + 45_000
      let tree = ''
      try {
        while (Date.now() < deadline) {
          abort.signal.throwIfAborted()
          adb('shell', 'uiautomator', 'dump', '/sdcard/harness.xml')
          tree = adb('shell', 'cat', '/sdcard/harness.xml').toString()
          const node = found(tree)
          if (node) return node
          await Bun.sleep(500)
        }
        // The log is the only thing at hand when a run fails, so the screen's words go there too.
        console.log(tree.slice(0, 12_000))
        console.log(adb('logcat', '-d', '-t', '150', '*:W').toString().slice(-8000))
        throw new Error('Android never showed: ' + name)
      }
      finally {
        writeFileSync(join(artifacts, name + '.xml'), tree)
        writeFileSync(join(artifacts, name + '.png'), adb('exec-out', 'screencap', '-p'))
      }
    }
    const tap = (node: string) => {
      const bounds = /\bbounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/u.exec(node)!.slice(1).map(Number)
      assert.ok(bounds[2]! > bounds[0]! && bounds[3]! > bounds[1]!, 'Not on screen: ' + node)
      adb('shell', 'input', 'tap', String((bounds[0]! + bounds[2]!) >> 1), String((bounds[1]! + bounds[3]!) >> 1))
    }
    const type = async (step: string, label: string, text: string) => {
      tap(await until(step, tree => nodes(tree).find(node => node.includes('android.widget.EditText') && (node.includes(`content-desc="${label}"`) || node.includes(`hint="${label}"`) || node.includes(`text="${label}"`)))))
      adb('shell', 'input', 'text', text.replaceAll(' ', '%s'))
    }
    // Back closes the keyboard, but the whole screen when there is none yet.
    const closeKeyboard = async () => {
      const shown = () => /\bmInputShown=true\b/u.test(adb('shell', 'dumpsys', 'input_method').toString())
      const settle = async (wanted: boolean) => {
        for (let tries = 0; shown() !== wanted; tries++) {
          assert.ok(tries < 40, wanted ? 'The keyboard never opened.' : 'The keyboard never closed.')
          await Bun.sleep(250)
        }
      }
      await settle(true)
      adb('shell', 'input', 'keyevent', 'KEYCODE_BACK')
      await settle(false)
    }

    adb('reverse', `tcp:${host.port}`, `tcp:${host.port}`)
    adb('install', apk)
    if (process.env.HARNESS_COLOR_SCHEME === 'dark') adb('shell', 'cmd', 'uimode', 'night', 'yes')
    const launch = () => adb('shell', 'am', 'start', '-W', '-n', appId + '/.MainActivity')
    launch()
    tap(await until('welcome', tree => named(tree, 'Pair a computer')))
    await type('pair', 'Address or pairing link', `http://127.0.0.1:${host.port}`)
    await type('pair-address', 'Pairing code', host.code())
    await closeKeyboard()
    tap(await until('pair-code', tree => named(tree, 'Pair')))
    tap(await until('threads', tree => containing(tree, companionText.title)))
    await until('thread-opened', tree => containing(tree, companionText.firstReply))
    await type('composer', 'Message', companionText.ask)
    tap(await until('composer-ready', tree => named(tree, 'Send')))
    await until('approval', tree => containing(tree, companionText.detail))
    tap(await until('approval-choice', tree => named(tree, 'Allow')))
    await until('thread', tree => containing(tree, companionText.asked))

    // The token and the computer outlive the app.
    adb('shell', 'am', 'force-stop', appId)
    launch()
    await until('restarted', tree => containing(tree, companionText.title))
    tap(await until('new-button', tree => named(tree, 'New thread')))
    await type('new-thread', 'Message', companionText.fresh)
    await closeKeyboard()
    tap(await until('new-ready', tree => named(tree, 'Start thread')))
    await until('new-reply', tree => containing(tree, companionText.freshReply))
    host.check()
    console.log('The Android app paired, approved work, came back after a restart, and started a thread')
  }
  finally { await device.dispose() }
}
finally { await host.stop() }
