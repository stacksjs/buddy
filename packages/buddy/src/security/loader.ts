import type { ParsedWorkflow } from './types'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { detectFiles } from '../ecosystems/shared'
import { createPathMatcher } from '../utils/globs'
import { parseWorkflow } from './parser'

/**
 * Discover every `.github/workflows/*.{yml,yaml}` file under `root` and
 * parse each one, along with the repository's own actions, whose steps run in
 * those workflows. Subdirectories of `workflows/` are not traversed — GitHub
 * itself only loads top-level files.
 */
export async function loadWorkflows(root: string): Promise<ParsedWorkflow[]> {
  return (await loadWorkflowFiles(root)).workflows
}

/** Workflows of a repository, and the files that could not be read as one. */
export interface LoadedWorkflows {
  workflows: ParsedWorkflow[]
  /** Paths relative to the scan root */
  unreadable: string[]
}

/** {@link loadWorkflows}, saying which files it had to leave out. */
export async function loadWorkflowFiles(root: string, ignorePaths: string[] = []): Promise<LoadedWorkflows> {
  const workflows: ParsedWorkflow[] = []
  const unreadable: string[] = []

  const directory = listWorkflows(join(root, '.github', 'workflows'))
  if (directory === null)
    unreadable.push(join('.github', 'workflows'))

  for (const { file, kind } of [
    ...(directory ?? []).map(name => ({ file: join('.github', 'workflows', name), kind: undefined })),
    ...(await listActions(root, ignorePaths)).map(name => ({ file: name, kind: 'action' as const })),
  ]) {
    const raw = await Bun.file(join(root, file)).text().catch(() => null)
    // GitHub does not run a file without content, so there is nothing to miss.
    if (raw?.trim() === '')
      continue
    const parsed = raw === null ? null : parseWorkflow(file, raw)
    if (parsed)
      workflows.push(kind ? { ...parsed, kind } : parsed)
    else
      unreadable.push(file)
  }

  return { workflows, unreadable }
}

/** Names of the workflow files, or `null` when the directory cannot be read. */
function listWorkflows(directory: string): string[] | null {
  if (!existsSync(directory))
    return []
  try {
    return readdirSync(directory, { withFileTypes: true })
      .filter(entry => entry.isFile() && /\.ya?ml$/.test(entry.name))
      .map(entry => entry.name)
  }
  catch {
    return null
  }
}

/** Every `action.yml` of the repository: anywhere in it, or below `.github`. */
async function listActions(root: string, ignorePaths: string[]): Promise<string[]> {
  const names = ['action.yml', 'action.yaml']
  const shared = await detectFiles(join(root, '.github'), names)
  const ignored = ignorePaths.length > 0 ? createPathMatcher(ignorePaths) : null
  const own = (await detectFiles(root, names)).filter(file => !ignored?.matches(file))
  return [...own, ...shared.map(file => join('.github', file))]
}
