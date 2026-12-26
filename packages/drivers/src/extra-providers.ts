/**
 * Additional ACP-backed providers: Antigravity, Muse Code, and fx.
 *
 * Antigravity supports Google sign-in, Workspace/Enterprise accounts, and API
 * key authentication, and surfaces quota reset times when reported by the CLI.
 */

import type { Driver, DriverConfig, ProbeResult } from './types'
import { createAcpDriver } from './acp'
import { probeBinary, runQuiet } from './cli-driver'

export type AntigravityAuthMode = 'google' | 'enterprise' | 'api-key' | 'unauthenticated'

export interface AntigravityQuotaStatus {
  authMode: AntigravityAuthMode
  remainingPct: number | null
  resetsAt: string | null
  tier: string | null
}

/**
 * Parse Antigravity CLI auth and quota output (JSON or key-value lines).
 */
export function parseAntigravityStatus(
  output: string,
  env: Record<string, string | undefined> = process.env,
): AntigravityQuotaStatus {
  const trimmed = output.trim()
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as {
        authMode?: string
        tier?: string
        authenticated?: boolean
        quota?: { remainingPct?: number, resetsAt?: string }
        resetsAt?: string
        remainingPct?: number
      }
      const mode: AntigravityAuthMode = parsed.authMode === 'enterprise'
        ? 'enterprise'
        : parsed.authMode === 'api-key'
          ? 'api-key'
          : parsed.authenticated === false
            ? 'unauthenticated'
            : 'google'
      const remaining = typeof parsed.quota?.remainingPct === 'number'
        ? parsed.quota.remainingPct
        : typeof parsed.remainingPct === 'number'
          ? parsed.remainingPct
          : null
      const resetsAt = typeof parsed.quota?.resetsAt === 'string'
        ? parsed.quota.resetsAt
        : typeof parsed.resetsAt === 'string'
          ? parsed.resetsAt
          : null
      return {
        authMode: mode,
        remainingPct: remaining,
        resetsAt,
        tier: typeof parsed.tier === 'string' ? parsed.tier : null,
      }
    }
    catch {}
  }

  if (env.AGY_API_KEY?.trim() || env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim()) {
    return { authMode: 'api-key', remainingPct: null, resetsAt: null, tier: 'api-key' }
  }
  if (/not (?:logged|signed) in|unauthenticated/i.test(trimmed)) {
    return { authMode: 'unauthenticated', remainingPct: null, resetsAt: null, tier: null }
  }
  const authMode: AntigravityAuthMode = /enterprise|workspace/i.test(trimmed) ? 'enterprise' : 'google'
  const pctMatch = trimmed.match(/(\d+(?:\.\d+)?)%\s*(?:remaining|left)/i)
  const resetMatch = trimmed.match(/resets?\s*(?:at|:)\s*(\S+)/i)
  return {
    authMode,
    remainingPct: pctMatch ? Number(pctMatch[1]) : null,
    resetsAt: resetMatch ? resetMatch[1]! : null,
    tier: authMode === 'enterprise' ? 'enterprise' : null,
  }
}

const antigravityBase = createAcpDriver({
  kind: 'antigravity',
  binary: 'agy',
  acpArgs: config => config.model && config.model !== 'default' ? ['acp', '--model', config.model] : ['acp'],
  sessionBehavior: {
    loginHint: 'Run `agy auth login` or set GEMINI_API_KEY.',
  },
})

export const AntigravityDriver: Driver = {
  kind: 'antigravity',
  async probe(config: DriverConfig): Promise<ProbeResult> {
    const binary = config.binaryPath ?? 'agy'
    const base = await probeBinary(binary, config.home)
    if (base.status !== 'ready') return base
    const status = await runQuiet(binary, ['auth', 'status', '--json'], config.home)
    const parsed = parseAntigravityStatus(status.output)
    if (!status.ok && parsed.authMode === 'unauthenticated') {
      return { ...base, status: 'unauthenticated', message: 'run `agy auth login` or set GEMINI_API_KEY' }
    }
    if (parsed.authMode === 'unauthenticated') {
      return { ...base, status: 'unauthenticated', message: 'run `agy auth login` or set GEMINI_API_KEY' }
    }
    const detailParts = [
      parsed.tier ? `tier: ${parsed.tier}` : parsed.authMode,
      parsed.remainingPct !== null ? `${parsed.remainingPct}% remaining` : null,
      parsed.resetsAt ? `resets ${parsed.resetsAt}` : null,
    ].filter(Boolean)
    return {
      ...base,
      ...(detailParts.length ? { message: detailParts.join(' · ') } : {}),
    }
  },
  create: config => antigravityBase.create(config),
}

export const MuseDriver: Driver = createAcpDriver({
  kind: 'muse',
  binary: 'muse',
  acpArgs: config => config.model && config.model !== 'default' ? ['acp', '--model', config.model] : ['acp'],
  sessionBehavior: {
    loginHint: 'Run `muse login` to authenticate.',
  },
})

export const FxDriver: Driver = createAcpDriver({
  kind: 'fx',
  binary: 'fx',
  acpArgs: config => config.model && config.model !== 'default' ? ['acp', '--model', config.model] : ['acp'],
  sessionBehavior: {
    loginHint: 'Check `fx auth status` to sign in.',
  },
})
