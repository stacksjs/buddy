/**
 * What every screen of the phone app shares: the computers it is paired with,
 * and how it talks to them.
 *
 * Each screen runs in a context of its own, so what they share lives in the
 * app's storage: the list of computers in a snapshot, which tells every screen
 * when it changes, and each computer's token in the keychain.
 */

import type { ClientCommand, CompanionAgent, CompanionEvent, CompanionHost, CompanionThread, CompanionThreadDetail, CompanionTurn } from '@harness/contract'
import type { NativeCraft } from '@stacksjs/stx/native'

export interface SavedHost {
  id: string
  name: string
  url: string
  profileId?: number
}

interface Saved {
  active?: string
  hosts: SavedHost[]
}

const savedName = 'harness-hosts'
const noticesName = 'harness-notices'
const tokenKey = (id: string) => `harness.token.${id}`

export const host = (): NativeCraft => (globalThis as unknown as { craft: NativeCraft }).craft

export function savedHosts(): Saved {
  const saved = host().snapshots.get<Saved>(savedName)
  return { ...saved, hosts: Array.isArray(saved?.hosts) ? saved.hosts : [] }
}

export function activeHost(): SavedHost | null {
  const { active, hosts } = savedHosts()
  return hosts.find(entry => entry.id === active) ?? hosts[0] ?? null
}

/** A screen hears from storage only what other screens changed, so its own changes are told here. */
const listeners = new Set<() => void>()
export function onHosts(changed: () => void): () => void {
  listeners.add(changed)
  const stop = host().snapshots.onChange((name) => { if (name === savedName) changed() })
  return () => {
    listeners.delete(changed)
    stop()
  }
}

async function save(change: (saved: Saved) => Saved): Promise<void> {
  await host().snapshots.set(savedName, change(savedHosts()))
  for (const changed of listeners) changed()
}

export async function keepHost(entry: SavedHost, token?: string): Promise<void> {
  if (token) await host().secureStorage.set(tokenKey(entry.id), token)
  await save(({ hosts }) => ({ active: entry.id, hosts: [...hosts.filter(other => other.id !== entry.id), entry] }))
}

export const chooseHost = (id: string): Promise<void> => save(saved => ({ ...saved, active: id }))

export const chooseProfile = (id: string, profileId: number): Promise<void> =>
  save(saved => ({ ...saved, hosts: saved.hosts.map(entry => entry.id === id ? { ...entry, profileId } : entry) }))

export async function forgetHost(id: string): Promise<void> {
  await host().secureStorage.remove(tokenKey(id))
  await save(({ active, hosts }) => ({ ...(active !== id && active && { active }), hosts: hosts.filter(entry => entry.id !== id) }))
}

/** Whether to say when a thread needs an answer or finishes. */
export const noticesOn = (): boolean => host().snapshots.get<{ on: boolean }>(noticesName)?.on === true
export const setNotices = (on: boolean): Promise<unknown> => host().snapshots.set(noticesName, { on })

/** The computer's address and code from a pairing link, or null when it is not one. */
export function pairingLink(text: string): { url: string, code: string, environment?: string } | null {
  const match = /^(https?:\/\/[^/?#\s@]+)\/pair\/?#(\S+)$/iu.exec(text.trim())
  if (!match) return null
  const fields: Record<string, string> = {}
  for (const part of match[2]!.split('&')) {
    const at = part.indexOf('=')
    if (at < 1) continue
    try { fields[part.slice(0, at)] = decodeURIComponent(part.slice(at + 1).replace(/\+/gu, ' ')) }
    catch { return null }
  }
  return fields.code ? { url: match[1]!, code: fields.code, ...(fields.environment && { environment: fields.environment }) } : null
}

/** An address as a person types it: `192.168.1.5:3000`, or a whole link. */
export function hostAddress(text: string): string | null {
  const match = /^(?:(https?):\/\/)?((?:\[[\da-f:]+\]|[a-z\d][a-z\d.-]*)(?::\d{1,5})?)\/?$/iu.exec(text.trim())
  if (!match) return null
  const name = match[2]!.toLowerCase()
  // Only a computer nearby is reached without encryption unless the address says so.
  const nearby = /^(?:localhost|127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|169\.254\.|\[|[\w-]+(?::\d+)?$|.*\.local(?::\d+)?$)/u.test(name)
  return `${match[1]?.toLowerCase() ?? (nearby ? 'http' : 'https')}://${name}`
}

export class HostError extends Error {
  constructor(message: string, readonly status: number) { super(message) }
}

async function ask<T>(url: string, path: string, options: { token?: string | null, body?: object } = {}): Promise<T> {
  let response: Response
  try {
    response = await fetch(`${url}/companion${path}`, {
      method: options.body ? 'POST' : 'GET',
      headers: { ...(options.token && { Authorization: `Bearer ${options.token}` }), ...(options.body && { 'Content-Type': 'application/json' }) },
      ...(options.body && { body: JSON.stringify(options.body) }),
    })
  }
  catch { throw new HostError('Your computer could not be reached.', 0) }
  const answer = await response.json().catch(() => null) as (T & { error?: string }) | null
  if (response.ok && answer) return answer
  throw new HostError(answer?.error ?? (response.status === 404 ? 'This address does not answer as Harness.' : `Your computer answered with an error (${response.status}).`), response.status)
}

export async function hostRequest<T>(entry: SavedHost, path: string, body?: object): Promise<T> {
  return ask<T>(entry.url, path, { token: await host().secureStorage.get(tokenKey(entry.id)), ...(body && { body }) })
}

/** Pairs with a computer and opens it. */
export async function pairHost(url: string, code: string, environment?: string): Promise<SavedHost> {
  const name = host().platform === 'android' ? 'Android phone' : 'iPhone'
  const answer = await ask<{ token: string, host: { id: string, name: string } }>(url, '/pair', { body: { code: code.trim(), name, ...(environment && { environment }) } })
  const known = savedHosts().hosts.find(entry => entry.id === answer.host.id)
  const entry: SavedHost = { ...known, id: answer.host.id, name: answer.host.name, url }
  await keepHost(entry, answer.token)
  return entry
}

/** The computer's profiles and projects, and the profile this phone shows. */
export async function openHost(entry: SavedHost): Promise<{ details: CompanionHost, profileId: number | null }> {
  const details = await hostRequest<CompanionHost>(entry, '')
  const profileId = details.profiles.some(profile => profile.id === entry.profileId) ? entry.profileId! : details.profiles[0]?.id ?? null
  return { details, profileId }
}

export const readAgents = (entry: SavedHost, profileId: number): Promise<CompanionAgent[]> =>
  hostRequest<{ agents: CompanionAgent[] }>(entry, `/agents?profile=${profileId}`).then(answer => answer.agents)

export const readThreads = (entry: SavedHost, profileId: number): Promise<CompanionThread[]> =>
  hostRequest<{ threads: CompanionThread[] }>(entry, `/threads?profile=${profileId}`).then(answer => answer.threads)

export const readTurnsBefore = (entry: SavedHost, threadId: number, before: number): Promise<{ turns: CompanionTurn[], earlier: boolean }> =>
  hostRequest(entry, `/threads/${threadId}?before=${before}`)

let sent = 0
/** Sends a command. A lost answer is asked for once more under the same id, which the computer runs only once. */
export async function command(entry: SavedHost, value: ClientCommand): Promise<{ threadId?: number }> {
  const body = { id: `phone-${Date.now().toString(36)}-${++sent}-${Math.random().toString(36).slice(2, 12)}`, command: value }
  try { return await hostRequest(entry, '/commands', body) }
  catch (error) {
    if (!(error instanceof HostError) || error.status !== 0) throw error
    return hostRequest(entry, '/commands', body)
  }
}

export type Connection = 'connecting' | 'live' | 'refused'

interface EventStream {
  readyState: number
  addEventListener: (type: string, listener: (event: { data?: string }) => void) => void
  close: () => void
}
type EventStreamClass = new (url: string, options: { headers: Record<string, string> }) => EventStream

/**
 * Follows a computer while the screen is in front. The system drops a
 * background app's connections without saying so, so this closes on the way
 * out and starts afresh on the way back; the first events bring it up to date.
 */
export function follow(entry: SavedHost, query: string, heard: (event: CompanionEvent) => void, connection: (state: Connection) => void): () => void {
  const { lifecycle, navigation, secureStorage } = host()
  let stream: EventStream | null = null
  let round = 0
  let ended = false
  const close = () => {
    round++
    stream?.close()
    stream = null
  }
  const open = async () => {
    close()
    if (ended || lifecycle.getState() === 'background') return
    const mine = round
    connection('connecting')
    const token = await secureStorage.get(tokenKey(entry.id))
    if (ended || mine !== round) return
    if (!token) return connection('refused')
    const Stream = (globalThis as unknown as { EventSource: EventStreamClass }).EventSource
    const opened = stream = new Stream(`${entry.url}/companion/events?${query}`, { headers: { Authorization: `Bearer ${token}` } })
    opened.addEventListener('open', () => { if (stream === opened) connection('live') })
    // Closed for good means the computer answered and said no.
    opened.addEventListener('error', () => { if (stream === opened) connection(opened.readyState === 2 ? 'refused' : 'connecting') })
    for (const type of ['threads', 'thread', 'text', 'gone'] as const) {
      opened.addEventListener(type, (event) => {
        if (stream === opened && event.data) heard(JSON.parse(event.data) as CompanionEvent)
      })
    }
  }
  const stops = [
    lifecycle.onStateChange((state) => {
      if (state === 'active' && !stream) void open()
      else if (state === 'background') close()
    }),
    navigation.onAppear(() => { if (!stream) void open() }),
    navigation.onDisappear(close),
  ]
  void open()
  return () => {
    ended = true
    close()
    for (const stop of stops) stop()
  }
}

/** Puts an event from the computer into what the thread screen holds. False asks for a fresh copy. */
export function applyThreadEvent(turns: CompanionTurn[], event: Extract<CompanionEvent, { type: 'thread' | 'text' }>): CompanionTurn[] | null {
  if (event.type === 'text') {
    const at = turns.findIndex(turn => turn.id === event.turnId)
    const turn = turns[at]
    if (!turn || event.from > turn.response.length) return null
    return turns.map((other, index) => index === at ? { ...turn, response: turn.response.slice(0, event.from) + event.text } : other)
  }
  if (event.reset) {
    // Older pages stay, unless a rewind took the turns they lead up to.
    const first = event.turns[0]?.id
    const older = event.earlier && first !== undefined && turns.some(turn => turn.id === first) ? turns.filter(turn => turn.id < first) : []
    return [...older, ...event.turns]
  }
  const next = [...turns]
  for (const turn of event.turns) {
    const at = next.findIndex(other => other.id === turn.id)
    if (at >= 0) next[at] = turn
    else next.push(turn)
  }
  return next.sort((first, second) => first.id - second.id)
}

export function threadStatus(thread: Pick<CompanionThread, 'needs' | 'working'>): string {
  if (thread.needs === 'approval') return 'Needs approval'
  if (thread.needs === 'input') return 'Has a question'
  if (thread.working) return 'Working'
  return thread.needs === 'failed' ? 'Failed' : ''
}

export function timeAgo(at: number, now = Date.now()): string {
  if (!at) return ''
  const minutes = Math.max(0, Math.floor((now - at) / 60_000))
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m`
  if (minutes < 60 * 24) return `${Math.floor(minutes / 60)}h`
  return `${Math.floor(minutes / 60 / 24)}d`
}

export interface ThreadSection { title: string, threads: CompanionThread[] }

/** The thread list as the app shows it: what waits for a person first. */
export function threadSections(threads: CompanionThread[], search = ''): ThreadSection[] {
  const words = search.trim().toLowerCase().split(/\s+/u).filter(Boolean)
  const found = threads.filter((thread) => {
    const text = `${thread.title} ${thread.project} ${thread.agent}`.toLowerCase()
    return words.every(word => text.includes(word))
  })
  const waiting = (thread: CompanionThread) => thread.needs === 'approval' || thread.needs === 'input'
  const shelf = (...shelves: string[]) => found.filter(thread => !waiting(thread) && shelves.includes(thread.shelf))
  return [
    { title: 'Waiting for you', threads: found.filter(waiting) },
    { title: 'Pinned', threads: shelf('pinned') },
    { title: 'Threads', threads: shelf('active') },
    { title: 'Snoozed', threads: shelf('snoozed') },
    { title: 'Settled', threads: shelf('settled') },
  ].filter(section => section.threads.length)
}

/** What to say about threads that changed while nobody looked. */
export function threadNotices(before: CompanionThread[], after: CompanionThread[]): Array<{ thread: CompanionThread, body: string }> {
  const known = new Map(before.map(thread => [thread.id, thread]))
  const notices: Array<{ thread: CompanionThread, body: string }> = []
  for (const thread of after) {
    const old = known.get(thread.id)
    if (thread.shelf === 'snoozed') continue
    if (thread.needs && thread.needs !== old?.needs) notices.push({ thread, body: { approval: 'Needs your approval.', input: 'Has a question for you.', failed: 'Stopped with an error.' }[thread.needs] })
    else if (old?.working && !thread.working && !thread.needs) notices.push({ thread, body: 'Finished.' })
  }
  return notices
}

export type { CompanionAgent, CompanionHost, CompanionThread, CompanionThreadDetail, CompanionTurn }
