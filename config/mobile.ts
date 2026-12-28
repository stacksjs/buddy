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
    // The App Store takes an iPad app that shares the screen only if it turns every way.
    orientations: ['portrait', 'landscape-left', 'landscape-right', 'portrait-upside-down'],
    backgroundRefresh: { enabled: true, minimumIntervalMinutes: 15 },
    capabilities,
    usageDescriptions: {
      NSCameraUsageDescription: 'Harness uses the camera to scan the QR code that pairs this device with your computer.',
      NSLocalNetworkUsageDescription: 'Harness connects to your own computers on this network.',
    },
  },
  android: {
    ...app,
    packageName: 'com.stacksjs.harness',
    // iOS has these symbols built in. Android draws the same ones from Hugeicons, as the rest of Harness does.
    nativeIcons: {
      collection: 'hugeicons',
      strokeWidth: 1.5,
      symbols: {
        'archivebox': 'archive',
        'arrow.up': 'arrow-up-02',
        'bubble.left.and.bubble.right': 'message-multiple-01',
        'checkmark': 'tick-02',
        'checkmark.circle': 'checkmark-circle-02',
        'ellipsis.circle': 'more-horizontal-circle-01',
        'gearshape': 'settings-01',
        'pin': 'pin',
        'pin.slash': 'pin-off',
        'questionmark.square.dashed': 'help-square',
        'square.and.pencil': 'pencil-edit-02',
        'stop.fill': 'stop',
        'trash': 'delete-02',
        'tray': 'inbox',
        'tray.and.arrow.up': 'inbox-upload',
        'xmark': 'cancel-01',
      },
    },
    backgroundRefresh: { enabled: true, minimumIntervalMinutes: 15 },
    capabilities,
  },
} satisfies MobileConfig
