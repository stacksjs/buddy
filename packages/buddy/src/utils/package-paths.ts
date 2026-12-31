const GENERATED_DEPENDENCY_DIRECTORIES = new Set([
  'bower_components',
  'node_modules',
  'pantry',
  'ts-pantry',
  'vendor',
])

const GENERATED_OUTPUT_DIRECTORIES = new Set([
  '.cache',
  '.idea',
  '.next',
  '.nuxt',
  '.nyc_output',
  '.stx',
  '.turbo',
  '.vscode',
  'build',
  'coverage',
  'dist',
  'target',
  'temp',
  'tmp',
])

const IGNORED_RELATIVE_PREFIXES = [
  'storage/framework/runtime',
  'storage/framework/stx',
  'storage/framework/desktop',
  'storage/framework/cache',
  'storage/logs',
]

const ALLOWED_DOT_DIRECTORIES = new Set([
  '.devcontainer',
  '.docker',
])

/**
 * Package discovery must not descend into installed dependencies, generated
 * package-manager trees, or build output. Manifests in those directories are
 * implementation details, not dependency declarations owned by the project.
 */
export function shouldSkipPackageDirectory(dirName: string): boolean {
  if (ALLOWED_DOT_DIRECTORIES.has(dirName))
    return false
  return dirName.startsWith('.')
    || GENERATED_DEPENDENCY_DIRECTORIES.has(dirName)
    || GENERATED_OUTPUT_DIRECTORIES.has(dirName)
}

/**
 * True when a repository-relative directory path points inside Stacks generated
 * runtime/build/desktop caches that should never be scanned for project manifests.
 */
export function shouldSkipRelativePackagePath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '')
  return IGNORED_RELATIVE_PREFIXES.some(
    prefix => normalized === prefix || normalized.startsWith(`${prefix}/`),
  )
}
