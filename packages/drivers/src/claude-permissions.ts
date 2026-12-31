import type { resolveSettings, Settings } from '@anthropic-ai/claude-agent-sdk'
import type { PermissionFallback, PermissionMode } from '@harness/contract'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

async function readSettings(path: string): Promise<Settings | undefined> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }

  const value = Bun.JSONC.parse(text)
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Claude Code settings must contain an object.')
  return value as Settings
}

// Adapted from T3 Code's ClaudeAdapterV2.ts at 431da7f4e55b82b386e68a9f32c543fac2efedf5.
// See T3CODE-LICENSE.md. The SDK resolves platform-managed and project
// settings. Account files must use the same environment as the SDK query.
export async function claudePermissionFallback(
  requested: PermissionMode,
  cwd: string,
  env: NodeJS.ProcessEnv,
  resolveClaudeSettings: typeof resolveSettings,
): Promise<PermissionFallback | null> {
  if (requested !== 'auto' && requested !== 'full-access') return null
  const home = resolve(cwd, env.CLAUDE_CONFIG_DIR || join(env.HOME || env.USERPROFILE || homedir(), '.claude'))
  try {
    const [user, remote] = await Promise.all([
      readSettings(join(home, 'settings.json')),
      readSettings(join(home, 'remote-settings.json')),
    ])
    const resolved = await resolveClaudeSettings({
      cwd,
      settingSources: ['project', 'local'],
      // The SDK's resolver runs in the host process. Passing an empty remote
      // payload for an account without a cache keeps the host account out.
      serverManagedSettings: remote ?? {},
    })
    const sources = [user, remote, resolved.effective, ...resolved.sources.map(source => source.settings)]
    const autoDisabled = sources.some(settings => {
      // Older Claude settings also permit the lock inside permissions.
      const permissions = settings?.permissions as (Settings['permissions'] & { disableAutoMode?: unknown }) | undefined
      return settings?.disableAutoMode === 'disable' || permissions?.disableAutoMode === 'disable'
    })
    const bypassDisabled = sources.some(settings => settings?.permissions?.disableBypassPermissionsMode === 'disable')
    if (requested === 'auto')
      return autoDisabled ? { requested, effective: 'approval-required', reason: 'settings' } : null
    if (bypassDisabled) return { requested, effective: autoDisabled ? 'approval-required' : 'auto', reason: 'settings' }
    return null
  }
  catch {
    // An unreadable policy cannot establish that either autonomous mode is allowed.
    return { requested, effective: 'approval-required', reason: 'unreadable' }
  }
}
