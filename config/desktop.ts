import { join } from 'node:path'
import type { resolveMacosDesktop } from '@stacksjs/desktop-build'
import { version } from '../package.json'

const config: { macos: Parameters<typeof resolveMacosDesktop>[0] } = {
  macos: {
    appName: 'Buddy',
    bundleId: 'sh.buddy.desktop',
    version,
    category: 'public.app-category.developer-tools',
    icon: 'docs/public/images/logo.png',
    minimumSystemVersion: '13.0',
    agent: {
      appRoutes: false,
      resources: { 'buddy-cli': join(import.meta.dir, '../storage/framework/desktop/helper/buddy-cli') },
    },
    nativeScreens: ['Main'],
    nativeScreensDir: 'resources/native',
    initialScreen: 'Main',
    window: { width: 1230, height: 780, minWidth: 930, minHeight: 580, titlebarStyle: 'transparent', trafficLights: [20, 21] },
  },
}
export default config
