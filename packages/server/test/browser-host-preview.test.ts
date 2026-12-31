import { expect, spyOn, test } from 'bun:test'
import type { SendPreviewInput } from '../src/browser-host-preview'
import { followHostPreview, hostPreviewProfiles, hostPreviewKeyInput, hostPreviewPoint } from '../src/browser-host-preview'
import { parsePreviewBrowserInput } from '../src/preview-browser-input'

test('maps contained preview coordinates and ignores the letterbox', () => {
  const canvas = {
    width: 1024,
    height: 720,
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 512, height: 400 }),
  } as HTMLCanvasElement
  expect(hostPreviewPoint(canvas, 266, 220)).toEqual({ x: 0.5, y: 0.5, frame: { width: 1024, height: 720 } })
  expect(hostPreviewPoint(canvas, 266, 39)).toBeUndefined()
  expect(hostPreviewPoint(canvas, 522, 220)).toBeUndefined()
})

test('accepts bounded page input and rejects browser shortcuts', () => {
  expect(hostPreviewKeyInput({ key: '𐀀' } as KeyboardEvent)).toEqual({ type: 'text', text: '𐀀' })
  expect(hostPreviewKeyInput({ key: 'L', metaKey: true } as KeyboardEvent)).toBeUndefined()
  expect(parsePreviewBrowserInput({ type: 'click', x: 1, y: 0 })).toBeUndefined()
  expect(parsePreviewBrowserInput({ type: 'scroll', x: 0, y: 0, dx: 0, dy: 2401 })).toBeUndefined()
  expect(parsePreviewBrowserInput({ type: 'text', text: 'a'.repeat(2049) })).toBeUndefined()
  expect(parsePreviewBrowserInput({ type: 'key', key: 'Control+a' })).toEqual({ type: 'key', key: 'Control+a' })
})

const id = 'c19a68f2-3ca2-4260-91d0-af4905d15d23'
const base = '/s/420/preview-browser'
const address = 'http://127.0.0.1:4321/'

function canvasFixture() {
  const page = new EventTarget()
  const clearRect = () => clears++
  let clears = 0
  return {
    canvas: {
      ownerDocument: { defaultView: page },
      getContext: () => ({ clearRect }),
    } as unknown as HTMLCanvasElement,
    page,
    cleared: () => clears,
  }
}

test('clears the view and closes the host session when the paired credential loses access', async () => {
  const mocked = spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ id }, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ error: 'This device has lost access to the preview.' }, { status: 401 }))
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
  try {
    const { canvas, cleared } = canvasFixture()
    await expect(followHostPreview(canvas, 420, address, new AbortController().signal, () => {}))
      .rejects.toThrow('This device has lost access to the preview.')
    expect(cleared()).toBe(2)
    expect(mocked).toHaveBeenLastCalledWith(base + '/' + id, expect.objectContaining({ method: 'DELETE', keepalive: true }))
  }
  finally { mocked.mockRestore() }
})

test('closes a host session acknowledged after the preview pane has closed', async () => {
  const controller = new AbortController()
  const creation = Promise.withResolvers<Response>()
  const requests: string[] = []
  const mocked = spyOn(globalThis, 'fetch').mockImplementation(((input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(init?.method + ' ' + input)
    return init?.method === 'POST' ? creation.promise : Promise.resolve(new Response(null, { status: 204 }))
  }) as typeof fetch)
  try {
    const { canvas } = canvasFixture()
    const pending = followHostPreview(canvas, 420, address, controller.signal, () => {})
    controller.abort()
    creation.resolve(Response.json({ id }, { status: 201 }))
    await pending
    expect(requests).toEqual(['POST ' + base, 'DELETE ' + base + '/' + id])
  }
  finally { mocked.mockRestore() }
})

test('releases the host session when navigation starts with a frame request in flight', async () => {
  const requested = Promise.withResolvers<void>()
  const requests: string[] = []
  const mocked = spyOn(globalThis, 'fetch').mockImplementation(((input: RequestInfo | URL, init?: RequestInit) => {
    requests.push((init?.method || 'GET') + ' ' + input)
    if (init?.method === 'POST') return Promise.resolve(Response.json({ id }, { status: 201 }))
    if (init?.method === 'DELETE') return Promise.resolve(new Response(null, { status: 204 }))
    requested.resolve()
    return new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true }))
  }) as typeof fetch)
  try {
    const { canvas, page } = canvasFixture()
    const pending = followHostPreview(canvas, 420, address, new AbortController().signal, () => {})
    await requested.promise
    page.dispatchEvent(new Event('pagehide'))
    await pending
    expect(requests).toEqual(['POST ' + base, 'GET ' + base + '/' + id, 'DELETE ' + base + '/' + id])
  }
  finally { mocked.mockRestore() }
})

test('hides the host preview control when the workspace endpoint cannot offer it', async () => {
  const browserProfiles = { profiles: [{ id: 'default', name: 'Default' }, { id: 'private', name: 'Private' }], selected: 'default' }
  const mocked = spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ status: 'ready', browserProfiles }))
  try {
    const signal = new AbortController().signal
    expect(await hostPreviewProfiles(420, signal)).toBeNull()
    expect(await hostPreviewProfiles(420, signal)).toEqual(browserProfiles)
  }
  finally { mocked.mockRestore() }
})

test('ends queued input when interaction stops while keeping the preview open', async () => {
  const playback = new AbortController()
  const control = new AbortController()
  const resolved = Promise.withResolvers<void>()
  const receivedInput = Promise.withResolvers<void>()
  const registered = Promise.withResolvers<SendPreviewInput>()
  const inputs: string[] = []
  const mocked = spyOn(globalThis, 'fetch').mockImplementation((async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'POST') return Response.json({ id }, { status: 201 })
    if (init?.method === 'DELETE') return new Response(null, { status: 204 })
    if (init?.method === 'PATCH') {
      inputs.push(String(init.body))
      receivedInput.resolve()
      await resolved.promise
      return new Response(null, { status: 204 })
    }
    return new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true }))
  }) as typeof fetch)
  try {
    const { canvas } = canvasFixture()
    const pending = followHostPreview(canvas, 420, address, playback.signal, () => {}, registered.resolve)
    const send = await registered.promise
    const first = send({ type: 'text', text: 'first' }, control.signal)
    await receivedInput.promise
    const second = send({ type: 'text', text: 'second' }, control.signal)
    const cancelled = second.catch(error => error)
    control.abort()
    resolved.resolve()
    await first
    expect(await cancelled).toMatchObject({ name: 'AbortError' })
    expect(inputs).toEqual(['{"type":"text","text":"first"}'])
    expect(mocked).not.toHaveBeenCalledWith(base + '/' + id, expect.objectContaining({ method: 'DELETE' }))
    playback.abort()
    await pending
  }
  finally {
    resolved.resolve()
    playback.abort()
    mocked.mockRestore()
  }
})
