import type { DriverKind } from '@harness/contract'
import type { HarnessState, SqliteStore } from '@harness/engine'
import type { NativeUsageFeed, NativeUsageRecord } from './native-usage'
import { loadEffectivePolicy } from './managed-policy'
import { workspaceReturn } from './settings-location'
import { estimateCostMicros } from './usage-pricing'

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const periods = [{ value: 1, label: '24 hours' }, { value: 7, label: '7 days' },
  { value: 30, label: '30 days' }, { value: 90, label: '90 days' }] as const
const metrics = [{ id: 'cost', label: 'Cost' }, { id: 'tokens', label: 'Tokens' }, { id: 'limits', label: 'Limits' }] as const
const providers = new Map<DriverKind, string>([
  ['claude', 'Claude Code'], ['codex', 'Codex'], ['cursor', 'Cursor'], ['grok', 'Grok'], ['opencode', 'OpenCode'], ['kiro', 'Kiro'], ['pi', 'Pi'], ['copilot', 'GitHub Copilot'], ['antigravity', 'Antigravity'], ['muse', 'Muse Code'], ['fx', 'fx'],
])

type ProfileOptions = Pick<HarnessState, 'profiles' | 'workspaces' | 'sessions'>

type UsageAmounts = Pick<NativeUsageRecord, 'input' | 'output' | 'cost'>
  & Partial<Pick<NativeUsageRecord, 'cacheRead' | 'cacheWrite'>>

interface Totals {
  tokensIn: number
  tokensOut: number
  cacheRead: number
  cacheWrite: number
  cost: number
  priced: number
  turns: number
}

function totals(): Totals {
  return { tokensIn: 0, tokensOut: 0, cost: 0, priced: 0, turns: 0, cacheRead: 0, cacheWrite: 0 }
}

function amount(value: number | null): number {
  return value !== null && Number.isSafeInteger(value) && value >= 0 ? value : 0
}

function add(target: Totals, { input, output, cost, cacheRead = 0, cacheWrite = 0 }: UsageAmounts): void {
  target.tokensIn += input
  target.tokensOut += output
  target.cacheRead += cacheRead
  target.cacheWrite += cacheWrite
  target.cost += cost
  target.turns++
  if (cost > 0) target.priced++
}

function timeZoneOf(zone: string | null): string {
  if (zone && zone.length <= 64) {
    try { return new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone }
    catch {}
  }
  return new Intl.DateTimeFormat().resolvedOptions().timeZone
}

function timeline(period: number, now: number, timeZone: string) {
  const hourly = period === 1
  const day = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
  const dayLabel = new Intl.DateTimeFormat('en', { timeZone: 'UTC', month: 'short', day: 'numeric' })
  const hourLabel = new Intl.DateTimeFormat('en', { timeZone, hour: 'numeric', minute: '2-digit' })
  const hourDescription = new Intl.DateTimeFormat('en', {
    timeZone, weekday: 'short', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  })
  function calendarKey(at: number): number {
    const parts = day.formatToParts(at)
    const year = Number(parts.find(part => part.type === 'year')?.value)
    const month = Number(parts.find(part => part.type === 'month')?.value)
    const date = Number(parts.find(part => part.type === 'day')?.value)
    return Date.UTC(year, month - 1, date)
  }
  const midnight = calendarKey(now)
  const from = hourly ? now - DAY : midnight - (period - 1) * DAY
  const step = hourly ? HOUR : DAY
  const first = Math.floor(from / step) * step
  const last = hourly ? now : midnight
  const buckets = new Map<number, Totals & { label: string, description: string, providers: Map<DriverKind, Totals> }>()
  for (let at = first; at <= last; at += step) {
    const label = hourly ? hourLabel.format(at) : dayLabel.format(at)
    buckets.set(at, { ...totals(), label, description: hourly ? hourDescription.format(at) : label, providers: new Map() })
  }
  return {
    buckets,
    // Calendar dates are represented as UTC midnight keys. Actual local days
    // can start before or after those keys, including during DST transitions.
    readFrom: hourly ? from : from - DAY,
    bucketOf: (at: number) => hourly ? Math.floor(at / HOUR) * HOUR : calendarKey(at),
  }
}

export function usageWorkspace(store: SqliteStore, state: ProfileOptions, params: URLSearchParams, now = Date.now(), history: NativeUsageFeed[] = [],
  readsHistory: (provider: 'claude' | 'codex') => boolean = () => false) {
  const metric = metrics.find(option => option.id === params.get('metric'))?.id ?? 'cost'
  const period = periods.find(option => option.value === Number(params.get('period')))?.value ?? 30
  const breakdown = params.get('breakdown') === 'period' ? 'period' : 'model'
  const timeZone = timeZoneOf(params.get('tz'))
  const from = workspaceReturn(params.get('from'))
  const workspaceUrl = new URL(from, 'http://harness.local')
  const currentSession = state.sessions.get(Number(workspaceUrl.pathname.split('/')[2]))
  const requestedWorkspace = state.workspaces.get(currentSession?.workspaceId ?? Number(workspaceUrl.searchParams.get('workspace')))
  const requestedProfile = Number(params.get('profile'))
  const profile = state.profiles.has(requestedProfile) ? requestedProfile : 0
  const driver = params.get('provider') as DriverKind
  const provider = providers.has(driver) ? driver : ''
  const selectedModel = (params.get('model') ?? '').slice(0, 256)
  const activeModel = provider && selectedModel ? selectedModel : ''
  const limitProfile = profile || requestedWorkspace?.profileId || Number(workspaceUrl.searchParams.get('profile'))
    || state.profiles.keys().next().value || 0
  const limitWorkspace = requestedWorkspace?.profileId === limitProfile && requestedWorkspace.trusted && !requestedWorkspace.scratch
    ? requestedWorkspace.id
    : state.profiles.get(limitProfile)?.workspaceIds.find(id => {
        const workspace = state.workspaces.get(id)
        return workspace?.trusted && !workspace.scratch
      }) ?? 0

  const current = { metric, period: String(period), tz: timeZone, profile: String(profile), provider, model: activeModel, breakdown, from }
  function href(changes: Partial<Record<keyof typeof current, string>> = {}): string {
    const query = new URLSearchParams({ ...current, ...changes })
    for (const [key, value] of [...query]) {
      if (!value || (key === 'from' && value === '/')) query.delete(key)
    }
    return '/usage?' + query.toString()
  }

  const formattedNumber = new Intl.NumberFormat('en')
  const formattedCost = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 4 })
  const tokens = (n: number) => formattedNumber.format(n)
  const usd = (micros: number) => formattedCost.format(micros / 1_000_000)
  const all = totals()
  const distinctSessions = new Set<string>()
  const providerTotals = new Map<DriverKind, Totals & { sessions: Set<string> }>()
  const models = new Map<string, Totals & { provider: DriverKind, model: string }>()
  const { buckets, readFrom, bucketOf } = timeline(period, now, timeZone)
  interface Attribution {
    workspaceId: number
    provider: DriverKind
    model: string
    startedAt?: number
    nativeId?: string
  }
  interface Completion {
    startedAt: number
    finishedAt: number
    turn: string | null
  }
  const workspaceProfiles = new Map<number, number>()
  const sessions = new Map<number, Attribution>()
  const completed = new Map<string, Completion[]>()
  const linkedSessions = new Map<string, { sessionId: number, profileId?: number }>()
  const nativeKey = (driver: DriverKind, id: string) => JSON.stringify([driver, id])
  const customRates = loadEffectivePolicy().customPricingRates
  let estimatedCostMicrosTotal = 0

  function recordUsage(driver: DriverKind, model: string, session: string, at: number, amounts: UsageAmounts) {
    if ((provider && driver !== provider) || (activeModel && model !== activeModel) || at > now) return
    const bucket = buckets.get(bucketOf(at))
    if (!bucket) return
    estimatedCostMicrosTotal += amounts.cost > 0
      ? amounts.cost
      : estimateCostMicros(model, amounts, customRates)
    const key = JSON.stringify([driver, model])
    let modelTotal = models.get(key)
    if (!modelTotal) {
      modelTotal = { ...totals(), provider: driver, model }
      models.set(key, modelTotal)
    }
    let providerTotal = providerTotals.get(driver)
    if (!providerTotal) {
      providerTotal = { ...totals(), sessions: new Set() }
      providerTotals.set(driver, providerTotal)
    }
    let bucketProvider = bucket.providers.get(driver)
    if (!bucketProvider) {
      bucketProvider = totals()
      bucket.providers.set(driver, bucketProvider)
    }
    distinctSessions.add(session)
    providerTotal.sessions.add(session)
    for (const target of [all, bucket, modelTotal, providerTotal, bucketProvider]) add(target, amounts)
  }

  if (metric !== 'limits') {
    for (const row of store.usageEvents(readFrom - 1000, now)) {
      if (row.type === 'workspace.added') {
        if (row.workspaceId !== null && row.profileId !== null) workspaceProfiles.set(row.workspaceId, row.profileId)
        continue
      }
      if (row.session_id === null) continue
      if (row.type === 'session.created') {
        if (row.workspaceId !== null && row.driverKind)
          sessions.set(row.session_id, { workspaceId: row.workspaceId, provider: row.driverKind, model: row.model ?? '' })
        continue
      }
      const session = sessions.get(row.session_id)
      if (!session) continue
      const profileId = workspaceProfiles.get(session.workspaceId)
      if (row.type === 'session.provider-switched' && row.driverKind) {
        session.provider = row.driverKind
        session.model = row.model ?? ''
        delete session.nativeId
      }
      if ((row.type === 'session.provider-bound' || row.type === 'session.fork-finished') && row.providerSessionId) {
        session.nativeId = row.providerSessionId
        linkedSessions.set(nativeKey(session.provider, session.nativeId), { sessionId: row.session_id, profileId })
      }
      if (row.type === 'turn.started') {
        if (row.model) session.model = row.model
        session.startedAt = row.recordedAt ?? row.at
      }
      if (row.type !== 'turn.completed') continue
      if (session.nativeId) {
        const finishedAt = row.recordedAt === null ? row.at : Math.max(row.at, row.recordedAt + 999)
        const key = nativeKey(session.provider, session.nativeId)
        const span = { startedAt: Math.min(session.startedAt ?? finishedAt, finishedAt), finishedAt, turn: row.providerTurnId }
        const intervals = completed.get(key)
        if (intervals) intervals.push(span)
        else completed.set(key, [span])
      }
      if (row.at >= readFrom && (!profile || profileId === profile)) {
        recordUsage(session.provider, session.model, 'app:' + row.session_id, row.at,
          { input: amount(row.tokensIn), output: amount(row.tokensOut), cost: amount(row.cost) })
      }
    }
  }

  const historySessions = new Set<string>()
  const seen = new Set<string>()
  const trustedProjects = new Map<string, Set<number>>()
  for (const workspace of state.workspaces.values()) {
    if (!workspace.trusted || workspace.scratch) continue
    const profiles = trustedProjects.get(workspace.path)
    if (profiles) profiles.add(workspace.profileId)
    else trustedProjects.set(workspace.path, new Set([workspace.profileId]))
  }
  for (const feed of history) {
    for (const row of feed.records) {
      if (row.at < readFrom || row.at > now) continue
      const key = nativeKey(feed.provider, row.session)
      const linked = linkedSessions.get(key)
      const owners = row.cwd ? trustedProjects.get(row.cwd) : undefined
      if (profile) {
        if (linked?.profileId !== undefined && linked.profileId !== profile) continue
        if (!linked && owners && !owners.has(profile)) continue
        if (!linked && !owners && (feed.profiles.length !== 1 || feed.profiles[0] !== profile)) continue
      }
      if (completed.get(key)?.some(span => {
        if (row.turn && span.turn && (feed.provider === 'codex' || row.turn === span.turn)) return row.turn === span.turn
        return row.at >= span.startedAt && row.at <= span.finishedAt
      })) continue
      const identity = row.identity ?? JSON.stringify([key, row.turn, row.at, row.model, row.input, row.output, row.cost])
      if (seen.has(identity)) continue
      seen.add(identity)
      if ((!provider || provider === feed.provider) && (!activeModel || activeModel === row.model) && buckets.has(bucketOf(row.at)))
        historySessions.add(key)
      recordUsage(feed.provider, row.model, linked ? 'app:' + linked.sessionId : key, row.at, row)
    }
  }

  const metricValue = (total: Totals) => metric === 'cost' ? total.cost : total.tokensIn + total.tokensOut
  const formatMetric = (total: Totals) => metric === 'cost' ? usd(total.cost) : tokens(total.tokensIn + total.tokensOut)
  const peak = Math.max(1, ...[...buckets.values()].map(metricValue))
  const percentage = new Intl.NumberFormat('en', { style: 'percent', maximumFractionDigits: 1 })
  const inputShare = all.tokensIn + all.tokensOut ? all.tokensIn / (all.tokensIn + all.tokensOut) : 0
  const providerRows = [...providerTotals.entries()].sort((a, b) => metricValue(b[1]) - metricValue(a[1]))
  const showMetric = (total: Totals) => metric === 'cost' && !total.priced ? 'Unavailable' : formatMetric(total)
  const trend = [...buckets.values()].map((bucket, index) => ({
    label: bucket.label,
    description: bucket.description + ', ' + formatMetric(bucket),
    showLabel: index === 0 || index === buckets.size - 1 || index === Math.floor((buckets.size - 1) / 2),
    segments: providerRows.flatMap(([id]) => {
      const total = bucket.providers.get(id)
      const height = total ? metricValue(total) / peak * 100 : 0
      return height > 0 ? [{ id, height }] : []
    }),
  }))
  return {
    metric, period, timeZone, profile, provider, activeModel, breakdown, from,
    metrics: metrics.map(option => ({ ...option, href: href({ metric: option.id }) })),
    periods: periods.map(option => ({ ...option, href: href({ period: String(option.value) }) })),
    profiles: [...state.profiles.values()].map(item => ({ id: item.id, name: item.name })),
    providers: [...providers].map(([id, name]) => ({ id, name })),
    refreshHref: href() + '&refresh=1',
    nativeSessions: historySessions.size,
    // Offered per agent: the files hold every conversation held outside Harness too.
    historySources: (['claude', 'codex'] as const).map(id => ({ id, name: providers.get(id) ?? id, enabled: readsHistory(id) })),
    historyIncomplete: history.some(feed => feed.incomplete),
    breakdownModes: [{ id: 'model', name: 'Model' }, { id: 'period', name: period === 1 ? 'Hour' : 'Day' }]
      .map(mode => ({ ...mode, href: href({ breakdown: mode.id }) })),
    modelResetHref: href({ model: '' }),
    limitsUrl: `/drivers?workspace=${limitWorkspace}&profile=${limitProfile}&usage=1`,
    totalLabel: metric === 'cost' ? 'Recorded cost' : 'Total tokens',
    total: showMetric(all),
    estimatedCost: estimatedCostMicrosTotal > 0 ? usd(estimatedCostMicrosTotal) : '',
    estimatedCostMicros: estimatedCostMicrosTotal,
    sessions: distinctSessions.size,
    trendLabel: (period === 1 ? 'Hourly' : 'Daily') + (metric === 'cost' ? ' recorded cost' : ' processed tokens'),
    inputWidth: inputShare * 100,
    outputWidth: all.tokensOut ? (1 - inputShare) * 100 : 0,
    tokenMix: percentage.format(inputShare) + ' input tokens',
    providerRows: providerRows.map(([id, total]) => ({
      id, name: providers.get(id) ?? id, value: showMetric(total), sessions: total.sessions.size,
    })),
    periodRows: [...buckets.values()].filter(total => total.turns).reverse().map(total => ({
      label: total.description, value: showMetric(total),
    })),
    cacheRead: all.cacheRead ? tokens(all.cacheRead) : '',
    cacheWrite: all.cacheWrite ? tokens(all.cacheWrite) : '',
    input: tokens(all.tokensIn - all.cacheRead - all.cacheWrite),
    output: tokens(all.tokensOut),
    turns: all.turns,
    unpriced: all.turns - all.priced,
    trend,
    models: [...models.values()].sort((a, b) => metricValue(b) - metricValue(a) || a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model))
      .map(model => ({
        model: model.model || 'Default model',
        provider: providers.get(model.provider) ?? model.provider,
        href: model.model ? href({ provider: model.provider, model: model.model }) : '',
        value: showMetric(model),
      })),
  }
}
