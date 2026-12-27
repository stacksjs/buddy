/**
 * API-equivalent pricing estimation, custom rate overrides, and quota pace
 * calculations for the Usage surface.
 */

import type { CustomModelRate } from './managed-policy'

/** Built-in API-equivalent rates (USD per 1M tokens) matched by model prefix. */
export const DEFAULT_MODEL_RATES: Record<string, CustomModelRate> = {
  'claude-opus-4': { inputPerMillion: 15, outputPerMillion: 75, cacheReadPerMillion: 1.5, cacheWritePerMillion: 18.75 },
  'claude-sonnet-4': { inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.3, cacheWritePerMillion: 3.75 },
  'claude-haiku-4': { inputPerMillion: 0.8, outputPerMillion: 4, cacheReadPerMillion: 0.08, cacheWritePerMillion: 1 },
  'gpt-5': { inputPerMillion: 5, outputPerMillion: 20, cacheReadPerMillion: 0.5 },
  'gpt-5-mini': { inputPerMillion: 0.5, outputPerMillion: 2, cacheReadPerMillion: 0.05 },
  'gpt-4o': { inputPerMillion: 2.5, outputPerMillion: 10, cacheReadPerMillion: 1.25 },
  'o3': { inputPerMillion: 2, outputPerMillion: 8, cacheReadPerMillion: 0.5 },
  'gemini-2.5-pro': { inputPerMillion: 1.25, outputPerMillion: 10, cacheReadPerMillion: 0.31 },
  'gemini-2.5-flash': { inputPerMillion: 0.15, outputPerMillion: 0.6, cacheReadPerMillion: 0.0375 },
}

export function resolveModelRate(
  model: string,
  customRates: Record<string, CustomModelRate> = {},
): CustomModelRate | null {
  const normalized = model.trim().toLowerCase()
  if (!normalized) return null

  // Exact match in custom rates first, then longest prefix match.
  for (const [key, rate] of Object.entries(customRates)) {
    if (key.toLowerCase() === normalized) return rate
  }
  const customPrefix = Object.entries(customRates)
    .filter(([key]) => normalized.startsWith(key.toLowerCase()))
    .sort((a, b) => b[0].length - a[0].length)[0]
  if (customPrefix) return customPrefix[1]

  const builtIn = Object.entries(DEFAULT_MODEL_RATES)
    .filter(([key]) => normalized === key || normalized.startsWith(key))
    .sort((a, b) => b[0].length - a[0].length)[0]
  return builtIn ? builtIn[1] : null
}

/**
 * Estimate API-equivalent cost in microdollars ($1 = 1,000,000 micros).
 * `input` is all input; the cache counts are parts of it with their own rates.
 * Returns 0 when the model has no known rate.
 */
export function estimateCostMicros(
  model: string,
  tokens: { input: number, output: number, cacheRead?: number, cacheWrite?: number },
  customRates: Record<string, CustomModelRate> = {},
): number {
  const rate = resolveModelRate(model, customRates)
  if (!rate) return 0
  const cacheRead = Math.max(0, tokens.cacheRead ?? 0)
  const cacheWrite = Math.max(0, tokens.cacheWrite ?? 0)
  const inputUsd = (Math.max(0, tokens.input - cacheRead - cacheWrite) / 1_000_000) * rate.inputPerMillion
  const outputUsd = (Math.max(0, tokens.output) / 1_000_000) * rate.outputPerMillion
  const cacheReadUsd = (cacheRead / 1_000_000) * (rate.cacheReadPerMillion ?? rate.inputPerMillion * 0.1)
  const cacheWriteUsd = (cacheWrite / 1_000_000) * (rate.cacheWritePerMillion ?? rate.inputPerMillion * 1.25)
  return Math.round((inputUsd + outputUsd + cacheReadUsd + cacheWriteUsd) * 1_000_000)
}

export interface QuotaPaceInput {
  used: number
  limit: number
  windowStartMs: number
  windowResetMs: number
  nowMs?: number
}

export interface QuotaPaceSummary {
  utilizationPct: number
  elapsedPct: number
  paceRatio: number
  projectedEndPct: number
  resetInMs: number
  status: 'under' | 'on-track' | 'fast' | 'exhausted'
}

export function computeQuotaPace(input: QuotaPaceInput): QuotaPaceSummary {
  const now = input.nowMs ?? Date.now()
  const span = Math.max(1, input.windowResetMs - input.windowStartMs)
  const elapsed = Math.min(span, Math.max(0, now - input.windowStartMs))
  const elapsedPct = (elapsed / span) * 100
  const limit = Math.max(1, input.limit)
  const utilizationPct = Math.min(100, Math.max(0, (input.used / limit) * 100))
  const resetInMs = Math.max(0, input.windowResetMs - now)
  const paceRatio = elapsedPct > 0.5 ? utilizationPct / elapsedPct : utilizationPct > 0 ? 2 : 0
  const projectedEndPct = elapsedPct > 0.5 ? Math.min(999, (utilizationPct / elapsedPct) * 100) : utilizationPct

  const status: QuotaPaceSummary['status'] = utilizationPct >= 100
    ? 'exhausted'
    : paceRatio > 1.2
      ? 'fast'
      : paceRatio >= 0.85
        ? 'on-track'
        : 'under'

  return {
    utilizationPct: Number(utilizationPct.toFixed(1)),
    elapsedPct: Number(elapsedPct.toFixed(1)),
    paceRatio: Number(paceRatio.toFixed(2)),
    projectedEndPct: Number(projectedEndPct.toFixed(1)),
    resetInMs,
    status,
  }
}
