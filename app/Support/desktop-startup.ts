import type { DesktopSshConnection } from './desktop-ssh'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { dataRoot } from '@buddy/server/app-root'
import { directOrigin } from '@buddy/server/direct-environment'
import { desktopSshConnection } from './desktop-ssh'

export type DesktopStartup = { kind: 'direct', origin: string } | DesktopSshConnection

/** Where the environment the window opens is saved. */
export function desktopStartupPath(): string {
  return process.env.BUDDY_DESKTOP_STARTUP_FILE || process.env.HARNESS_DESKTOP_STARTUP_FILE || join(dataRoot(), 'storage/private/desktop-startup')
}

export async function readDesktopStartup(path: string): Promise<DesktopStartup | undefined> {
  try {
    const raw = (await readFile(path, 'utf8')).trim()
    const origin = directOrigin(raw)
    if (origin) return { kind: 'direct', origin }
    const saved = raw.startsWith('{') ? JSON.parse(raw) : undefined
    const ssh = saved?.kind === 'ssh' ? desktopSshConnection(saved) : undefined
    if (ssh) return ssh
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    if (!(error instanceof SyntaxError)) throw error
  }
  throw new Error('The saved desktop environment is invalid. Run host:desktop --local to reset it.')
}

export async function saveDesktopStartup(path: string, startup: DesktopStartup): Promise<void> {
  const value = startup.kind === 'direct' ? directOrigin(startup.origin) : desktopSshConnection(startup)
  if (!value) throw new Error('Enter a valid desktop environment.')
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = path + '.' + crypto.randomUUID() + '.tmp'
  try {
    const encoded = typeof value === 'string' ? value : JSON.stringify(value)
    await writeFile(temporary, encoded + '\n', { flag: 'wx', mode: 0o600 })
    await rename(temporary, path)
  }
  finally {
    await rm(temporary, { force: true })
  }
}
