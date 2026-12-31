export const environmentsPath = '/settings/environments'
export const environmentReturnPath = environmentsPath + '/connected'
export const environmentOpenPath = '/environment/open'
export const environmentProbePath = '/environment/ready'
export const desktopEnvironmentSwitchPath = '/desktop/environment'
export const desktopSshSwitchPath = '/desktop/environment/ssh'
export const desktopTailnetPath = '/desktop/tailscale'

export interface DesktopTailnetState {
  port?: number
  origin?: string
  error?: string
}
export const environmentVerifyPath = environmentOpenPath + '/verified'

export type EnvironmentRouteFailure = 'sign-in-refused' | 'different-environment' | 'identity-unavailable'


export function isEnvironmentId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value)
}

export function directOrigin(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 300 || value.includes('?') || value.includes('#')) return undefined
  const url = URL.parse(value)
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || url.pathname !== '/') return undefined
  return url.origin
}

export function tailnetHttpsOrigin(authority: string): string | undefined {
  if (!/^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net(?::[0-9]{1,5})?$/iu.test(authority)) return
  return directOrigin(`https://${authority}`)
}
