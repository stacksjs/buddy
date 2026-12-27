/**
 * Harness Wrapped analytics (adapted conceptually from T3 Code's wrapped.ts
 * and WrappedService.ts).
 *
 * Summarizes coding activity across sessions, turns, providers, models,
 * workspaces, busiest times, and streaks for a chosen window.
 */

import type { HarnessState } from '@harness/engine'
import { basename } from 'node:path'
import { loadEffectivePolicy } from './managed-policy'
import { estimateCostMicros } from './usage-pricing'

export type WrappedPeriod = '7d' | '30d' | '90d' | '365d' | 'all'

export interface WrappedProviderRank {
  driver: string
  label: string
  sessions: number
  turns: number
  tokens: number
  sharePercent: number
}

export interface WrappedModelRank {
  model: string
  driver: string
  turns: number
  tokens: number
}

export interface WrappedWorkspaceRank {
  workspaceId: number
  name: string
  sessions: number
  turns: number
}

export interface HarnessWrappedReport {
  period: WrappedPeriod
  generatedAt: number
  sessions: number
  turns: number
  tokensIn: number
  tokensOut: number
  totalTokens: number
  recordedCostMicros: number
  estimatedCostMicros: number
  formattedEstimatedCost: string
  activeDays: number
  longestStreakDays: number
  busiestHour: { hour: number, label: string, turns: number } | null
  busiestWeekday: { weekday: number, label: string, turns: number } | null
  topProviders: WrappedProviderRank[]
  topModels: WrappedModelRank[]
  topWorkspaces: WrappedWorkspaceRank[]
  highlights: string[]
}

const WEEKDAY_LABELS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const

const PROVIDER_LABELS: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  cursor: 'Cursor',
  grok: 'Grok Build',
  opencode: 'OpenCode',
  kiro: 'Kiro',
  pi: 'Pi',
  copilot: 'GitHub Copilot',
  antigravity: 'Antigravity',
  muse: 'Muse Code',
  fx: 'fx',
}

export function normalizeWrappedProviderLabel(driver: string): string {
  const key = driver.trim().toLowerCase()
  return PROVIDER_LABELS[key] ?? (driver || 'Unknown')
}

function periodCutoffMs(period: WrappedPeriod, now: number): number {
  const day = 86_400_000
  if (period === '7d') return now - 7 * day
  if (period === '30d') return now - 30 * day
  if (period === '90d') return now - 90 * day
  if (period === '365d') return now - 365 * day
  return 0
}

function computeLongestStreak(dayKeys: Set<string>): number {
  if (dayKeys.size === 0) return 0
  const sorted = [...dayKeys].sort()
  let best = 1
  let current = 1
  for (let i = 1; i < sorted.length; i++) {
    const prev = Date.parse(sorted[i - 1] + 'T00:00:00Z')
    const next = Date.parse(sorted[i] + 'T00:00:00Z')
    if (next - prev === 86_400_000) {
      current += 1
      if (current > best) best = current
    }
    else {
      current = 1
    }
  }
  return best
}

function formatHourLabel(hour: number): string {
  const suffix = hour >= 12 ? 'PM' : 'AM'
  const clock = hour % 12 === 0 ? 12 : hour % 12
  return `${clock}:00 ${suffix}`
}

function formatUsdMicros(micros: number): string {
  return '$' + (micros / 1_000_000).toFixed(2)
}

export function computeHarnessWrapped(
  state: Pick<HarnessState, 'profiles' | 'workspaces' | 'sessions'>,
  options: {
    period?: WrappedPeriod
    profileId?: number | null
    now?: number
  } = {},
): HarnessWrappedReport {
  const period: WrappedPeriod = options.period ?? '30d'
  const now = options.now ?? Date.now()
  const cutoff = periodCutoffMs(period, now)
  const customRates = loadEffectivePolicy().customPricingRates

  let sessionsCount = 0
  let turnsCount = 0
  let tokensIn = 0
  let tokensOut = 0
  let recordedCostMicros = 0
  let estimatedCostMicros = 0

  const providerStats = new Map<string, { sessions: Set<number>, turns: number, tokens: number }>()
  const modelStats = new Map<string, { model: string, driver: string, turns: number, tokens: number }>()
  const workspaceStats = new Map<number, { name: string, sessions: Set<number>, turns: number }>()
  const hourCounts = new Array<number>(24).fill(0)
  const weekdayCounts = new Array<number>(7).fill(0)
  const activeDayKeys = new Set<string>()

  for (const session of state.sessions.values()) {
    const workspace = state.workspaces.get(session.workspaceId)
    if (options.profileId && workspace && workspace.profileId !== options.profileId) continue

    const sessionTimestamp = session.lastActivityAt ?? 0
    if (cutoff > 0 && sessionTimestamp > 0 && sessionTimestamp < cutoff) continue

    const turns = session.turns ?? []
    if (turns.length === 0) continue

    sessionsCount += 1
    const driver = session.driverKind.toLowerCase()
    const model = session.model || session.modelName || driver
    let prov = providerStats.get(driver)
    if (!prov) {
      prov = { sessions: new Set(), turns: 0, tokens: 0 }
      providerStats.set(driver, prov)
    }
    prov.sessions.add(session.id)

    let wsStat = workspaceStats.get(session.workspaceId)
    if (!wsStat) {
      const wsName = workspace ? basename(workspace.path) || workspace.path : `Workspace #${session.workspaceId}`
      wsStat = { name: wsName, sessions: new Set(), turns: 0 }
      workspaceStats.set(session.workspaceId, wsStat)
    }
    wsStat.sessions.add(session.id)

    const modelKey = `${driver}:${model}`
    let mod = modelStats.get(modelKey)
    if (!mod) {
      mod = { model, driver, turns: 0, tokens: 0 }
      modelStats.set(modelKey, mod)
    }

    for (const turn of turns) {
      const tIn = typeof turn.tokensIn === 'number' && turn.tokensIn > 0 ? turn.tokensIn : 0
      const tOut = typeof turn.tokensOut === 'number' && turn.tokensOut > 0 ? turn.tokensOut : 0
      const tCost = typeof turn.cost === 'number' && turn.cost > 0 ? Math.round(turn.cost * 1_000_000) : 0
      const est = tCost > 0
        ? tCost
        : estimateCostMicros(model, { input: tIn, output: tOut }, customRates)

      turnsCount += 1
      tokensIn += tIn
      tokensOut += tOut
      recordedCostMicros += tCost
      estimatedCostMicros += est

      prov.turns += 1
      prov.tokens += tIn + tOut
      mod.turns += 1
      mod.tokens += tIn + tOut
      wsStat.turns += 1
    }

    if (sessionTimestamp > 0) {
      const d = new Date(sessionTimestamp)
      hourCounts[d.getUTCHours()] = (hourCounts[d.getUTCHours()] ?? 0) + turns.length
      weekdayCounts[d.getUTCDay()] = (weekdayCounts[d.getUTCDay()] ?? 0) + turns.length
      activeDayKeys.add(d.toISOString().slice(0, 10))
    }
  }

  const totalTokens = tokensIn + tokensOut
  const topProviders: WrappedProviderRank[] = [...providerStats.entries()]
    .map(([driver, entry]) => ({
      driver,
      label: normalizeWrappedProviderLabel(driver),
      sessions: entry.sessions.size,
      turns: entry.turns,
      tokens: entry.tokens,
      sharePercent: turnsCount > 0 ? Math.round((entry.turns / turnsCount) * 100) : 0,
    }))
    .sort((a, b) => (b.turns - a.turns) || (b.tokens - a.tokens))

  const topModels: WrappedModelRank[] = [...modelStats.values()]
    .sort((a, b) => (b.turns - a.turns) || (b.tokens - a.tokens))
    .slice(0, 10)

  const topWorkspaces: WrappedWorkspaceRank[] = [...workspaceStats.entries()]
    .map(([workspaceId, entry]) => ({
      workspaceId,
      name: entry.name,
      sessions: entry.sessions.size,
      turns: entry.turns,
    }))
    .sort((a, b) => (b.turns - a.turns) || (b.sessions - a.sessions))
    .slice(0, 8)

  let bestHourIdx = -1
  let bestHourTurns = 0
  hourCounts.forEach((count, hour) => {
    if (count > bestHourTurns) {
      bestHourTurns = count
      bestHourIdx = hour
    }
  })

  let bestDayIdx = -1
  let bestDayTurns = 0
  weekdayCounts.forEach((count, day) => {
    if (count > bestDayTurns) {
      bestDayTurns = count
      bestDayIdx = day
    }
  })

  const busiestHour = bestHourIdx >= 0
    ? { hour: bestHourIdx, label: formatHourLabel(bestHourIdx), turns: bestHourTurns }
    : null
  const busiestWeekday = bestDayIdx >= 0
    ? { weekday: bestDayIdx, label: WEEKDAY_LABELS[bestDayIdx] ?? 'Monday', turns: bestDayTurns }
    : null
  const longestStreakDays = computeLongestStreak(activeDayKeys)

  const highlights: string[] = []
  if (turnsCount > 0) {
    highlights.push(`Completed ${turnsCount} turns across ${sessionsCount} ${sessionsCount === 1 ? 'session' : 'sessions'} (${totalTokens.toLocaleString('en-US')} tokens).`)
  }
  if (topProviders[0]) {
    highlights.push(`Top agent: ${topProviders[0].label} handled ${topProviders[0].sharePercent}% of all turns.`)
  }
  if (topWorkspaces[0]) {
    highlights.push(`Most active project: ${topWorkspaces[0].name} (${topWorkspaces[0].turns} turns).`)
  }
  if (longestStreakDays > 1) {
    highlights.push(`Longest daily coding streak: ${longestStreakDays} consecutive days.`)
  }
  if (busiestWeekday && busiestHour) {
    highlights.push(`Peak focus window: ${busiestWeekday.label} around ${busiestHour.label} UTC.`)
  }

  return {
    period,
    generatedAt: now,
    sessions: sessionsCount,
    turns: turnsCount,
    tokensIn,
    tokensOut,
    totalTokens,
    recordedCostMicros,
    estimatedCostMicros,
    formattedEstimatedCost: formatUsdMicros(estimatedCostMicros),
    activeDays: activeDayKeys.size,
    longestStreakDays,
    busiestHour,
    busiestWeekday,
    topProviders,
    topModels,
    topWorkspaces,
    highlights,
  }
}

export function formatWrappedText(report: HarnessWrappedReport): string {
  const lines = [
    `Harness Wrapped (${report.period})`,
    `  Sessions: ${report.sessions} | Turns: ${report.turns} | Tokens: ${report.totalTokens.toLocaleString('en-US')}`,
    `  Est. Value: ${report.formattedEstimatedCost} | Active Days: ${report.activeDays} | Best Streak: ${report.longestStreakDays}d`,
  ]
  if (report.highlights.length) {
    lines.push('\nHighlights:')
    for (const h of report.highlights) lines.push(`  - ${h}`)
  }
  if (report.topProviders.length) {
    lines.push('\nTop Providers:')
    for (const p of report.topProviders.slice(0, 5)) {
      lines.push(`  - ${p.label}: ${p.turns} turns (${p.sharePercent}%), ${p.tokens.toLocaleString('en-US')} tokens`)
    }
  }
  return lines.join('\n')
}
