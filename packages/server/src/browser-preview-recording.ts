import { captureBrowserPreview } from './browser-preview'

export const PREVIEW_RECORDING_SECONDS = 30

// The released and pinned T3 Code builds prefer explicit AVC and WebM profiles.
// Keep generic MP4 for WebKit builds that advertise only the container.
export const PREVIEW_RECORDING_MIME_TYPES = [
  'video/mp4;codecs=avc1',
  'video/mp4;codecs=avc1.640028',
  'video/mp4;codecs=avc1.42e01e',
  'video/webm;codecs=vp9',
  'video/webm;codecs=vp8',
  'video/webm',
  'video/mp4',
] as const

const frameRate = 8
const maxEdge = 1280

type CaptureFrame = Parameters<typeof captureBrowserPreview>[2]

function recordingMime(): string | undefined {
  if (typeof MediaRecorder === 'undefined' || typeof HTMLCanvasElement === 'undefined' || typeof HTMLCanvasElement.prototype.captureStream !== 'function') return
  return PREVIEW_RECORDING_MIME_TYPES.find(type => MediaRecorder.isTypeSupported(type))
}

export function canRecordBrowserPreview(): boolean {
  return Boolean(recordingMime())
}

export function recordBrowserPreview(pane: HTMLElement, tabId: number, capture: CaptureFrame) {
  return recordPreviewFrames(pane.ownerDocument, async () =>
    createImageBitmap(await captureBrowserPreview(pane, tabId, capture, true)),
  )
}

export function recordHostPreview(source: HTMLCanvasElement) {
  return recordPreviewFrames(source.ownerDocument, () => {
    if (!source.isConnected || source.hidden || !source.width || !source.height || !source.getClientRects().length)
      throw new Error('Recording stopped when the host preview was hidden.')
    return source
  })
}

type PreviewRecordingFrame = ImageBitmap | HTMLCanvasElement

function recordPreviewFrames(host: Document, readFrame: () => PreviewRecordingFrame | Promise<PreviewRecordingFrame>) {
  const supported = recordingMime()
  if (!supported) throw new Error('This client does not support preview recording.')
  const mime: string = supported
  const result = Promise.withResolvers<File>()
  const canvas = host.createElement('canvas')
  const context = canvas.getContext('2d')
  if (!context) throw new Error('The preview recording canvas is unavailable.')

  const chunks: Blob[] = []
  let recorder: MediaRecorder | undefined
  let stream: MediaStream | undefined
  let nextFrame: ReturnType<typeof setTimeout> | undefined
  let deadline: ReturnType<typeof setTimeout> | undefined
  let frameDeadline: ReturnType<typeof setTimeout> | undefined
  let ended = false
  let endingError: Error | undefined

  function stopTracks(): void {
    for (const track of stream?.getTracks() ?? []) track.stop()
  }

  function finish(error?: Error): void {
    if (ended) return
    ended = true
    endingError = error
    clearTimeout(nextFrame)
    clearTimeout(deadline)
    clearTimeout(frameDeadline)
    host.removeEventListener('visibilitychange', onVisibility)
    if (error) result.reject(error)
    if (recorder && recorder.state !== 'inactive') recorder.stop()
    else {
      stopTracks()
      if (!error) result.reject(new Error('The preview did not produce a recording.'))
    }
  }

  function onVisibility(): void {
    if (host.visibilityState === 'hidden') finish(new Error('Recording stopped when the preview was hidden.'))
  }

  function startEncoder(frame: PreviewRecordingFrame): void {
    const scale = Math.min(1, maxEdge / Math.max(frame.width, frame.height))
    canvas.width = Math.max(2, 2 * Math.floor(frame.width * scale / 2))
    canvas.height = Math.max(2, 2 * Math.floor(frame.height * scale / 2))
    stream = canvas.captureStream(frameRate)
    const encoder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 1_500_000 })
    encoder.addEventListener('dataavailable', (event) => {
      if (event.data.size && !endingError) chunks.push(event.data)
    })
    encoder.addEventListener('error', () => {
      finish(new Error('The preview recording could not be encoded.'))
    })
    encoder.addEventListener('stop', () => {
      stopTracks()
      if (endingError) return
      const type = (encoder.mimeType || mime).replace(/;.*/su, '')
      const file = new File(chunks, type === 'video/mp4' ? 'browser-preview.mp4' : 'browser-preview.webm', { type })
      if (file.size) result.resolve(file)
      else result.reject(new Error('The preview did not produce a recording.'))
    }, { once: true })
    recorder = encoder
    encoder.start(1000)
    deadline = setTimeout(finish, PREVIEW_RECORDING_SECONDS * 1000)
  }

  async function sample(): Promise<void> {
    const start = performance.now()
    frameDeadline = setTimeout(() => finish(new Error('The preview frame could not be captured in time.')), 5000)
    try {
      const frame = await readFrame()
      try {
        if (ended) return
        if (!recorder) startEncoder(frame)
        context!.drawImage(frame, 0, 0, canvas.width, canvas.height)
      }
      finally {
        if ('close' in frame) frame.close()
      }
      // Keep at most one frame capture in flight.
      nextFrame = setTimeout(() => void sample(), Math.max(0, 1000 / frameRate - (performance.now() - start)))
    }
    catch (error) {
      finish(error instanceof Error ? error : new Error('Could not record this preview.'))
    }
    finally {
      clearTimeout(frameDeadline)
    }
  }

  host.addEventListener('visibilitychange', onVisibility)
  nextFrame = setTimeout(() => void sample(), 0)
  return {
    result: result.promise,
    stop: () => finish(),
    cancel: () => finish(new Error('Preview recording cancelled.')),
  }
}
