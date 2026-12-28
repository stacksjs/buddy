import { cpSync, constants, existsSync, renameSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

/**
 * WebKit keeps a window's drafts, appearance, and sign-ins in folders named
 * after the app. Buddy was called Harness, so the first window under the new
 * name starts with a copy of what the old one saved. The old folders stay.
 */
export function carryWindowStorage(from: string, to: string, home = homedir(), platform = process.platform): void {
  if (platform !== 'darwin') return
  for (const [folder, suffix] of [['WebKit', ''], ['HTTPStorages', ''], ['HTTPStorages', '.binarycookies']] as const) {
    const source = join(home, 'Library', folder, from + suffix)
    const target = join(home, 'Library', folder, to + suffix)
    if (existsSync(target) || !existsSync(source)) continue
    // Copied beside it first, so a copy cut short is not taken for a whole one.
    const partial = `${target}.partial-${process.pid}`
    try {
      cpSync(source, partial, { recursive: true, mode: constants.COPYFILE_FICLONE })
      renameSync(partial, target)
    }
    catch (error) {
      rmSync(partial, { recursive: true, force: true })
      console.warn(`Buddy could not bring over what the ${from} window saved: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
