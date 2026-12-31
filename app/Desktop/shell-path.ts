import { delimiter } from 'node:path'
import process from 'node:process'

/**
 * The PATH a terminal would have, read from the person's login shell.
 *
 * An app opened from Finder gets only the system folders, while agent CLIs
 * are installed wherever npm, Homebrew, or a version manager put them.
 */
export async function loginShellPath(shell: string | undefined = process.env.SHELL, timeoutMs = 4000): Promise<string> {
  if (!shell) return ''
  const mark = '__harness_path__'
  try {
    const child = Bun.spawn([shell, '-ilc', `printf '%s' "${mark}\${PATH}${mark}"`], {
      stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: timeoutMs, killSignal: 'SIGKILL',
    })
    // A profile may print its own text, so only what is between the marks counts.
    return (await new Response(child.stdout).text()).split(mark)[1] ?? ''
  }
  catch { return '' }
}

/** Join PATH values in order, each folder once. */
export function joinPaths(...paths: Array<string | undefined>): string {
  return [...new Set(paths.flatMap(path => (path ?? '').split(delimiter)).filter(Boolean))].join(delimiter)
}
