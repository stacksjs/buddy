import { command } from '../../src/runs'

/** How long a folder picker stays open for somebody to choose. */
const PICKER_TIMEOUT_MS = 10 * 60_000

/**
 * Ask for a folder with the picker of macOS.
 *
 * @returns The folder, or nothing when it was closed without choosing
 * @throws {Error} When the picker could not be shown
 */
export async function chooseFolder(run: typeof command = command): Promise<string | undefined> {
  const { code, output, error } = await run(['osascript', '-e', 'activate', '-e', 'POSIX path of (choose folder with prompt "Choose the checkout of a GitHub repository")'], { timeout: PICKER_TIMEOUT_MS })
  if (code === 0) return output.trim() || undefined
  // -128 is what macOS answers when somebody presses Cancel.
  if (error.includes('(-128)')) return undefined
  throw new Error(`Buddy could not open the folder picker. ${error.trim()}`)
}
