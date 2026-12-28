import { expect, it } from 'bun:test'
import { craftThreadNotifications } from '../src/browser-thread-attention'

it('delivers Craft mobile thread alerts and accepts taps scoped to this Buddy host', async () => {
  const origin = 'https://harness.example.test'
  const sessionNotice = { id: 'harness-thread-42', title: 'Approval needed', body: 'Review changes', silent: true }
  let scheduled: unknown
  let tap: ((payload: unknown) => void) | undefined
  const opened: string[] = []
  const mobile = {
    platform: 'ios',
    capabilities: { localNotifications: true },
    notifications: {
      supportsSilent: true,
      show: () => { throw new Error('Use the local scheduler directly on mobile') },
      schedule: async (options: unknown) => { scheduled = options },
      onTap(callback: (payload: unknown) => void) {
        tap = callback
        return () => { tap = undefined }
      },
    },
    permissions: { check: async () => 'undetermined', request: async () => 'granted' },
  }
  expect(craftThreadNotifications({ ...mobile, capabilities: {} }, origin)).toBeUndefined()
  expect(craftThreadNotifications({ ...mobile, platform: 'macos' }, origin)).toBe(mobile.notifications)
  const bridge = craftThreadNotifications(mobile, origin)!
  expect(await bridge.getPermissionStatus?.()).toBe('undetermined')
  expect(await bridge.requestPermission?.()).toBe(true)
  await bridge.show(sessionNotice)
  const data = { kind: 'harness-thread', origin, notificationId: sessionNotice.id }
  expect(scheduled).toEqual({ ...sessionNotice, data })

  const unsubscribe = bridge.onClick?.(({ notificationId }) => opened.push(notificationId))
  tap?.({ ...data, origin: 'https://another-host.example.test' })
  tap?.({ ...data, notificationId: 'https://outside.example.test' })
  tap?.({ ...data, notificationId: 'harness-thread-9007199254740993' })
  tap?.({ ...data, kind: 'some-other-notification' })
  tap?.(data)
  unsubscribe?.()
  tap?.(data)
  expect(opened).toEqual([sessionNotice.id])
})
