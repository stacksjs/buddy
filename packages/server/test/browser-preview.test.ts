import { describe, expect, it } from 'bun:test'
import { canEmbedBrowserPreview, captureBrowserPreview, captureHostPreview, clipPreviewCrop, navigatePreviewTab, normalizePreviewElement, normalizePreviewViewport, previewAddress, previewCaptureRectangle, previewCropFromPoints, previewCropPoint, previewEmbeddedPoint, previewInkPath, previewViewportStyle, recentPreviewAddresses, resizePreviewFromHandle, resizePreviewViewport, restoreBrowserPreview, terminalPreviewAddress } from '../src/browser-preview'

const local = 'http://localhost:3973'

describe('workspace browser addresses', () => {
  it('keeps preview documents out of Android hosts with a frame-wide native interface', () => {
    expect(canEmbedBrowserPreview(null)).toBeFalse()
    expect(canEmbedBrowserPreview({})).toBeTrue()
    expect(canEmbedBrowserPreview({ craft: { platform: 'ios' } })).toBeTrue()
    expect(canEmbedBrowserPreview({ CraftAndroid: {} })).toBeFalse()
  })

  it('restores a rotated device setting without altering other tabs or the stored URL', () => {
    const history = ['https://example.com/']
    const viewport = { width: 844, height: 390, preset: 'iphone-12-pro', aspectRatio: 844 / 390 }
    const tabs = [
      { id: 1, history, index: 0, viewport },
      { id: 2, history, index: 0, viewport: { width: 3840, height: 3840 } },
      { id: 3, history, index: 0 },
    ]
    expect(restoreBrowserPreview({ tabs, active: 2 }, local)).toEqual({
      tabs: [tabs[0], { id: 2, history, index: 0 }, tabs[2]], active: 2,
    })
    expect(normalizePreviewViewport({ width: 400, height: 844, preset: 'iphone-12-pro', aspectRatio: Infinity }))
      .toEqual({ width: 400, height: 844 })
  })

  it('keeps device pixels independent of the scaled surface and preserves a locked ratio', () => {
    const viewport = { width: 800, height: 400, aspectRatio: 2 }
    expect(previewViewportStyle(viewport, { width: 480, height: 200 }))
      .toBe('width:800px;height:400px;transform:translate(-50%,-50%) scale(0.38)')
    expect(previewViewportStyle(undefined, { width: 480, height: 200 })).toBeNull()
    expect(resizePreviewViewport(viewport, 'height', 600)).toEqual({ width: 1200, height: 600, aspectRatio: 2 })
    expect(resizePreviewViewport(viewport, 'width', 250)).toBeUndefined()
  })

  it('keeps pointer and keyboard resizing within the same viewport limits', () => {
    const start = { width: 800, height: 400 }
    expect(resizePreviewFromHandle(start, 'west', -80, 200)).toEqual({ width: 880, height: 400 })
    expect(resizePreviewFromHandle(start, 'southeast', 50, -100)).toEqual({ width: 850, height: 300 })
    expect(resizePreviewFromHandle(start, 'south', 300, -200)).toEqual({ width: 800, height: 240 })
    expect(resizePreviewFromHandle({ ...start, aspectRatio: 2 }, 'southeast', 20, 100))
      .toEqual({ width: 1000, height: 500, aspectRatio: 2 })
    expect(resizePreviewFromHandle({ width: 3840, height: 2100 }, 'south', 0, 200))
      .toEqual({ width: 3840, height: 2160 })
    expect(resizePreviewFromHandle({ width: 1920, height: 1080, aspectRatio: 16 / 9 }, 'east', 6000, 0))
      .toEqual({ width: 3840, height: 2160, aspectRatio: 16 / 9 })
  })

  it('encodes a visible host frame directly as a PNG draft file', async () => {
    const canvas = {
      hidden: false,
      width: 390,
      height: 844,
      toBlob: (encode: BlobCallback, type: string) => {
        expect(type).toBe('image/png')
        encode(new Blob(['frame'], { type }))
      },
    } as HTMLCanvasElement
    const snapshot = await captureHostPreview(canvas)
    expect(snapshot.name).toBe('browser-preview.png')
    expect(snapshot.type).toBe('image/png')
    expect(await snapshot.text()).toBe('frame')
    canvas.hidden = true
    await expect(captureHostPreview(canvas)).rejects.toThrow('Open a visible host preview')
  })

  it('clips a preview capture to the visible webview and normalizes its coordinates', () => {
    expect(previewCaptureRectangle({ left: 500, top: 100, right: 1000, bottom: 640 }, 1000, 600))
      .toEqual({ x: 0.5, y: 1 / 6, width: 0.5, height: 5 / 6 })
    expect(previewCaptureRectangle({ left: 1001, top: 100, right: 1050, bottom: 200 }, 1000, 600)).toBeNull()
    expect(previewCaptureRectangle({ left: 0, top: 0, right: 1, bottom: 1 }, 0, 0)).toBeNull()
  })

  it('rejects recording captures that are covered before or during the native snapshot', async () => {
    const frame = {
      hidden: false,
      getBoundingClientRect: () => ({ left: 20, top: 20, right: 280, bottom: 200 }),
    }
    let covered = true
    let modal = false
    const pane = {
      ownerDocument: {
        defaultView: { innerWidth: 300, innerHeight: 240 },
        elementFromPoint: () => covered ? null : frame,
        querySelector: () => modal ? {} : null,
      },
      querySelector: () => frame,
    } as unknown as HTMLElement
    let called = false
    await expect(captureBrowserPreview(pane, 1, async () => {
      called = true
      return ''
    }, true)).rejects.toThrow('Recording stopped because the preview was covered.')
    expect(called).toBeFalse()
    covered = false
    await expect(captureBrowserPreview(pane, 1, async () => {
      covered = true
      return 'data:image/png;base64,'
    }, true)).rejects.toThrow('Recording stopped because the preview was covered.')
    covered = false
    await expect(captureBrowserPreview(pane, 1, async () => {
      modal = true
      return 'data:image/png;base64,'
    }, true)).rejects.toThrow('Recording stopped because the preview was covered.')
  })

  it('maps a keyboard target through the displayed viewport and clips returned element bounds', () => {
    const frame = {
      ownerDocument: { defaultView: { innerWidth: 1000, innerHeight: 800 } },
      getBoundingClientRect: () => ({ left: 500, top: 200, width: 400, height: 200 }),
    } as unknown as HTMLElement
    expect(previewEmbeddedPoint(frame, 0.5, 0.25)).toEqual({ x: 0.7, y: 0.3125 })
    expect(normalizePreviewElement({ tag: 'button', id: 'example', x: 0.75, y: 0.5, width: 0.5, height: 0.25 }))
      .toEqual({ label: 'button#example', x: 0.75, y: 0.5, width: 0.25, height: 0.25 })
    expect(normalizePreviewElement({ tag: 'span', id: '<invalid>', x: 0, y: 0, width: 1, height: 1 })?.label).toBe('span')
    expect(normalizePreviewElement({ tag: 'button', x: 0, y: Number.NaN, width: 1, height: 1 })).toBeNull()
  })

  it('lays out annotation paths relative to the captured pixels', () => {
    expect(previewInkPath([{ x: 100, y: 60 }, { x: 300, y: 120 }], 600, 240))
      .toBe('M166.66666666666666,250 L500,500')
    expect(previewInkPath([{ x: 100, y: 60 }], 400, 240)).toBe('M250,250 l0.01,0')
    expect(previewInkPath([], 600, 400)).toBe('')
  })

  it('maps a reverse drag from the scaled preview to capture pixels', () => {
    const placement = { left: 20, top: 10, width: 300, height: 200 }
    const from = previewCropPoint(placement, 260, 170, 1200, 800)!
    const to = previewCropPoint(placement, -15, 70, 1200, 800)!
    expect(previewCropFromPoints(from, to)).toEqual({ x: 0, y: 240, width: 960, height: 400 })
    expect(clipPreviewCrop({ x: 1190, y: 0, width: 50, height: 200 }, 1200, 800))
      .toEqual({ x: 1190, y: 0, width: 10, height: 200 })
    expect(clipPreviewCrop({ x: -50, y: -40, width: 10, height: 20 }, 1200, 800)).toBeNull()
    expect(clipPreviewCrop({ x: Number.NaN, y: 0, width: 20, height: 20 }, 1200, 800)).toBeNull()
  })

  it('keeps recent preview addresses unique, bounded, and valid for this host', () => {
    const persisted = [
      'https://example.com/issues?q=open', 'http://localhost:3973/s/1',
      'https://example.com', 'https://example.com/', 'javascript:alert(1)', 19,
      ...Array.from({ length: 60 }, (_, index) => `https://example.org/${index}`),
    ]
    const restored = recentPreviewAddresses(persisted, local)
    expect(restored.slice(0, 4)).toEqual([
      'https://example.com/issues?q=open', 'https://example.com/', 'https://example.org/0', 'https://example.org/1',
    ])
    expect(restored).toHaveLength(50)
    expect(recentPreviewAddresses(['https://example.org/5', ...restored], local)[0]).toBe('https://example.org/5')
    expect(recentPreviewAddresses(['http://localhost:3000'], 'https://desk.example.org')).toEqual([])
    expect(recentPreviewAddresses({ url: 'https://example.com' }, local)).toEqual([])
  })

  it('uses HTTP for bare loopback addresses and HTTPS for web addresses', () => {
    expect(previewAddress('localhost:5173/tasks?view=list', local)).toEqual({ url: 'http://localhost:5173/tasks?view=list' })
    expect(previewAddress('[::1]:5173/tasks', local)).toEqual({ url: 'http://[::1]:5173/tasks' })
    expect(previewAddress('example.com:8443/tasks', local)).toEqual({ url: 'https://example.com:8443/tasks' })
    expect(previewAddress('127.example.test', local)).toEqual({ url: 'https://127.example.test/' })
  })

  it.each([
    'javascript:alert(1)', 'file:///path', 'data:text/html,hello', 'https://user:pass@example.com',
    'http://localhost:3973/s/1', 'http://127.0.0.1:3973', 'http://127.1:3973', 'http://[::1]:3973',
    '/s/1', '//example.com', 'two words', 'https://example.com\\@localhost',
  ])('rejects an unsafe or invalid address %s', (address) => {
    expect(previewAddress(address, local)).toHaveProperty('error')
  })

  it('keeps loopback and insecure HTTP out of remote HTTPS previews', () => {
    const remote = 'https://harness.example.test'
    expect(previewAddress('localhost:5173', remote)).toHaveProperty('error')
    expect(previewAddress('http://dev.example.test', remote)).toHaveProperty('error')
    expect(previewAddress('https://dev.example.test', remote)).toEqual({ url: 'https://dev.example.test/' })
  })

  it('offers an in-app terminal destination only for another reachable local origin', () => {
    expect(terminalPreviewAddress('http://127.0.0.1:5173/fixture', local)).toBe('http://127.0.0.1:5173/fixture')
    expect(terminalPreviewAddress('http://127.0.0.1:3973/', local)).toBeNull()
    expect(terminalPreviewAddress('http://127.0.0.1:5173/', 'https://harness.example.test')).toBeNull()
    expect(terminalPreviewAddress('https://example.test/', local)).toBeNull()
  })

  it('revalidates saved addresses and repairs an invalid selected tab', () => {
    expect(restoreBrowserPreview({ tabs: [null, { id: 2, index: 19, history: ['javascript:alert(1)', 'localhost:5173', 'http://127.0.0.1:3973'] }], active: 3 }, local))
      .toEqual({ tabs: [{ id: 2, index: 0, history: ['http://localhost:5173/'] }], active: 2 })
  })

  it('preserves the previous address and drops forward history after a new navigation', () => {
    const tab = { id: 1, index: 0, history: ['http://localhost:5173/', 'http://localhost:5173/second'] }
    expect(navigatePreviewTab(tab, 'http://localhost:5173/third')).toEqual({
      id: 1, index: 1, history: ['http://localhost:5173/', 'http://localhost:5173/third'],
    })
    expect(navigatePreviewTab(tab, tab.history[0]!)).toBe(tab)
  })
})
