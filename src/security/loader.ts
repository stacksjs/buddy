import type { ParsedWorkflow } from './types'
import { existsSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { parseWorkflow } from './parser'

/**
 * Discover every `.github/workflows/*.{yml,yaml}` file under `root` and
 * parse each one. Subdirectories of `workflows/` (composite actions live
 * elsewhere; this is for triggered workflows specifically) are not
 * traversed — GitHub itself only loads top-level files.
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
export async function loadWorkflowFiles(root: string): Promise<LoadedWorkflows> {
  const dir = join(root, '.github', 'workflows')
  if (!existsSync(dir))
    return { workflows: [], unreadable: [] }

  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  }
  catch {
    return { workflows: [], unreadable: [relative(root, dir)] }
  }

  const workflows: ParsedWorkflow[] = []
  const unreadable: string[] = []

  for (const entry of entries) {
    if (!entry.isFile())
      continue
    if (!entry.name.endsWith('.yml') && !entry.name.endsWith('.yaml'))
      continue

    const full = join(dir, entry.name)
    const file = relative(root, full)
    const raw = await Bun.file(full).text().catch(() => null)
    // GitHub does not run a file without content, so there is nothing to miss.
    if (raw?.trim() === '')
      continue
    const parsed = raw === null ? null : parseWorkflow(file, raw)
    if (parsed)
      workflows.push(parsed)
    else
      unreadable.push(file)
  }

  return { workflows, unreadable }
}
