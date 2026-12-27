/**
 * Host-privileged loopback HTTP endpoints for managed policy inspection,
 * SQLite storage maintenance, scoped guest links, and settings export/import.
 */

import type { HarnessState } from '@harness/engine'
import { AcpAgentRegistry, type CustomAcpAgentEntry } from '@harness/drivers'
import { Database } from 'bun:sqlite'
import { SecretRequestStore, ThreadMetadataMutationStore, validateWorktreeHandoffInput, type ThreadMetadataAction } from './agent-self-mcp'
import { discoverBrowserProfiles } from './browser-profile-import'
import { collectFolderAttachment, prepareSecretMessage, suggestNextPrompts, type NextPromptContext } from './composer-enhancements'
import { renderAnnotatedImageSvg, summarizeImageAnnotations, validateImageAnnotations } from './composer-image-annotate'
import { evaluateContextBudget } from './context-budget'
import { loadCustomFrontend, resolveCustomFrontendAsset } from './custom-frontend'
import { craftUpdaterBridgeConfig, selectUpdateRelease, type DistributionTarget, type ReleaseChannel, type ReleaseManifest } from './desktop-updater'
import { parseEpubDocument } from './epub-reader'
import { planCombinedPullRequests, type CombinedPrRepoInput } from './forge-adapters'
import { cancelForgejoAutoMerge, enableForgejoAutoMerge, listGitLabPipelineJobs, retryFailedGitLabPipelineJobs, retryGitLabJob, type ForgejoMergeMethod } from './forge-ci-automerge'
import { evaluateHostWarnings, formatHostTelemetrySummary, sampleHostTelemetry } from './host-telemetry'
import { buildSanitizedDiagnosticTrace, FEEDBACK_CATEGORIES, FeedbackStore, type FeedbackCategory } from './feedback'
import { HomeWidgetStore } from './home-widgets'
import { GUEST_ACCESS_SCOPES, GuestAccessStore, isPrivateLanHost, validatePeerEnvironmentUrl, type GuestAccessScope } from './hosted-relay'
import { conditionalCompressedJson } from './http-caching'
import { uiCatalogFor } from './i18n-catalog'
import { JiraCloudClient } from './jira-issues'
import { LinearAccountStore } from './linear-accounts'
import { loadEffectivePolicy } from './managed-policy'
import { detectMcpAuthWarning } from './mcp-warning-auth'
import { MILESTONE_KINDS, MilestoneHub, type MilestoneKind } from './milestones'
import { renderNotebookPreview } from './notebook-preview'
import { discoverLocalDevPorts } from './port-scanner'
import { buildReviewGuideFromPatch, ReviewGuideStore } from './pr-review-guide'
import { evaluatePrWatchSnapshot, PrWatchStore, type PrWatchSnapshot, type PrWatchTrigger } from './pr-watch-and-recovery'
import { PreviewAuthVault, renderMarkdownFilePreview } from './preview-auth'
import { loadWorkspacePromptTemplates, renderPromptTemplate } from './prompt-templates'
import { readRepositoryBody } from './repository-commit'
import { EventLoopStallMonitor } from './runtime-resilience'
import { formatToolchainSummary, probeRuntimeToolchain } from './runtime-toolchain'
import { exportSettingsBundle, importSettingsBundle, localizedDesktopMenus, type EnvironmentScopedPreferences } from './settings-i18n'
import { inspectStorage, runStorageMaintenance } from './storage-maintenance'
import { aggregateProjectRepositories, summarizeSessionSubagents, type ProjectRepoStatusInput } from './subagents-and-multirepo'
import { cleanDictationTranscript, synthesizeThreadTitle } from './text-helpers'
import { normalizeQuestionTopic, resolveThreadMcpServers, resolveThreadSkills, ThreadCapabilitiesStore } from './thread-capabilities'
import { buildThreadExportBundle, renderThreadMarkdown, safeExportFilename, validateImportedThreadBundle } from './thread-export'
import { applySavedView, SavedViewStore, ThreadTagStore, type SavedViewFilter } from './thread-tags-and-views'
import { pickNextActionableThread, planBulkThreadActions, ThreadGroupStore, threadOpenHref, type BulkThreadAction } from './thread-workflows'
import { prepareReadAloudSegments, renderTableAsSvgImage } from './transcript-read-aloud'
import { buildTriagePrompt, buildTriageQueue } from './triage'
import type { UsageLog } from './usage-turns'
import { NATIVE_CONSENT_SCOPES, NativeHistoryConsentStore, type NativeConsentScope } from './usage-consent'
import { computeHarnessWrapped, type WrappedPeriod } from './wrapped'

export const operationRoutes = new Set([
  '/api/policy',
  '/api/storage',
  '/api/guest-links',
  '/api/settings/export',
  '/api/settings/import',
  '/api/acp/agents',
  '/api/forges/plan-combined-pr',
  '/api/desktop/update-check',
  '/api/locale/menus',
  '/api/composer/secrets',
  '/api/composer/attach-folder',
  '/api/composer/suggestions',
  '/api/host/health',
  '/api/usage/consent',
  '/api/thread-groups',
  '/api/threads/next',
  '/api/threads/bulk',
  '/api/preview/unlock',
  '/api/files/markdown-preview',
  '/api/transcript/read-aloud',
  '/api/transcript/table-image',
  '/api/threads/capabilities',
  '/api/jira/issues',
  '/api/forges/gitlab/ci',
  '/api/forges/forgejo/auto-merge',
  '/api/reviews/guide',
  '/api/files/notebook-preview',
  '/api/thread-tags',
  '/api/saved-views',
  '/api/triage',
  '/api/usage/wrapped',
  '/api/milestones',
  '/api/widgets',
  '/api/feedback',
  '/api/pr-watch',
  '/api/agent-tools/metadata',
  '/api/secrets/requests',
  '/api/composer/annotate-image',
  '/api/frontend/custom',
  '/api/files/epub-preview',
  '/api/linear/accounts',
  '/api/mcp/auth-warning',
  '/api/preview/browser-profiles',
  '/api/locale/strings',
  '/api/threads/subagents',
  '/api/projects/repositories-summary',
  '/api/text/prepare',
  '/api/host/toolchain',
  '/api/preview/ports',
  '/api/prompt-templates',
  '/api/prompt-templates/render',
  '/api/threads/context-budget',
  '/api/threads/export',
  '/api/threads/import',
])

const headers = { 'cache-control': 'private, no-store', 'x-frame-options': 'DENY' }

export class OperationStores {
  private readonly db: Database
  readonly guests: GuestAccessStore
  readonly consent: NativeHistoryConsentStore
  readonly threadGroups: ThreadGroupStore
  readonly threadCapabilities: ThreadCapabilitiesStore
  readonly reviewGuides: ReviewGuideStore
  readonly threadTags: ThreadTagStore
  readonly savedViews: SavedViewStore
  readonly widgets: HomeWidgetStore
  readonly feedback: FeedbackStore
  readonly prWatches: PrWatchStore
  readonly threadMetadata: ThreadMetadataMutationStore
  readonly linearAccounts: LinearAccountStore
  readonly secretRequests = new SecretRequestStore()
  readonly milestones = new MilestoneHub()
  readonly previewAuth = new PreviewAuthVault()
  readonly eventLoop = new EventLoopStallMonitor()

  constructor(databasePath: string) {
    this.db = new Database(databasePath)
    this.guests = new GuestAccessStore(this.db)
    this.consent = new NativeHistoryConsentStore(this.db)
    this.threadGroups = new ThreadGroupStore(this.db)
    this.threadCapabilities = new ThreadCapabilitiesStore(this.db)
    this.reviewGuides = new ReviewGuideStore(this.db)
    this.threadTags = new ThreadTagStore(this.db)
    this.savedViews = new SavedViewStore(this.db)
    this.widgets = new HomeWidgetStore(this.db)
    this.feedback = new FeedbackStore(this.db)
    this.prWatches = new PrWatchStore(this.db)
    this.threadMetadata = new ThreadMetadataMutationStore(this.db)
    this.linearAccounts = new LinearAccountStore(this.db)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS harness_custom_acp_agents (
        id TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `)
  }

  listAcpAgents(): CustomAcpAgentEntry[] {
    const rows = this.db.query<{ payload: string }, []>(
      'SELECT payload FROM harness_custom_acp_agents ORDER BY id',
    ).all()
    return AcpAgentRegistry.fromJSON(rows.map(row => JSON.parse(row.payload))).list()
  }

  saveAcpAgent(input: Partial<CustomAcpAgentEntry>): CustomAcpAgentEntry {
    const registry = new AcpAgentRegistry()
    const entry = registry.register(input)
    this.db.query(`INSERT INTO harness_custom_acp_agents (id, payload, updated_at)
      VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`)
      .run(entry.id, JSON.stringify(entry), Date.now())
    return entry
  }

  removeAcpAgent(id: string): boolean {
    return this.db.query('DELETE FROM harness_custom_acp_agents WHERE id = ?').run(id.trim().toLowerCase()).changes === 1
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

  if (url.pathname === '/api/policy') {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET' } })
    return json({ policy: loadEffectivePolicy() })
  }

  if (url.pathname === '/api/storage') {
    if (request.method === 'GET') {
      return json({ storage: inspectStorage(databasePath) })
    }
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, POST' } })
    const body = await parseJson(request)
    if (!body) return json({ error: 'invalid' }, 400)
    const vacuum = body.vacuum === true
    const pruneDays = typeof body.pruneReceiptsOlderThanDays === 'number' && Number.isFinite(body.pruneReceiptsOlderThanDays)
      ? Math.floor(body.pruneReceiptsOlderThanDays)
      : undefined
    return json({ result: runStorageMaintenance(databasePath, { vacuum, pruneReceiptsOlderThanDays: pruneDays }) })
  }

  if (url.pathname === '/api/guest-links') {
    const profileId = Number(url.searchParams.get('profile') ?? state.profiles.keys().next().value)
    if (!state.profiles.has(profileId)) return json({ error: 'missing-profile' }, 404)
    if (request.method === 'GET') {
      return json({
        profileId,
        grants: stores.guests.list(profileId),
        sharedThreads: stores.guests.listSharedThreads(profileId),
      })
    }
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, POST' } })
    const body = await parseJson(request)
    if (!body) return json({ error: 'invalid' }, 400)
    if (body.action === 'revoke-session') {
      if (typeof body.sessionId !== 'number' || !Number.isSafeInteger(body.sessionId) || body.sessionId <= 0) {
        return json({ error: 'invalid' }, 400)
      }
      return json({ sessionId: body.sessionId, ...stores.guests.revokeForSession(profileId, body.sessionId) })
    }
    if (body.action === 'issue') {
      const allowedScopes = new Set<string>(GUEST_ACCESS_SCOPES)
      const scopes = Array.isArray(body.scopes)
        ? body.scopes.filter((s): s is GuestAccessScope => typeof s === 'string' && allowedScopes.has(s))
        : []
      const label = typeof body.label === 'string' ? body.label : ''
      const ttlMs = typeof body.ttlMs === 'number' ? body.ttlMs : 3_600_000
      const sessionIds = Array.isArray(body.sessionIds)
        ? body.sessionIds.filter((id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0)
        : null
      try {
        return json(stores.guests.issue({ profileId, label, scopes, sessionIds, ttlMs }), 201)
      }
      catch (error) {
        return json({ error: error instanceof Error ? error.message : 'invalid' }, 400)
      }
    }
    if (body.action === 'revoke') {
      if (typeof body.id !== 'string') return json({ error: 'invalid' }, 400)
      const revoked = stores.guests.revoke(profileId, body.id)
      return json({ id: body.id, revoked }, revoked ? 200 : 404)
    }
    return json({ error: 'invalid' }, 400)
  }

  if (url.pathname === '/api/settings/export') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })
    const body = await parseJson(request)
    if (!body) return json({ error: 'invalid' }, 400)
    const prefs = (body.preferences ?? {}) as EnvironmentScopedPreferences
    const overrides = (body.environmentOverrides ?? {}) as Record<string, Partial<EnvironmentScopedPreferences>>
    return json({ bundle: exportSettingsBundle(prefs, overrides) })
  }

  if (url.pathname === '/api/settings/import') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })
    const raw = await readRepositoryBody(request, 256_000)
    if (raw === null) return json({ error: 'invalid' }, 400)
    const result = importSettingsBundle(raw)
    return json(result, result.ok ? 200 : 400)
  }

  if (url.pathname === '/api/acp/agents') {
    if (request.method === 'GET') {
      return json({ agents: stores.listAcpAgents() })
    }
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, POST' } })
    const body = await parseJson(request)
    if (!body) return json({ error: 'invalid' }, 400)
    if (body.action === 'register') {
      try {
        const agent = stores.saveAcpAgent(body as Partial<CustomAcpAgentEntry>)
        return json({ agent }, 201)
      }
      catch (error) {
        return json({ error: error instanceof Error ? error.message : 'invalid' }, 400)
      }
    }
    if (body.action === 'remove') {
      if (typeof body.id !== 'string') return json({ error: 'invalid' }, 400)
      const removed = stores.removeAcpAgent(body.id)
      return json({ id: body.id, removed }, removed ? 200 : 404)
    }
    return json({ error: 'invalid' }, 400)
  }

  if (url.pathname === '/api/forges/plan-combined-pr') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })
    const body = await parseJson(request)
    if (!body || !Array.isArray(body.repositories) || typeof body.title !== 'string') return json({ error: 'invalid' }, 400)
    const plan = planCombinedPullRequests(
      body.repositories as CombinedPrRepoInput[],
      body.title,
      typeof body.issueReference === 'string' ? body.issueReference : undefined,
    )
    return json({ plan })
  }

  if (url.pathname === '/api/desktop/update-check') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })
    const body = await parseJson(request)
    if (!body || typeof body.currentVersion !== 'string') return json({ error: 'invalid' }, 400)
    const channel: ReleaseChannel = body.channel === 'beta' ? 'beta' : 'stable'
    const target = (typeof body.target === 'string' ? body.target : `${process.platform}-${process.arch}`) as DistributionTarget
    const releases = Array.isArray(body.releases) ? body.releases as ReleaseManifest[] : []
    return json({
      bridge: craftUpdaterBridgeConfig({ currentVersion: body.currentVersion, channel }),
      result: selectUpdateRelease({ currentVersion: body.currentVersion, channel, target, releases }),
    })
  }

  if (url.pathname === '/api/locale/menus') {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET' } })
    const locale = url.searchParams.get('locale')
    return json({ menus: localizedDesktopMenus(locale) })
  }

  if (url.pathname === '/api/composer/secrets') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })
    const body = await parseJson(request)
    if (!body || typeof body.prompt !== 'string') return json({ error: 'invalid' }, 400)
    const prepared = await prepareSecretMessage(body.prompt)
    // Never return resolved secret values over HTTP; report redacted stored text + missing refs.
    return json({
      storedPrompt: prepared.storedPrompt,
      secretLabels: prepared.secretLabels,
      missing: prepared.missing.map(ref => ({ kind: ref.kind, provider: ref.provider, raw: ref.raw })),
      ready: prepared.missing.length === 0,
    })
  }

  if (url.pathname === '/api/composer/attach-folder') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })
    const body = await parseJson(request)
    const workspaceId = Number(body?.workspaceId)
    const workspace = state.workspaces.get(workspaceId)
    if (!workspace || !workspace.trusted) return json({ error: 'untrusted-workspace' }, 403)
    const folder = typeof body?.folder === 'string' ? body.folder : '.'
    try {
      const attachment = collectFolderAttachment(workspace.path, folder)
      return json({ attachment })
    }
    catch (error) {
      return json({ error: error instanceof Error ? error.message : 'invalid' }, 400)
    }
  }

  if (url.pathname === '/api/composer/suggestions') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })
    const body = await parseJson(request)
    if (!body) return json({ error: 'invalid' }, 400)
    const context: NextPromptContext = {
      lastTurnAuthor: body.lastTurnAuthor === 'human' ? 'human' : 'system',
      changedFilesCount: typeof body.changedFilesCount === 'number' ? body.changedFilesCount : 0,
      lastTurnFailed: body.lastTurnFailed === true,
      hasOpenPullRequest: body.hasOpenPullRequest === true,
      mentionsTests: body.mentionsTests === true,
    }
    return json({ suggestions: suggestNextPrompts(context) })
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

  if (url.pathname === '/api/thread-groups') {
    const profileId = Number(url.searchParams.get('profile') ?? state.profiles.keys().next().value)
    if (!state.profiles.has(profileId)) return json({ error: 'missing-profile' }, 404)
    if (request.method === 'GET') return json({ profileId, groups: stores.threadGroups.list(profileId) })
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, POST' } })
    const body = await parseJson(request)
    if (!body) return json({ error: 'invalid' }, 400)
    if (body.action === 'create') {
      if (typeof body.name !== 'string') return json({ error: 'invalid' }, 400)
      const sessionIds = Array.isArray(body.sessionIds) ? body.sessionIds.filter((n): n is number => typeof n === 'number') : []
      try {
        const group = stores.threadGroups.create(profileId, body.name, typeof body.color === 'string' ? body.color : null, sessionIds)
        return json({ group }, 201)
      }
      catch (error) {
        return json({ error: error instanceof Error ? error.message : 'invalid' }, 400)
      }
    }
    if (body.action === 'member') {
      if (typeof body.groupId !== 'string' || typeof body.sessionId !== 'number' || typeof body.included !== 'boolean')
        return json({ error: 'invalid' }, 400)
      const group = stores.threadGroups.setMember(profileId, body.groupId, body.sessionId, body.included)
      return group ? json({ group }) : json({ error: 'missing' }, 404)
    }
    if (body.action === 'remove') {
      if (typeof body.groupId !== 'string') return json({ error: 'invalid' }, 400)
      const removed = stores.threadGroups.remove(profileId, body.groupId)
      return json({ groupId: body.groupId, removed }, removed ? 200 : 404)
    }
    return json({ error: 'invalid' }, 400)
  }

  if (url.pathname === '/api/threads/next') {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET' } })
    const profileId = Number(url.searchParams.get('profile') ?? state.profiles.keys().next().value)
    const currentId = Number(url.searchParams.get('current') ?? '0')
    const standalone = url.searchParams.get('standalone') === '1'
    const openAtLastMessage = url.searchParams.get('anchor') !== 'top'
    if (!state.profiles.has(profileId)) return json({ error: 'missing-profile' }, 404)
    const next = pickNextActionableThread(state, profileId, currentId)
    if (!next) return json({ next: null })
    const session = state.sessions.get(next.sessionId)
    return json({
      next: {
        ...next,
        href: session ? threadOpenHref(session, { openAtLastMessage, standalone }) : next.href,
      },
    })
  }

  if (url.pathname === '/api/threads/bulk') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })
    const profileId = Number(url.searchParams.get('profile') ?? state.profiles.keys().next().value)
    if (!state.profiles.has(profileId)) return json({ error: 'missing-profile' }, 404)
    const body = await parseJson(request)
    if (!body || !Array.isArray(body.sessionIds) || typeof body.action !== 'string') return json({ error: 'invalid' }, 400)
    try {
      const plan = planBulkThreadActions(
        state,
        profileId,
        body.sessionIds.filter((id): id is number => typeof id === 'number'),
        body.action as BulkThreadAction,
      )
      return json({ plan })
    }
    catch (error) {
      return json({ error: error instanceof Error ? error.message : 'invalid' }, 400)
    }
  }

  if (url.pathname === '/api/preview/unlock') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })
    const body = await parseJson(request)
    if (!body || typeof body.url !== 'string') return json({ error: 'invalid' }, 400)
    try {
      if (body.action === 'lock') {
        return json({ locked: stores.previewAuth.lock(body.url) })
      }
      if (typeof body.token === 'string') {
        const origin = stores.previewAuth.unlockBearer(body.url, body.token)
        return json({ unlocked: true, origin })
      }
      if (typeof body.username === 'string' && typeof body.password === 'string') {
        const origin = stores.previewAuth.unlockBasic(body.url, body.username, body.password)
        return json({ unlocked: true, origin })
      }
      return json({ error: 'invalid' }, 400)
    }
    catch (error) {
      return json({ error: error instanceof Error ? error.message : 'invalid' }, 400)
    }
  }

  if (url.pathname === '/api/files/markdown-preview') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })
    const body = await parseJson(request)
    if (!body || typeof body.path !== 'string' || typeof body.content !== 'string') return json({ error: 'invalid' }, 400)
    return json(renderMarkdownFilePreview(body.path, body.content))
  }

  if (url.pathname === '/api/transcript/read-aloud') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })
    const body = await parseJson(request)
    if (!body || typeof body.markdown !== 'string') return json({ error: 'invalid' }, 400)
    return json({ segments: prepareReadAloudSegments(body.markdown) })
  }

  if (url.pathname === '/api/transcript/table-image') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })
    const body = await parseJson(request)
    if (!body || !Array.isArray(body.rows)) return json({ error: 'invalid' }, 400)
    const svg = renderTableAsSvgImage(body.rows as string[][], {
      theme: body.theme === 'dark' ? 'dark' : 'light',
      aligns: Array.isArray(body.aligns) ? body.aligns as string[] : undefined,
    })
    return json({ mimeType: 'image/svg+xml', svg })
  }

  if (url.pathname === '/api/threads/capabilities') {
    const sessionId = Number(url.searchParams.get('session') ?? '0')
    if (!Number.isSafeInteger(sessionId) || sessionId <= 0 || !state.sessions.has(sessionId)) {
      return json({ error: 'missing-session' }, 404)
    }
    if (request.method === 'GET') {
      const override = stores.threadCapabilities.get(sessionId)
      const session = state.sessions.get(sessionId)!
      const workspace = state.workspaces.get(session.workspaceId)
      const profile = workspace ? state.profiles.get(workspace.profileId) : undefined
      const mcpServers = resolveThreadMcpServers(profile?.mcpServers ?? [], override)
      const availableSkills = url.searchParams.getAll('skill')
      const skills = resolveThreadSkills(availableSkills, override)
      return json({ override, mcpServers, skills })
    }
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, POST' } })
    const body = await parseJson(request)
    if (!body) return json({ error: 'invalid' }, 400)
    if (body.action === 'clear') {
      return json({ cleared: stores.threadCapabilities.clear(sessionId) })
    }
    const override = stores.threadCapabilities.set(sessionId, {
      enabledMcpServers: Array.isArray(body.enabledMcpServers) ? body.enabledMcpServers as string[] : undefined,
      disabledMcpServers: Array.isArray(body.disabledMcpServers) ? body.disabledMcpServers as string[] : undefined,
      enabledSkills: Array.isArray(body.enabledSkills) ? body.enabledSkills as string[] : undefined,
      disabledSkills: Array.isArray(body.disabledSkills) ? body.disabledSkills as string[] : undefined,
    })
    return json({ override, topicExample: normalizeQuestionTopic({ topic: typeof body.topic === 'string' ? body.topic : undefined }) })
  }

  if (url.pathname === '/api/jira/issues') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })
    const body = await parseJson(request)
    if (!body || typeof body.siteUrl !== 'string' || typeof body.email !== 'string' || typeof body.apiToken !== 'string') {
      return json({ error: 'invalid' }, 400)
    }
    try {
      const client = new JiraCloudClient({
        siteUrl: body.siteUrl,
        email: body.email,
        apiToken: body.apiToken,
      })
      const action = typeof body.action === 'string' ? body.action : 'search'
      if (action === 'search') {
        const result = await client.searchIssues({
          jql: typeof body.jql === 'string' ? body.jql : undefined,
          maxResults: typeof body.maxResults === 'number' ? body.maxResults : undefined,
          nextPageToken: typeof body.nextPageToken === 'string' ? body.nextPageToken : undefined,
        })
        return json(result)
      }
      if (action === 'get' && typeof body.issueKey === 'string') {
        return json({ issue: await client.getIssue(body.issueKey) })
      }
      if (action === 'transitions' && typeof body.issueKey === 'string') {
        return json({ transitions: await client.listTransitions(body.issueKey) })
      }
      if (action === 'transition' && typeof body.issueKey === 'string' && typeof body.transitionId === 'string') {
        await client.transitionIssue(body.issueKey, body.transitionId)
        return json({ transitioned: true })
      }
      if (action === 'comment' && typeof body.issueKey === 'string' && typeof body.comment === 'string') {
        return json({ comment: await client.addComment(body.issueKey, body.comment) }, 201)
      }
      if (action === 'create' && typeof body.projectKey === 'string' && typeof body.summary === 'string') {
        const created = await client.createIssue({
          projectKey: body.projectKey,
          summary: body.summary,
          description: typeof body.description === 'string' ? body.description : undefined,
          issueType: typeof body.issueType === 'string' ? body.issueType : undefined,
          labels: Array.isArray(body.labels) ? body.labels.filter((l): l is string => typeof l === 'string') : undefined,
        })
        return json({ issue: created }, 201)
      }
      return json({ error: 'invalid' }, 400)
    }
    catch (error) {
      return json({ error: error instanceof Error ? error.message : 'jira-error' }, 400)
    }
  }

  if (url.pathname === '/api/forges/gitlab/ci') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })
    const body = await parseJson(request)
    if (!body || typeof body.projectPath !== 'string' || typeof body.token !== 'string') {
      return json({ error: 'invalid' }, 400)
    }
    const config = {
      host: typeof body.host === 'string' ? body.host : undefined,
      projectPath: body.projectPath,
      token: body.token,
    }
    try {
      if (body.action === 'list-jobs' && typeof body.pipelineId === 'number') {
        return json({ jobs: await listGitLabPipelineJobs(config, body.pipelineId) })
      }
      if (body.action === 'retry-job' && typeof body.jobId === 'number') {
        return json({ job: await retryGitLabJob(config, body.jobId) })
      }
      if (body.action === 'retry-failed' && typeof body.pipelineId === 'number') {
        return json({ jobs: await retryFailedGitLabPipelineJobs(config, body.pipelineId) })
      }
      return json({ error: 'invalid' }, 400)
    }
    catch (error) {
      return json({ error: error instanceof Error ? error.message : 'gitlab-ci-error' }, 400)
    }
  }

  if (url.pathname === '/api/forges/forgejo/auto-merge') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })
    const body = await parseJson(request)
    if (!body || typeof body.baseUrl !== 'string' || typeof body.owner !== 'string'
      || typeof body.repo !== 'string' || typeof body.token !== 'string' || typeof body.prNumber !== 'number') {
      return json({ error: 'invalid' }, 400)
    }
    const config = {
      baseUrl: body.baseUrl,
      owner: body.owner,
      repo: body.repo,
      token: body.token,
    }
    try {
      if (body.action === 'cancel') {
        return json(await cancelForgejoAutoMerge(config, body.prNumber))
      }
      return json(await enableForgejoAutoMerge(config, body.prNumber, {
        method: typeof body.method === 'string' ? body.method as ForgejoMergeMethod : undefined,
        deleteBranchAfterMerge: typeof body.deleteBranchAfterMerge === 'boolean' ? body.deleteBranchAfterMerge : undefined,
      }))
    }
    catch (error) {
      return json({ error: error instanceof Error ? error.message : 'forgejo-error' }, 400)
    }
  }

  if (url.pathname === '/api/reviews/guide') {
    if (request.method === 'GET') {
      const key = url.searchParams.get('key')?.trim() ?? ''
      if (!key) return json({ error: 'invalid' }, 400)
      return json({ guide: stores.reviewGuides.get(key) })
    }
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, POST' } })
    const body = await parseJson(request)
    if (!body || typeof body.key !== 'string') return json({ error: 'invalid' }, 400)
    if (body.action === 'remove') {
      return json({ removed: stores.reviewGuides.remove(body.key) })
    }
    if (typeof body.patch !== 'string') return json({ error: 'invalid' }, 400)
    const guide = buildReviewGuideFromPatch({
      key: body.key,
      title: typeof body.title === 'string' ? body.title : 'Review Guide',
      patch: body.patch,
    })
    stores.reviewGuides.save(guide)
    return json({ guide }, 201)
  }

  if (url.pathname === '/api/files/notebook-preview') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })
    const body = await parseJson(request)
    if (!body || typeof body.content !== 'string') return json({ error: 'invalid' }, 400)
    return json(renderNotebookPreview(body.content))
  }

  if (url.pathname === '/api/thread-tags') {
    const sessionId = Number(url.searchParams.get('session') ?? '0')
    if (!Number.isSafeInteger(sessionId) || sessionId <= 0 || !state.sessions.has(sessionId)) {
      return json({ error: 'missing-session' }, 404)
    }
    if (request.method === 'GET') {
      return json({ sessionId, tags: stores.threadTags.list(sessionId) })
    }
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, POST' } })
    const body = await parseJson(request)
    if (!body) return json({ error: 'invalid' }, 400)
    try {
      if (body.action === 'add' && typeof body.tag === 'string') {
        return json({ sessionId, tags: stores.threadTags.add(sessionId, body.tag) })
      }
      if (body.action === 'remove' && typeof body.tag === 'string') {
        return json({ sessionId, tags: stores.threadTags.remove(sessionId, body.tag) })
      }
      if (Array.isArray(body.tags)) {
        return json({ sessionId, tags: stores.threadTags.set(sessionId, body.tags) })
      }
      return json({ error: 'invalid' }, 400)
    }
    catch (error) {
      return json({ error: error instanceof Error ? error.message : 'invalid' }, 400)
    }
  }

  if (url.pathname === '/api/saved-views') {
    const profileId = Number(url.searchParams.get('profile') ?? state.profiles.keys().next().value)
    if (!state.profiles.has(profileId)) return json({ error: 'missing-profile' }, 404)
    if (request.method === 'GET') {
      const views = stores.savedViews.list(profileId)
      const viewId = url.searchParams.get('view')
      if (!viewId) return json({ profileId, views })
      const selected = views.find(v => v.id === viewId)
      if (!selected) return json({ error: 'missing-view' }, 404)
      const sessionIds = [...state.sessions.keys()]
      const tagMap = stores.threadTags.mapForProfile(sessionIds)
      const groupSessions = selected.filter.groupId
        ? new Set(stores.threadGroups.list(profileId).find(g => g.id === selected.filter.groupId)?.sessionIds ?? [])
        : undefined
      const sessions = applySavedView(state, profileId, selected.filter, tagMap, groupSessions)
      return json({ profileId, view: selected, sessionIds: sessions.map(s => s.id) })
    }
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, POST' } })
    const body = await parseJson(request)
    if (!body) return json({ error: 'invalid' }, 400)
    try {
      if (body.action === 'remove' && typeof body.id === 'string') {
        const removed = stores.savedViews.remove(profileId, body.id)
        return json({ id: body.id, removed }, removed ? 200 : 404)
      }
      if (typeof body.name === 'string') {
        const filter = (body.filter && typeof body.filter === 'object' ? body.filter : {}) as SavedViewFilter
        const view = stores.savedViews.save(profileId, {
          id: typeof body.id === 'string' ? body.id : undefined,
          name: body.name,
          filter,
        })
        return json({ view }, 201)
      }
      return json({ error: 'invalid' }, 400)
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
    const tagMap = stores.threadTags.mapForProfile([...state.sessions.keys()])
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

  if (url.pathname === '/api/milestones') {
    if (request.method === 'GET') {
      const since = Number(url.searchParams.get('since') ?? '0')
      const profileId = Number(url.searchParams.get('profile') ?? '0')
      const limit = Number(url.searchParams.get('limit') ?? '50')
      return json(stores.milestones.since(Number.isFinite(since) ? since : 0, {
        profileId: profileId > 0 ? profileId : undefined,
        limit: Number.isFinite(limit) ? limit : 50,
      }))
    }
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, POST' } })
    const body = await parseJson(request)
    if (!body || typeof body.kind !== 'string' || !(MILESTONE_KINDS as readonly string[]).includes(body.kind)
      || typeof body.summary !== 'string') {
      return json({ error: 'invalid' }, 400)
    }
    const profileId = typeof body.profileId === 'number' && body.profileId > 0
      ? body.profileId
      : (state.profiles.keys().next().value ?? 1)
    const event = stores.milestones.publish({
      kind: body.kind as MilestoneKind,
      profileId,
      sessionId: typeof body.sessionId === 'number' ? body.sessionId : undefined,
      summary: body.summary,
      actor: {
        type: body.actorType === 'user' || body.actorType === 'agent' || body.actorType === 'guest' ? body.actorType : 'system',
        label: typeof body.actorLabel === 'string' ? body.actorLabel : undefined,
      },
      dedupeKey: typeof body.dedupeKey === 'string' ? body.dedupeKey : undefined,
    })
    return json({ event, deduplicated: event === null }, event ? 201 : 200)
  }

  if (url.pathname === '/api/widgets') {
    const profileId = Number(url.searchParams.get('profile') ?? state.profiles.keys().next().value)
    if (!state.profiles.has(profileId)) return json({ error: 'missing-profile' }, 404)
    if (request.method === 'GET') {
      return json({ profileId, widgets: stores.widgets.list(profileId) })
    }
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, POST' } })
    const body = await parseJson(request)
    if (!body) return json({ error: 'invalid' }, 400)
    try {
      if (body.action === 'remove' && typeof body.id === 'string') {
        const removed = stores.widgets.remove(profileId, body.id)
        return json({ id: body.id, removed }, removed ? 200 : 404)
      }
      if (typeof body.title === 'string') {
        const widget = stores.widgets.upsert(profileId, {
          id: typeof body.id === 'string' ? body.id : undefined,
          title: body.title,
          sessionId: typeof body.sessionId === 'number' ? body.sessionId : null,
          elements: body.elements,
        })
        return json({ widget }, 201)
      }
      return json({ error: 'invalid' }, 400)
    }
    catch (error) {
      return json({ error: error instanceof Error ? error.message : 'invalid' }, 400)
    }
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

  if (url.pathname === '/api/pr-watch') {
    if (request.method === 'GET') {
      const sessionId = Number(url.searchParams.get('session') ?? '0')
      return json({ watches: stores.prWatches.list(sessionId > 0 ? sessionId : undefined) })
    }
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, POST' } })
    const body = await parseJson(request)
    if (!body) return json({ error: 'invalid' }, 400)
    try {
      if (body.action === 'remove' && typeof body.id === 'string') {
        return json({ removed: stores.prWatches.remove(body.id) })
      }
      if (body.action === 'evaluate' && typeof body.id === 'string' && body.snapshot && typeof body.snapshot === 'object') {
        const rule = stores.prWatches.list().find(w => w.id === body.id)
        if (!rule) return json({ error: 'missing' }, 404)
        const decision = evaluatePrWatchSnapshot(rule, body.snapshot as PrWatchSnapshot)
        if (decision.shouldWake) {
          stores.prWatches.recordWake(rule.id, decision.digest)
        }
        return json({ decision })
      }
      if (typeof body.sessionId === 'number' && typeof body.repository === 'string' && typeof body.prNumber === 'number' && Array.isArray(body.triggers)) {
        const watch = stores.prWatches.upsert({
          sessionId: body.sessionId,
          repository: body.repository,
          prNumber: body.prNumber,
          triggers: body.triggers as PrWatchTrigger[],
          enabled: typeof body.enabled === 'boolean' ? body.enabled : true,
        })
        return json({ watch }, 201)
      }
      return json({ error: 'invalid' }, 400)
    }
    catch (error) {
      return json({ error: error instanceof Error ? error.message : 'invalid' }, 400)
    }
  }

  if (url.pathname === '/api/agent-tools/metadata') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })
    const body = await parseJson(request)
    if (!body) return json({ error: 'invalid' }, 400)
    try {
      if (body.tool === 'worktree-handoff' && typeof body.branch === 'string') {
        return json({
          handoff: validateWorktreeHandoffInput({
            branch: body.branch,
            baseRef: typeof body.baseRef === 'string' ? body.baseRef : undefined,
            startFromOrigin: body.startFromOrigin === true,
            runSetupScript: body.runSetupScript !== false,
          }),
        })
      }
      if (typeof body.clientRequestId === 'string' && typeof body.sessionId === 'number'
        && (body.action === 'rename' || body.action === 'regenerate_title')) {
        const result = stores.threadMetadata.apply({
          clientRequestId: body.clientRequestId,
          sessionId: body.sessionId,
          action: body.action as ThreadMetadataAction,
          title: typeof body.title === 'string' ? body.title : undefined,
          fallbackTitle: typeof body.fallbackTitle === 'string' ? body.fallbackTitle : undefined,
        })
        return json({ result })
      }
      return json({ error: 'invalid' }, 400)
    }
    catch (error) {
      return json({ error: error instanceof Error ? error.message : 'invalid' }, 400)
    }
  }

  if (url.pathname === '/api/secrets/requests') {
    if (request.method === 'GET') {
      const id = url.searchParams.get('id') ?? ''
      const descriptor = stores.secretRequests.get(id)
      return descriptor ? json({ request: descriptor }) : json({ error: 'missing' }, 404)
    }
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, POST' } })
    const body = await parseJson(request)
    if (!body) return json({ error: 'invalid' }, 400)
    try {
      if (body.action === 'create' && typeof body.sessionId === 'number' && typeof body.name === 'string') {
        const created = stores.secretRequests.create({
          sessionId: body.sessionId,
          name: body.name,
          reason: typeof body.reason === 'string' ? body.reason : undefined,
        })
        return json({ request: created }, 201)
      }
      if (body.action === 'fulfill' && typeof body.id === 'string' && typeof body.value === 'string') {
        // Never echo back the secret value over HTTP.
        const updated = stores.secretRequests.fulfill(body.id, body.value)
        return json({ request: updated })
      }
      return json({ error: 'invalid' }, 400)
    }
    catch (error) {
      return json({ error: error instanceof Error ? error.message : 'invalid' }, 400)
    }
  }

  if (url.pathname === '/api/composer/annotate-image') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })
    const body = await parseJson(request)
    if (!body || typeof body.width !== 'number' || typeof body.height !== 'number') {
      return json({ error: 'invalid' }, 400)
    }
    try {
      const annotations = validateImageAnnotations(body.width, body.height, body.annotations)
      const svg = renderAnnotatedImageSvg({
        width: body.width,
        height: body.height,
        baseImageDataUrl: typeof body.baseImageDataUrl === 'string' ? body.baseImageDataUrl : undefined,
        annotations,
      })
      return json({
        mimeType: 'image/svg+xml',
        svg,
        summary: summarizeImageAnnotations(annotations),
        count: annotations.length,
      })
    }
    catch (error) {
      return json({ error: error instanceof Error ? error.message : 'invalid' }, 400)
    }
  }

  if (url.pathname === '/api/frontend/custom') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })
    const body = await parseJson(request)
    if (!body || typeof body.directory !== 'string') return json({ error: 'invalid' }, 400)
    try {
      const loaded = loadCustomFrontend(body.directory)
      const assetPath = typeof body.asset === 'string' ? body.asset : '/'
      const resolved = resolveCustomFrontendAsset(loaded, assetPath)
      return json({
        manifest: loaded.manifest,
        resolvedAsset: resolved ? { contentType: resolved.contentType, found: true } : { found: false },
      })
    }
    catch (error) {
      return json({ error: error instanceof Error ? error.message : 'invalid' }, 400)
    }
  }

  if (url.pathname === '/api/files/epub-preview') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })
    const body = await parseJson(request)
    if (!body || typeof body.base64 !== 'string') return json({ error: 'invalid' }, 400)
    try {
      const bytes = Buffer.from(body.base64, 'base64')
      const epub = parseEpubDocument(bytes)
      return json({ epub })
    }
    catch (error) {
      return json({ error: error instanceof Error ? error.message : 'invalid' }, 400)
    }
  }

  if (url.pathname === '/api/linear/accounts') {
    const profileId = Number(url.searchParams.get('profile') ?? state.profiles.keys().next().value)
    if (!state.profiles.has(profileId)) return json({ error: 'missing-profile' }, 404)
    if (request.method === 'GET') {
      const teamKey = url.searchParams.get('team')
      return json({
        profileId,
        accounts: stores.linearAccounts.list(profileId),
        ...(teamKey ? { resolved: stores.linearAccounts.resolveForTeam(profileId, teamKey) } : {}),
      })
    }
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, POST' } })
    const body = await parseJson(request)
    if (!body) return json({ error: 'invalid' }, 400)
    try {
      if (body.action === 'remove' && typeof body.id === 'string') {
        const removed = stores.linearAccounts.remove(profileId, body.id)
        return json({ id: body.id, removed }, removed ? 200 : 404)
      }
      if (typeof body.label === 'string' && typeof body.workspaceSlug === 'string' && typeof body.tokenRef === 'string') {
        const account = stores.linearAccounts.upsert(profileId, {
          id: typeof body.id === 'string' ? body.id : undefined,
          label: body.label,
          workspaceSlug: body.workspaceSlug,
          teamKeys: Array.isArray(body.teamKeys) ? body.teamKeys.filter((k): k is string => typeof k === 'string') : [],
          defaultTeamKey: typeof body.defaultTeamKey === 'string' ? body.defaultTeamKey : null,
          tokenRef: body.tokenRef,
          isDefault: body.isDefault === true,
        })
        return json({ account }, 201)
      }
      return json({ error: 'invalid' }, 400)
    }
    catch (error) {
      return json({ error: error instanceof Error ? error.message : 'invalid' }, 400)
    }
  }

  if (url.pathname === '/api/mcp/auth-warning') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })
    const body = await parseJson(request)
    if (!body || typeof body.serverName !== 'string' || typeof body.diagnosticText !== 'string') {
      return json({ error: 'invalid' }, 400)
    }
    const warning = detectMcpAuthWarning(body.serverName, body.diagnosticText, {
      hasOAuthConfig: body.hasOAuthConfig !== false,
    })
    return json({ warning })
  }

  if (url.pathname === '/api/preview/browser-profiles') {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET' } })
    return json({ sources: discoverBrowserProfiles() })
  }

  if (url.pathname === '/api/locale/strings') {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET' } })
    return conditionalCompressedJson(request, uiCatalogFor(url.searchParams.get('locale')), { headers })
  }

  if (url.pathname === '/api/threads/subagents') {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET' } })
    const sessionId = Number(url.searchParams.get('session') ?? '0')
    const session = state.sessions.get(sessionId)
    if (!session) return json({ error: 'missing-session' }, 404)
    return json({ subagents: summarizeSessionSubagents(session) })
  }

  if (url.pathname === '/api/projects/repositories-summary') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })
    const body = await parseJson(request)
    if (!body || !Array.isArray(body.repositories)) return json({ error: 'invalid' }, 400)
    return json({ summary: aggregateProjectRepositories(body.repositories as ProjectRepoStatusInput[]) })
  }

  if (url.pathname === '/api/text/prepare') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })
    const body = await parseJson(request)
    if (!body || typeof body.text !== 'string') return json({ error: 'invalid' }, 400)
    if (body.mode === 'dictation') {
      const cue = typeof body.correctionCue === 'string' ? body.correctionCue : 'scratch that'
      return json({ text: cleanDictationTranscript(body.text, cue) })
    }
    return json({ title: synthesizeThreadTitle(body.text) })
  }

  if (url.pathname === '/api/host/toolchain') {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET' } })
    const toolchain = probeRuntimeToolchain()
    return json({ toolchain, summary: formatToolchainSummary(toolchain) })
  }

  if (url.pathname === '/api/preview/ports') {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET' } })
    const selfPort = Number(url.port || 0)
    const httpOnly = url.searchParams.get('all') !== '1'
    const ports = discoverLocalDevPorts({
      excludePorts: selfPort > 0 ? [selfPort] : [],
      httpOnly,
    })
    return json({ ports })
  }

  if (url.pathname === '/api/prompt-templates') {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...headers, allow: 'GET' } })
    const workspaceId = Number(url.searchParams.get('workspace') ?? '0')
    const workspace = workspaceId > 0 ? state.workspaces.get(workspaceId) : undefined
    const templates = loadWorkspacePromptTemplates(workspace?.path)
    return json({ templates })
  }

  if (url.pathname === '/api/prompt-templates/render') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })
    const body = await parseJson(request)
    if (!body || typeof body.id !== 'string') return json({ error: 'invalid' }, 400)
    const workspaceId = typeof body.workspaceId === 'number' ? body.workspaceId : 0
    const workspace = workspaceId > 0 ? state.workspaces.get(workspaceId) : undefined
    const templates = loadWorkspacePromptTemplates(workspace?.path)
    const template = templates.find(t => t.id === body.id)
    if (!template) return json({ error: 'not-found' }, 404)
    const values: Record<string, string | undefined> = {}
    if (body.values && typeof body.values === 'object' && !Array.isArray(body.values)) {
      for (const [k, v] of Object.entries(body.values as Record<string, unknown>)) {
        if (typeof v === 'string') values[k] = v
      }
    }
    return json({ rendered: renderPromptTemplate(template, values) })
  }

  if (url.pathname === '/api/threads/context-budget') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })
    const body = await parseJson(request)
    if (!body || typeof body.model !== 'string') return json({ error: 'invalid' }, 400)
    const report = evaluateContextBudget({
      model: body.model,
      maxTokensOverride: typeof body.maxTokensOverride === 'number' ? body.maxTokensOverride : undefined,
      systemTokens: typeof body.systemTokens === 'number' ? body.systemTokens : 0,
      conversationTokens: typeof body.conversationTokens === 'number' ? body.conversationTokens : 0,
      toolOutputTokens: typeof body.toolOutputTokens === 'number' ? body.toolOutputTokens : 0,
      attachmentTokens: typeof body.attachmentTokens === 'number' ? body.attachmentTokens : 0,
      turnCount: typeof body.turnCount === 'number' ? body.turnCount : 0,
    })
    return json({ budget: report })
  }

  if (url.pathname === '/api/threads/export') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })
    const body = await parseJson(request)
    if (!body || typeof body.sessionId !== 'number') return json({ error: 'invalid' }, 400)
    const session = state.sessions.get(body.sessionId)
    if (!session) return json({ error: 'missing-session' }, 404)
    const workspace = state.workspaces.get(session.workspaceId)
    const bundle = buildThreadExportBundle({
      id: session.id,
      title: session.title || `Thread ${session.id}`,
      provider: session.driver,
      model: session.model ?? '',
      workspacePath: workspace?.path,
      tags: [],
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      turns: session.turns.map(t => ({
        id: t.id,
        prompt: t.prompt,
        response: t.output ?? '',
        status: t.status,
        createdAt: t.startedAt,
        completedAt: t.endedAt ?? null,
        inputTokens: t.usage?.inputTokens ?? 0,
        outputTokens: t.usage?.outputTokens ?? 0,
        costMicros: t.usage?.costMicros ?? 0,
        toolCalls: t.toolCalls.map(tc => ({
          name: tc.name,
          status: tc.status,
          summary: tc.detail,
        })),
      })),
    })
    const format = body.format === 'md' || body.format === 'markdown' ? 'md' : 'json'
    if (format === 'md') {
      const markdown = renderThreadMarkdown(bundle)
      return new Response(markdown, {
        status: 200,
        headers: {
          ...headers,
          'content-type': 'text/markdown; charset=utf-8',
          'content-disposition': `attachment; filename="${safeExportFilename(bundle.thread.title, 'md')}"`,
        },
      })
    }
    return json({ filename: safeExportFilename(bundle.thread.title, 'json'), bundle })
  }

  if (url.pathname === '/api/threads/import') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })
    const body = await parseJson(request)
    if (!body || !('payload' in body)) return json({ error: 'invalid' }, 400)
    const result = validateImportedThreadBundle(body.payload)
    if (!result.ok) return json({ error: result.error }, 400)
    return json({ bundle: result.bundle, warnings: result.warnings })
  }

  // Keep private LAN helper referenced for environment link validation consumers.
  void isPrivateLanHost
  void validatePeerEnvironmentUrl

  return json({ error: 'not-found' }, 404)
}
