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
  const dir = join(root, '.github', 'workflows')
  if (!existsSync(dir))
    return []

  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  }
  catch {
    return []
  }

  const out: ParsedWorkflow[] = []

  for (const entry of entries) {
    if (!entry.isFile())
      continue
    if (!entry.name.endsWith('.yml') && !entry.name.endsWith('.yaml'))
      continue

    const full = join(dir, entry.name)
    try {
      const raw = await Bun.file(full).text()
      const parsed = parseWorkflow(relative(root, full), raw)
      if (parsed)
        out.push(parsed)
    }
    catch {
      // Skip unreadable workflow files instead of aborting the entire audit.
    }
  }

  return out
}
