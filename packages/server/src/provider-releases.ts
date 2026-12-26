import type { DriverKind } from '@harness/contract'

export type ProviderReleaseFetch = (url: string, init: RequestInit) => Promise<Response>

export interface ProviderUpdate {
  installed: string
  latest: string
}

// Version commands may prefix a CLI name or append a product name. Keep the
// full prerelease and build suffix so we never recommend a downgrade.
const versionToken = /(?:^|\s)v?(\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?)(?=\s|$)/u
const stableVersion = /^\d+\.\d+\.\d+(?:\+[\w.-]+)?$/u
const packageByDriver: Partial<Record<DriverKind, string>> = {
  claude: '@anthropic-ai/claude-code',
  codex: '@openai/codex',
  copilot: '@github/copilot',
  pi: '@earendil-works/pi-coding-agent',
}

export function providerReleases(request: ProviderReleaseFetch, now = Date.now) {
  const cache = new Map<string, { until: number, result: Promise<string | null> }>()

  async function latest(name: string): Promise<string | null> {
    try {
      const response = await request(`https://registry.npmjs.org/${name}/latest`, {
        redirect: 'error',
        signal: AbortSignal.timeout(2_500),
      })
      if (!response.ok) return null
      const metadata = await response.json() as { name?: unknown, version?: unknown } | null
      if (metadata?.name !== name || typeof metadata.version !== 'string' || !stableVersion.test(metadata.version)) return null
      Bun.semver.order(metadata.version, metadata.version)
      return metadata.version
    }
    catch {
      return null
    }
  }

  return async (kind: DriverKind, version: string | undefined): Promise<ProviderUpdate | undefined> => {
    const installed = version && versionToken.exec(version.trim())?.[1]
    if (!installed) return
    // OpenCode has separate published packages for the two major lines.
    const major = Number(installed.split('.')[0])
    const name = kind === 'opencode' ? major === 1 ? 'opencode-ai' : major === 2 ? '@opencode/cli' : undefined : packageByDriver[kind]
    if (!name) return

    let entry = cache.get(name)
    if (!entry || now() >= entry.until) {
      entry = { until: Infinity, result: latest(name) }
      cache.set(name, entry)
      const current = entry
      void current.result.then(version => { current.until = now() + (version ? 15 * 60_000 : 60_000) })
    }
    const available = await entry.result
    if (!available || (kind === 'opencode' && Number(available.split('.')[0]) !== major)) return
    try {
      if (Bun.semver.order(available, installed) > 0) return { installed, latest: available }
    }
    catch { /* An unrecognized vendor version is not comparable. */ }
  }
}
