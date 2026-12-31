export const environmentDescriptorPath = '/.well-known/harness/environment'

/** Stable across routes to the same installation and across host restarts. */
export interface EnvironmentDescriptor {
  environmentId: string
  label: string
  platform: { os: string, arch: string }
  serverVersion: string
  capabilities: { threadSearch: boolean, directPairing: boolean }
}
