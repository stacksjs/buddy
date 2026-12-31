/**
 * Host-privileged HTTP routes for the Buddies Board & Overseer surface.
 *
 * Handles:
 *   - GET    /api/buddies/board
 *   - GET    /api/buddies/summary
 *   - GET    /api/buddies/stream
 *   - POST   /api/buddies/commits/sync
 *   - POST   /api/buddies/report
 *   - POST   /api/buddies/leave
 *   - DELETE /api/buddies/external/:id
 *   - GET    /api/buddies/notes
 *   - POST   /api/buddies/notes
 *   - DELETE /api/buddies/notes
 *   - DELETE /api/buddies/notes/:id
 *   - POST   /api/buddies/suggestions
 *   - DELETE /api/buddies/suggestions/:buddyId
 *   - POST   /api/buddies/suggestions/:buddyId/run
 *   - GET    /api/buddies/rules
 *   - POST   /api/buddies/rules
 *   - PATCH  /api/buddies/rules/:id
 *   - DELETE /api/buddies/rules/:id
 *   - GET    /api/buddies/workday
 *   - POST   /api/buddies/workday
 *   - DELETE /api/buddies/workday
 */

import type { HarnessState } from '@buddy/engine'
import type {
  BuddiesBoardStore,
  BuddiesSseHub,
  BuddySuggestionPayload,
  CreateStandingRulePayload,
  ExternalBuddyLeavePayload,
  ExternalBuddyReportPayload,
  OverseerLevel,
  OverseerNotePayload,
  UpdateStandingRulePayload,
  WorkdayProgressPayload,
} from './buddies-board'
import { parseNativeSessionId } from './buddies-board'
import { readRepositoryBody } from './repository-commit'

const HEADERS = { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY' }

export interface BuddiesHttpDeps {
  store: BuddiesBoardStore
  hub: BuddiesSseHub
  getState: () => HarnessState
  dispatchNativePrompt: (sessionId: number, prompt: string) => Promise<{
    ok: boolean
    status?: number
    error?: string
    turnId?: number
    queued?: boolean
    threadHref?: string
  }>
}

export function isBuddiesApiRoute(pathname: string): boolean {
  return pathname === '/api/buddies' || pathname.startsWith('/api/buddies/')
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: HEADERS })
}

async function parseJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  const contentType = request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
  if (contentType && contentType !== 'application/json')
    return null
  const raw = await readRepositoryBody(request, 512_000)
  if (raw === null) return null
  if (!raw.trim()) return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  }
  catch {
    return null
  }
}

function requestedProfileId(url: URL): number | null {
  const raw = url.searchParams.get('profile')
  if (!raw) return null
  const id = Number(raw)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

function decodeSegment(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw).trim()
    return decoded || null
  }
  catch {
    return null
  }
}

export async function respondBuddiesApi(
  deps: BuddiesHttpDeps,
  request: Request,
  url: URL,
): Promise<Response> {
  const { store, hub, getState, dispatchNativePrompt } = deps
  const method = request.method.toUpperCase()
  const pathname = url.pathname
  const profileId = requestedProfileId(url)

  const broadcastAll = () => {
    const current = getState()
    hub.broadcast(targetProfile => store.buildBoardState(current, { profileId: targetProfile }))
  }

  if (pathname === '/api/buddies/board') {
    if (method !== 'GET') return new Response(null, { status: 405, headers: { ...HEADERS, allow: 'GET' } })
    return json(store.buildBoardState(getState(), { profileId }))
  }

  if (pathname === '/api/buddies/summary') {
    if (method !== 'GET') return new Response(null, { status: 405, headers: { ...HEADERS, allow: 'GET' } })
    const board = store.buildBoardState(getState(), { profileId })
    return json({
      totals: board.totals,
      overseerNotesCount: board.overseerNotes.length,
      urgentNotesCount: board.overseerNotes.filter(note => note.level === 'urgent').length,
      serverTime: board.serverTime,
    })
  }

  if (pathname === '/api/buddies/commits/sync') {
    if (method !== 'POST') return new Response(null, { status: 405, headers: { ...HEADERS, allow: 'POST' } })
    const snapshot = await store.syncGitHubCommitsToday()
    if (snapshot) broadcastAll()
    const board = store.buildBoardState(getState(), { profileId })
    return json({
      ok: true,
      synced: Boolean(snapshot),
      snapshot,
      totals: board.totals,
      commitsByRepo: board.commitsByRepo,
    })
  }

  if (pathname === '/api/buddies/stream') {
    if (method !== 'GET') return new Response(null, { status: 405, headers: { ...HEADERS, allow: 'GET' } })
    const initial = store.buildBoardState(getState(), { profileId })
    return hub.createStreamResponse(initial, profileId, request.signal)
  }

  if (pathname === '/api/buddies/report') {
    if (method !== 'POST') return new Response(null, { status: 405, headers: { ...HEADERS, allow: 'POST' } })
    const body = await parseJsonObject(request)
    if (!body) return json({ ok: false, error: 'Invalid JSON report payload.' }, 400)
    try {
      const { buddy, event } = store.reportExternal(body as ExternalBuddyReportPayload, getState())
      broadcastAll()
      const board = store.buildBoardState(getState(), { profileId })
      return json({ ok: true, buddy, event, totals: board.totals })
    }
    catch (error) {
      return json({ ok: false, error: error instanceof Error ? error.message : 'Failed to record buddy report.' }, 400)
    }
  }

  if (pathname === '/api/buddies/leave') {
    if (method !== 'POST') return new Response(null, { status: 405, headers: { ...HEADERS, allow: 'POST' } })
    const body = await parseJsonObject(request)
    if (!body) return json({ ok: false, error: 'Invalid JSON leave payload.' }, 400)
    const { removed, event } = store.leaveExternal(body as ExternalBuddyLeavePayload, getState())
    broadcastAll()
    const board = store.buildBoardState(getState(), { profileId })
    return json({ ok: true, removed, event, totals: board.totals })
  }

  if (pathname.startsWith('/api/buddies/external/')) {
    if (method !== 'DELETE') return new Response(null, { status: 405, headers: { ...HEADERS, allow: 'DELETE' } })
    const id = decodeSegment(pathname.slice('/api/buddies/external/'.length))
    if (!id) return json({ ok: false, error: 'Buddy ID is required.' }, 400)
    const { removed, event } = store.leaveExternal({ buddyId: id }, getState())
    if (!removed) return json({ ok: false, error: `External buddy not found: ${id}` }, 404)
    broadcastAll()
    const board = store.buildBoardState(getState(), { profileId })
    return json({ ok: true, removed, event, totals: board.totals })
  }

  if (pathname === '/api/buddies/notes') {
    if (method === 'GET') {
      return json({ notes: store.listNotes() })
    }
    if (method === 'POST') {
      const body = await parseJsonObject(request)
      if (!body) return json({ ok: false, error: 'Invalid JSON note payload.' }, 400)
      const payload = body as unknown as OverseerNotePayload
      if (typeof payload.title !== 'string' || !payload.title.trim())
        return json({ ok: false, error: 'Note title is required.' }, 400)
      if (typeof payload.body !== 'string' || !payload.body.trim())
        return json({ ok: false, error: 'Note body is required.' }, 400)
      const note = store.addNote(payload)
      broadcastAll()
      return json({ ok: true, note, overseerNotes: store.listNotes() }, 201)
    }
    if (method === 'DELETE') {
      const rawLevel = url.searchParams.get('level')?.trim()
      const level: OverseerLevel | undefined = rawLevel === 'info' || rawLevel === 'warn' || rawLevel === 'urgent' || rawLevel === 'done'
        ? rawLevel
        : undefined
      const removedCount = store.clearNotes(level)
      broadcastAll()
      return json({ ok: true, removedCount, overseerNotes: store.listNotes() })
    }
    return new Response(null, { status: 405, headers: { ...HEADERS, allow: 'GET, POST, DELETE' } })
  }

  if (pathname.startsWith('/api/buddies/notes/')) {
    if (method !== 'DELETE') return new Response(null, { status: 405, headers: { ...HEADERS, allow: 'DELETE' } })
    const noteId = decodeSegment(pathname.slice('/api/buddies/notes/'.length))
    if (!noteId) return json({ ok: false, error: 'Note ID is required.' }, 400)
    const removed = store.removeNote(noteId)
    if (!removed) return json({ ok: false, error: `Overseer note not found: ${noteId}` }, 404)
    broadcastAll()
    return json({ ok: true, removed, overseerNotes: store.listNotes() })
  }

  if (pathname === '/api/buddies/suggestions') {
    if (method !== 'POST') return new Response(null, { status: 405, headers: { ...HEADERS, allow: 'POST' } })
    const body = await parseJsonObject(request)
    if (!body) return json({ ok: false, error: 'Invalid JSON suggestion payload.' }, 400)
    const payload = body as unknown as BuddySuggestionPayload
    if (typeof payload.summary !== 'string' || !payload.summary.trim())
      return json({ ok: false, error: 'Suggestion summary is required.' }, 400)
    if (typeof payload.prompt !== 'string' || !payload.prompt.trim())
      return json({ ok: false, error: 'Suggestion prompt is required.' }, 400)
    if (!payload.buddyId?.trim() && !payload.runId?.trim() && typeof payload.sessionId !== 'number' && !payload.app?.trim())
      return json({ ok: false, error: 'Target buddyId, sessionId, or app is required.' }, 400)

    try {
      const attached = store.attachSuggestion(getState(), payload)
      if (!attached) return json({ ok: false, error: 'Target buddy not found.' }, 404)
      broadcastAll()
      return json({ ok: true, buddy: attached.buddy, suggestion: attached.suggestion, event: attached.event }, 201)
    }
    catch (error) {
      return json({ ok: false, error: error instanceof Error ? error.message : 'Failed to attach suggestion.' }, 400)
    }
  }

  if (pathname.startsWith('/api/buddies/suggestions/')) {
    const tail = pathname.slice('/api/buddies/suggestions/'.length)
    if (tail.endsWith('/run')) {
      if (method !== 'POST') return new Response(null, { status: 405, headers: { ...HEADERS, allow: 'POST' } })
      const buddyId = decodeSegment(tail.slice(0, -'/run'.length))
      if (!buddyId) return json({ ok: false, error: 'Buddy ID is required.' }, 400)
      const sessionId = parseNativeSessionId(buddyId)
      if (sessionId === null)
        return json({ ok: false, error: 'Only native Buddy threads support 1-click prompt dispatch. Copy the prompt for external buddies.' }, 400)

      const body = await parseJsonObject(request)
      const stored = store.getSuggestion(buddyId)
      const prompt = (typeof body?.prompt === 'string' && body.prompt.trim())
        ? body.prompt.trim()
        : (stored?.prompt?.trim() ?? '')

      if (!prompt)
        return json({ ok: false, error: 'No suggestion prompt is attached to this Buddy thread.' }, 404)

      const result = await dispatchNativePrompt(sessionId, prompt)
      if (!result.ok)
        return json({ ok: false, error: result.error || 'Could not dispatch prompt to this Buddy thread.' }, result.status ?? 409)

      store.clearSuggestion(buddyId)
      broadcastAll()
      const board = store.buildBoardState(getState(), { profileId })
      return json({
        ok: true,
        buddyId,
        sessionId,
        turnId: result.turnId,
        queued: result.queued === true,
        threadHref: result.threadHref ?? `/s/${sessionId}`,
        board,
      })
    }

    if (method !== 'DELETE') return new Response(null, { status: 405, headers: { ...HEADERS, allow: 'DELETE' } })
    const buddyId = decodeSegment(tail)
    if (!buddyId) return json({ ok: false, error: 'Buddy ID is required.' }, 400)
    const cleared = store.clearSuggestion(buddyId)
    if (!cleared) return json({ ok: false, error: `No suggestion found for buddy: ${buddyId}` }, 404)
    broadcastAll()
    return json({ ok: true, buddyId, board: store.buildBoardState(getState(), { profileId }) })
  }

  if (pathname === '/api/buddies/rules') {
    if (method === 'GET') {
      return json({ rules: store.listRules() })
    }
    if (method === 'POST') {
      const body = await parseJsonObject(request)
      if (!body) return json({ ok: false, error: 'Invalid JSON rule payload.' }, 400)
      const payload = body as unknown as CreateStandingRulePayload
      if (typeof payload.text !== 'string' || !payload.text.trim())
        return json({ ok: false, error: 'Rule text is required.' }, 400)
      const rule = store.addRule(payload)
      broadcastAll()
      return json({ ok: true, rule, rules: store.listRules() }, 201)
    }
    return new Response(null, { status: 405, headers: { ...HEADERS, allow: 'GET, POST' } })
  }

  if (pathname.startsWith('/api/buddies/rules/')) {
    const ruleId = decodeSegment(pathname.slice('/api/buddies/rules/'.length))
    if (!ruleId) return json({ ok: false, error: 'Rule ID is required.' }, 400)

    if (method === 'PATCH') {
      const body = await parseJsonObject(request)
      if (!body) return json({ ok: false, error: 'Invalid JSON rule update payload.' }, 400)
      try {
        const updated = store.updateRule(ruleId, body as UpdateStandingRulePayload)
        if (!updated) return json({ ok: false, error: `Rule not found: ${ruleId}` }, 404)
        broadcastAll()
        return json({ ok: true, rule: updated, rules: store.listRules() })
      }
      catch (error) {
        return json({ ok: false, error: error instanceof Error ? error.message : 'Failed to update rule.' }, 400)
      }
    }

    if (method === 'DELETE') {
      const removed = store.removeRule(ruleId)
      if (!removed) return json({ ok: false, error: `Rule not found: ${ruleId}` }, 404)
      broadcastAll()
      return json({ ok: true, id: ruleId, rules: store.listRules() })
    }

    return new Response(null, { status: 405, headers: { ...HEADERS, allow: 'PATCH, DELETE' } })
  }

  if (pathname === '/api/buddies/workday') {
    if (method === 'GET') {
      return json({ workday: store.readWorkdayProgress() })
    }
    if (method === 'POST') {
      const body = await parseJsonObject(request)
      if (!body) return json({ ok: false, error: 'Invalid JSON workday payload.' }, 400)
      const payload = body as unknown as WorkdayProgressPayload
      if (!Array.isArray(payload.items) || payload.items.length === 0)
        return json({ ok: false, error: 'At least one workday item is required.' }, 400)
      try {
        const workday = store.saveWorkdayProgress(payload)
        broadcastAll()
        return json({ ok: true, workday }, 201)
      }
      catch (error) {
        return json({ ok: false, error: error instanceof Error ? error.message : 'Failed to save workday progress.' }, 400)
      }
    }
    if (method === 'DELETE') {
      const removed = store.clearWorkdayProgress()
      broadcastAll()
      return json({ ok: true, removed, workday: null })
    }
    return new Response(null, { status: 405, headers: { ...HEADERS, allow: 'GET, POST, DELETE' } })
  }

  return json({ ok: false, error: 'Not found.' }, 404)
}
