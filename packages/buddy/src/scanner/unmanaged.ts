import type { UnmanagedVersion } from '../types'
import { join, posix } from 'node:path'
import { listProjectFiles } from '../utils/project-files'

/** Files that name nothing but the version of a runtime. */
const VERSION_FILES: Record<string, string> = {
  '.bun-version': 'bun',
  '.node-version': 'node',
  '.nvmrc': 'node',
  '.python-version': 'python',
  '.ruby-version': 'ruby',
}

/**
 * Find versions a project pins in places Buddy does not write to, so that its
 * dashboard can name them rather than look complete without them.
 *
 * @param root - Project directory
 * @param isIgnored - Files to leave out
 * @returns The versions, by file
 */
export async function findUnmanagedVersions(root: string, isIgnored: (file: string) => boolean = () => false): Promise<UnmanagedVersion[]> {
  const files = (await listProjectFiles(root)).filter(file => !isIgnored(file))
  const found = await Promise.all(files.map(async (file): Promise<UnmanagedVersion[]> => {
    const name = posix.basename(file)
    if (!VERSION_FILES[name] && name !== '.tool-versions' && name !== 'package.json')
      return []
    const content = await Bun.file(join(root, file)).text().catch(() => '')
    return versionsIn(name, content).map(([tool, version]) => ({ file, name: tool, version }))
  }))
  return found.flat()
}

function versionsIn(name: string, content: string): Array<[name: string, version: string]> {
  if (name === 'package.json')
    return packageJsonVersions(content)

  const lines = content.split('\n').map(line => line.replace(/#.*/, '').trim()).filter(Boolean)
  if (name !== '.tool-versions')
    return lines.slice(0, 1).map(line => [VERSION_FILES[name]!, line])
  return lines.map(line => line.split(/\s+/)).flatMap(([tool, version]) => tool && version ? [[tool, version]] : [])
}

function packageJsonVersions(content: string): Array<[name: string, version: string]> {
  let manifest: Record<string, unknown>
  try {
    manifest = JSON.parse(content) as Record<string, unknown>
  }
  catch {
    return []
  }

  const manager = typeof manifest?.packageManager === 'string' ? /^([\w.-]+)@([^+]+)/.exec(manifest.packageManager) : null
  const aliases = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']
    .flatMap(section => Object.entries(manifest?.[section] ?? {}))
    .flatMap(([name, range]): Array<[string, string]> => typeof range === 'string' && range.startsWith('npm:') ? [[name, range]] : [])
  return [...(manager ? [[manager[1]!, manager[2]!] as [string, string]] : []), ...aliases]
}
