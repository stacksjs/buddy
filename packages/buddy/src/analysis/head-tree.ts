import type { GitProvider } from '../git/provider'
import type { Logger } from '../utils/logger'
import type { AnalysisOptions } from './engine'
import type { AnalysisResult } from './types'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { mapWithConcurrency } from '../utils/concurrency'
import { formatError } from '../utils/errors'
import { BUILTIN_ANALYZERS, runAnalyzers } from './engine'

/** Files read from the provider at once. */
const READ_CONCURRENCY = 8

/** Tool settings that are data rather than code, so the checkout's own apply. */
const DATA_CONFIGS = ['.shellcheckrc', '.hadolint.yaml', '.hadolint.yml', '.github/actionlint.yaml', '.github/actionlint.yml']

/** Inputs to {@link analyzeHead}. */
export interface AnalyzeHeadOptions extends AnalysisOptions {
  provider: GitProvider
  /** Head commit of the pull request */
  headSha: string
  logger: Logger
}

/**
 * Run the analyzers over a pull request's own version of its files.
 *
 * The checkout a review runs in is often not the pull request: a comment
 * command runs on the default branch. Analyzing that would miss exactly what
 * the pull request adds.
 *
 * When the checkout does hold the pull request's files they are analyzed in
 * place. Otherwise they are written to a temporary directory, and analyzers
 * that execute repository code are skipped, because then nobody decided to
 * trust the code they would run.
 *
 * @param options - Files, checkout root, provider and head commit
 * @returns Findings, plus which analyzers ran and which were skipped
 */
export async function analyzeHead(options: AnalyzeHeadOptions): Promise<AnalysisResult> {
  if (options.files.length === 0)
    return { findings: [], ran: [], skipped: [] }
  return analyzeContents(await readHeadFiles(options), 'the pull request', options)
}

/**
 * Run the analyzers over one version of the files in a local repository.
 *
 * `git commit` records what is staged, and a branch is what it has committed.
 * Neither has to match the files on disk.
 *
 * @param options - Files, repository root, and which version to read: `index`
 * for what is staged, or a commit
 * @returns Findings, plus which analyzers ran and which were skipped
 */
export async function analyzeRevision(
  options: AnalysisOptions & { revision: string, logger: Logger },
): Promise<AnalysisResult> {
  const { root, revision, logger } = options
  const contents = new Map<string, Uint8Array>()
  await mapWithConcurrency(options.files, async (path) => {
    const content = await git(root, ['cat-file', 'blob', `${revision === 'index' ? ':0' : revision}:${path}`])
    if (content)
      contents.set(path, content)
    else
      logger.warn(`⚠️ Could not read ${path} at ${revision}, so it was not analyzed`)
  }, READ_CONCURRENCY)
  return analyzeContents(contents, revision === 'index' ? 'the staged version' : revision, options)
}

/** Analyze files in place when the checkout holds them, or else in a copy. */
async function analyzeContents(
  contents: Map<string, Uint8Array>,
  source: string,
  options: AnalysisOptions & { logger: Logger },
): Promise<AnalysisResult> {
  const { root, logger } = options
  if (await isCheckedOut(root, contents))
    return runAnalyzers({ ...options, files: [...contents.keys()] })

  const analyzers = options.analyzers ?? BUILTIN_ANALYZERS
  const tree = await realpath(await mkdtemp(join(tmpdir(), 'buddy-tree-')))
  try {
    for (const config of DATA_CONFIGS) {
      const file = Bun.file(join(root, config))
      if (await file.exists())
        await writeInside(tree, config, await file.bytes())
    }
    for (const [path, content] of contents)
      await writeInside(tree, path, content)

    const result = await runAnalyzers({
      ...options,
      files: [...contents.keys()],
      root: tree,
      analyzers: analyzers.filter(analyzer => !analyzer.runsRepositoryCode),
    })

    const skipped = analyzers
      .filter(analyzer => analyzer.runsRepositoryCode && options.enabled?.[analyzer.name] !== false)
      .map(({ name }) => ({ name, reason: `needs ${source} checked out, because it runs repository code` }))
    return { ...result, skipped: [...result.skipped, ...skipped] }
  }
  finally {
    await rm(tree, { recursive: true, force: true })
      .catch(error => logger.debug(`Could not remove ${tree}: ${formatError(error)}`))
  }
}

/** Read each file at the head commit, from local objects when they are there. */
async function readHeadFiles(options: AnalyzeHeadOptions): Promise<Map<string, Uint8Array>> {
  const { root, provider, headSha, logger } = options
  const isLocal = /^[0-9a-f]{7,64}$/i.test(headSha)
    && (await git(root, ['cat-file', '-e', `${headSha}^{commit}`])) !== null

  const read = async (path: string): Promise<Uint8Array | null> => {
    if (isLocal)
      return git(root, ['cat-file', 'blob', `${headSha}:${path}`])
    const content = await provider.getFileContent(path, headSha)
    return content === null ? null : new TextEncoder().encode(content)
  }

  const contents = new Map<string, Uint8Array>()
  await mapWithConcurrency(options.files, async (path) => {
    const content = await read(path)
    if (content)
      contents.set(path, content)
    else
      logger.warn(`⚠️ Could not read ${path} at ${headSha.slice(0, 12)}, so it was not analyzed`)
  }, READ_CONCURRENCY)
  return contents
}

/** Whether the checkout already holds every one of these files. */
async function isCheckedOut(root: string, contents: Map<string, Uint8Array>): Promise<boolean> {
  for (const [path, content] of contents) {
    const file = Bun.file(join(root, path))
    if (!(await file.exists()) || !Buffer.from(await file.bytes()).equals(content))
      return false
  }
  return true
}

/** Write a file, refusing a path that would leave the directory. */
async function writeInside(directory: string, path: string, content: Uint8Array): Promise<void> {
  const target = resolve(directory, path)
  if (!target.startsWith(directory + sep))
    return
  await mkdir(dirname(target), { recursive: true })
  await Bun.write(target, content)
}

/** Run git, returning its output or null when it fails. */
async function git(cwd: string, args: string[]): Promise<Uint8Array | null> {
  const child = Bun.spawn(['git', ...args], { cwd, stdout: 'pipe', stderr: 'ignore' })
  const [output, exitCode] = await Promise.all([new Response(child.stdout).bytes(), child.exited])
  return exitCode === 0 ? output : null
}
