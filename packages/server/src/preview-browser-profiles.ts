/**
 * Browser profiles for host previews. Each keeps its own cookies and site data,
 * so a development site can stay signed in as more than one person.
 *
 * Everything is a private file on this host, grouped by Harness profile. The
 * private browser profile is never written.
 *
 * Adapted from T3 Code (MIT, T3 Tools Inc.), packages/contracts/src/browserProfile.ts
 * and apps/server/src/preview/ServerBrowserContexts.ts.
 */
import type { BrowserContextOptions } from 'playwright-core'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { writePrivate } from './issue-tracker-accounts'

export type PreviewSiteState = Exclude<NonNullable<BrowserContextOptions['storageState']>, string>
type Cookie = PreviewSiteState['cookies'][number]
/** The library returns IndexedDB contents without declaring them. */
type Origin = PreviewSiteState['origins'][number] & { indexedDB?: unknown[] }

export interface PreviewBrowserProfile { id: string, name: string }
export interface PreviewBrowserProfileList { profiles: PreviewBrowserProfile[], selected: string }

export const defaultBrowserProfile = 'default'
export const privateBrowserProfile = 'private'
const maximumProfiles = 24
const maximumName = 48
const maximumOrigins = 40
const maximumStateBytes = 16 * 1024 * 1024
const idPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/u

/** An error whose message is written for the person changing a profile. */
export class PreviewProfileError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

/** What one browser profile keeps. Cookies belong to a host, and the rest to a host and port. */
interface SavedState { cookies: Record<string, Cookie[]>, origins: Record<string, Origin> }

const cookieKey = (cookie: Cookie) => JSON.stringify([cookie.name, cookie.path])
const sameCookie = (a: Cookie | undefined, b: Cookie | undefined) =>
  Boolean(a && b && a.value === b.value && Math.round(a.expires) === Math.round(b.expires))

/** Apply only what changed, so two previews of one profile do not undo each other. */
function mergeChanges<T>(saved: T[], before: T[], after: T[], key: (entry: T) => string, same: (a: T | undefined, b: T | undefined) => boolean): T[] {
  const kept = new Map(saved.map(entry => [key(entry), entry]))
  const previous = new Map(before.map(entry => [key(entry), entry]))
  const current = new Map(after.map(entry => [key(entry), entry]))
  for (const [name, entry] of current) if (!same(previous.get(name), entry)) kept.set(name, entry)
  for (const name of previous.keys()) if (!current.has(name)) kept.delete(name)
  return [...kept.values()]
}

function mergeState(saved: SavedState, site: URL, before: PreviewSiteState | undefined, after: PreviewSiteState): SavedState {
  const cookies = mergeChanges(saved.cookies[site.hostname] ?? [], before?.cookies ?? [], after.cookies, cookieKey, sameCookie)
  const earlier: Origin | undefined = before?.origins.find(entry => entry.origin === site.origin)
  const now: Origin = after.origins.find(entry => entry.origin === site.origin) ?? { origin: site.origin, localStorage: [] }
  const stored = saved.origins[site.origin]
  const { [site.origin]: _replaced, ...others } = saved.origins
  const databasesChanged = JSON.stringify(earlier?.indexedDB ?? []) !== JSON.stringify(now.indexedDB ?? [])
  const databases = databasesChanged ? now.indexedDB : stored?.indexedDB
  const origin: Origin = {
    origin: site.origin,
    localStorage: mergeChanges(stored?.localStorage ?? [], earlier?.localStorage ?? [], now.localStorage, entry => entry.name, (a, b) => a?.value === b?.value),
    ...(databases?.length ? { indexedDB: databases } : {}),
  }
  return {
    cookies: { ...saved.cookies, [site.hostname]: cookies },
    // Development servers come and go on new ports, so the oldest make room.
    origins: Object.fromEntries([...Object.entries(others), [site.origin, origin] as const].slice(-maximumOrigins)),
  }
}

function profileName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim().replace(/\s+/gu, ' ') : ''
  if (!name || name.length > maximumName || /\p{Cc}/u.test(name)) throw new PreviewProfileError(400, `Enter a name of up to ${maximumName} characters.`)
  return name
}

export class PreviewBrowserProfiles {
  private changes: Promise<unknown> = Promise.resolve()

  constructor(private readonly directory: string) {}

  /** One change at a time, so a save cannot bring back what was just cleared. */
  private change<T>(work: () => Promise<T>): Promise<T> {
    const next = this.changes.then(work, work)
    this.changes = next.catch(() => {})
    return next
  }

  private folder(owner: number): string {
    if (!Number.isSafeInteger(owner) || owner < 0) throw new PreviewProfileError(404, 'That profile is not on this host.')
    return join(this.directory, String(owner))
  }

  private async readList(owner: number): Promise<PreviewBrowserProfileList> {
    const text = await readFile(join(this.folder(owner), 'profiles.json'), 'utf8').catch((cause: NodeJS.ErrnoException) => {
      if (cause.code === 'ENOENT') return ''
      throw cause
    })
    let added: PreviewBrowserProfile[] = []
    let selected = defaultBrowserProfile
    try {
      const saved = JSON.parse(text || '{}') as Partial<PreviewBrowserProfileList> | null
      added = (Array.isArray(saved?.profiles) ? saved.profiles : [])
        .filter(entry => typeof entry?.id === 'string' && idPattern.test(entry.id) && typeof entry.name === 'string').slice(0, maximumProfiles)
      if (added.some(entry => entry.id === saved?.selected)) selected = saved!.selected!
    }
    catch {}
    return {
      profiles: [{ id: defaultBrowserProfile, name: 'Default' }, ...added.map(({ id, name }) => ({ id, name })), { id: privateBrowserProfile, name: 'Private' }],
      selected,
    }
  }

  private async writeList(owner: number, list: PreviewBrowserProfileList): Promise<void> {
    await mkdir(this.folder(owner), { recursive: true, mode: 0o700 })
    const profiles = list.profiles.filter(({ id }) => idPattern.test(id))
    await writePrivate(join(this.folder(owner), 'profiles.json'), JSON.stringify({ profiles, selected: list.selected }))
  }

  private stateFile(owner: number, id: string): string {
    if (id !== defaultBrowserProfile && !idPattern.test(id)) throw new PreviewProfileError(404, 'That browser profile was removed.')
    return join(this.folder(owner), id + '.state.json')
  }

  private async readState(owner: number, id: string): Promise<SavedState> {
    const text = await readFile(this.stateFile(owner, id), 'utf8').catch(() => '')
    try {
      const saved = JSON.parse(text) as SavedState
      if (saved && typeof saved.cookies === 'object' && typeof saved.origins === 'object') return { cookies: saved.cookies ?? {}, origins: saved.origins ?? {} }
    }
    catch {}
    return { cookies: {}, origins: {} }
  }

  list(owner: number): Promise<PreviewBrowserProfileList> {
    return this.change(() => this.readList(owner))
  }

  /** The profile to open: the one asked for, or the one this Harness profile starts with. */
  async resolve(owner: number, requested: unknown): Promise<string> {
    const { profiles, selected } = await this.list(owner)
    if (requested === undefined || requested === null || requested === '') return selected
    const found = profiles.find(({ id }) => id === requested)
    if (!found) throw new PreviewProfileError(404, 'That browser profile was removed. Choose another one.')
    return found.id
  }

  add(owner: number, name: unknown): Promise<PreviewBrowserProfile> {
    return this.change(async () => {
      const profile = { id: crypto.randomUUID(), name: profileName(name) }
      const list = await this.readList(owner)
      if (list.profiles.length - 2 >= maximumProfiles) throw new PreviewProfileError(409, `You can add up to ${maximumProfiles} browser profiles.`)
      this.requireFreeName(list, profile)
      list.profiles.push(profile)
      await this.writeList(owner, list)
      return profile
    })
  }

  private requireFreeName(list: PreviewBrowserProfileList, profile: PreviewBrowserProfile): void {
    if (list.profiles.some(({ id, name }) => id !== profile.id && name.toLowerCase() === profile.name.toLowerCase()))
      throw new PreviewProfileError(409, 'Another browser profile has that name.')
  }

  update(owner: number, id: string, change: { name?: unknown, selected?: boolean }): Promise<void> {
    return this.change(async () => {
      const list = await this.readList(owner)
      const profile = list.profiles.find(entry => entry.id === id)
      if (!profile) throw new PreviewProfileError(404, 'That browser profile was removed.')
      if (change.name !== undefined) {
        if (!idPattern.test(id)) throw new PreviewProfileError(400, 'This browser profile keeps its name.')
        profile.name = profileName(change.name)
        this.requireFreeName(list, profile)
      }
      if (change.selected) {
        // Starting private would lose sign-ins without a word.
        if (id === privateBrowserProfile) throw new PreviewProfileError(400, 'Choose Private in the Browser pane when you want it.')
        list.selected = id
      }
      await this.writeList(owner, list)
    })
  }

  /** Delete what a profile keeps, and the profile with it when asked. Close its previews first. */
  clear(owner: number, id: string, remove = false): Promise<void> {
    return this.change(async () => {
      const list = await this.readList(owner)
      if (id === privateBrowserProfile || !list.profiles.some(entry => entry.id === id)) throw new PreviewProfileError(404, 'That browser profile was removed.')
      if (remove && !idPattern.test(id)) throw new PreviewProfileError(400, 'The Default browser profile cannot be removed.')
      await rm(this.stateFile(owner, id), { force: true })
      if (!remove) return
      await this.writeList(owner, {
        profiles: list.profiles.filter(entry => entry.id !== id),
        selected: list.selected === id ? defaultBrowserProfile : list.selected,
      })
    })
  }

  /** Everything one Harness profile kept. */
  forget(owner: number): Promise<void> {
    return this.change(() => rm(this.folder(owner), { recursive: true, force: true }))
  }

  /** What a page at this address may read back. Other sites' data stays out. */
  read(owner: number, id: string, site: URL, now = Date.now()): Promise<PreviewSiteState | undefined> {
    if (id === privateBrowserProfile) return Promise.resolve(undefined)
    return this.change(async () => {
      const saved = await this.readState(owner, id)
      const cookies = (saved.cookies[site.hostname] ?? []).filter(cookie => cookie.expires < 0 || cookie.expires * 1000 > now)
      const origin = saved.origins[site.origin]
      return { cookies, origins: origin ? [origin] : [] }
    })
  }

  save(owner: number, id: string, site: URL, before: PreviewSiteState | undefined, after: PreviewSiteState): Promise<void> {
    if (id === privateBrowserProfile) return Promise.resolve()
    return this.change(async () => {
      const list = await this.readList(owner)
      if (!list.profiles.some(entry => entry.id === id)) return
      const text = JSON.stringify(mergeState(await this.readState(owner, id), site, before, after))
      if (Buffer.byteLength(text) > maximumStateBytes) throw new PreviewProfileError(413, 'This site keeps more data than a browser profile can hold.')
      await mkdir(this.folder(owner), { recursive: true, mode: 0o700 })
      await writePrivate(this.stateFile(owner, id), text)
    })
  }

  /** Wait for changes already asked for. */
  async settled(): Promise<void> { await this.changes }
}
