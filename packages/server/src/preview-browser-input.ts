import { normalizePreviewViewport } from './browser-preview'
import type { PreviewViewport } from './browser-preview'

export type PreviewBrowserSize = Pick<PreviewViewport, 'width' | 'height'>

export function parsePreviewBrowserSize(value: unknown): PreviewBrowserSize | undefined {
  const size = normalizePreviewViewport(value)
  if (size) return { width: size.width, height: size.height }
}

export interface PreviewBrowserNavigation {
  url: string
  back: boolean
  forward: boolean
}

export type PreviewBrowserInput =
  | { type: 'element', x: number, y: number, frame: PreviewBrowserSize, url: string }
  | { type: 'click', x: number, y: number, frame?: PreviewBrowserSize }
  | { type: 'scroll', x: number, y: number, dx: number, dy: number, frame?: PreviewBrowserSize }
  | { type: 'viewport', size?: PreviewBrowserSize }
  | { type: 'navigate', url: string }
  | { type: 'history', direction: 'back' | 'forward' }
  | { type: 'reload' }
  | { type: 'key', key: string }
  | { type: 'text', text: string }

const keys = new Set([
  'Backspace', 'Delete', 'Enter', 'Tab', 'Shift+Tab', 'Home', 'End', 'PageUp', 'PageDown',
  'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown',
  'Shift+ArrowLeft', 'Shift+ArrowRight', 'Shift+ArrowUp', 'Shift+ArrowDown',
  'Control+a', 'Meta+a', 'Control+z', 'Meta+z', 'Control+Shift+z', 'Meta+Shift+z',
])

export const maxPreviewInputText = 2048

export function isPreviewBrowserKey(key: string): boolean {
  return keys.has(key)
}

function proportion(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value < 1
}

function scrollDistance(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 2400
}

export function parsePreviewBrowserInput(value: unknown): PreviewBrowserInput | undefined {
  if (!value || typeof value !== 'object') return
  const { type, x, y, dx, dy, key, text, frame, size, url, direction } = value as Record<string, unknown>
  if (type === 'viewport') {
    if (size == null) return { type }
    const dimensions = parsePreviewBrowserSize(size)
    if (dimensions) return { type, size: dimensions }
  }
  if ((type === 'click' || type === 'scroll') && proportion(x) && proportion(y)) {
    const dimensions = parsePreviewBrowserSize(frame)
    if (frame !== undefined && !dimensions) return
    const point = { x, y, ...(dimensions && { frame: dimensions }) }
    if (type === 'click') return { type, ...point }
    if (scrollDistance(dx) && scrollDistance(dy)) return { type, ...point, dx, dy }
  }
  if (type === 'element' && proportion(x) && proportion(y) && typeof url === 'string' && url.length > 0 && url.length <= 4096) {
    const dimensions = parsePreviewBrowserSize(frame)
    if (dimensions) return { type, x, y, frame: dimensions, url }
  }
  if (type === 'navigate' && typeof url === 'string' && url.length > 0 && url.length <= 4096) return { type, url }
  if (type === 'history' && (direction === 'back' || direction === 'forward')) return { type, direction }
  if (type === 'reload') return { type }
  if (type === 'key' && typeof key === 'string' && isPreviewBrowserKey(key)) return { type, key }
  if (type === 'text' && typeof text === 'string' && text.length > 0 && text.length <= maxPreviewInputText && !text.includes('\0'))
    return { type, text }
}
