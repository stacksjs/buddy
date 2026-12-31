import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { tailscalePort } from './tailscale'

export async function readDesktopTailnetPort(path: string): Promise<number | undefined> {
  try {
    return tailscalePort((await readFile(path, 'utf8')).trim())
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
}

export async function saveDesktopTailnetPort(path: string, port?: number): Promise<void> {
  if (port === undefined) {
    await rm(path, { force: true })
    return
  }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = path + '.' + crypto.randomUUID() + '.tmp'
  try {
    await writeFile(temporary, String(tailscalePort(port)) + '\n', { mode: 0o600, flag: 'wx' })
    await rename(temporary, path)
  }
  finally {
    await rm(temporary, { force: true })
  }
}
