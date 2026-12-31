import type { AppConfig } from '@stacksjs/types'
import { env } from '@stacksjs/env'

/**
 * Core application metadata. Omitted keys inherit Stacks framework defaults.
 */
export default {
  name: env.APP_NAME ?? 'Buddy',
  description: 'Run your coding agents, review their work, and keep your dependencies current.',
  env: env.APP_ENV ?? 'local',
  url: env.APP_URL ?? 'stacks.localhost',
  debug: env.DEBUG ?? false,
  key: env.APP_KEY,
  timezone: 'America/Los_Angeles',
} satisfies AppConfig
