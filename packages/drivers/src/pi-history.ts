import { piRecord } from './pi-rpc'

interface PiEntry {
  id: string
  parentId: string | null
  type: string
  user: boolean
}

/** Pi keeps abandoned branches in the same file. Only the active parent chain can be forked. */
export function activePiBranch(raw: unknown): PiEntry[] | null {
  const listing = piRecord(raw)
  if (!Array.isArray(listing?.entries) || typeof listing.leafId !== 'string') return null
  const entries = new Map<string, PiEntry>()
  for (const rawEntry of listing.entries) {
    const entry = piRecord(rawEntry)
    if (typeof entry?.id !== 'string' || !entry.id || typeof entry.type !== 'string'
      || (entry.parentId !== null && typeof entry.parentId !== 'string') || entries.has(entry.id)) return null
    entries.set(entry.id, {
      id: entry.id, parentId: entry.parentId, type: entry.type,
      user: entry.type === 'message' && piRecord(entry.message)?.role === 'user',
    })
  }
  const branch: PiEntry[] = []
  let cursor: string | null = listing.leafId
  while (cursor !== null) {
    const entry = entries.get(cursor)
    if (!entry) return null
    branch.push(entry)
    entries.delete(cursor)
    cursor = entry.parentId
  }
  return branch.reverse()
}

/** Find a bounded cursor for get_entries without transferring a whole saved transcript. */
export async function lastPiEntryId(path: string): Promise<string | undefined> {
  try {
    const file = Bun.file(path)
    const size = file.size
    const tail = await file.slice(Math.max(0, size - 256 * 1024), size).text()
    if (!tail.endsWith('\n')) return
    const end = tail.length - 1
    const start = tail.lastIndexOf('\n', end - 1)
    if (start === -1) return
    const entry = piRecord(JSON.parse(tail.slice(start + 1, end)))
    if (entry?.type !== 'session' && typeof entry?.id === 'string' && entry.id) return entry.id
  }
  catch {}
}

const presentationEntries = new Set(['label', 'session_info', 'model_change', 'thinking_level_change'])

export function piForkBoundary(branch: PiEntry[], selectedId: string): { before?: string, retained: string[] } | null {
  const selected = branch.findIndex(entry => entry.id === selectedId)
  if (selected === -1) return null
  const later = branch.slice(selected + 1)
  const nextPrompt = later.findIndex(entry => entry.user)
  const between = nextPrompt === -1 ? later : later.slice(0, nextPrompt)
  // Native fork cuts before the next user prompt. If newer context already
  // entered the tree before that prompt, use the app's bounded portable fork.
  if (between.some(entry => !presentationEntries.has(entry.type))) return null
  return {
    ...(nextPrompt === -1 ? {} : { before: later[nextPrompt]!.id }),
    retained: branch.slice(0, selected + 1).filter(entry => !presentationEntries.has(entry.type)).map(entry => entry.id),
  }
}
