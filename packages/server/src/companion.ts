/**
 * The host side of the phone app.
 *
 * Every request carries the token the phone got when it paired, as a header.
 * A cookie is never accepted here, so a page that a paired browser opens
 * cannot use these routes.
 */

import type { ClientCommand, CommandEnvelope, CompanionAgent, CompanionApproval, CompanionEvent, CompanionHost, CompanionNeed, CompanionShelf, CompanionThread, CompanionThreadDetail, CompanionTurn, DriverKind, EventPayload, HarnessEvent } from '@harness/contract'
import type { HarnessState, SessionState, TurnState } from '@harness/engine'
import { assistantPromptText, companionCommands, providerNames, threadDisplayTitle } from '@harness/contract'
import { isTurnActive, threadShelf } from '@harness/engine'
import { basename } from 'node:path'
import { readRepositoryBody } from './repository-commit'

export const companionPath = '/companion'
const turnPage = 20
const threadLimit = 300
const toolLimit = 60
const flushMs = 150
const heartbeatMs = 20_000
const maxCommandBytes = 256 * 1024
const headers = { 'cache-control': 'private, no-store' }

/** These arrive many times a second and never change how a thread is listed. */
const quiet: ReadonlySet<EventPayload['type']> = new Set([
  'assistant.delta', 'subagent.delta', 'subagent.updated', 'tool.call.began', 'tool.call.ended', 'tool.app.shown',
  'turn.context-usage', 'checkpoint.captured',
])
/** After these, turns the phone holds may be gone. */
const rewrites: ReadonlySet<EventPayload['type']> = new Set([
  'turn.rewind-settled', 'checkpoint.reverted', 'checkpoint.restored', 'session.fork-finished', 'session.fork-portable',
])

function need(session: SessionState): CompanionNeed | undefined {
  if (session.pendingApprovals.length) return 'approval'
  if (session.pendingInputs.length) return 'input'
  if (session.state === 'failed' || session.turns.at(-1)?.status === 'failed') return 'failed'
}

function shelfOf(session: SessionState): CompanionShelf {
  const shelf = threadShelf(session)
  return shelf === 'working' ? 'active' : shelf
}

export function companionThread(state: HarnessState, session: SessionState): CompanionThread {
  const workspace = state.workspaces.get(session.workspaceId)
  const needs = need(session)
  return {
    id: session.id,
    title: threadDisplayTitle(session.navigation?.title, session.turns[0]?.prompt),
    projectId: session.workspaceId,
    project: workspace?.scratch ? 'Scratch' : basename(workspace?.path ?? '') || 'Project',
    agent: providerNames[session.driverKind] ?? session.driverKind,
    shelf: shelfOf(session),
    working: isTurnActive(session.state),
    ...(needs && { needs }),
    at: session.lastActivityAt ?? 0,
  }
}

/** A profile's threads, those that wait for a person first, then the most recent. */
export function companionThreads(state: HarnessState, profileId: number): CompanionThread[] {
  return [...state.sessions.values()]
    .filter(session => state.workspaces.get(session.workspaceId)?.profileId === profileId && !session.navigation?.archivedAt)
    .map(session => companionThread(state, session))
    .sort((first, second) => second.at - first.at || second.id - first.id)
    .slice(0, threadLimit)
}

function companionTurn(turn: TurnState): CompanionTurn {
  const tools = turn.toolCalls.filter(tool => !tool.parentCallId)
  return {
    id: turn.id,
    status: turn.status,
    prompt: assistantPromptText(turn.prompt),
    attachments: (turn.attachments ?? []).map(attachment => attachment.name),
    added: (turn.steered ?? []).map(message => assistantPromptText(message.text)),
    response: turn.response,
    tools: tools.slice(-toolLimit).map(tool => ({ id: tool.callId, name: tool.name, ok: tool.ok, ...(tool.detail && { detail: tool.detail.slice(0, 2000) }) })),
    earlierTools: Math.max(0, tools.length - toolLimit),
  }
}

function companionApproval(request: SessionState['pendingApprovals'][number]): CompanionApproval {
  const choices: CompanionApproval['choices'] = request.connector
    ? request.connector.choices
    : request.choices
      ? request.choices.map(({ id, ...choice }) => ({ ...choice, choiceId: id }))
      : [{ decision: 'allowed', scope: 'once', label: 'Allow' }, { decision: 'denied', scope: 'once', label: 'Deny' }]
  return {
    id: request.approvalId,
    tool: request.toolName,
    ...(request.detail && { detail: request.detail }),
    ...(request.connector && { prompt: request.connector.prompt }),
    choices,
    feedback: request.supportsFeedback === true,
  }
}

export function companionDetail(state: HarnessState, session: SessionState): CompanionThreadDetail {
  const trusted = state.workspaces.get(session.workspaceId)?.trusted === true
  return {
    ...companionThread(state, session),
    approvals: session.pendingApprovals.map(companionApproval),
    questions: session.pendingInputs.map(({ requestId, questions }) => ({ requestId, questions })),
    queue: session.followUps.entries.map(entry => ({ id: entry.id, text: assistantPromptText(entry.text) })),
    queueHeld: session.followUps.held,
    ...(session.lastError && { error: session.lastError }),
    ...(!trusted ? { readOnly: 'Trust this project on the host to send messages.' }
      : session.navigation?.archivedAt ? { readOnly: 'Restore this thread to send messages.' } : {}),
  }
}

/** One page of a thread's turns, oldest first. */
export function companionTurns(session: SessionState, before?: number): { turns: CompanionTurn[], earlier: boolean } {
  const end = before === undefined ? session.turns.length : Math.max(0, session.turns.findIndex(turn => turn.id === before))
  const start = Math.max(0, end - turnPage)
  return { turns: session.turns.slice(start, end).map(companionTurn), earlier: start > 0 }
}

/** What new threads can start with: what this profile used lately, then every other installed agent. */
export function companionAgents(state: HarnessState, profileId: number, installed: readonly DriverKind[], accountName: (id: number, kind: DriverKind) => string | undefined): CompanionAgent[] {
  const agents = new Map<string, CompanionAgent>()
  const add = (driverKind: DriverKind, providerInstanceId?: number, model?: string) => {
    const account = providerInstanceId === undefined ? undefined : accountName(providerInstanceId, driverKind)
    if (providerInstanceId !== undefined && !account) return
    const key = [driverKind, providerInstanceId ?? '', model ?? ''].join(':')
    if (agents.has(key)) return
    agents.set(key, {
      key, driverKind, ...(providerInstanceId !== undefined && { providerInstanceId }), ...(model && { model }),
      label: [providerNames[driverKind] ?? driverKind, account, model].filter(Boolean).join(' · '),
    })
  }
  const recent = [...state.sessions.values()]
    .filter(session => state.workspaces.get(session.workspaceId)?.profileId === profileId)
    .sort((first, second) => (second.lastActivityAt ?? 0) - (first.lastActivityAt ?? 0))
  for (const session of recent) {
    if (agents.size >= 8) break
    if (session.providerInstanceId === undefined ? installed.includes(session.driverKind) : true)
      add(session.driverKind, session.providerInstanceId, session.model && session.model !== 'default' ? session.model : undefined)
  }
  for (const kind of installed) if (![...agents.values()].some(agent => agent.driverKind === kind)) add(kind)
  return [...agents.values()]
}

interface Stream {
  deviceId: string
  profileId: number
  threadId?: number
  listDirty: boolean
  lastList: string
  /** Undefined when the thread itself needs no update. */
  turns?: Set<number>
  reset: boolean
  /** Turns whose reply grew, and how much of each reply the phone has. */
  growing: Set<number>
  sent: Map<number, number>
  timer?: ReturnType<typeof setTimeout>
  send: (event: CompanionEvent) => void
  close: () => void
}

/** Every open phone, told what changed a few times a second at most. */
export class CompanionStreams {
  private streams = new Set<Stream>()
  constructor(private state: () => HarnessState) {}

  open(deviceId: string, profileId: number, threadId?: number): Response {
    const encoder = new TextEncoder()
    let stream!: Stream
    let heartbeat: ReturnType<typeof setInterval> | undefined
    const end = () => {
      clearInterval(heartbeat)
      clearTimeout(stream.timer)
      this.streams.delete(stream)
    }
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const write = (text: string) => {
          // A phone that stopped reading reconnects and gets a fresh copy.
          if ((controller.desiredSize ?? 0) < -4 * 1024 * 1024) return stream.close()
          try { controller.enqueue(encoder.encode(text)) }
          catch { end() }
        }
        stream = {
          deviceId, profileId, ...(threadId !== undefined && { threadId, turns: new Set<number>() }), listDirty: true, lastList: '', reset: true, growing: new Set(), sent: new Map(),
          send: event => write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`),
          close: () => {
            end()
            try { controller.close() }
            catch { /* The phone left first. */ }
          },
        }
        heartbeat = setInterval(() => write(': still here\n\n'), heartbeatMs)
        this.streams.add(stream)
        this.flush(stream)
      },
      cancel: end,
    }, { highWaterMark: 1024 * 1024, size: chunk => chunk?.byteLength ?? 0 })
    return new Response(body, { headers: { ...headers, 'content-type': 'text/event-stream', 'x-accel-buffering': 'no' } })
  }

  handle(event: HarnessEvent): void {
    const { payload } = event
    if (payload.type === 'device.revoked' || payload.type === 'device.renewed') return this.closeDevice(payload.deviceId)
    for (const stream of this.streams) {
      if (!quiet.has(payload.type)) stream.listDirty = true
      if (event.sessionId !== 0 && event.sessionId === stream.threadId) {
        if (payload.type === 'assistant.delta') {
          stream.growing.add(payload.turnId)
        }
        else {
          stream.turns ??= new Set()
          if ('turnId' in payload && typeof payload.turnId === 'number') stream.turns.add(payload.turnId)
          if (rewrites.has(payload.type)) stream.reset = true
        }
      }
      else if (stream.threadId !== undefined && payload.type === 'workspace.trust-changed') {
        stream.turns ??= new Set()
      }
      if (stream.listDirty || stream.turns || stream.growing.size) stream.timer ??= setTimeout(() => this.flush(stream), flushMs)
    }
  }

  private flush(stream: Stream): void {
    clearTimeout(stream.timer)
    stream.timer = undefined
    const state = this.state()
    if (stream.listDirty) {
      stream.listDirty = false
      const threads = companionThreads(state, stream.profileId)
      const list = JSON.stringify(threads)
      if (list !== stream.lastList) {
        stream.lastList = list
        stream.send({ type: 'threads', threads })
      }
    }
    if (stream.threadId === undefined) return
    const session = state.sessions.get(stream.threadId)
    if (!session) {
      stream.send({ type: 'gone', threadId: stream.threadId })
      stream.threadId = undefined
      return
    }
    const { turns: changed, reset, growing, sent } = stream
    stream.turns = undefined
    stream.reset = false
    stream.growing = new Set()
    if (changed) {
      const page = companionTurns(session)
      const ids = new Set([...changed, ...growing])
      const turns = reset ? page.turns : session.turns.filter(turn => ids.has(turn.id)).map(companionTurn)
      if (reset) sent.clear()
      for (const turn of turns) sent.set(turn.id, turn.response.length)
      stream.send({ type: 'thread', thread: companionDetail(state, session), turns, earlier: page.earlier, reset })
      return
    }
    for (const turnId of growing) {
      const response = session.turns.findLast(turn => turn.id === turnId)?.response ?? ''
      const from = sent.get(turnId) ?? 0
      if (response.length <= from) continue
      sent.set(turnId, response.length)
      stream.send({ type: 'text', threadId: session.id, turnId, from, text: response.slice(from) })
    }
  }

  private closeDevice(deviceId: string): void {
    for (const stream of [...this.streams]) if (stream.deviceId === deviceId) stream.close()
  }

  close(): void {
    for (const stream of [...this.streams]) stream.close()
  }
}

export interface CompanionHostAccess {
  state: () => HarnessState
  streams: CompanionStreams
  describe: () => Promise<{ id: string, name: string }>
  /** Who a request is from, or null when it may not be here. */
  device: () => string | null
  /** Absent when the host accepts no other devices. */
  pair?: (code: string, name: string) => Promise<{ ok: true, token: string } | { ok: false, reason: string }>
  agents: (profileId: number) => Promise<CompanionAgent[]>
  run: (request: Request, envelope: CommandEnvelope) => Promise<HarnessEvent[]>
  keepOpen: (request: Request) => void
}

const reply = (body: unknown, status = 200) => Response.json(body, { status, headers })
const positive = (value: string | null) => value !== null && /^[1-9]\d{0,15}$/u.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : undefined

async function jsonBody(request: Request, limit: number): Promise<Record<string, unknown> | null> {
  // A page elsewhere cannot send this type without asking first, and is refused then.
  if (!/^application\/json\b/iu.test(request.headers.get('content-type') ?? '')) return null
  const text = await readRepositoryBody(request, limit)
  try {
    const value: unknown = JSON.parse(text ?? '')
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
  }
  catch { return null }
}

export async function respondCompanion(host: CompanionHostAccess, request: Request, url: URL): Promise<Response> {
  const path = url.pathname.slice(companionPath.length)
  const only = (method: string) => request.method === method ? undefined : new Response(null, { status: 405, headers: { ...headers, allow: method } })

  if (path === '/pair') {
    const refused = only('POST')
    if (refused) return refused
    if (!host.pair) return reply({ error: 'This host does not accept other devices yet. Turn on remote access on the computer.' }, 404)
    const body = await jsonBody(request, 4096)
    if (typeof body?.code !== 'string' || typeof body.name !== 'string') return reply({ error: 'Enter the code shown on your computer.' }, 400)
    const { id, name } = await host.describe()
    if (body.environment !== undefined && body.environment !== id) return reply({ error: 'This link was created by a different computer.' }, 409)
    const result = await host.pair(body.code, body.name)
    return result.ok ? reply({ token: result.token, host: { id, name } }) : reply({ error: result.reason }, 401)
  }

  const deviceId = host.device()
  if (deviceId === null) return reply({ error: 'Pair this phone with the host again.' }, 401)
  const state = host.state()

  if (path === '') {
    const refused = only('GET')
    if (refused) return refused
    const profiles = [...state.profiles.values()].sort((first, second) => first.position - second.position)
    return reply({
      ...await host.describe(),
      profiles: profiles.map(({ id, name }) => ({ id, name })),
      projects: [...state.workspaces.values()].filter(workspace => !workspace.scratch)
        .map(({ id, profileId, path, trusted }) => ({ id, profileId, name: basename(path) || path, trusted }))
        .sort((first, second) => first.name.localeCompare(second.name)),
    } satisfies CompanionHost)
  }

  if (path === '/commands') {
    const refused = only('POST')
    if (refused) return refused
    const body = await jsonBody(request, maxCommandBytes)
    const command = body?.command as ClientCommand | undefined
    if (typeof body?.id !== 'string' || !/^[\w-]{8,100}$/u.test(body.id) || !command || typeof command !== 'object')
      return reply({ error: 'The app sent an incomplete request.' }, 400)
    if (!(companionCommands as readonly string[]).includes(command.type)) return reply({ error: 'Do this on the computer instead.' }, 403)
    try {
      const events = await host.run(request, { id: body.id, at: Date.now(), command })
      const created = events.find(event => event.payload.type === 'session.created')
      return reply({ ok: true, ...(created && { threadId: created.sessionId }) })
    }
    catch (error) {
      return reply({ error: error instanceof Error ? error.message : String(error) }, 422)
    }
  }

  const refused = only('GET')
  if (refused) return refused

  const profileId = positive(url.searchParams.get('profile'))
  if (path === '/threads' || path === '/agents' || path === '/events') {
    if (profileId === undefined || !state.profiles.has(profileId)) return reply({ error: 'Choose a profile on this host.' }, 404)
    if (path === '/threads') return reply({ threads: companionThreads(state, profileId) })
    if (path === '/agents') return reply({ agents: await host.agents(profileId) })
    const asked = url.searchParams.get('thread')
    const threadId = positive(asked)
    if (asked !== null && (threadId === undefined || state.workspaces.get(state.sessions.get(threadId)?.workspaceId ?? 0)?.profileId !== profileId))
      return reply({ error: 'This thread is no longer on the host.' }, 404)
    host.keepOpen(request)
    return host.streams.open(deviceId, profileId, threadId)
  }

  const session = state.sessions.get(positive(/^\/threads\/(\d+)$/u.exec(path)?.[1] ?? null) ?? 0)
  if (!session) return reply({ error: 'This thread is no longer on the host.' }, 404)
  return reply({ thread: companionDetail(state, session), ...companionTurns(session, positive(url.searchParams.get('before'))) })
}
