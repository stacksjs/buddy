import type { Checkout } from './fixes'
import type { ItemKind, ItemState, WorkItem } from './model'
import { createHash } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import process from 'node:process'
import { redact } from '../ai/redact'
import { github, type GitHubRecord, githubRepository, githubToken, workItem } from '../git/github-work'
import { command } from './command'
import { loadSaved, writeSaved } from './storage'

/** Upper bound on paginated GitHub issue fetches per repo so Closed/All never exhaust API rate limits. */
const MAX_PAGES_PER_REPO = 5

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
  return loadSaved(buddyProjectsFile()).entries.filter((entry): entry is BuddyProjectEntry => {
    const { id, name, path } = (entry ?? {}) as Partial<BuddyProjectEntry>
    return typeof id === 'string' && typeof name === 'string' && typeof path === 'string'
  })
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
  writeSaved(buddyProjectsFile(), [...existing, entry])
  return entry
}

/** Remove a Buddy-registered checkout by id. */
export function unregisterBuddyProject(id: string): boolean {
  const existing = loadBuddyProjects()
  const next = existing.filter(entry => entry.id !== id)
  if (next.length === existing.length)
    return false
  writeSaved(buddyProjectsFile(), next)
  return true
}

/** The GitHub repository a folder is a checkout of, if it is one. */
export async function repositoryOf(directory: string): Promise<string | undefined> {
  const { code, output } = await command(['git', 'remote', '-v'], { cwd: directory, timeout: 3_000 })
  if (code !== 0) return undefined
  const remotes = new Map<string, string>()
  for (const [, name, url] of output.matchAll(/^(\S+)\s+(\S+)\s+\(fetch\)$/gm)) {
    const repository = githubRepository(url)
    if (repository) remotes.set(name, repository)
  }
  return remotes.get('origin') ?? remotes.get('upstream') ?? remotes.values().next().value
}

/**
 * Add the checkout somebody chose, which may be any folder inside it.
 *
 * @param directory - Absolute path of the folder
 * @returns The project it was added as
 * @throws {Error} When there is no GitHub repository there
 */
export async function addCheckout(directory: string): Promise<BuddyProjectEntry> {
  const { code, output } = await command(['git', 'rev-parse', '--show-toplevel'], { cwd: directory, timeout: 3_000 })
  if (code !== 0) throw new Error(`${directory} is not in a Git checkout.`)
  const root = output.trim()
  if (!await repositoryOf(root)) throw new Error(`${root} has no remote on GitHub, so there are no issues or pull requests to show for it.`)
  return registerBuddyProject(root)
}

/** Lists projects another tool keeps, such as the Stacks CLI or an app's own database. */
export type ProjectSource = () => BuddyProjectEntry[]

export async function discoverCheckouts(others: ProjectSource = () => []): Promise<{ projects: Checkout[], registered: number }> {
  let known: BuddyProjectEntry[] = []
  try { known = others() }
  catch {}

  const buddyProjects = loadBuddyProjects()
  const combined = [...known, ...buddyProjects]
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
        const repository = await repositoryOf(project.path)
        return repository ? { id: project.id, name: project.name, path: realpathSync(project.path), repository } : null
      }
      catch { return null }
    }))
    for (const checkout of group) if (checkout) found.push(checkout)
  }
  return { projects: found, registered: combined.length }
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

export interface Workspace {
  feed: (status: ItemState, refresh?: boolean) => Promise<Feed>
  ensureCheckouts: () => Promise<Checkout[]>
  checkout: (id: string) => Checkout | undefined
  detail: (repository: string, number: number, kind: ItemKind) => Promise<(WorkItem & { body: string, related: WorkItem[] }) | null>
  token: () => string | undefined
  invalidate: () => void
}

/** The issues and pull requests of every checkout there is, kept in memory. */
export function createWorkspace(others?: ProjectSource): Workspace {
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
      discovering = discoverCheckouts(others).finally(() => { discovering = undefined })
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
                feed.items.push(workItem(repository, item))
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
            references.push(workItem(refRepo, item))
          }
        }
      }
      return { ...workItem(repository, kind === 'pull' ? { ...detail, pull_request: {} } : detail), body: detail.body ?? '', related: references }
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
