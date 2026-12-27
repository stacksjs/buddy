import type { DriverKind } from '@harness/contract'

/**
 * Each CLI's own sign-in flow. The CLIs hold their credentials; Harness only
 * runs the command on the host, in a terminal the person can answer in.
 */
export const agentLoginCommands: Readonly<Record<Exclude<DriverKind, 'acp'>, string>> = {
  'claude': 'claude auth login',
  'codex': 'codex login',
  'opencode': 'opencode auth login',
  'cursor': 'cursor-agent login',
  'grok': 'grok login',
  'kiro': 'kiro-cli login',
  'pi': 'pi',
  'copilot': 'copilot login',
  'antigravity': 'agy login',
  'muse': 'muse login',
  'fx': 'fx login',
}

/** Undefined for anything that is not a known agent, including inherited keys. */
export function agentLoginCommand(kind: unknown): string | undefined {
  return typeof kind === 'string' && Object.hasOwn(agentLoginCommands, kind)
    ? agentLoginCommands[kind as keyof typeof agentLoginCommands] : undefined
}
