import type { DriverKind } from './commands'

interface HandoffEndpoint {
  driverKind: DriverKind
  account?: string
  model?: string
  /** The published catalog label when the switch was accepted. */
  modelName?: string
}

/** The provider selections recorded when this exchange started. */
export interface ProviderHandoff {
  from: HandoffEndpoint
  to: HandoffEndpoint
}

/** How each CLI is named to the user, so one spelling serves every surface. */
export const providerNames: Record<DriverKind, string> = {
  acp: 'Custom agent',
  antigravity: 'Antigravity',
  claude: 'Claude Code',
  codex: 'Codex',
  copilot: 'GitHub Copilot',
  cursor: 'Cursor',
  fx: 'fx',
  grok: 'Grok',
  kiro: 'Kiro',
  muse: 'Muse Code',
  opencode: 'OpenCode',
  pi: 'Pi',
}

function endpointLabel({ driverKind, account, model, modelName }: HandoffEndpoint): string {
  return [providerNames[driverKind] ?? driverKind, account, modelName ?? (model === 'default' ? undefined : model)].filter(Boolean).join(' · ')
}

export function handoffDivider(driverKind: DriverKind, handoff?: ProviderHandoff, freshContext = false) {
  if (!handoff) return { title: 'Continued with ' + (providerNames[driverKind] ?? driverKind), from: '', to: '' }
  return { title: freshContext ? 'Provider switch' : 'Context handoff', from: endpointLabel(handoff.from), to: endpointLabel(handoff.to) }
}
