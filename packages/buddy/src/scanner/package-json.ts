import type { Dependency } from '../types'
import { extractEngines } from './package-json-extras'

/** The `package.json` sections that declare dependencies. */
const SECTIONS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const

/**
 * Read the dependencies a `package.json` declares.
 *
 * `engines` pins what the project runs on, which goes stale exactly like a
 * library does. It is reported with its own type so bumping it stays an
 * explicit decision rather than an ordinary dependency update.
 *
 * @param content - File content
 * @param file - Path recorded on each dependency
 * @returns Declared dependencies, in section order
 * @throws {SyntaxError} When the content is not valid JSON
 */
export function packageJsonDependencies(content: string, file: string): Dependency[] {
  const manifest: unknown = JSON.parse(content)
  if (typeof manifest !== 'object' || manifest === null)
    return []

  const sections = manifest as Record<string, unknown>
  const declared = SECTIONS.flatMap(type => entriesOf(sections[type]).map(([name, version]): Dependency => ({
    name,
    currentVersion: version,
    type,
    file,
  })))

  return [...declared, ...extractEngines(sections.engines, file)]
}

function entriesOf(section: unknown): Array<[string, string]> {
  if (typeof section !== 'object' || section === null || Array.isArray(section))
    return []
  return Object.entries(section).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
}
