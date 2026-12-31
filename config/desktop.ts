import type { DesktopConfig } from '@stacksjs/types'

/**
 * The installable Mac app. `scripts/package-macos.ts` builds it: it collects
 * what the host needs in `storage/framework/desktop-app`, then runs
 * `buddy build:dmg`, which compiles `app/Desktop/launcher.ts` and signs the app.
 */
export default {
  launcher: {
    appName: 'Buddy',
    bundleId: 'sh.buddy.desktop',
    resources: {
      app: 'storage/framework/desktop-app/app',
      bun: 'storage/framework/desktop-app/bun',
      buddy: 'storage/framework/desktop-app/buddy',
    },
    githubUpdates: 'stacksjs/harness',
  },
} satisfies DesktopConfig
