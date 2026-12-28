import type { MobileConfig } from '@stacksjs/types'
import pkg from '../package.json'

/**
 * The phone app: native screens, no web view. It has no site of its own. It
 * talks to the computers its owner pairs it with (`/companion` on a host).
 */
const app = {
  appName: 'Harness',
  version: pkg.version,
  renderer: 'native' as const,
  nativeScreensDir: 'resources/native/mobile',
  nativeScreens: {
    '/': 'Threads',
    '/settings': 'Settings',
    '/pair': 'Pair',
    '/new': 'NewThread',
    '/threads/:id': 'Thread',
  },
  nativeApp: 'resources/native/mobile-app.ts',
  tabs: [
    { id: '/', title: 'Threads', symbol: 'bubble.left.and.bubble.right' },
    { id: '/settings', title: 'Settings', symbol: 'gearshape' },
  ],
  appearance: 'system' as const,
  backgroundColor: '#fafaf9',
  backgroundColorDark: '#121316',
  appIcon: 'resources/assets/images/app-icon.png',
}

const capabilities = { localNetwork: true, secureStorage: true, localNotifications: true, clipboard: true, haptics: true, qrScanner: true }

export default {
  ios: {
    ...app,
    bundleId: 'com.stacksjs.harness',
    deploymentTarget: '16.0',
    deviceFamilies: ['iphone', 'ipad'],
    orientations: ['portrait', 'landscape-left', 'landscape-right'],
    backgroundRefresh: { enabled: true, minimumIntervalMinutes: 15 },
    capabilities,
  },
  android: {
    ...app,
    packageName: 'com.stacksjs.harness',
    backgroundRefresh: { enabled: true, minimumIntervalMinutes: 15 },
    capabilities,
  },
} satisfies MobileConfig
