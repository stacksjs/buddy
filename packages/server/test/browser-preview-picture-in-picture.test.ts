import { expect, test } from 'bun:test'
import { prepareHostPreviewPictureInPicture, preparePreviewPictureInPicture } from '../src/browser-preview-picture-in-picture'

function fixture() {
  const calls: string[] = []
  let handle = ''
  let expectedSource = true
  const choice = Promise.withResolvers<MediaStream>()
  const video = Object.assign(new EventTarget(), {
    style: {},
    srcObject: null as MediaStream | null,
    setAttribute() {},
    async play() { calls.push('play') },
    async requestPictureInPicture() { calls.push('open') },
    remove() { calls.push('remove') },
  })
  const track = Object.assign(new EventTarget(), {
    getCaptureHandle: () => ({ handle: expectedSource ? handle : 'another-tab' }),
    async restrictTo() { calls.push('restrict') },
    stop() { calls.push('stop') },
  })
  const stream = {
    getTracks: () => [track],
    getVideoTracks: () => [track],
  } as unknown as MediaStream
  const mediaDevices = {
    setCaptureHandleConfig(config: { handle: string }) { handle = config.handle },
    getDisplayMedia: (options: DisplayMediaStreamOptions) => {
      expect(options.audio).toBe(false)
      calls.push('choose')
      return choice.promise
    },
  }
  const document = {
    pictureInPictureEnabled: true,
    createElement: () => video,
    location: { origin: 'http://localhost:3789' },
    body: { append: () => calls.push('append') },
    defaultView: Object.assign(new EventTarget(), {
      RestrictionTarget: { fromElement: async () => ({}) },
      navigator: { mediaDevices },
    }),
  }
  Object.assign(video, { ownerDocument: document })
  return {
    frame: { ownerDocument: document } as unknown as HTMLIFrameElement,
    canvas: {
      ownerDocument: document,
      captureStream() { calls.push('canvas'); return stream },
      getContext: () => ({ drawImage() { calls.push('seed') } }),
    } as unknown as HTMLCanvasElement,
    video, calls, track,
    select(ownTab = true) {
      expectedSource = ownTab
      choice.resolve(stream)
    },
  }
}

test('restricts capture before playback, then releases tracks when picture-in-picture closes', async () => {
  const { frame, video, calls, select } = fixture()
  const pending = preparePreviewPictureInPicture(frame, new AbortController().signal, () => calls.push('closed'))
  expect(calls).toEqual(['choose'])
  expect(video.srcObject).toBeNull()
  select()
  const ready = await pending
  expect(calls).toEqual(['choose', 'restrict', 'append', 'play'])
  await ready.open()
  video.dispatchEvent(new Event('leavepictureinpicture'))
  expect(calls).toEqual(['choose', 'restrict', 'append', 'play', 'open', 'stop', 'remove', 'closed'])
  expect(video.srcObject).toBeNull()
})

test('stops another tab before attaching its stream or opening a window', async () => {
  const { frame, video, calls, select } = fixture()
  const pending = preparePreviewPictureInPicture(frame, new AbortController().signal, () => calls.push('closed'))
  select(false)
  await expect(pending).rejects.toThrow('Choose this Buddy tab')
  expect(calls).toEqual(['choose', 'stop', 'remove', 'closed'])
  expect(video.srcObject).toBeNull()
})

test('releases a late capture after the pane is closed while the chooser is open', async () => {
  const { frame, calls, select } = fixture()
  const controller = new AbortController()
  const pending = preparePreviewPictureInPicture(frame, controller.signal, () => calls.push('closed'))
  controller.abort()
  select()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(calls).toEqual(['choose', 'remove', 'closed', 'stop'])
})

test('uses the existing host canvas and stops only its presentation track on close', async () => {
  const { canvas, video, calls } = fixture()
  const controller = new AbortController()
  const ready = await prepareHostPreviewPictureInPicture(canvas, controller.signal, () => calls.push('closed'))
  expect(calls).toEqual(['canvas', 'seed', 'append', 'play'])
  await ready.open()
  video.dispatchEvent(new Event('leavepictureinpicture'))
  controller.abort()
  expect(calls).toEqual(['canvas', 'seed', 'append', 'play', 'open', 'stop', 'remove', 'closed'])
  expect(video.srcObject).toBeNull()
})

test('uses the WebKit presenter when the standard API declines a supported stream', async () => {
  const { canvas, video, calls } = fixture()
  const webkitVideo = Object.assign(video, {
    async requestPictureInPicture() { throw new DOMException('Unavailable', 'NotSupportedError') },
    webkitSupportsPresentationMode: () => true,
    webkitPresentationMode: 'inline',
    webkitSetPresentationMode(mode: string) {
      Object.assign(video, { webkitPresentationMode: mode })
      video.dispatchEvent(new Event('webkitpresentationmodechanged'))
    },
  })
  const ready = await prepareHostPreviewPictureInPicture(canvas, new AbortController().signal, () => calls.push('closed'))
  await ready.open()
  expect(webkitVideo.webkitPresentationMode).toBe('picture-in-picture')
  webkitVideo.webkitSetPresentationMode('inline')
  expect(calls).toEqual(['canvas', 'seed', 'append', 'play', 'stop', 'remove', 'closed'])
})
