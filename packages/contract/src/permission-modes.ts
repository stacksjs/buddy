import type { DriverKind } from './commands'

// Ordered from the most restrictive mode to the least restrictive one.
export const permissionModes = ['approval-required', 'auto-accept-edits', 'auto', 'full-access'] as const
export type PermissionMode = typeof permissionModes[number]

export interface PermissionFallback {
  requested: 'auto' | 'full-access'
  effective: 'approval-required' | 'auto'
  reason: 'settings' | 'unreadable'
}

export function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === 'string' && permissionModes.includes(value as PermissionMode)
}

export function isPermissionModeAbove(mode: PermissionMode, ceiling?: PermissionMode): boolean {
  return ceiling !== undefined && permissionModes.indexOf(mode) > permissionModes.indexOf(ceiling)
}

export function supportsPermissionMode(driver: DriverKind, mode: PermissionMode): boolean {
  // Muse Code has no mode that accepts only file edits.
  return mode === 'approval-required' || driver === 'claude' || driver === 'codex' || (driver === 'muse' && mode !== 'auto-accept-edits')
}

export function effectivePermissionMode(driver: DriverKind, selected?: PermissionMode, ceiling?: PermissionMode): PermissionMode | undefined {
  // An unset mode preserves the legacy host behavior. A managed ceiling must
  // still constrain older threads, so use Supervised in that case.
  if (selected === undefined) return ceiling === undefined ? undefined : 'approval-required'
  const permitted = ceiling !== undefined && isPermissionModeAbove(selected, ceiling) ? ceiling : selected
  return supportsPermissionMode(driver, permitted) ? permitted : 'approval-required'
}
