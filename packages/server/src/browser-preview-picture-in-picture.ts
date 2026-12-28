type CaptureConfig = { handle: string, permittedOrigins: string[] }
type CaptureDevices = MediaDevices & { setCaptureHandleConfig?: (config: CaptureConfig) => void }
type CaptureTrack = MediaStreamTrack & {
  getCaptureHandle?: () => { handle: string } | null
  restrictTo?: (target: object) => Promise<void>
}
type PresentationVideo = HTMLVideoElement & {
  webkitSupportsPresentationMode?: (mode: string) => boolean
  webkitSetPresentationMode?: (mode: string) => void
  webkitPresentationMode?: string
}

function restrictionTarget(document: Document) {
  const viewport = document.defaultView as (Window & {
    RestrictionTarget?: { fromElement: (element: Element) => Promise<object> }
  }) | null
  return viewport?.RestrictionTarget
}

function captureDevices(document: Document) {
  return document.defaultView?.navigator.mediaDevices as CaptureDevices | undefined
}

export function canPreparePreviewPictureInPicture(document: Document): boolean {
  const media = captureDevices(document)
  return Boolean(document.pictureInPictureEnabled && typeof document.createElement('video').requestPictureInPicture === 'function'
    && typeof restrictionTarget(document)?.fromElement === 'function'
    && typeof media?.getDisplayMedia === 'function' && typeof media.setCaptureHandleConfig === 'function')
}

function createPreviewVideo(document: Document): PresentationVideo {
  const video = document.createElement('video') as PresentationVideo
  video.muted = true
  video.playsInline = true
  video.style.cssText = 'position:fixed;inset:auto 0 0 auto;width:1px;height:1px;opacity:0;pointer-events:none'
  video.setAttribute('aria-hidden', 'true')
  return video
}

async function playPreviewVideo(video: HTMLVideoElement, stream: MediaStream, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  video.srcObject = stream
  video.ownerDocument.body.append(video)
  let timer: ReturnType<typeof setTimeout> | undefined
  let interrupt = () => {}
  const interrupted = new Promise<never>((_, reject) => {
    interrupt = () => reject(signal.reason)
    signal.addEventListener('abort', interrupt, { once: true })
    timer = setTimeout(() => reject(new Error('The browser did not receive a preview frame.')), 8000)
  })
  try { await Promise.race([video.play(), interrupted]) }
  finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', interrupt)
  }
}

export async function preparePreviewPictureInPicture(frame: HTMLIFrameElement, signal: AbortSignal, onClose: () => void) {
  signal.throwIfAborted()
  const document = frame.ownerDocument
  const media = captureDevices(document)
  const restriction = restrictionTarget(document)
  if (!media?.setCaptureHandleConfig || !restriction || !canPreparePreviewPictureInPicture(document))
    throw new Error('This browser does not support picture-in-picture for the preview.')

  const handle = crypto.randomUUID()
  media.setCaptureHandleConfig({ handle, permittedOrigins: [document.location.origin] })
  const video = createPreviewVideo(document)

  let stream: MediaStream | undefined
  let track: CaptureTrack | undefined
  let closed = false
  const startup = new AbortController()

  function close() {
    if (closed) return
    closed = true
    startup.abort()
    signal.removeEventListener('abort', close)
    document.defaultView?.removeEventListener('pagehide', close)
    track?.removeEventListener('ended', close)
    track?.removeEventListener('capturehandlechange', verifySource)
    video.removeEventListener('leavepictureinpicture', close)
    if (document.pictureInPictureElement === video)
      void document.exitPictureInPicture().catch(() => {})
    for (const item of stream?.getTracks() ?? []) item.stop()
    video.srcObject = null
    video.remove()
    media?.setCaptureHandleConfig?.({ handle: '', permittedOrigins: [] })
    onClose()
  }

  function verifySource() {
    if (track?.getCaptureHandle?.()?.handle !== handle) close()
  }

  signal.addEventListener('abort', close, { once: true })
  document.defaultView?.addEventListener('pagehide', close, { once: true })
  try {
    stream = await media.getDisplayMedia({
      video: { displaySurface: 'browser' },
      audio: false,
      preferCurrentTab: true,
      surfaceSwitching: 'exclude',
      monitorTypeSurfaces: 'exclude',
    } as DisplayMediaStreamOptions)
    if (closed) {
      for (const item of stream.getTracks()) item.stop()
      throw new DOMException('Preview capture was cancelled.', 'AbortError')
    }
    track = stream.getVideoTracks()[0] as CaptureTrack | undefined
    if (!track?.restrictTo || track.getCaptureHandle?.()?.handle !== handle)
      throw new Error('Choose this Buddy tab to share the preview.')
    track.addEventListener('ended', close, { once: true })
    track.addEventListener('capturehandlechange', verifySource)
    await track.restrictTo(await restriction.fromElement(frame))
    startup.signal.throwIfAborted()

    // Only attach the stream after the browser guarantees element restriction.
    await playPreviewVideo(video, stream, startup.signal)

    video.addEventListener('leavepictureinpicture', close, { once: true })
    return {
      async open() {
        startup.signal.throwIfAborted()
        await video.requestPictureInPicture()
        if (closed && document.pictureInPictureElement === video)
          await document.exitPictureInPicture()
      },
    }
  }
  catch (error) {
    close()
    throw error
  }
}

export function canPrepareHostPreviewPictureInPicture(canvas: HTMLCanvasElement): boolean {
  if (typeof canvas.captureStream !== 'function') return false
  const document = canvas.ownerDocument
  const video = document.createElement('video') as PresentationVideo
  return (document.pictureInPictureEnabled && typeof video.requestPictureInPicture === 'function')
    || typeof video.webkitSetPresentationMode === 'function'
}

export async function prepareHostPreviewPictureInPicture(canvas: HTMLCanvasElement, signal: AbortSignal, onClose: () => void) {
  signal.throwIfAborted()
  const document = canvas.ownerDocument
  const video = createPreviewVideo(document)
  const startup = new AbortController()
  let stream: MediaStream | undefined
  let closed = false

  function exit() {
    if (document.pictureInPictureElement === video)
      void document.exitPictureInPicture().catch(() => {})
    else if (video.webkitPresentationMode === 'picture-in-picture')
      video.webkitSetPresentationMode?.('inline')
  }

  function close() {
    if (closed) return
    closed = true
    startup.abort()
    signal.removeEventListener('abort', close)
    document.defaultView?.removeEventListener('pagehide', close)
    video.removeEventListener('leavepictureinpicture', close)
    video.removeEventListener('webkitpresentationmodechanged', presentationChanged)
    exit()
    for (const track of stream?.getTracks() ?? []) track.stop()
    video.srcObject = null
    video.remove()
    onClose()
  }

  function presentationChanged() {
    if (video.webkitPresentationMode !== 'picture-in-picture') close()
  }

  signal.addEventListener('abort', close, { once: true })
  document.defaultView?.addEventListener('pagehide', close, { once: true })
  try {
    stream = canvas.captureStream()
    // Seed capture with the already-painted frame. The existing host session
    // continues painting this canvas, so the window has no separate receiver.
    canvas.getContext('2d')?.drawImage(canvas, 0, 0)
    await playPreviewVideo(video, stream, startup.signal)
    return {
      async open() {
        startup.signal.throwIfAborted()
        video.addEventListener('leavepictureinpicture', close, { once: true })
        const supportsWebKit = video.webkitSupportsPresentationMode?.('picture-in-picture') && video.webkitSetPresentationMode
        if (document.pictureInPictureEnabled && typeof video.requestPictureInPicture === 'function') {
          try {
            await video.requestPictureInPicture()
            if (closed) exit()
            return
          }
          catch (error) {
            if (!supportsWebKit) throw error
          }
        }
        startup.signal.throwIfAborted()
        if (!supportsWebKit) throw new Error('This browser does not support picture-in-picture for the host preview.')
        video.addEventListener('webkitpresentationmodechanged', presentationChanged)
        supportsWebKit.call(video, 'picture-in-picture')
        if (video.webkitPresentationMode !== 'picture-in-picture')
          throw new Error('WebKit could not open the host preview in picture-in-picture.')
      },
    }
  }
  catch (error) {
    close()
    throw error
  }
}
