/**
 * The `buddy` command on this Mac, offered by the installed app.
 *
 * The app ships the CLI. What it adds to the PATH is a link to the `buddy`
 * script inside Buddy.app, so an update of the app updates the command. A
 * `buddy` that something else installed, such as the Stacks CLI, stays as it is.
 */

import { accessSync, constants, existsSync, lstatSync, readlinkSync, statSync, symlinkSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import process from 'node:process'

export const buddyCommandPath = '/desktop/command'

export interface BuddyCommandOptions {
  /** The script inside the app, `Buddy.app/Contents/Resources/buddy` */
  script: string
  /** The PATH a terminal has. The installed app starts with it. */
  path?: string
  home?: string
  /** Where the command goes when no folder on the PATH can be written to */
  shared?: string
  /** Run a shell command as an administrator. macOS asks the person first. */
  asAdministrator?: (command: string) => Promise<void>
}

export interface BuddyCommandView {
  sentence: string
  action: 'install' | 'remove' | null
  label: string
  failed: boolean
}

const OURS = /\/[^/]+\.app\/Contents\/Resources\/buddy$/
const quote = (value: string) => `'${value.replaceAll('\'', `'\\''`)}'`

async function askAdministrator(command: string): Promise<void> {
  const text = command.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
  const child = Bun.spawn(['/usr/bin/osascript', '-e', `do shell script "${text}" with prompt "Buddy wants to change the buddy command." with administrator privileges`], {
    stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', env: process.env,
  })
  const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text()])
  // -128 is Cancel in the password dialog.
  if (code !== 0) throw new Error(error.includes('(-128)') ? 'Nothing was changed.' : 'macOS did not allow the change.')
}

/** Where a link of this app points, or undefined for anything else. */
function appLink(file: string): string | undefined {
  try {
    const target = lstatSync(file).isSymbolicLink() ? readlinkSync(file) : ''
    return OURS.test(target) ? target : undefined
  }
  catch { return undefined }
}

const present = (file: string) => Boolean(lstatSync(file, { throwIfNoEntry: false }))

function writable(directory: string): boolean {
  try {
    accessSync(directory, constants.W_OK | constants.X_OK)
    return statSync(directory).isDirectory()
  }
  catch { return false }
}

function runs(file: string): boolean {
  try {
    accessSync(file, constants.X_OK)
    return statSync(file).isFile()
  }
  catch { return false }
}

export function createBuddyCommand({ script, path = process.env.PATH ?? '', home = homedir(), shared = '/usr/local/bin', asAdministrator = askAdministrator }: BuddyCommandOptions) {
  const folders = [...new Set(path.split(delimiter).filter(folder => folder.startsWith('/')))]
  /** What a terminal starts for `buddy`, or a link this app left behind that no longer works. */
  const installed = () => {
    const files = [...folders, shared].map(folder => join(folder, 'buddy'))
    return files.find(runs) ?? files.find(appLink)
  }
  const view = (sentence: string, action: BuddyCommandView['action'], failed = false): BuddyCommandView =>
    ({ sentence, action, label: action === 'install' ? 'Add to terminal' : action === 'remove' ? 'Remove' : '', failed })

  function status(): BuddyCommandView {
    const file = installed()
    if (file) {
      const target = appLink(file)
      if (target === undefined) return view(`Your terminal already has a buddy command, at ${file}. Buddy leaves it as it is.`, null)
      if (target === script) return view(`Type buddy in a terminal to use it. It is at ${file}.`, 'remove')
      if (runs(file)) return view(`The buddy command, at ${file}, opens another copy of Buddy.`, 'install')
    }
    // Both places are gone as soon as the disk image is closed or the app starts again.
    if (script.startsWith('/Volumes/') || script.includes('/AppTranslocation/')) return view('Move Buddy to the Applications folder to use buddy in a terminal.', null)
    return view('Use buddy in a terminal too.', 'install')
  }

  /** Replace this app's own link and nothing else. */
  async function change(file: string, folder: string, add: boolean): Promise<void> {
    if (present(file) && !appLink(file)) throw new Error(`There is already a file at ${file}.`)
    if (writable(folder)) {
      if (present(file)) unlinkSync(file)
      if (add) symlinkSync(script, file)
      return
    }
    // The file is checked again as the administrator, because the dialog can stay open for minutes.
    const free = `{ [ ! -e ${quote(file)} ] && [ ! -L ${quote(file)} ]; } || case "$(/usr/bin/readlink ${quote(file)})" in *.app/Contents/Resources/buddy) ;; *) exit 1;; esac`
    await asAdministrator(add
      ? `/bin/mkdir -p ${quote(folder)} && { ${free}; } && /bin/ln -sfn ${quote(script)} ${quote(file)}`
      : `{ ${free}; } && /bin/rm -f ${quote(file)}`)
  }

  async function act(action: unknown): Promise<BuddyCommandView | null> {
    if (action !== 'install' && action !== 'remove') return null
    const now = status()
    if (now.action !== action) return now
    try {
      const file = installed()
      if (file) await change(file, file.slice(0, -'/buddy'.length), action === 'install')
      else {
        const folder = [join(home, '.local/bin'), join(home, 'bin'), '/opt/homebrew/bin', shared]
          .find(candidate => folders.includes(candidate) && existsSync(candidate) && writable(candidate)) ?? shared
        await change(join(folder, 'buddy'), folder, true)
      }
      return status()
    }
    catch (error) {
      return { ...status(), sentence: error instanceof Error ? error.message : 'The buddy command could not be changed.', failed: true }
    }
  }

  return { status, act }
}

export type BuddyCommand = ReturnType<typeof createBuddyCommand>
