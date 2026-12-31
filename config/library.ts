import type { LibraryConfig } from '@stacksjs/types'

/**
 * Buddy ships application releases rather than workspace npm packages.
 * All other library fields inherit Stacks framework defaults.
 */
export default {
  repository: 'stacksjs/harness',
  author: 'Chris Breuer',
  contributors: ['Chris Breuer <chris@stacksjs.com>'],
  releaseable: false,
} satisfies LibraryConfig
