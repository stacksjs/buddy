import { setJsonString } from '../utils/json-edit'

const SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const

/** Whether a path is a manifest Buddy can install from and test. */
export function isPackageJson(path: string): boolean {
  return /(?:^|\/)package\.json$/.test(path)
}

/**
 * Take over what a migration did to a `package.json`, except to versions.
 *
 * A major can need another package next to it, a renamed one, or a different
 * script. The versions are what the pull request says they are.
 *
 * @param generated - The manifest with this pull request's versions
 * @param migrated - The same manifest after the migration
 * @returns What to commit; the generated one when the migrated one is not JSON
 */
export function mergeManifest(generated: string, migrated: string): string {
  let versions: Record<string, unknown>
  let current: Record<string, unknown>
  try {
    versions = JSON.parse(generated)
    current = JSON.parse(migrated)
  }
  catch {
    return generated
  }

  let merged = migrated
  for (const section of SECTIONS) {
    const declared = versions[section] as Record<string, string> | undefined
    const now = current[section] as Record<string, string> | undefined
    for (const [name, version] of Object.entries(declared ?? {})) {
      if (now && Object.hasOwn(now, name) && now[name] !== version)
        merged = setJsonString(merged, [section, name], version)
    }
  }
  return merged
}
