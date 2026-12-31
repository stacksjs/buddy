/**
 * Issue tracker accounts connected in Settings. Each key is a private file on
 * this host. A project records only which account and team it uses, so no key
 * reaches the event log or a page.
 *
 * More than one account per tracker is adapted from T3 Code pull request #39179 (MIT).
 */
import type { WorkspaceState } from '@harness/engine'
import { constants, readdirSync, readFileSync } from 'node:fs'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'

export type AccountTracker = 'linear' | 'jira'

export interface TrackerAccountIdentity {
  /** The Linear workspace, or the Jira site's host. */
  scope: string
  viewer: string
  name: string
  /** Jira signs requests with it. */
  email?: string
  projects: { key: string, name: string }[]
}

export interface TrackerAccount extends TrackerAccountIdentity {
  id: string
  tracker: AccountTracker
}

export interface TrackerAccountInput { token: string, site?: string, email?: string }

/** Reads who a key belongs to, or throws a `TrackerAccountError`. */
export type TrackerProbes = Record<AccountTracker, (token: string, input: TrackerAccountInput, signal: AbortSignal) => Promise<TrackerAccountIdentity>>

type OpenAccount = TrackerAccount & { credentialFile: string }

/** Accounts of the hosts running in this process. Their IDs are random, so hosts cannot collide. */
const openAccounts = new Map<string, OpenAccount>()
const idPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/u

/** The teams a project shows, each with the account it is read through. */
export function accountBindings(workspace: WorkspaceState, tracker: AccountTracker): { account: OpenAccount, project: string }[] {
  if (!workspace.trusted || workspace.scratch) return []
  return (workspace.issueProjects ?? []).flatMap(({ account: id, project }) => {
    const account = openAccounts.get(id)
    return account?.tracker === tracker ? [{ account, project }] : []
  })
}

/** An error whose message is written for the person connecting an account. */
export class TrackerAccountError extends Error {}

/** A key only its owner can read, or nothing. */
export async function readTrackerKey(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null)
  if (!file) return ''
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > 1024 || (process.platform !== 'win32' && (stat.mode & 0o077))) return ''
    const buffer = Buffer.alloc(1025)
    const { bytesRead } = await file.read(buffer)
    return bytesRead <= 1024 ? buffer.toString('utf8', 0, bytesRead).trim() : ''
  }
  finally { await file.close() }
}

/** Write a file only its owner can read, all at once. */
export async function writePrivate(path: string, text: string): Promise<void> {
  const draft = path + '.' + crypto.randomUUID() + '.tmp'
  const file = await open(draft, 'wx', 0o600)
  try {
    await file.writeFile(text)
    await file.sync()
  }
  finally { await file.close() }
  try { await rename(draft, path) }
  catch (cause) {
    await rm(draft, { force: true })
    throw cause
  }
}

export class IssueTrackerAccounts {
  private readonly ids = new Set<string>()
  private changes: Promise<unknown> = Promise.resolve()

  constructor(private readonly directory: string, private readonly probes: TrackerProbes) {
    let names: string[] = []
    try { names = readdirSync(directory) }
    catch {}
    for (const name of names) {
      const id = name.endsWith('.json') ? name.slice(0, -5) : ''
      if (!idPattern.test(id)) continue
      try {
        const saved = JSON.parse(readFileSync(join(directory, name), 'utf8')) as TrackerAccount
        if (saved.id === id && (saved.tracker === 'linear' || saved.tracker === 'jira')) this.register(saved)
      }
      catch {}
    }
  }

  private register(account: TrackerAccount): void {
    openAccounts.set(account.id, { ...account, credentialFile: join(this.directory, account.id + '.key') })
    this.ids.add(account.id)
  }

  /** One change at a time, so two saves cannot leave a key without its account. */
  private change<T>(work: () => Promise<T>): Promise<T> {
    const next = this.changes.then(work, work)
    this.changes = next.catch(() => {})
    return next
  }

  list(): TrackerAccount[] {
    return [...this.ids].flatMap((id) => {
      const account = openAccounts.get(id)
      if (!account) return []
      const { credentialFile: _file, ...rest } = account
      return [rest]
    }).sort((a, b) => a.tracker.localeCompare(b.tracker) || a.scope.localeCompare(b.scope) || a.name.localeCompare(b.name))
  }

  /** Check a key and keep it. A new key for a connected account replaces the old one. */
  async connect(tracker: AccountTracker, input: TrackerAccountInput, signal: AbortSignal): Promise<TrackerAccount> {
    const token = input.token.trim()
    const identity = await this.probes[tracker](token, input, signal)
    return this.change(async () => {
      const id = this.list().find(account => account.tracker === tracker && account.scope === identity.scope && account.viewer === identity.viewer)?.id
        ?? crypto.randomUUID()
      const account: TrackerAccount = { id, tracker, ...identity }
      await mkdir(this.directory, { recursive: true, mode: 0o700 })
      await writePrivate(join(this.directory, id + '.key'), token + '\n')
      await writePrivate(join(this.directory, id + '.json'), JSON.stringify(account))
      this.register(account)
      return account
    })
  }

  async disconnect(id: string): Promise<boolean> {
    return this.change(async () => {
      if (!this.ids.has(id)) return false
      await rm(join(this.directory, id + '.key'), { force: true })
      await rm(join(this.directory, id + '.json'), { force: true })
      this.ids.delete(id)
      openAccounts.delete(id)
      return true
    })
  }

  close(): void {
    for (const id of this.ids) openAccounts.delete(id)
    this.ids.clear()
  }
}
