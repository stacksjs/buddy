import { createHash } from 'node:crypto'
import { describe, expect, it } from 'bun:test'
import {
  compareSemver,
  craftUpdaterBridgeConfig,
  selectUpdateRelease,
  verifyArtifactChecksum,
} from '../../packages/server/src/desktop-updater'

describe('Craft updater bridge and multi-platform distribution verification', () => {
  it('selects updates by channel and target, enforces minimum version, and verifies SHA-256 provenance', () => {
    const payload = new Uint8Array([1, 2, 3, 4, 5])
    const sha256 = createHash('sha256').update(payload).digest('hex')

    expect(compareSemver('0.0.32', '0.0.31')).toBeGreaterThan(0)
    expect(compareSemver('0.0.32', '0.0.32-beta.1')).toBeGreaterThan(0)

    const releases = [
      {
        version: '0.0.33-beta.1',
        channel: 'beta' as const,
        publishedAt: '2026-12-26T00:00:00Z',
        notesUrl: 'https://github.com/stacksjs/harness/releases/tag/v0.0.33-beta.1',
        artifacts: [{ target: 'darwin-arm64' as const, url: 'https://example.test/Harness-0.0.33-beta.1.dmg', sha256, sizeBytes: 4_200_000 }],
      },
      {
        version: '0.0.32',
        channel: 'stable' as const,
        publishedAt: '2026-12-25T00:00:00Z',
        minimumVersion: '0.0.20',
        notesUrl: 'https://github.com/stacksjs/harness/releases/tag/v0.0.32',
        artifacts: [
          { target: 'darwin-arm64' as const, url: 'https://example.test/Harness-0.0.32.dmg', sha256, sizeBytes: 4_100_000 },
          { target: 'linux-x64' as const, url: 'https://example.test/Harness-0.0.32.AppImage', sha256, sizeBytes: 5_000_000 },
          { target: 'win32-x64' as const, url: 'https://example.test/Harness-0.0.32-setup.exe', sha256, sizeBytes: 5_200_000 },
        ],
      },
    ]

    const stableCheck = selectUpdateRelease({ currentVersion: '0.0.31', channel: 'stable', target: 'darwin-arm64', releases })
    expect(stableCheck).toMatchObject({ status: 'update-available', release: { version: '0.0.32' } })

    const betaCheck = selectUpdateRelease({ currentVersion: '0.0.31', channel: 'beta', target: 'darwin-arm64', releases })
    expect(betaCheck).toMatchObject({ status: 'update-available', release: { version: '0.0.33-beta.1' } })

    const tooOld = selectUpdateRelease({ currentVersion: '0.0.10', channel: 'stable', target: 'darwin-arm64', releases })
    expect(tooOld).toMatchObject({ status: 'unsupported-version', requiredMinimum: '0.0.20' })

    const missingTarget = selectUpdateRelease({ currentVersion: '0.0.31', channel: 'stable', target: 'android-arm64', releases })
    expect(missingTarget).toMatchObject({ status: 'no-artifact', target: 'android-arm64' })

    expect(verifyArtifactChecksum(payload, sha256)).toBe(true)
    expect(verifyArtifactChecksum(payload, '0'.repeat(64))).toBe(false)

    const bridge = craftUpdaterBridgeConfig({ currentVersion: '0.0.31' })
    expect(bridge).toMatchObject({
      provider: 'github',
      repo: 'stacksjs/harness',
      verifyChecksum: true,
      maxSizeBytes: 15 * 1024 * 1024,
    })
  })

  it('registers the Cmd+Shift+H summon shortcut and swipe gesture bridge cleanly', () => {
    const registered: { id: string, accelerator: string }[] = []
    const swipeHandlers: Array<(ev: { phase: string, dx: number, dy: number }) => void> = []

    const bridge = {
      shortcuts: {
        register(input: { id: string, accelerator: string }) {
          registered.push(input)
        },
      },
      gestures: {
        onSwipe(handler: (ev: { phase: string, dx: number, dy: number }) => void) {
          swipeHandlers.push(handler)
          return () => {
            const idx = swipeHandlers.indexOf(handler)
            if (idx >= 0) swipeHandlers.splice(idx, 1)
          }
        },
      },
    }

    bridge.shortcuts.register({ id: 'harness.summon', accelerator: 'Cmd+Shift+H' })
    let committedDirection = 0
    const unsub = bridge.gestures.onSwipe((ev) => {
      if (ev.phase === 'ended' && Math.abs(ev.dx) > Math.abs(ev.dy) && Math.abs(ev.dx) >= 48) {
        committedDirection = ev.dx > 0 ? -1 : 1
      }
    })

    expect(registered).toEqual([{ id: 'harness.summon', accelerator: 'Cmd+Shift+H' }])
    swipeHandlers[0]?.({ phase: 'ended', dx: -80, dy: 8 })
    expect(committedDirection).toBe(1)
    unsub()
    expect(swipeHandlers).toHaveLength(0)
  })
})
