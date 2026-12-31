/**
 * Host-privileged loopback HTTP endpoints behind Settings, Usage, triage, and
 * feedback.
 */

import type { HarnessState } from '@harness/engine'
import { isTurnActive } from '@harness/engine'
import { Database } from 'bun:sqlite'
import type { BuddiesBoardStoreOptions } from './buddies-board'
import { BuddiesBoardStore } from './buddies-board'
import { evaluateHostWarnings, formatHostTelemetrySummary, sampleHostTelemetry } from './host-telemetry'
import { buildSanitizedDiagnosticTrace, FEEDBACK_CATEGORIES, FeedbackStore, type FeedbackCategory } from './feedback'
import { conditionalCompressedJson } from './http-caching'
import { ReviewGuides } from './pr-review-guide'
import { PullRequestWatchStore } from './pull-request-watch'
import { readRepositoryBody } from './repository-commit'
import { EventLoopStallMonitor } from './runtime-resilience'
import { SearchGrants } from './host-search'
import { McpAppStore } from './mcp-apps'
import { OutsideAgents } from './outside-agents'
import { SharedThreadStore } from './shared-threads'
import { inspectStorage, runStorageMaintenance } from './storage-maintenance'
import { ThreadTagStore } from './thread-tags'
import { buildTriagePrompt, buildTriageQueue } from './triage'
import type { UsageLog } from './usage-turns'
import { NATIVE_CONSENT_SCOPES, NativeHistoryConsentStore, type NativeConsentScope } from './usage-consent'
import { computeHarnessWrapped, type WrappedPeriod } from './wrapped'

export const operationRoutes = new Set([
  '/api/feedback',
  '/api/host/health',
  '/api/storage',
  '/api/triage',
  '/api/usage/consent',
  '/api/usage/wrapped',
])

const headers = { 'cache-control': 'private, no-store', 'x-frame-options': 'DENY' }

export class OperationStores {
  private readonly db: Database
  readonly sharedThreads: SharedThreadStore
  readonly searchGrants: SearchGrants
  readonly outsideAgents: OutsideAgents
  readonly mcpApps: McpAppStore
  readonly consent: NativeHistoryConsentStore
  readonly threadTags: ThreadTagStore
  readonly feedback: FeedbackStore
  readonly pullRequestWatches: PullRequestWatchStore
  readonly reviewGuides: ReviewGuides
  readonly buddies: BuddiesBoardStore
  readonly eventLoop = new EventLoopStallMonitor()

  constructor(databasePath: string, options: { buddies?: BuddiesBoardStoreOptions } = {}) {
    this.db = new Database(databasePath)
    this.sharedThreads = new SharedThreadStore(this.db)
    this.searchGrants = new SearchGrants(this.db)
    this.outsideAgents = new OutsideAgents(this.db)
    this.mcpApps = new McpAppStore(this.db)
    this.consent = new NativeHistoryConsentStore(this.db)
    this.threadTags = new ThreadTagStore(this.db)
    this.feedback = new FeedbackStore(this.db)
    this.pullRequestWatches = new PullRequestWatchStore(this.db)
    this.reviewGuides = new ReviewGuides(this.db)
    this.buddies = new BuddiesBoardStore(this.db, options.buddies)
  }

  close() {
    this.eventLoop.stop()
    this.db.close()
  }
}

async function parseJson(request: Request): Promise<Record<string, unknown> | null> {
  if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') return null
  const raw = await readRepositoryBody(request, 256_000)
  if (raw === null) return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null
  }
  catch {
    return null
  }
}

export async function respondOperations(
  stores: OperationStores,
  state: HarnessState,
  databasePath: string,
  request: Request,
  url: URL,
  usage?: UsageLog,
): Promise<Response> {
  const json = (value: unknown, status = 200) => Response.json(value, { status, headers })

  if (url.pathname === '/api/storage') {
    if (request.method === 'GET') {
      return json({ storage: inspectStorage(databasePath, { countRows: false }) })
    }
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, POST' } })
    const body = await parseJson(request)
    if (!body) return json({ error: 'invalid' }, 400)
    // Compacting holds the database, and with it every reply that is still being written.
    if ([...state.sessions.values()].some(session => isTurnActive(session.state)))
      return json({ error: 'Wait for running threads to finish, then try again.' }, 409)
    const vacuum = body.vacuum === true
    const pruneDays = typeof body.pruneReceiptsOlderThanDays === 'number' && Number.isFinite(body.pruneReceiptsOlderThanDays)
      ? Math.floor(body.pruneReceiptsOlderThanDays)
      : undefined
    return json({ result: runStorageMaintenance(databasePath, { vacuum, pruneReceiptsOlderThanDays: pruneDays }) })
  }

  if (url.pathname === '/api/host/health') {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET' } })
    const sample = sampleHostTelemetry(process.cwd())
    const warnings = evaluateHostWarnings(sample)
    return conditionalCompressedJson(request, {
      telemetry: sample,
      summary: formatHostTelemetrySummary(sample),
      warnings,
      eventLoop: stores.eventLoop.snapshot(),
    }, { headers })
  }

  if (url.pathname === '/api/usage/consent') {
    if (request.method === 'GET') {
      return json({ consents: stores.consent.list() })
    }
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, POST' } })
    const body = await parseJson(request)
    if (!body || typeof body.provider !== 'string' || typeof body.scope !== 'string'
      || !(NATIVE_CONSENT_SCOPES as readonly string[]).includes(body.scope) || typeof body.granted !== 'boolean') {
      return json({ error: 'invalid' }, 400)
    }
    try {
      const record = stores.consent.setConsent(body.provider, body.scope as NativeConsentScope, body.granted)
      return json({ consent: record })
    }
    catch (error) {
      return json({ error: error instanceof Error ? error.message : 'invalid' }, 400)
    }
  }

  if (url.pathname === '/api/triage') {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET' } })
    const profileId = Number(url.searchParams.get('profile') ?? state.profiles.keys().next().value)
    if (!state.profiles.has(profileId)) return json({ error: 'missing-profile' }, 404)
    const includeIdle = url.searchParams.get('includeIdle') === '1'
    const exclude = Number(url.searchParams.get('exclude') ?? '0')
    const tagMap = stores.threadTags.all()
    const queue = buildTriageQueue(state, profileId, {
      tagsBySession: tagMap,
      includeIdle,
      excludeSessionId: exclude > 0 ? exclude : undefined,
    })
    return json({
      ...queue,
      prompt: buildTriagePrompt(queue.items, url.searchParams.get('focus') ?? undefined),
    })
  }

  if (url.pathname === '/api/usage/wrapped') {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET' } })
    const rawPeriod = url.searchParams.get('period') ?? '30d'
    const allowedPeriods: WrappedPeriod[] = ['7d', '30d', '90d', '365d', 'all']
    const period: WrappedPeriod = allowedPeriods.includes(rawPeriod as WrappedPeriod) ? rawPeriod as WrappedPeriod : '30d'
    const profileParam = url.searchParams.get('profile')
    const profileId = profileParam && Number(profileParam) > 0 ? Number(profileParam) : null
    if (!usage) return json({ error: 'Usage is not available.' }, 503)
    return json({ wrapped: computeHarnessWrapped(usage, state, { period, profileId, timeZone: url.searchParams.get('tz') }) })
  }

  if (url.pathname === '/api/feedback') {
    if (request.method === 'GET') {
      return json({ reports: stores.feedback.list() })
    }
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, POST' } })
    const body = await parseJson(request)
    if (!body) return json({ error: 'invalid' }, 400)
    if (body.action === 'resolve' && typeof body.id === 'string') {
      const resolved = stores.feedback.resolve(body.id)
      return json({ id: body.id, resolved }, resolved ? 200 : 404)
    }
    if (typeof body.summary !== 'string') return json({ error: 'invalid' }, 400)
    try {
      const includeDiagnostics = body.includeDiagnostics !== false
      const diagnostics = includeDiagnostics
        ? buildSanitizedDiagnosticTrace(state, typeof body.diagnosticNotes === 'string' ? body.diagnosticNotes : '')
        : null
      const category = typeof body.category === 'string' && (FEEDBACK_CATEGORIES as readonly string[]).includes(body.category)
        ? body.category as FeedbackCategory
        : 'other'
      const report = stores.feedback.submit({
        category,
        summary: body.summary,
        details: typeof body.details === 'string' ? body.details : '',
        sessionId: typeof body.sessionId === 'number' ? body.sessionId : null,
        diagnostics,
      })
      return json({ report }, 201)
    }
    catch (error) {
      return json({ error: error instanceof Error ? error.message : 'invalid' }, 400)
    }
  }

  return json({ error: 'not-found' }, 404)
}
