/**
 * Settings that belong to the host, not to the browser looking at it.
 *
 * Harness kept every preference in `localStorage`, which made each of them a
 * property of one browser profile on one origin. That is right for a chord
 * bound to a keyboard and wrong for "which agent new threads start with": the
 * phone and the laptop pointed at the same host disagreed, and the setting was
 * lost with the browser store. These live in the event log instead, so every
 * client of a host reads the same answer and a second host keeps its own.
 *
 * Validation is part of the contract rather than the view's job. The values
 * arrive from a client this server does not control and are replayed from a
 * log older builds wrote, so both paths need the same answer to "is this
 * still a value we accept?".
 */

import type { DriverKind } from './commands'
import type { PermissionMode } from './permission-modes'
import { isPermissionMode } from './permission-modes'

export type FollowUpBehavior = 'queue' | 'steer'
export type TerminalShell = 'system' | 'den'
export type ClaudeIdleCompaction = 'whenReturning' | 'beforeCacheExpires' | 'off'

export const snoozeDays = ['today', 'tomorrow', 'sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const
export type SnoozeDay = typeof snoozeDays[number]
export type SnoozePreset = Readonly<{ kind: 'after', minutes: number } | { kind: 'at', day: SnoozeDay, time: string }>
export const maxSnoozePresets = 8
export const maxSnoozeMinutes = 30 * 24 * 60
export const defaultSnoozePresets: readonly SnoozePreset[] = Object.freeze([
  Object.freeze({ kind: 'after', minutes: 60 }),
  Object.freeze({ kind: 'after', minutes: 180 }),
  Object.freeze({ kind: 'at', day: 'today', time: '18:00' }),
  Object.freeze({ kind: 'at', day: 'tomorrow', time: '09:00' }),
  Object.freeze({ kind: 'at', day: 'monday', time: '09:00' }),
] satisfies SnoozePreset[])

export function snoozePresetKey(preset: SnoozePreset): string {
  return preset.kind === 'after' ? `after:${preset.minutes}` : `at:${preset.day}:${preset.time}`
}

export function sameSnoozePresets(first: readonly SnoozePreset[], second: readonly SnoozePreset[]): boolean {
  return first.length === second.length && first.every((preset, index) => snoozePresetKey(preset) === snoozePresetKey(second[index]!))
}

function acceptedSnoozePresets(value: unknown): SnoozePreset[] | undefined {
  if (!Array.isArray(value) || value.length > maxSnoozePresets) return
  const presets: SnoozePreset[] = []
  for (const candidate of value) {
    if (!candidate || typeof candidate !== 'object') return
    const { kind, minutes, day, time } = candidate as Record<string, unknown>
    if (kind === 'after' && typeof minutes === 'number' && Number.isInteger(minutes) && minutes >= 1 && minutes <= maxSnoozeMinutes) {
      presets.push({ kind, minutes })
    }
    else if (kind === 'at' && snoozeDays.includes(day as SnoozeDay) && typeof time === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(time)) {
      presets.push({ kind, day: day as SnoozeDay, time })
    }
    else return
  }
  return presets
}

export interface ClaudeAccountCompaction {
  /** Null inherits the host setting. */
  idleCompaction?: ClaudeIdleCompaction | null
  /** Null inherits the host setting. Default lets Claude Code choose. */
  autoCompactAfter?: number | 'default' | null
}

function validClaudeIdleCompaction(value: unknown): value is ClaudeIdleCompaction {
  return value === 'whenReturning' || value === 'beforeCacheExpires' || value === 'off'
}

function validClaudeAutoCompactAfter(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100_000 && value <= 1_000_000
}

export function acceptedClaudeAccountCompaction(value: unknown): ClaudeAccountCompaction {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const { idleCompaction, autoCompactAfter } = value as Record<string, unknown>
  return {
    ...(idleCompaction === null || validClaudeIdleCompaction(idleCompaction) ? { idleCompaction } : {}),
    ...(autoCompactAfter === null || autoCompactAfter === 'default' || validClaudeAutoCompactAfter(autoCompactAfter) ? { autoCompactAfter } : {}),
  }
}

export interface HostSettings {
  /** What this host is called on every device. Null uses the machine's own name. */
  hostName: string | null
  /** The agent a new thread starts with, unless the composer overrides it. */
  defaultDriver: DriverKind
  /** Null keeps the host's legacy approval behavior. */
  defaultPermissionMode?: PermissionMode | null
  /** Whether a message sent during a turn joins the queue or steers the turn. */
  followUpBehavior: FollowUpBehavior
  /** Shell for new local terminals. */
  terminalShell: TerminalShell
  /** When to compact an idle Claude conversation with a large context. */
  claudeIdleCompaction: ClaudeIdleCompaction
  /** Claude Code's own automatic compaction window, or null for its default. */
  claudeAutoCompactAfter: number | null
  /** Null disables inactivity settlement on this host. */
  autoSettleAfterDays: number | null
  /** Prevent idle sleep while agents are working on this host. */
  keepAwakeWhileAgentsWork: boolean
  /** Look for newer provider CLI releases when viewing Providers. */
  enableProviderUpdateChecks: boolean
  /** Continue eligible native conversations interrupted by a host restart. */
  continueThreadsAfterRestart: boolean
  /** Continue a thread by itself once the usage limit that stopped it resets. */
  resumeAfterUsageLimit: boolean
  /** Ordered menu presets; an empty list leaves only the custom-date action. */
  snoozePresets: readonly SnoozePreset[]
}

/** Every agent a new thread can start with by name. A custom agent (`acp`) needs a saved account that says what to run. */
const DRIVER_KINDS: readonly DriverKind[] = ['claude', 'codex', 'cursor', 'opencode', 'grok', 'kiro', 'pi', 'copilot', 'antigravity', 'muse', 'fx']
const FOLLOW_UP_BEHAVIORS: readonly FollowUpBehavior[] = ['queue', 'steer']

export const defaultHostSettings: Readonly<HostSettings> = Object.freeze({
  hostName: null,
  defaultDriver: 'claude',
  defaultPermissionMode: null,
  followUpBehavior: 'queue',
  terminalShell: 'system',
  claudeIdleCompaction: 'whenReturning',
  claudeAutoCompactAfter: null,
  autoSettleAfterDays: 7,
  keepAwakeWhileAgentsWork: true,
  enableProviderUpdateChecks: true,
  continueThreadsAfterRestart: true,
  resumeAfterUsageLimit: false,
  snoozePresets: defaultSnoozePresets,
})

export const MAX_HOST_NAME = 64

/** A usable host name, null for a blank one that returns to the machine's own, or undefined when it cannot be used. */
export function acceptedHostName(value: unknown): string | null | undefined {
  if (value === null) return null
  if (typeof value !== 'string') return undefined
  const name = value.trim()
  if (!name) return null
  return name.length <= MAX_HOST_NAME && !/\p{C}/u.test(name) ? name : undefined
}

/** Settings that describe the machine, which no project or profile can answer for itself. */
const MACHINE_SETTINGS = ['hostName', 'keepAwakeWhileAgentsWork', 'enableProviderUpdateChecks'] as const
type MachineSetting = typeof MACHINE_SETTINGS[number]

/** A fresh, mutable copy of the defaults. */
export function hostSettings(): HostSettings {
  return { ...defaultHostSettings, snoozePresets: [...defaultSnoozePresets] }
}

/**
 * What one project answers differently from the host it runs on.
 *
 * Only the keys a project actually pins are here, and an absent key does not
 * mean "the default": it means "whatever the host says now". Pin the agent for
 * one project and a later change to the host default leaves that project
 * alone, while every project that pinned nothing follows along.
 */
export type ProjectSettings = Partial<Omit<HostSettings, MachineSetting>>

/**
 * A profile answers in the same shape, and sits between the host and the
 * project: a space for client work can start its threads in one agent without
 * the host default moving for everything else, and a project inside it can
 * still answer for itself.
 */
export type ProfileSettings = ProjectSettings

const SETTING_KEYS = Object.keys(defaultHostSettings) as Array<keyof HostSettings>

/**
 * The settings in force at one point in the tree: each scope's own answers
 * over the ones before it, the host first and the narrowest last.
 *
 * Variadic rather than one argument per scope, so a caller that knows only
 * about a project reads the same as one that layers a profile under it.
 */
export function effectiveSettings(host: HostSettings, ...scopes: Array<ProjectSettings | undefined>): HostSettings {
  return Object.assign({ ...host }, ...scopes)
}

/**
 * The settings keys of this build, from a list a client sent or an older log
 * holds. Same reasoning as `acceptedSettings`: a key this build has retired is
 * dropped rather than carried into the projection.
 */
export function acceptedSettingKeys(value: unknown): Array<keyof HostSettings> {
  return Array.isArray(value) ? SETTING_KEYS.filter(key => value.includes(key)) : []
}

function projectSettingKey(key: keyof HostSettings): key is keyof ProjectSettings {
  return !MACHINE_SETTINGS.includes(key as MachineSetting)
}

export function acceptedProjectSettingKeys(value: unknown): Array<keyof ProjectSettings> {
  return acceptedSettingKeys(value).filter(projectSettingKey)
}

export function acceptedProjectSettings(value: unknown): ProjectSettings {
  const settings = acceptedSettings(value)
  for (const key of MACHINE_SETTINGS) delete settings[key]
  return settings
}

/**
 * Only the accepted changes that differ from what this project already pins.
 *
 * Deliberately not compared against the effective settings. Choosing the agent
 * the host happens to default to is still worth recording, because it pins
 * that agent for this project against a later change to the host default.
 */
export function projectSettingsDelta(current: ProjectSettings, changes: unknown): ProjectSettings {
  const accepted = acceptedProjectSettings(changes)
  const delta: ProjectSettings = {}
  for (const [key, value] of Object.entries(accepted) as Array<[keyof ProjectSettings, never]>) {
    const held = current[key]
    const unchanged = key === 'snoozePresets'
      ? held !== undefined && sameSnoozePresets(held as readonly SnoozePreset[], value)
      : held === value
    if (!unchanged) delta[key] = value
  }
  return delta
}

/**
 * The subset of `changes` this build accepts.
 *
 * Unknown keys and unusable values are dropped rather than rejected wholesale,
 * so a client one release ahead can set two settings and have the one this
 * host understands take effect. The reducer decides what to do with an empty
 * result; replay uses the same filter so a value retired between builds falls
 * back to the default instead of poisoning the projection.
 */
export function acceptedSettings(changes: unknown): Partial<HostSettings> {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) return {}
  const source = changes as Record<string, unknown>
  const accepted: Partial<HostSettings> = {}
  const hostName = acceptedHostName(source.hostName)
  if (hostName !== undefined) accepted.hostName = hostName
  if (DRIVER_KINDS.includes(source.defaultDriver as DriverKind))
    accepted.defaultDriver = source.defaultDriver as DriverKind
  if (source.defaultPermissionMode === null || isPermissionMode(source.defaultPermissionMode))
    accepted.defaultPermissionMode = source.defaultPermissionMode
  if (FOLLOW_UP_BEHAVIORS.includes(source.followUpBehavior as FollowUpBehavior))
    accepted.followUpBehavior = source.followUpBehavior as FollowUpBehavior
  if (source.terminalShell === 'system' || source.terminalShell === 'den')
    accepted.terminalShell = source.terminalShell
  if (validClaudeIdleCompaction(source.claudeIdleCompaction))
    accepted.claudeIdleCompaction = source.claudeIdleCompaction
  const threshold = source.claudeAutoCompactAfter
  if (threshold === null || validClaudeAutoCompactAfter(threshold))
    accepted.claudeAutoCompactAfter = threshold
  const days = source.autoSettleAfterDays
  if (days === null || (typeof days === 'number' && days >= 1 && days <= 90))
    accepted.autoSettleAfterDays = days
  if (typeof source.keepAwakeWhileAgentsWork === 'boolean')
    accepted.keepAwakeWhileAgentsWork = source.keepAwakeWhileAgentsWork
  if (typeof source.enableProviderUpdateChecks === 'boolean')
    accepted.enableProviderUpdateChecks = source.enableProviderUpdateChecks
  if (typeof source.continueThreadsAfterRestart === 'boolean')
    accepted.continueThreadsAfterRestart = source.continueThreadsAfterRestart
  if (typeof source.resumeAfterUsageLimit === 'boolean')
    accepted.resumeAfterUsageLimit = source.resumeAfterUsageLimit
  const presets = acceptedSnoozePresets(source.snoozePresets)
  if (presets) accepted.snoozePresets = presets
  return accepted
}

/** Only the accepted changes that differ from what is in force. */
export function settingsDelta(current: HostSettings, changes: unknown): Partial<HostSettings> {
  const accepted = acceptedSettings(changes)
  const delta: Partial<HostSettings> = {}
  for (const [key, value] of Object.entries(accepted) as Array<[keyof HostSettings, never]>) {
    const unchanged = key === 'snoozePresets' ? sameSnoozePresets(current.snoozePresets, value) : current[key] === value
    if (!unchanged) delta[key] = value
  }
  return delta
}
