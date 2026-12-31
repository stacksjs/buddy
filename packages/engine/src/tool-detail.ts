const maxDetail = 500

function text(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value.trim()
  if (Array.isArray(value) && value.length && value.every(part => typeof part === 'string')) return value.join(' ')
}

/** Codex sends its edits as a list, older versions as a map keyed by path. */
function changedPaths(changes: unknown): string[] {
  if (Array.isArray(changes)) return changes.flatMap(change => typeof change?.path === 'string' ? [change.path] : [])
  return changes && typeof changes === 'object' ? Object.keys(changes) : []
}

/**
 * The one thing that says what a tool call did: its command, file, search, or
 * address. File contents, edits, and other arguments stay out of the log.
 */
export function toolDetail(toolName: string, args: unknown, root?: string): string | undefined {
  if (typeof args !== 'object' || !args) return
  const input = args as Record<string, unknown>
  const local = (path: string) => root && path.startsWith(root + '/') ? path.slice(root.length + 1) : path
  const command = text(input.command) ?? text(input.cmd)
  const paths = [input.file_path, input.filePath, input.notebook_path, input.path].map(text).filter(path => path !== undefined).slice(0, 1)
  const files = (paths.length ? paths : changedPaths(input.changes)).map(local)
  const query = text(input.pattern) ?? text(input.query) ?? text(input.url)
  const detail = command
    ?? (query && files.length ? `${query} in ${files[0]}` : query)
    ?? (files.length ? files.slice(0, 3).join(', ') + (files.length > 3 ? ` and ${files.length - 3} more` : '') : undefined)
    ?? text(input.description)
  if (!detail || detail === toolName) return
  return detail.length > maxDetail ? detail.slice(0, maxDetail).trimEnd() + '...' : detail
}
