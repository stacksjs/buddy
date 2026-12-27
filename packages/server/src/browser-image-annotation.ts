/**
 * Draws over an attached image before it is sent: freehand strokes, arrows, and
 * text labels in the image's own pixels, so what is on screen is what is saved.
 *
 * Adapted from T3 Code v0.1.18 (MIT), apps/web/src/components/chat/ImageAnnotationOverlay.tsx
 * and apps/web/src/lib/annotationStroke.ts at 54edf6af83e72fefa86c2977afdd762b9075101c.
 * See packages/drivers/T3CODE-LICENSE.md.
 */

export interface ImagePoint { x: number, y: number }
export type ImageMark =
  | { kind: 'draw' | 'arrow', points: ImagePoint[], color: string, width: number }
  | { kind: 'text', at: ImagePoint, text: string, color: string, size: number }
export type ImageTool = ImageMark['kind'] | 'erase'

export const IMAGE_MARK_COLORS = [
  { value: '#ef4444', name: 'Red' }, { value: '#f59e0b', name: 'Orange' }, { value: '#22c55e', name: 'Green' },
  { value: '#2563eb', name: 'Blue' }, { value: '#ffffff', name: 'White' }, { value: '#000000', name: 'Black' },
]

const STROKE_SCREEN_WIDTH = 4
const LABEL_SCREEN_SIZE = 20
const ERASE_SCREEN_REACH = 10

/** The two barbs of an arrow, or null while it is too short to point anywhere. */
export function arrowHead(from: ImagePoint, tip: ImagePoint, width: number): [ImagePoint, ImagePoint] | null {
  const length = Math.hypot(tip.x - from.x, tip.y - from.y)
  if (length < width) return null
  const angle = Math.atan2(tip.y - from.y, tip.x - from.x)
  const size = Math.min(width * 4.5, length * 0.65)
  const barb = (turn: number) => ({ x: tip.x - size * Math.cos(angle + turn), y: tip.y - size * Math.sin(angle + turn) })
  return [barb(-Math.PI / 7), barb(Math.PI / 7)]
}

function distanceToSegment(point: ImagePoint, from: ImagePoint, to: ImagePoint): number {
  const dx = to.x - from.x
  const dy = to.y - from.y
  const along = dx || dy ? Math.max(0, Math.min(1, ((point.x - from.x) * dx + (point.y - from.y) * dy) / (dx * dx + dy * dy))) : 0
  return Math.hypot(point.x - from.x - along * dx, point.y - from.y - along * dy)
}

/** The newest mark at a point, which is the one drawn on top. */
export function markAt(marks: readonly ImageMark[], point: ImagePoint, reach: number, textWidth: (mark: ImageMark & { kind: 'text' }) => number): number {
  return marks.findLastIndex((mark) => {
    if (mark.kind === 'text') {
      return point.x >= mark.at.x - reach && point.x <= mark.at.x + textWidth(mark) + reach
        && point.y >= mark.at.y - reach && point.y <= mark.at.y + mark.size + reach
    }
    return mark.points.some((to, index) => index > 0 && distanceToSegment(point, mark.points[index - 1]!, to) <= reach + mark.width / 2)
  })
}

function paintMark(context: CanvasRenderingContext2D, mark: ImageMark): void {
  context.lineCap = 'round'
  context.lineJoin = 'round'
  if (mark.kind === 'text') {
    context.font = `600 ${mark.size}px system-ui, sans-serif`
    context.textBaseline = 'top'
    context.lineWidth = mark.size / 7
    context.strokeStyle = mark.color === '#000000' || mark.color === '#2563eb' ? 'rgba(255,255,255,0.85)' : 'rgba(0,0,0,0.6)'
    context.fillStyle = mark.color
    context.strokeText(mark.text, mark.at.x, mark.at.y)
    context.fillText(mark.text, mark.at.x, mark.at.y)
    return
  }
  const [first, ...rest] = mark.points
  const tip = rest.at(-1)
  if (!first || !tip) return
  context.strokeStyle = mark.color
  context.lineWidth = mark.width
  context.beginPath()
  context.moveTo(first.x, first.y)
  if (mark.kind === 'arrow') {
    const head = arrowHead(first, tip, mark.width)
    if (!head) return
    context.lineTo(tip.x, tip.y)
    context.moveTo(head[0].x, head[0].y)
    context.lineTo(tip.x, tip.y)
    context.lineTo(head[1].x, head[1].y)
  }
  else {
    rest.slice(0, -1).forEach((point, index) => {
      const next = rest[index + 1]!
      context.quadraticCurveTo(point.x, point.y, (point.x + next.x) / 2, (point.y + next.y) / 2)
    })
    context.lineTo(tip.x, tip.y)
  }
  context.stroke()
}

export interface ImageAnnotationState {
  tool: ImageTool
  color: string
  drawn: boolean
  canUndo: boolean
  /** Where a label is being typed, as a share of the image's width and height. */
  label: { left: number, top: number } | null
}

export async function createImageAnnotation(canvas: HTMLCanvasElement, file: File, changed: (state: ImageAnnotationState) => void) {
  const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' })
  canvas.width = bitmap.width
  canvas.height = bitmap.height
  const context = canvas.getContext('2d')
  if (!context) {
    bitmap.close()
    throw new Error('This browser cannot draw on images.')
  }
  let tool: ImageTool = 'draw'
  let color = IMAGE_MARK_COLORS[0]!.value
  let marks: ImageMark[] = []
  const history: ImageMark[][] = []
  let stroke: { pointer: number, mark: ImageMark & { kind: 'draw' | 'arrow' } } | null = null
  let label: { at: ImagePoint, size: number, text: string } | null = null

  const labelMark = (): ImageMark | null => label?.text.trim()
    ? { kind: 'text', at: label.at, text: label.text.trim(), color, size: label.size } : null
  function paint(): void {
    context!.drawImage(bitmap, 0, 0)
    const typed = labelMark()
    for (const mark of [...marks, ...(stroke ? [stroke.mark] : []), ...(typed ? [typed] : [])]) paintMark(context!, mark)
  }
  function show(): void {
    paint()
    changed({ tool, color, drawn: marks.length > 0 || Boolean(labelMark()), canUndo: history.length > 0 || label !== null,
      label: label && { left: label.at.x / canvas.width, top: label.at.y / canvas.height } })
  }
  function commit(next: ImageMark[]): void {
    history.push(marks)
    marks = next
  }
  function finishLabel(): void {
    const mark = labelMark()
    label = null
    if (mark) commit([...marks, mark])
  }
  function locate(event: PointerEvent): ImagePoint & { scale: number } {
    const box = canvas.getBoundingClientRect()
    const scale = canvas.width / box.width
    const within = (value: number, limit: number) => Math.max(0, Math.min(limit, value))
    return { x: within((event.clientX - box.left) * scale, canvas.width), y: within((event.clientY - box.top) * scale, canvas.height), scale }
  }
  const textWidth = (mark: ImageMark & { kind: 'text' }) => {
    context.font = `600 ${mark.size}px system-ui, sans-serif`
    return context.measureText(mark.text).width
  }
  show()

  return {
    setTool(next: ImageTool) {
      finishLabel()
      tool = next
      show()
    },
    setColor(next: string) {
      color = next
      if (tool === 'erase') tool = 'draw'
      show()
    },
    down(event: PointerEvent) {
      if (event.button !== 0 || stroke) return
      event.preventDefault()
      const { scale, ...point } = locate(event)
      if (tool === 'erase') {
        const index = markAt(marks, point, ERASE_SCREEN_REACH * scale, textWidth)
        if (index >= 0) commit(marks.filter((_, candidate) => candidate !== index))
      }
      else if (tool === 'text') {
        finishLabel()
        label = { at: point, size: LABEL_SCREEN_SIZE * scale, text: '' }
      }
      else {
        canvas.setPointerCapture(event.pointerId)
        stroke = { pointer: event.pointerId, mark: { kind: tool, points: [point], color, width: STROKE_SCREEN_WIDTH * scale } }
      }
      show()
    },
    move(event: PointerEvent) {
      if (stroke?.pointer !== event.pointerId) return
      const { x, y } = locate(event)
      const { mark } = stroke
      if (mark.kind === 'arrow') mark.points = [mark.points[0]!, { x, y }]
      else mark.points.push({ x, y })
      paint()
    },
    /** Ends a stroke. One the browser took over, such as for a scroll, is dropped. */
    up(event: PointerEvent) {
      if (stroke?.pointer !== event.pointerId) return
      const { mark } = stroke
      stroke = null
      const [from, to] = [mark.points[0]!, mark.points.at(-1)!]
      if (event.type === 'pointerup' && mark.points.length > 1 && (mark.kind === 'draw' || arrowHead(from, to, mark.width))) commit([...marks, mark])
      show()
    },
    type(text: string) {
      if (label) label.text = text
      show()
    },
    finishLabel() {
      finishLabel()
      show()
    },
    undo() {
      if (label) label = null
      else marks = history.pop() ?? marks
      show()
    },
    /** The image with its marks, or null when nothing was drawn. */
    async save(): Promise<File | null> {
      finishLabel()
      show()
      if (!marks.length) return null
      const type = file.type === 'image/jpeg' || file.type === 'image/webp' ? file.type : 'image/png'
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, type, 0.92))
      if (!blob) throw new Error('The drawing could not be saved. Try again.')
      const name = blob.type === file.type ? file.name : file.name.replace(/\.[^.]+$/u, '') + '.' + blob.type.split('/')[1]
      return new File([blob], name, { type: blob.type })
    },
    dispose: () => bitmap.close(),
  }
}
