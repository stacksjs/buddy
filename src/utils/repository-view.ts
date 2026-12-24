import { lstat, realpath } from 'node:fs/promises'
import { join, posix, relative, sep } from 'node:path'
import process from 'node:process'
import { redact } from '../ai/redact'
import { normalizeRepositoryPath } from './file-changes'
import { NO_HOOKS, runGit } from './git'

/** Which version of a repository to look at. */
export type RepositorySource = 'working-tree' | 'index' | { commit: string }

/** What to look for. */
export interface RepositorySearch {
  pattern: string
  /** Read the pattern as an extended regular expression instead of as plain text */
  isRegex?: boolean
  /** Directory, file or glob to stay in */
  path?: string
}

/** A line that matched. */
export interface SearchMatch {
  path: string
  line: number
  text: string
}

/**
 * One version of a repository, for reading.
 *
 * Only files that belong to it are visible. An ignored file, such as an `.env`
 * on somebody's own machine, does not exist as far as a view is concerned.
 */
export interface RepositoryView {
  /** Find lines, with whether there may be more than were returned */
  search: (search: RepositorySearch) => Promise<{ matches: SearchMatch[], isCut: boolean }>
  /** Content of a text file, or null when there is no such file */
  read: (path: string) => Promise<string | null>
  /** Entries of a directory, those that are directories ending in `/` */
  list: (directory: string) => Promise<string[]>
}

/** What one search may print, and how long it may take. */
const MAX_OUTPUT_BYTES = 4_000_000
const TIMEOUT_MS = 20_000

/** Room for the name of every file there is, which only its directories are taken from. */
const MAX_LISTING_BYTES = 200_000_000

/** Matches to return, in all and from one file. */
const MAX_MATCHES = 100
const MAX_MATCHES_PER_FILE = 20

/**
 * Look at a version of a repository through git.
 *
 * @param root - Directory in the repository that paths are relative to
 * @param source - The files on disk, what is staged, or a commit
 * @example
 * ```ts
 * const view = openRepository(process.cwd(), { commit: headSha })
 * await view.search({ pattern: 'parseConfig(' })
 * ```
 */
export function openRepository(root: string, source: RepositorySource): RepositoryView {
  const commit = typeof source === 'object' ? source.commit : undefined

  /** The files at or below a path, for the versions git keeps no tree of. */
  const filesAt = async (path?: string): Promise<string[]> => {
    const scope = source === 'index' ? ['--cached'] : ['--cached', '--others', '--exclude-standard']
    const output = await run(root, ['ls-files', '-z', ...scope, ...path ? ['--', `:(literal)${path}`] : []], [0], MAX_LISTING_BYTES)
    return output.text.split('\0').filter(Boolean)
  }

  return {
    async search({ pattern, isRegex, path }) {
      const where = path ? scopeOf(path) : undefined
      const { text, isCut } = await run(root, [
        'grep',
        '--no-color',
        '--no-textconv',
        '--line-number',
        '-I',
        '-z',
        isRegex ? '--extended-regexp' : '--fixed-strings',
        ...source === 'index' ? ['--cached'] : source === 'working-tree' ? ['--untracked'] : [],
        '-e',
        pattern,
        ...commit ? [commit] : [],
        '--',
        ...where ? [where] : [],
      // git grep exits with 1 when nothing matched.
      ], [0, 1])

      // The last line of a search that was cut short may be half of one.
      const found = text.split('\n').slice(0, isCut ? -1 : undefined).flatMap((entry): SearchMatch[] => {
        const [name, line, ...rest] = entry.split('\0')
        if (!name || !line || rest.length === 0)
          return []
        return [{ path: commit ? name.slice(commit.length + 1) : name, line: Number(line), text: rest.join('\0') }]
      })

      const perFile = new Map<string, number>()
      const kept = found.filter((match) => {
        const count = (perFile.get(match.path) ?? 0) + 1
        perFile.set(match.path, count)
        return count <= MAX_MATCHES_PER_FILE
      })
      return { matches: kept.slice(0, MAX_MATCHES), isCut: isCut || Math.min(kept.length, MAX_MATCHES) < found.length }
    },

    async read(path) {
      const name = normalizeRepositoryPath(path)
      const content = source === 'working-tree'
        ? (await filesAt(name)).includes(name) ? await readInside(root, name) : null
        : await readBlob(root, `${commit ?? ':0'}:./${name}`)
      if (content?.includes('\0'))
        throw new Error(`Not a text file: ${name}`)
      return content
    },

    async list(directory) {
      const name = isRoot(directory) ? '' : normalizeRepositoryPath(directory.trim().replace(/[\\/]+$/, ''))
      if (commit) {
        const { text } = await run(root, ['ls-tree', '-z', `${commit}:./${name}`])
        return text.split('\0').filter(Boolean).map((entry) => {
          const [details = '', path = ''] = entry.split('\t')
          return details.includes(' tree ') ? `${path}/` : path
        })
      }
      const below = (await filesAt(name)).map(path => name ? posix.relative(name, path) : path).filter(Boolean)
      if (below.length === 0)
        throw new Error(`No such directory: ${directory}`)
      return [...new Set(below.map(path => path.includes('/') ? path.slice(0, path.indexOf('/') + 1) : path))].sort()
    },
  }
}

/**
 * Look at a commit of the repository a directory is in, whatever is checked out.
 *
 * @param directory - Any directory in the repository
 * @param commit - Full commit hash, fetched when it is not there yet
 * @returns A view with paths relative to the root, or null when the commit cannot be had
 */
export async function openCommit(directory: string, commit: string): Promise<RepositoryView | null> {
  if (!await haveCommit(directory, commit))
    return null
  return openRepository((await runGit(['rev-parse', '--show-toplevel'], directory)).trim(), { commit })
}

/** Have a commit in the local repository. No branch changes, nor what is checked out. */
async function haveCommit(root: string, commit: string): Promise<boolean> {
  if (!/^[0-9a-f]{40,64}$/.test(commit))
    return false
  const isThere = (): Promise<boolean> =>
    runGit(['cat-file', '-e', `${commit}^{commit}`], root).then(() => true, () => false)
  if (await isThere())
    return true

  try {
    // Asking for one commit only would cut off the history of a full clone.
    const isShallow = (await runGit(['rev-parse', '--is-shallow-repository'], root)).trim() === 'true'
    await runGit([
      ...NO_HOOKS,
      'fetch',
      '--quiet',
      '--no-tags',
      '--no-write-fetch-head',
      '--no-recurse-submodules',
      ...isShallow ? ['--depth=1'] : [],
      'origin',
      commit,
    ], root)
    return await isThere()
  }
  catch {
    return false
  }
}

function isRoot(directory: string): boolean {
  return /^(?:\.?[\\/]*)$/.test(directory.trim())
}

/** A git pathspec for a directory, file or glob. Next.js routes have brackets in their names. */
function scopeOf(path: string): string | undefined {
  if (isRoot(path))
    return undefined
  const name = normalizeRepositoryPath(path.trim().replace(/[\\/]+$/, ''))
  return /[*?]/.test(name) ? `:(glob)${name}` : `:(literal)${name}`
}

/** Read a file on disk, unless a symlink on the way leads somewhere else. */
async function readInside(root: string, name: string): Promise<string | null> {
  const target = join(root, name)
  const info = await lstat(target).catch(() => null)
  if (!info?.isFile())
    return null
  const inside = relative(await realpath(root), await realpath(target))
  if (inside.startsWith(`..${sep}`) || inside === '..')
    return null
  if (info.size > MAX_OUTPUT_BYTES)
    throw new Error(`Too large to read: ${name}`)
  return await Bun.file(target).text()
}

/** Read a file git has, or null when it has no such file. */
async function readBlob(root: string, object: string): Promise<string | null> {
  const blob = await run(root, ['cat-file', 'blob', object]).catch(() => null)
  if (blob?.isCut)
    throw new Error(`Too large to read: ${object.slice(object.indexOf('./') + 2)}`)
  return blob?.text ?? null
}

/** Run git, keeping what fits of its output. */
async function run(root: string, args: string[], expected: number[] = [0], maxBuffer = MAX_OUTPUT_BYTES): Promise<{ text: string, isCut: boolean }> {
  const child = Bun.spawn(['git', ...args], {
    cwd: root,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    maxBuffer,
    timeout: TIMEOUT_MS,
  })
  const [text, detail, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  // Killed for saying too much, or for taking too long. What it said until
  // then still counts.
  if (child.signalCode) {
    if (!text)
      throw new Error(`git ${args[0]} took too long`)
    return { text, isCut: true }
  }
  if (!expected.includes(exitCode))
    throw new Error(redact(detail).trim().replace(/^fatal: /, '') || `git ${args[0]} exited with code ${exitCode}`)
  return { text, isCut: false }
}
