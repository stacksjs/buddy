import type { UsageLimitStop } from '@harness/contract'
import type { ProviderUsage, ProviderUsageWindow } from './types'

const SESSION_MINS = 5 * 60
const WEEK_MINS = 7 * 24 * 60
const MONTH_MINS = 30 * 24 * 60

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** Adapted from T3 Code's CodexProvider.ts at 431da7f. See T3CODE-LICENSE.md. */
export function routesToNativeCodex(config: unknown, openAiBaseUrl?: string): boolean {
  const routing = record(config)
  if (!routing) return false
  const providerId = routing.model_provider ?? 'openai'
  if (typeof providerId !== 'string') return false

  let baseUrl: unknown
  if (providerId === 'openai') {
    baseUrl = routing.openai_base_url || openAiBaseUrl
  }
  else {
    const provider = record(record(routing.model_providers)?.[providerId])
    if (!provider) return false
    baseUrl = provider.base_url
  }
  if (baseUrl == null) return true
  if (typeof baseUrl !== 'string') return false
  const url = URL.parse(baseUrl)
  return url?.protocol === 'https:' && (url.hostname === 'api.openai.com' || url.hostname === 'chatgpt.com')
}

function resetTime(seconds: unknown): { resetsAt?: string } {
  if (typeof seconds !== 'number' || seconds <= 0) return {}
  const date = new Date(seconds * 1000)
  return Number.isFinite(date.getTime()) ? { resetsAt: date.toISOString() } : {}
}

function durationLabel(minutes: number): string {
  if (minutes >= MONTH_MINS) return 'Monthly'
  if (minutes >= WEEK_MINS) return 'Weekly'
  return 'Session'
}

function usedPercent(value: number): number {
  return Math.min(100, Math.max(0, value))
}

/** Adapted from T3 Code apps/server/src/provider/codexUsageLimits.ts at
 * 431da7f4e55b82b386e68a9f32c543fac2efedf5. See T3CODE-LICENSE.md.
 */
export function parseCodexUsage(result: unknown): ProviderUsage {
  const response = record(result)
  const snapshot = record(record(response?.rateLimitsByLimitId)?.codex) ?? record(response?.rateLimits)
  if (!snapshot || (snapshot.limitId && snapshot.limitId !== 'codex')) return { status: 'unavailable' }

  const monthlyPlan = snapshot.planType === 'free' || snapshot.planType === 'go'
  const positions = [
    ['primary', monthlyPlan ? MONTH_MINS : SESSION_MINS],
    ['secondary', WEEK_MINS],
  ] as const
  const windows: ProviderUsageWindow[] = []
  for (const [id, fallback] of positions) {
    const window = record(snapshot[id])
    if (typeof window?.usedPercent !== 'number' || !Number.isFinite(window.usedPercent)) continue
    const reported = window.windowDurationMins
    const durationMinutes = typeof reported === 'number' && Number.isFinite(reported) && reported > 0 ? reported : fallback
    windows.push({
      id, label: durationLabel(durationMinutes), durationMinutes, usedPercent: usedPercent(window.usedPercent),
      ...resetTime(window.resetsAt),
    })
  }

  const individual = record(snapshot.individualLimit)
  if (typeof individual?.remainingPercent === 'number' && Number.isFinite(individual.remainingPercent)) {
    windows.push({
      id: 'individual', label: 'Monthly credit limit', usedPercent: usedPercent(100 - individual.remainingPercent),
      ...resetTime(individual.resetsAt),
    })
  }
  return windows.length ? { status: 'ready', windows } : { status: 'unavailable' }
}

/** When Codex accepts work again: the last of the used-up windows to reset. */
export function codexUsageLimitReset(usage: ProviderUsage): UsageLimitStop {
  const spent = usage.status === 'ready' ? usage.windows.filter(window => window.usedPercent >= 100) : []
  const resets = spent.map(window => Date.parse(window.resetsAt ?? ''))
  return resets.length && resets.every(Number.isFinite) ? { resetsAt: Math.max(...resets) } : {}
}
