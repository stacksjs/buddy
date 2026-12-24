import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { listProjects } from '@stacksjs/path'
import { redact } from '../../src/ai/redact'
import type { ItemKind, ItemState, WorkItem } from '../../resources/native/model'

/** Upper bound on paginated GitHub issue fetches per repo so Closed/All never exhaust API rate limits. */
const MAX_PAGES_PER_REPO = 5

const activeChildren = new Set<ReturnType<typeof Bun.spawn>>()
let exitHookRegistered = false

/** How long a stopped command gets to stop what it started itself. */
const STOP_GRACE_MS = 2_000

/** Signal a command and everything it started, which share a process group. */
function stopGroup(pid: number, signal: 'SIGTERM' | 'SIGKILL'): void {
  try { process.kill(-pid, signal) }
  catch {}
}

function trackChild(child: ReturnType<typeof Bun.spawn>): void {
  activeChildren.add(child)
  if (!exitHookRegistered) {
    exitHookRegistered = true
    process.once('exit', () => {
      for (const proc of activeChildren) {
        stopGroup(proc.pid, 'SIGTERM')
      }
      activeChildren.clear()
    })
  }
}

function writeProjectsAtomically(file: string, entries: BuddyProjectEntry[]): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const staged = `${file}.tmp.${process.pid}`
  writeFileSync(staged, JSON.stringify(entries, null, 2), { mode: 0o600 })
  renameSync(staged, file)
}

export interface BuddyProjectEntry {
  id: string
  name: string
  path: string
}

function buddyProjectsFile(): string {
  return process.env.BUDDY_PROJECTS_FILE || join(homedir(), '.buddy', 'projects.json')
}

/** Load non-Stacks (and custom) checkouts registered directly with Buddy. */
export function loadBuddyProjects(): BuddyProjectEntry[] {
  const file = buddyProjectsFile()
  if (!existsSync(file))
    return []
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
    if (!Array.isArray(parsed))
      return []
    return parsed.filter((entry): entry is BuddyProjectEntry =>
      Boolean(entry && typeof entry.id === 'string' && typeof entry.name === 'string' && typeof entry.path === 'string'),
    )
  }
  catch {
    return []
  }
}

/** Register any local Git checkout with Buddy Desktop (works for non-Stacks and Stacks repos alike). */
export function registerBuddyProject(directory: string): BuddyProjectEntry {
  const absolute = realpathSync(resolve(directory))
  const existing = loadBuddyProjects()
  const already = existing.find((entry) => {
    try { return realpathSync(entry.path) === absolute }
    catch { return entry.path === absolute }
  })
  if (already)
    return already

  const name = basename(absolute) || absolute
  // Hash the full canonical path so projects sharing a common prefix (e.g. `/Users/alice/Code/...`) never collide.
  const idHash = createHash('sha256').update(absolute).digest('hex').slice(0, 16)
  const entry: BuddyProjectEntry = {
    id: `buddy-${idHash}`,
    name,
    path: absolute,
  }
  writeProjectsAtomically(buddyProjectsFile(), [...existing, entry])
  return entry
}

/** Remove a Buddy-registered checkout by id. */
export function unregisterBuddyProject(id: string): boolean {
  const existing = loadBuddyProjects()
  const next = existing.filter(entry => entry.id !== id)
  if (next.length === existing.length)
    return false
  writeProjectsAtomically(buddyProjectsFile(), next)
  return true
}

export const desktopEnvironment: Record<string, string | undefined> = {
  ...process.env,
  PATH: [
    process.env.PATH,
    join(homedir(), '.bun', 'bin'),
    join(homedir(), '.local', 'bin'),
    join(homedir(), '.local/share/pantry/global/bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ].filter(Boolean).join(delimiter),
  GH_PROMPT_DISABLED: '1',
  GIT_TERMINAL_PROMPT: '0',
  NO_COLOR: '1',
}

export interface Checkout {
  id: string
  name: string
  path: string
  repository: string
}

export async function command(args: string[], options: { cwd?: string, env?: Record<string, string | undefined>, timeout?: number, input?: string } = {}): Promise<{ code: number, output: string, error: string }> {
  const timeout = options.timeout ?? 20_000
  const child = Bun.spawn(args, {
    cwd: options.cwd,
    env: options.env ?? desktopEnvironment,
    stdin: options.input === undefined ? 'ignore' : Buffer.from(options.input),
    stdout: 'pipe',
    stderr: 'pipe',
    detached: true,
  })
  trackChild(child)
  let isTimedOut = false
  let killing: ReturnType<typeof setTimeout> | undefined
  const stopping = setTimeout(() => {
    isTimedOut = true
    stopGroup(child.pid, 'SIGTERM')
    killing = setTimeout(() => stopGroup(child.pid, 'SIGKILL'), STOP_GRACE_MS)
  }, timeout)
  // Nothing a command left in the background outlives it, or holds its output open.
  const exited = child.exited.finally(() => {
    clearTimeout(stopping)
    clearTimeout(killing)
    stopGroup(child.pid, 'SIGKILL')
  })
  try {
    const [code, output, error] = await Promise.all([exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    if (!isTimedOut) return { code, output, error }
    return { code: code || 124, output, error: `${error}\nStopped after ${Math.round(timeout / 1000)} seconds.`.trimStart() }
  }
  finally {
    activeChildren.delete(child)
  }
}

export function githubRepository(remote: string): string | null {
  const match = remote.trim().match(/^(?:https?:\/\/(?:[^/@]+@)?github\.com\/|ssh:\/\/git@github\.com(?::\d+)?\/|git@github\.com:)([\w.-]+)\/([\w.-]+?)\/?$/i)
  if (!match) return null
  const [, owner, name] = match
  const repo = name.replace(/\.git$/i, '')
  return [owner, repo].every(part => part && part !== '.' && part !== '..') ? `${owner}/${repo}`.toLowerCase() : null
}

export async function discoverCheckouts(): Promise<{ projects: Checkout[], registered: number }> {
  let stacksProjects: Array<{ id: string, name: string, path: string }> = []
  try { stacksProjects = listProjects() }
  catch {}

  const buddyProjects = loadBuddyProjects()
  const combined = [...stacksProjects, ...buddyProjects]
  const seenPaths = new Set<string>()
  const candidates = combined.filter((project) => {
    if (!existsSync(project.path))
      return false
    try {
      const real = realpathSync(project.path)
      if (seenPaths.has(real))
        return false
      seenPaths.add(real)
      return true
    }
    catch { return false }
  })

  const found: Checkout[] = []
  for (let index = 0; index < candidates.length; index += 12) {
    const group = await Promise.all(candidates.slice(index, index + 12).map(async (project) => {
      try {
        const { code, output } = await command(['git', 'remote', '-v'], { cwd: project.path, timeout: 3_000 })
        if (code !== 0) return null
        const remotes = new Map<string, string>()
        for (const [, name, url] of output.matchAll(/^(\S+)\s+(\S+)\s+\(fetch\)$/gm)) {
          const repository = githubRepository(url)
          if (repository) remotes.set(name, repository)
        }
        const repository = remotes.get('origin') ?? remotes.get('upstream') ?? remotes.values().next().value
        return repository ? { id: project.id, name: project.name, path: realpathSync(project.path), repository } : null
      }
      catch { return null }
    }))
    for (const checkout of group) if (checkout) found.push(checkout)
  }
  return { projects: found, registered: combined.length }
}

export async function githubToken(): Promise<string | undefined> {
  const token = process.env.GH_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim() || process.env.BUDDY_TOKEN?.trim()
  if (token) return token
  try {
    const result = await command(['gh', 'auth', 'token', '--hostname', 'github.com'], { timeout: 4_000 })
    return result.code === 0 ? result.output.trim() || undefined : undefined
  }
  catch { return undefined }
}

export async function github<T>(path: string, token?: string, fetcher: (url: URL, init: RequestInit) => Promise<Response> = fetch): Promise<T> {
  const origin = 'https://api.github.com'
  let url = new URL(path, origin)
  const headers = {
    accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  }
  const signal = AbortSignal.timeout(18_000)
  let response: Response
  for (let redirects = 0; ; redirects++) {
    if (url.origin !== origin || !/^\/(?:repos|repositories|user)(?:\/|$)/.test(url.pathname))
      throw new Error('GitHub redirected the request to an unexpected endpoint.')
    response = await fetcher(url, { headers, redirect: 'manual', signal })
    if (![301, 302, 303, 307, 308].includes(response.status)) break
    const target = response.headers.get('location')
    await response.body?.cancel()
    if (!target || redirects >= 3) throw new Error('GitHub could not resolve the repository’s current address.')
    url = new URL(target, url)
  }
  if (response.status === 429 || ((response.status === 403 || !response.ok) && (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after'))))
    throw new Error('GitHub rate limit reached. Try again after it resets.')
  if (response.status === 401 || response.status === 403 || response.status === 404)
    throw new Error('Repository unavailable with the current GitHub credentials.')
  if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}.`)
  return await response.json() as T
}

interface GitHubRecord {
  number: number
  title: string
  body?: string
  state: 'open' | 'closed'
  merged_at?: string | null
  draft?: boolean
  updated_at: string
  user: { login: string, type?: string } | null
  labels?: Array<{ name: string } | string>
  pull_request?: { merged_at?: string | null }
}

function record(repository: string, item: GitHubRecord): WorkItem {
  const kind: ItemKind = item.pull_request ? 'pull' : 'issue'
  const state = (item.merged_at || item.pull_request?.merged_at) ? 'merged' : item.state
  return {
    repository, kind, state, number: item.number, title: item.title, updatedAt: item.updated_at,
    author: item.user?.login ?? null, bot: item.user?.type === 'Bot',
    labels: item.labels?.map(label => typeof label === 'string' ? label : label.name) ?? [],
  }
}

export interface Feed {
  projects: Checkout[]
  registered: number
  authenticated: boolean
  viewer?: string
  items: WorkItem[]
  failures: Array<{ repository: string, message: string }>
  completed: number
  total: number
  loading: boolean
}

interface Workspace {
  feed: (status: ItemState, refresh?: boolean) => Promise<Feed>
  ensureCheckouts: () => Promise<Checkout[]>
  checkout: (id: string) => Checkout | undefined
  detail: (repository: string, number: number, kind: ItemKind) => Promise<(WorkItem & { body: string, related: WorkItem[] }) | null>
  token: () => string | undefined
  invalidate: () => void
}

export function createWorkspace(): Workspace {
  let checkouts: Awaited<ReturnType<typeof discoverCheckouts>> | undefined
  let discovering: Promise<Awaited<ReturnType<typeof discoverCheckouts>>> | undefined
  let token: string | undefined
  let generation = 0
  const feeds = new Map<ItemState, Feed>()
  const starting = new Map<ItemState, Promise<Feed>>()

  async function resolveCheckouts(gen: number): Promise<Awaited<ReturnType<typeof discoverCheckouts>>> {
    if (checkouts && gen === generation)
      return checkouts
    if (!discovering) {
      discovering = discoverCheckouts().finally(() => { discovering = undefined })
    }
    const discovered = await discovering
    if (gen === generation)
      checkouts = discovered
    return discovered
  }

  async function start(status: ItemState, gen: number) {
    const discovered = await resolveCheckouts(gen)
    const credential = await githubToken()
    if (gen === generation)
      token = credential
    let viewer: string | undefined
    if (credential) {
      try {
        const user = await github<{ login?: string }>('/user', credential)
        if (typeof user?.login === 'string' && user.login)
          viewer = user.login
      }
      catch {}
    }
    const repositories = [...new Set(discovered.projects.map(project => project.repository))]
    const feed: Feed = {
      ...discovered, authenticated: !!credential, ...(viewer ? { viewer } : {}), items: [], failures: [],
      completed: 0, total: repositories.length, loading: repositories.length > 0,
    }
    let index = 0
    const seenItems = new Set<string>()
    async function load() {
      for (;;) {
        if (gen !== generation) return
        const repository = repositories[index++]
        if (!repository) return
        try {
          for (let page = 1; page <= MAX_PAGES_PER_REPO; page++) {
            if (gen !== generation) return
            const data = await github<GitHubRecord[]>(`/repos/${repository}/issues?state=${status}&sort=updated&direction=desc&per_page=100&page=${page}`, credential)
            for (const item of data) {
              const key = `${repository}#${item.number}`
              if (!seenItems.has(key)) {
                seenItems.add(key)
                feed.items.push(record(repository, item))
              }
            }
            if (data.length < 100) break
          }
        }
        catch (failure) { feed.failures.push({ repository, message: redact(String(failure instanceof Error ? failure.message : failure)) }) }
        finally { feed.completed++ }
      }
    }
    void Promise.all(Array.from({ length: Math.min(5, repositories.length) }, load)).finally(() => { feed.loading = false })
    return feed
  }

  return {
    async feed(status: ItemState, refresh = false) {
      const gen = generation
      let active = feeds.get(status)
      if (!active || (refresh && !active.loading)) {
        let pending = starting.get(status)
        if (!pending) {
          // A sync also picks up projects registered since the last one.
          if (refresh) checkouts = undefined
          pending = start(status, gen).finally(() => {
            if (starting.get(status) === pending)
              starting.delete(status)
          })
          starting.set(status, pending)
        }
        active = await pending
        if (gen === generation)
          feeds.set(status, active)
      }
      return { ...active, items: [...active.items].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.number - a.number) }
    },
    async ensureCheckouts() {
      const discovered = await resolveCheckouts(generation)
      return discovered.projects
    },
    checkout(id: string) { return checkouts?.projects.find(project => project.id === id) },
    async detail(repository: string, number: number, kind: ItemKind) {
      const projects = checkouts?.projects ?? (await resolveCheckouts(generation)).projects
      if (!projects.some(project => project.repository === repository)) return null
      const credential = token ?? await githubToken()
      const path = `/repos/${repository}/issues/${number}`
      const [detail, related] = await Promise.all([
        github<GitHubRecord>(`/repos/${repository}${kind === 'pull' ? '/pulls/' : '/issues/'}${number}`, credential),
        github<Array<{ event: string, source?: { issue?: GitHubRecord & { html_url?: string } } }>>(`${path}/timeline?per_page=40`, credential).catch(() => []),
      ])
      const seenRefs = new Set<string>()
      const references: WorkItem[] = []
      for (const event of related) {
        const item = event.source?.issue
        const match = item?.html_url?.match(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(issues|pull)\/(\d+)$/)
        if (event.event === 'cross-referenced' && item && match) {
          const refRepo = match[1].toLowerCase()
          const refKey = `${refRepo}#${item.number}`
          if (!seenRefs.has(refKey)) {
            seenRefs.add(refKey)
            references.push(record(refRepo, item))
          }
        }
      }
      return { ...record(repository, kind === 'pull' ? { ...detail, pull_request: {} } : detail), body: detail.body ?? '', related: references }
    },
    token() { return token },
    invalidate() {
      generation++
      checkouts = undefined
      discovering = undefined
      feeds.clear()
      starting.clear()
    },
  }
}
