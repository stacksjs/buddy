import type { HistoryProvider } from './native-usage'
import { constants } from 'node:fs'
import { access, lstat, opendir, realpath, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import { readNativeHistoryLines } from './native-usage'
import { recentProjectOrigin, type RecentProjectOrigin } from './recent-project-origins'
import { primaryLinkedCheckout } from './worktree'

export type ProjectHistoryProvider = HistoryProvider | 'pi'
export interface ProjectHistorySource {
  provider: ProjectHistoryProvider
  directories: string[]
}

interface RecentProject {
  path: string
  name: string
  providers: ProjectHistoryProvider[]
  lastActiveAt: number
  git: boolean
  threadCount: number
  repository?: RecentProjectOrigin
}

type ProjectDirectory = Pick<RecentProject, 'path' | 'git'>
type ProjectActivity = Omit<RecentProject, 'threadCount'> & { threadIds: Set<string> }
export interface HistoryMetadata {
  cwd: string
  id?: string
}

const oneDay = 86_400_000
const maxEntries = 5_000
const maxFiles = 512
const metadataBytes = 128 * 1024

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export function projectHistoryMetadata(row: Record<string, unknown>, provider: ProjectHistoryProvider): HistoryMetadata | null | undefined {
  const metadata = provider === 'codex' ? object(row.payload) : row
  if (provider === 'codex') {
    if (row.type !== 'session_meta') return
    if (object(metadata?.source)?.subagent) return null
  }
  if (provider === 'pi' && row.type !== 'session') return
  if (provider === 'claude' && ((row.type !== 'user' && row.type !== 'assistant')
    || row.isSidechain === true || row.isMeta === true || row.isCompactSummary === true)) return
  if (typeof metadata?.cwd !== 'string') return
  const candidate = provider === 'claude' ? row.sessionId : metadata.id ?? (provider === 'codex' ? metadata.session_id : undefined)
  const id = typeof candidate === 'string' && candidate.length <= 128 ? candidate.trim() : undefined
  return { cwd: metadata.cwd, id: id || undefined }
}

export async function readProjectHistoryMetadata(path: string, provider: ProjectHistoryProvider, scan: { incomplete: boolean }): Promise<HistoryMetadata | undefined> {
  for await (const line of readNativeHistoryLines(path, scan, metadataBytes)) {
    if (!line.trim()) continue
    let row
    try { row = object(JSON.parse(line)) }
    catch { scan.incomplete = true; continue }
    if (!row) continue
    const metadata = projectHistoryMetadata(row, provider)
    if (metadata !== undefined) return metadata ?? undefined
  }
}

export interface RecentHistoryCandidate extends HistoryMetadata {
  path: string
  provider: ProjectHistoryProvider
  lastActiveAt: number
  size: number
}

export async function scanRecentHistory(
  sources: ProjectHistorySource[],
  now: number,
  deadline: number,
  scan: { incomplete: boolean },
  visit: (candidate: RecentHistoryCandidate) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  const visited = new Set<string>()
  let entries = 0
  let files = 0

  function limitReached(): boolean {
    if (!signal?.aborted && entries < maxEntries && files < maxFiles && performance.now() < deadline) return false
    scan.incomplete = true
    return true
  }

  async function walk(directory: string, provider: ProjectHistoryProvider, depth = 0): Promise<void> {
    if (limitReached() || depth > 4) return
    try {
      if (await realpath(directory) !== directory) return
      for await (const entry of await opendir(directory)) {
        if (limitReached()) break
        entries++
        const path = join(directory, entry.name)
        if (entry.isDirectory()) await walk(path, provider, depth + 1)
        if (!entry.isFile() || (!entry.name.endsWith('.jsonl')
          && !(provider === 'codex' && entry.name.endsWith('.jsonl.zst')))) continue
        try {
          if (await realpath(path) !== path) continue
          const { mtimeMs, size } = await stat(path)
          if (mtimeMs < now - 30 * oneDay) continue
          files++
          const metadata = await readProjectHistoryMetadata(path, provider, scan)
          if (metadata) await visit({ ...metadata, path, provider, lastActiveAt: Math.min(now, mtimeMs), size })
        }
        catch { scan.incomplete = true }
      }
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') scan.incomplete = true
    }
  }

  for (const { provider, directories } of sources) {
    for (const directory of directories) {
      if (limitReached()) break
      const canonical = await realpath(directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') scan.incomplete = true
        return null
      })
      if (!canonical) continue
      const key = provider + '\0' + canonical
      if (visited.has(key)) continue
      visited.add(key)
      await walk(canonical, provider)
    }
  }
}

export async function recentProjects(sources: ProjectHistorySource[], registered: ReadonlySet<string>, now = Date.now()) {
  const result = new Map<string, ProjectActivity>()
  const checked = new Map<string, ProjectDirectory | null>()
  const home = await realpath(homedir()).catch(homedir)
  const temporary = await realpath(tmpdir()).catch(tmpdir)
  const excluded = [join(home, 'Downloads'), join(home, 'Documents', 'Codex')]
  const deadline = performance.now() + 4_000
  const scan = { incomplete: false }
  async function validDirectory(cwd: string): Promise<string | null> {
    if (!isAbsolute(cwd) || cwd.includes('\0')) return null
    const path = await realpath(cwd).catch(() => null)
    if (!path || path === home || path === temporary || path === '/tmp' || path === '/private/tmp'
      || excluded.some(root => {
        const suffix = relative(root, path)
        return !suffix || (suffix !== '..' && !suffix.startsWith('..' + sep) && !isAbsolute(suffix))
      })
      || !(await stat(path).catch(() => null))?.isDirectory()
      || !await access(path, constants.R_OK | constants.X_OK).then(() => true, () => false)) return null
    return path
  }

  async function projectDirectory(cwd: string): Promise<ProjectDirectory | null> {
    const path = await validDirectory(cwd)
    if (!path) return null
    const marker = await lstat(join(path, '.git')).catch(() => null)
    if (marker?.isFile() && performance.now() < deadline) {
      const primary = await primaryLinkedCheckout(path, Math.max(1, Math.min(1000, deadline - performance.now())))
      const checkout = primary && await validDirectory(primary)
      if (checkout) return { path: checkout, git: true }
    }
    return { path, git: Boolean(marker?.isDirectory() || marker?.isFile()) }
  }

  async function add({ cwd, id }: HistoryMetadata, provider: ProjectHistoryProvider, lastActiveAt: number): Promise<void> {
    let project = checked.get(cwd)
    if (project === undefined) {
      project = await projectDirectory(cwd)
      checked.set(cwd, project)
    }
    if (!project || registered.has(project.path)) return
    const { path, git } = project
    let activity = result.get(path)
    if (!activity) {
      activity = { path, name: basename(path) || path, providers: [], lastActiveAt, git, threadIds: new Set() }
      result.set(path, activity)
    }
    if (!activity.providers.includes(provider)) activity.providers.push(provider)
    activity.lastActiveAt = Math.max(lastActiveAt, activity.lastActiveAt)
    if (id) activity.threadIds.add(provider + ':' + id)
  }

  await scanRecentHistory(sources, now, deadline, scan, candidate => add(candidate, candidate.provider, candidate.lastActiveAt))
  const projects: RecentProject[] = [...result.values()]
    .sort((a, b) => Number(b.git) - Number(a.git) || b.lastActiveAt - a.lastActiveAt || a.path.localeCompare(b.path))
    .slice(0, 20)
    .map(({ threadIds, ...project }) => ({ ...project, threadCount: threadIds.size }))
  const originTimeout = Math.min(1000, Math.floor(deadline - performance.now()))
  if (originTimeout > 0) {
    await Promise.all(projects.filter(project => project.git).map(async (project) => {
      const repository = await recentProjectOrigin(project.path, originTimeout)
      if (repository) project.repository = repository
    }))
  }
  return { projects, incomplete: scan.incomplete || performance.now() >= deadline }
}
