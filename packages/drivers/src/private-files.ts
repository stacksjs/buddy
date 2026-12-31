import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'

export async function readPrivateFile(path: string, label: string): Promise<string | null> {
  try {
    const info = await lstat(path)
    if (!info.isFile() || (process.platform !== 'win32' && (info.mode & 0o077)))
      throw new Error('The file is not private.')
    return await readFile(path, 'utf8')
  }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null
    throw new Error(`Could not read the private ${label} file.`)
  }
}

export async function replacePrivateFile(path: string, value: string, signal?: AbortSignal): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, value, { flag: 'wx', mode: 0o600 })
    signal?.throwIfAborted()
    await rename(temporary, path)
  }
  finally {
    await unlink(temporary).catch(() => {})
  }
}

export async function ensurePrivateDirectory(path: string, label: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 })
  const info = await lstat(path)
  if (!info.isDirectory() || (process.platform !== 'win32' && (info.mode & 0o077)))
    throw new Error(`The ${label} directory is not private.`)
}
