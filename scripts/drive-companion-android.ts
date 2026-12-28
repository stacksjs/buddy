import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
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
    // The host answers the phone from this same process, so nothing here may hold it up.
    const adb = async (...args: string[]) => (await promisify(execFile)(device.adb, ['-s', device.serial, ...args],
      { env: device.env, timeout: 30_000, encoding: 'buffer', maxBuffer: 32 * 1024 * 1024 })).stdout
    const nodes = (tree: string) => [...tree.matchAll(/<node\b[^>]*>/gu)].map(([node]) => node)
    const named = (tree: string, label: string) => nodes(tree).find(node => node.includes(`text="${label}"`) || node.includes(`content-desc="${label}"`))
    // A tap on a button that is not ready yet does nothing.
    const ready = (tree: string, id: string) => nodes(tree).find(node => node.includes(`resource-id="${id}"`) && node.includes('enabled="true"'))
    const containing = (tree: string, words: string) => nodes(tree).find(node => node.includes(words))
    const until = async (name: string, found: (tree: string) => string | undefined): Promise<string> => {
      const deadline = Date.now() + 45_000
      let tree = ''
      try {
        while (Date.now() < deadline) {
          abort.signal.throwIfAborted()
          // A dump that finds no quiet moment says so and still succeeds, so the last screen's file must not be there to read.
          tree = (await adb('shell', 'rm -f /sdcard/harness.xml; uiautomator dump /sdcard/harness.xml >/dev/null 2>&1; cat /sdcard/harness.xml 2>/dev/null || true')).toString()
          const node = found(tree)
          if (node) return node
          await Bun.sleep(500)
        }
        // The log is the only thing at hand when a run fails, so the screen's words go there too.
        console.log(nodes(tree).filter(node => /\b(?:text|content-desc)="[^"]/u.test(node)).join('\n').slice(0, 24_000))
        console.log('Host:', host.describe())
        // Every message between a screen and the app, and whatever ended a process.
        console.log((await adb('logcat', '-d', '-v', 'time', 'CraftNativeAndroid:D', 'AndroidRuntime:E', 'ActivityManager:I', 'libc:F', 'DEBUG:F', 'jsengine:I', '*:S')).toString().slice(-24_000))
        throw new Error('Android never showed: ' + name)
      }
      finally {
        writeFileSync(join(artifacts, name + '.xml'), tree)
        writeFileSync(join(artifacts, name + '.png'), await adb('exec-out', 'screencap', '-p'))
      }
    }
    const tap = async (node: string) => {
      console.log('Tap', new Date().toISOString().slice(11, 23), node.replace(/^.*?(?= text=)/u, '').slice(0, 260))
      const bounds = /\bbounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/u.exec(node)!.slice(1).map(Number)
      assert.ok(bounds[2]! > bounds[0]! && bounds[3]! > bounds[1]!, 'Not on screen: ' + node)
      await adb('shell', 'input', 'tap', String((bounds[0]! + bounds[2]!) >> 1), String((bounds[1]! + bounds[3]!) >> 1))
    }
    const type = async (step: string, label: string, text: string) => {
      await tap(await until(step, tree => nodes(tree).find(node => node.includes('android.widget.EditText') && (node.includes(`content-desc="${label}"`) || node.includes(`hint="${label}"`) || node.includes(`text="${label}"`)))))
      await adb('shell', 'input', 'text', text.replaceAll(' ', '%s'))
    }
    // Back closes the keyboard, but the whole screen when there is none yet.
    const closeKeyboard = async () => {
      const shown = async () => /\bmInputShown=true\b/u.test((await adb('shell', 'dumpsys', 'input_method')).toString())
      const settle = async (wanted: boolean) => {
        for (let tries = 0; await shown() !== wanted; tries++) {
          assert.ok(tries < 40, wanted ? 'The keyboard never opened.' : 'The keyboard never closed.')
          await Bun.sleep(250)
        }
      }
      await settle(true)
      console.log('Back', new Date().toISOString().slice(11, 23))
      await adb('shell', 'input', 'keyevent', 'KEYCODE_BACK')
      await settle(false)
    }

    await adb('reverse', `tcp:${host.port}`, `tcp:${host.port}`)
    await adb('install', apk)
    // Craft then logs each message between a screen and the app.
    await adb('logcat', '-G', '4M')
    await adb('shell', 'setprop', 'log.tag.CraftNativeAndroid', 'DEBUG')
    if (process.env.HARNESS_COLOR_SCHEME === 'dark') await adb('shell', 'cmd', 'uimode', 'night', 'yes')
    const launch = () => adb('shell', 'am', 'start', '-W', '-n', appId + '/.MainActivity')
    await launch()
    await tap(await until('welcome', tree => named(tree, 'Pair a computer')))
    await type('pair', 'Address or pairing link', `http://127.0.0.1:${host.port}`)
    await type('pair-address', 'Pairing code', host.code())
    await closeKeyboard()
    await tap(await until('pair-code', tree => ready(tree, 'submit')))
    await tap(await until('threads', tree => containing(tree, companionText.title)))
    await until('thread-opened', tree => containing(tree, companionText.firstReply))
    await type('composer', 'Message', companionText.ask)
    await tap(await until('composer-ready', tree => ready(tree, 'send')))
    await until('approval', tree => containing(tree, companionText.detail))
    await tap(await until('approval-choice', tree => named(tree, 'Allow')))
    await until('thread', tree => containing(tree, companionText.asked))

    // The token and the computer outlive the app.
    await adb('shell', 'am', 'force-stop', appId)
    await launch()
    await until('restarted', tree => containing(tree, companionText.title))
    await tap(await until('new-button', tree => named(tree, 'New thread')))
    await type('new-thread', 'Message', companionText.fresh)
    await closeKeyboard()
    await tap(await until('new-ready', tree => ready(tree, 'create')))
    await until('new-reply', tree => containing(tree, companionText.freshReply))
    host.check()
    console.log('The Android app paired, approved work, came back after a restart, and started a thread')
  }
  finally { await device.dispose() }
}
finally { await host.stop() }
