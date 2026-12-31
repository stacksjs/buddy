import { expect, test } from 'bun:test'
import { openPreviewWindow } from '../src/browser-preview-window'

const address = 'http://127.0.0.1:5173'
const owner = 'http://127.0.0.1:5878'
const image = 'data:image/png;base64,AAAA'

function fixture() {
  type Bridge = Parameters<typeof openPreviewWindow>[0]
  const calls: string[] = []
  const scripts: string[] = []
  const listeners = new Set<Parameters<Bridge['onClose']>[0]>()
  const launch = Promise.withResolvers<void>()
  const first = Promise.withResolvers<string>()
  const second = Promise.withResolvers<string>()
  let options: Parameters<Bridge['open']>[0] | undefined
  const bridge: Bridge = {
    open: (value) => {
      options = value
      return launch.promise
    },
    onClose: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    _call: async (action, data, name) => {
      if (action === 'executeJavaScript') {
        scripts.push(data!.code)
        if (scripts.length === 1) first.resolve(data!.code)
        if (scripts.length === 2) second.resolve(data!.code)
      }
      else calls.push(action + ' ' + name)
      return true
    },
  }
  return { bridge, calls, scripts, listeners, launch, first, second, options: () => options! }
}

test('mirrors live frames into a local viewer and stops on the matching native close', async () => {
  const { bridge, calls, first, second, listeners, launch, options } = fixture()
  const controller = new AbortController()
  let frame = image
  const opening = openPreviewWindow(bridge, address, owner, async () => frame, controller.signal, () => calls.push('closed'))
  const { name, html } = options()
  expect(options()).toMatchObject({ name, parent: 'main', alwaysOnTop: true })
  expect(html).toContain("default-src 'none'")
  expect(html).not.toContain(address)
  launch.resolve()
  await opening
  expect(await first.promise).toContain(image)
  frame = 'data:image/png;base64,BBBB'
  expect(await second.promise).toContain(frame)
  for (const listener of listeners) listener({ windowId: 'main' })
  expect(calls).toEqual([])
  for (const listener of listeners) listener({ windowId: name })
  controller.abort()
  expect(calls).toEqual(['closed', 'destroy ' + name])
  expect(listeners.size).toBe(0)
})

test('uses a remote host listener only as the title of an isolated Craft viewer', async () => {
  const { bridge, options, launch, first } = fixture()
  const controller = new AbortController()
  const opening = openPreviewWindow(bridge, address, 'https://paired.example', async () => image, controller.signal, () => {}, true)
  expect(options()).toMatchObject({ title: 'Preview · 127.0.0.1:5173' })
  expect(options().html).not.toContain(address)
  launch.resolve()
  await opening
  expect(await first.promise).toContain(image)
  controller.abort()
})

test('pauses while capture is obscured and discards an in-flight frame on close', async () => {
  const { bridge, calls, scripts, launch, options } = fixture()
  const controller = new AbortController()
  const inFlight = Promise.withResolvers<string>()
  const capturing = Promise.withResolvers<void>()
  let samples = 0
  const opening = openPreviewWindow(bridge, address, owner, async () => {
    if (++samples === 1) throw new Error('Covered')
    capturing.resolve()
    return inFlight.promise
  }, controller.signal, () => calls.push('closed'))
  launch.resolve()
  await opening
  await capturing.promise
  expect(scripts.at(-1)).toContain('const source = null')
  controller.abort()
  inFlight.resolve(image)
  await Promise.resolve()
  expect(scripts).toHaveLength(1)
  expect(calls).toEqual(['closed', 'destroy ' + options().name])
})

test('destroys a child that opens after the owning pane closes', async () => {
  const { bridge, calls, listeners, launch, options } = fixture()
  const controller = new AbortController()
  const opening = openPreviewWindow(bridge, address, owner, async () => image, controller.signal, () => calls.push('closed'))
  controller.abort()
  const { name } = options()
  expect(calls).toEqual(['closed'])
  expect(listeners.size).toBe(0)
  launch.resolve()
  await opening
  expect(calls).toEqual(['closed', 'destroy ' + name])
})

test('rejects a Buddy address and cleans up listeners on native rejection', async () => {
  const { bridge, calls, listeners, launch, options } = fixture()
  const signal = new AbortController().signal
  await expect(openPreviewWindow(bridge, owner, owner, async () => image, signal, () => calls.push('closed'))).rejects.toThrow()
  expect(options()).toBeUndefined()
  const opening = openPreviewWindow(bridge, address, owner, async () => image, signal, () => calls.push('closed'))
  launch.reject(new Error('Unsupported platform'))
  await expect(opening).rejects.toThrow('Unsupported platform')
  expect(calls).toEqual(['closed'])
  expect(listeners.size).toBe(0)
})
