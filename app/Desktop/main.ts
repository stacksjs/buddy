import { join } from 'node:path'
import process from 'node:process'
import { appRoot } from '@buddy/server/app-root'

/**
 * Buddy itself, run by the installed app as Resources/app/packages/server/bundle/main.js.
 *
 * The runtime is the app's own executable told to act as Bun. Agent CLIs may
 * be Bun executables too, so they must not inherit that instruction. Code that
 * starts another Buddy process goes through the wrapper, which sets it again.
 */
delete process.env.BUN_BE_BUN
process.execPath = join(appRoot, '../bun')

const { desktopStartupPath, readDesktopStartup } = await import('../Support/desktop-startup')
const { runDesktopWindow } = await import('../Support/desktop-window')
const { createBuddyCommand } = await import('@buddy/server/buddy-command')
const { createSelfUpdateController } = await import('@stacksjs/desktop')
const { default: { version } } = await import('../../package.json')
const appUpdater = createSelfUpdateController({ repository: 'stacksjs/buddy', currentVersion: version, appName: 'Buddy' })
// Settings offers what this finds. Being offline is no reason to say anything.
void appUpdater.check().catch(() => {})
const preferencePath = desktopStartupPath()
await runDesktopWindow({
  craftBin: process.env.CRAFT_BIN!,
  port: process.env.BUDDY_PORT || process.env.HARNESS_PORT,
  startup: await readDesktopStartup(preferencePath),
  preferencePath,
  appUpdater,
  buddyCommand: createBuddyCommand({ script: join(appRoot, '../buddy') }),
})
