import { previewAddress } from './browser-preview'

interface PreviewWindowBridge {
  open: (options: {
    name: string
    html: string
    title: string
    parent: 'main'
    width: number
    height: number
    alwaysOnTop: boolean
    minimizable: boolean
    chromeControls: boolean
  }) => Promise<unknown>
  onClose: (listener: (event: { windowId?: string }) => void) => () => void
  _call: (action: 'destroy' | 'executeJavaScript', options: { code: string } | undefined, name: string) => Promise<unknown>
}

const frameInterval = 250
const viewer = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<title>Live browser preview</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #181a1e; color: #fff; font: 14px system-ui; }
  img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; user-select: none; }
  p { position: relative; margin: 16px; padding: 8px 12px; background: #181a1e; border-radius: 6px; text-align: center; }
</style>
<img id="preview-frame" alt="Live browser preview" draggable="false" hidden>
<p id="preview-status" role="status">Waiting for the preview…</p>
</html>`

export function canOpenPreviewWindow(bridge: unknown): bridge is PreviewWindowBridge {
  if (!globalThis.navigator?.platform.startsWith('Mac') || !bridge || typeof bridge !== 'object') return false
  const api = bridge as Partial<PreviewWindowBridge>
  return typeof api.open === 'function' && typeof api.onClose === 'function' && typeof api._call === 'function'
}

export async function openPreviewWindow(
  bridge: PreviewWindowBridge,
  address: string,
  owner: string,
  capture: () => Promise<string>,
  signal: AbortSignal,
  onClose: () => void,
  hosted = false,
): Promise<void> {
  signal.throwIfAborted()
  let titleAddress = address
  if (!hosted) {
    const result = previewAddress(address, owner)
    if ('error' in result) throw new Error(result.error)
    titleAddress = result.url
  }
  // A host-rendered URL identifies the pixels. The child window loads only
  // the local viewer, including when the host's address is remote to Craft.
  const parsed = URL.parse(titleAddress)
  if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password)
    throw new Error('The preview address is invalid.')
  const name = `harness-preview-${crypto.randomUUID()}`
  let opened = false
  let closed = false
  let nextFrame: ReturnType<typeof setTimeout> | undefined
  let previousFrame: string | null | undefined
  const unsubscribe = bridge.onClose((event) => {
    if (event.windowId === name) close()
  })

  function destroy() {
    return bridge._call('destroy', undefined, name).catch(() => {})
  }

  function close() {
    if (closed) return
    closed = true
    clearTimeout(nextFrame)
    unsubscribe()
    signal.removeEventListener('abort', close)
    globalThis.removeEventListener?.('pagehide', close)
    onClose()
    if (opened) void destroy()
  }

  async function update() {
    let frame: string | null = null
    try {
      frame = await capture()
    }
    catch {
      // A temporarily obscured or moving source resumes when it is visible.
    }
    if (closed) return
    if (frame !== previousFrame) {
      const code = `(() => {
        const image = document.getElementById('preview-frame');
        const status = document.getElementById('preview-status');
        if (!image || !status) return false;
        const source = ${JSON.stringify(frame)};
        if (source) image.src = source;
        image.hidden = !source;
        status.hidden = Boolean(source);
        if (!source) status.textContent = 'Preview paused. Make the Browser pane visible to resume.';
        return true;
      })()`
      try {
        if (await bridge._call('executeJavaScript', { code }, name) === true) previousFrame = frame
      }
      catch {
        // The local document can still be loading after the window opens.
      }
    }
    if (!closed) nextFrame = setTimeout(() => void update(), frameInterval)
  }

  signal.addEventListener('abort', close, { once: true })
  globalThis.addEventListener?.('pagehide', close, { once: true })
  try {
    await bridge.open({
      name, html: viewer, title: `Preview · ${parsed.host}`,
      parent: 'main', width: 640, height: 440, alwaysOnTop: true, minimizable: false, chromeControls: false,
    })
    opened = true
    if (closed) void destroy()
    else void update()
  }
  catch (error) {
    close()
    throw error
  }
}
