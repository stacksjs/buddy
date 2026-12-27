import type { HostSettings } from '@harness/contract'
import { acceptedSettings, settingsDelta } from '@harness/contract'

/**
 * Preferences a browser keeps for itself that make sense somewhere else.
 *
 * An allowlist, because the same storage holds drafts, pairing attempts, and
 * recent threads, and none of those belong in a file someone may share.
 */
export const transferredPreferences = [
  'harness.diffFileOpening', 'harness.diffHideTestFiles', 'harness.diffIgnoreWhitespace', 'harness.diffLayout', 'harness.diffTreeOpen',
  'harness.diffTreeWidth', 'harness.diffWrap', 'harness.keybindings.v1', 'harness.send-shortcut', 'harness.showContextWindow',
  'harness.sidebarWidth', 'harness.terminalFontFamily', 'harness.terminalFontSize', 'harness.thread-in-app-notices',
  'harness.thread-notification-mode', 'harness.thread-notifications-skip-finished', 'harness.tool-call-visibility',
  'harness.workspace-editor.v1', 'harness.workspaceDetailsOpen',
] as const

const FORMAT = 'harness-settings'
const MAX_FILE = 256_000
const appearances = ['light', 'dark', 'auto']
const diffColors = ['red-green', 'blue-orange']

export interface DevicePreferences {
  appearance?: string
  diffColors?: string
  stored: Record<string, string>
}

type Reader = Pick<Storage, 'getItem'>

export function settingsFile({ hostName: _, ...host }: HostSettings, storage: Reader, look: { appearance: string, diffColors: string }): string {
  const stored = Object.fromEntries(transferredPreferences.flatMap((key) => {
    const value = storage.getItem(key)
    return value === null ? [] : [[key, value]]
  }))
  return `${JSON.stringify({ format: FORMAT, version: 1, host, device: { ...look, stored } }, null, 2)}\n`
}

/** What a settings file would change here. Anything this version does not understand is left out. */
export function readSettingsFile(text: string, current: HostSettings): { host: Partial<HostSettings>, device: DevicePreferences } {
  let file: { format?: unknown, version?: unknown, host?: unknown, device?: { appearance?: unknown, diffColors?: unknown, stored?: unknown } } | null = null
  if (text.length <= MAX_FILE) {
    try { file = JSON.parse(text) }
    catch { /* Reported below with every other unusable file. */ }
  }
  if (!file || typeof file !== 'object' || file.format !== FORMAT) throw new Error('This is not a Harness settings file.')
  if (file.version !== 1) throw new Error('This settings file is from a newer version of Harness. Update Harness, then try again.')
  const { appearance, diffColors: colors, stored } = file.device ?? {}
  // A name belongs to one machine, so a file never carries it to another.
  const { hostName: _, ...host } = acceptedSettings(file.host)
  const values = stored && typeof stored === 'object' ? stored as Record<string, unknown> : {}
  return {
    host: settingsDelta(current, host),
    device: {
      ...(typeof appearance === 'string' && appearances.includes(appearance) && { appearance }),
      ...(typeof colors === 'string' && diffColors.includes(colors) && { diffColors: colors }),
      stored: Object.fromEntries(transferredPreferences.flatMap((key) => {
        const value = Object.hasOwn(values, key) ? values[key] : undefined
        return typeof value === 'string' ? [[key, value]] : []
      })),
    },
  }
}
