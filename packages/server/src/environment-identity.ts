import type { EnvironmentDescriptor } from '@harness/contract'
import { link, readFile, unlink, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { version } from '../../../package.json'

import { isEnvironmentId } from './direct-environment'

/** The machine's own name, for a host that was not given one. */
export function environmentLabel(): string {
  return hostname().trim() || 'Harness host'
}

async function loadId(path: string): Promise<string> {
  const id = (await readFile(path, 'utf8')).trim()
  if (!isEnvironmentId(id)) throw new Error('The environment identity file is invalid.')
  return id
}

async function environmentId(path: string): Promise<string> {
  try { return await loadId(path) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }

  const id = crypto.randomUUID()
  const temporary = path + '.' + id + '.tmp'
  await writeFile(temporary, id + '\n', { mode: 0o600, flag: 'wx' })
  try {
    // Publish the complete file only if another process has not installed an ID.
    await link(temporary, path)
    return id
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    return await loadId(path)
  }
  finally { await unlink(temporary).catch(() => {}) }
}

export async function describeEnvironment(databasePath: string, directPairing: boolean): Promise<EnvironmentDescriptor> {
  return {
    environmentId: await environmentId(databasePath + '.harness-environment-id'),
    label: environmentLabel(),
    platform: { os: process.platform, arch: process.arch },
    serverVersion: version,
    capabilities: { threadSearch: true, directPairing },
  }
}
