import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Buddy's pages as the app's build compiled them. A new install fills them in
 * from the first request on, instead of compiling each one first.
 */

/** What stx kept of a page: the page, the files it links, and what those were made from. */
const PARTS = ['page-plans', 'css-assets', 'module-bundles', 'bundle-cache', 'cache', 'analysis.tsv']
/** Names the build these pages came from. */
const MARKER = 'prepared'

/** Where stx keeps its files in a data folder. */
export const pageStateDirectory = (dataDir: string): string => join(dataDir, 'storage/framework/stx')

/** Collect what renders left in `state`, for `installPreparedPages` to put back on another computer. Returns the compiled pages. */
export function collectPreparedPages(state: string, output: string): string[] {
  const plans = existsSync(join(state, 'page-plans')) ? readdirSync(join(state, 'page-plans')).filter(name => name.endsWith('.json')).sort() : []
  if (!plans.length) throw new Error('stx compiled no page.')
  mkdirSync(output, { recursive: true })
  for (const part of PARTS) {
    if (existsSync(join(state, part))) cpSync(join(state, part), join(output, part), { recursive: true })
  }
  const compiled = plans.map(name => readFileSync(join(state, 'page-plans', name), 'utf8'))
  writeFileSync(join(output, MARKER), Bun.hash(plans.map((name, i) => `${name}\0${compiled[i]}`).join('\0')).toString(36))
  return compiled
}

/** Put a build's pages in place, once per build. Returns whether there was anything to do. */
export function installPreparedPages(prepared: string, state: string): boolean {
  const build = readMarker(prepared)
  if (!build || readMarker(state) === build) return false
  // Pages of the version before cannot be used again, and each is large.
  rmSync(join(state, 'page-plans'), { recursive: true, force: true })
  mkdirSync(state, { recursive: true })
  for (const part of PARTS) {
    if (existsSync(join(prepared, part))) cpSync(join(prepared, part), join(state, part), { recursive: true })
  }
  // Last, so a copy that was interrupted is made again.
  writeFileSync(join(state, MARKER), build)
  return true
}

function readMarker(directory: string): string | null {
  try { return readFileSync(join(directory, MARKER), 'utf8') }
  catch { return null }
}
