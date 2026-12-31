import type { PreviewCaptureRectangle } from './browser-preview'

export interface PreviewBrowserElement extends PreviewCaptureRectangle {
  tag: string
  id?: string
}

// This function runs in the rendered page. Only a selector and clipped bounds
// cross back to the host, without dispatching a click on the element.
export function previewElementAt({ x, y }: { x: number, y: number }): PreviewBrowserElement | null {
  function corners(left: number, top: number, right: number, bottom: number): DOMPoint[] {
    return [new DOMPoint(left, top), new DOMPoint(right, top), new DOMPoint(right, bottom), new DOMPoint(left, bottom)]
  }

  function parentElement(element: Element): Element | null {
    const root = element.getRootNode()
    return element.assignedSlot ?? element.parentElement ?? ('host' in root ? (root as ShadowRoot).host : null)
  }

  function clientTransform(boxElement: HTMLElement): DOMMatrix | null {
    if (!boxElement.offsetWidth || !boxElement.offsetHeight) return null
    let matrix = new DOMMatrix()
    for (let element: Element | null = boxElement; element; element = parentElement(element)) {
      const style = getComputedStyle(element)
      // The border box's bounding rectangle determines translation, including
      // transform origins, positions, and scroll offsets. Compose linear parts only.
      if (style.perspective !== 'none') return null
      const transform = new DOMMatrix()
      if (style.rotate !== 'none') {
        const angle = style.rotate.replace(/^z /, '')
        if (!/^-?[\d.]+deg$/u.test(angle)) return null
        transform.rotateSelf(Number.parseFloat(angle))
      }
      if (style.scale !== 'none') {
        const [scaleX, scaleY = scaleX, scaleZ = 1] = style.scale.split(' ').map(Number)
        if (scaleZ !== 1 || scaleX === undefined) return null
        transform.scaleSelf(scaleX, scaleY)
      }
      if (style.transform !== 'none') {
        const value = new DOMMatrix(style.transform)
        if (!value.is2D) return null
        transform.multiplySelf(new DOMMatrix([value.a, value.b, value.c, value.d, 0, 0]))
      }
      matrix = transform.multiply(matrix)
    }
    const box = boxElement.getBoundingClientRect()
    const border = corners(0, 0, boxElement.offsetWidth, boxElement.offsetHeight).map(point => matrix.transformPoint(point))
    const left = Math.min(...border.map(point => point.x))
    const top = Math.min(...border.map(point => point.y))
    const extentX = Math.max(...border.map(point => point.x)) - left
    const extentY = Math.max(...border.map(point => point.y)) - top
    if (!extentX || !extentY || !box.width || !box.height) return null
    return new DOMMatrix().translate(box.left, box.top)
      .scale(box.width / extentX, box.height / extentY)
      .translate(-left, -top)
      .multiply(matrix)
      .translate(boxElement.clientLeft, boxElement.clientTop)
  }

  function clipEdge(points: DOMPoint[], axis: 'x' | 'y', edge: number, direction: number): DOMPoint[] {
    const clipped: DOMPoint[] = []
    for (let index = 0; index < points.length; index++) {
      const from = points[(index + points.length - 1) % points.length]!
      const to = points[index]!
      const fromInside = (from[axis] - edge) * direction >= 0
      const toInside = (to[axis] - edge) * direction >= 0
      if (fromInside !== toInside) {
        const progress = (edge - from[axis]) / (to[axis] - from[axis])
        clipped.push(new DOMPoint(from.x + progress * (to.x - from.x), from.y + progress * (to.y - from.y)))
      }
      if (toInside) clipped.push(to)
    }
    return clipped
  }

  function clipAxis(points: DOMPoint[], axis: 'x' | 'y', size: number): DOMPoint[] {
    return clipEdge(clipEdge(points, axis, 0, 1), axis, size, -1)
  }

  function clipViewport(points: DOMPoint[], width: number, height: number): DOMPoint[] {
    return clipAxis(clipAxis(points, 'x', width), 'y', height)
  }

  function clipOverflow(points: DOMPoint[], target: Element): DOMPoint[] {
    if (getComputedStyle(target).position === 'fixed') return points
    const owner = target.ownerDocument
    const htmlElement = owner.defaultView?.HTMLElement
    if (!htmlElement) return points

    function nextAncestor(element: Element): Element | null {
      // Absolute boxes can escape overflow between the box and its containing block.
      if (htmlElement && element instanceof htmlElement && getComputedStyle(element).position === 'absolute')
        return element.offsetParent
      return parentElement(element)
    }

    for (let ancestor = nextAncestor(target); ancestor && points.length; ancestor = nextAncestor(ancestor)) {
      if (ancestor === owner.body || ancestor === owner.documentElement) break
      if (!(ancestor instanceof htmlElement)) continue
      const style = getComputedStyle(ancestor)
      if (style.display === 'inline' || style.display === 'contents') continue
      const clipsX = style.overflowX !== 'visible'
      const clipsY = style.overflowY !== 'visible'
      if (!clipsX && !clipsY) continue
      const transform = clientTransform(ancestor)
      if (!transform) continue
      const inverse = transform.inverse()
      if (!Number.isFinite(inverse.a)) continue
      let local = points.map(point => inverse.transformPoint(point))
      if (clipsX) local = clipAxis(local, 'x', ancestor.clientWidth)
      if (clipsY) local = clipAxis(local, 'y', ancestor.clientHeight)
      points = local.map(point => transform.transformPoint(point))
    }
    return points
  }

  const width = innerWidth
  const height = innerHeight
  let point = new DOMPoint(x * width, y * height)
  let hit = document.elementFromPoint(point.x, point.y)
  const frames: { element: HTMLIFrameElement, transform: DOMMatrix }[] = []

  for (let depth = 0; hit && depth < 8; depth++) {
    if (hit.shadowRoot) {
      const child = hit.shadowRoot.elementFromPoint(point.x, point.y)
      if (child && child !== hit) { hit = child; continue }
    }
    if (hit.localName !== 'iframe') break
    const frame = hit as HTMLIFrameElement
    const nested = frame.contentDocument
    if (!nested) break
    const transform = clientTransform(frame)
    if (!transform) break
    const local = transform.inverse().transformPoint(point)
    if (!Number.isFinite(local.x) || !Number.isFinite(local.y)) break
    const child = nested.elementFromPoint(local.x, local.y)
    if (!child) break
    frames.push({ element: frame, transform })
    point = local
    hit = child
  }

  if (!hit || !width || !height) return null
  const rect = hit.getBoundingClientRect()
  let visible = clipOverflow(corners(rect.left, rect.top, rect.right, rect.bottom), hit)
  for (const { element, transform } of frames.reverse()) {
    visible = clipViewport(visible, element.clientWidth, element.clientHeight).map(point => transform.transformPoint(point))
    visible = clipOverflow(visible, element)
  }
  visible = clipViewport(visible, width, height)
  if (!visible.length) return null
  const left = Math.min(...visible.map(point => point.x))
  const top = Math.min(...visible.map(point => point.y))
  const right = Math.max(...visible.map(point => point.x))
  const bottom = Math.max(...visible.map(point => point.y))
  if (right <= left || bottom <= top) return null
  const tag = hit.localName
  if (!/^[a-z][a-z0-9-]{0,39}$/u.test(tag)) return null
  const id = /^[a-z_][a-z0-9_-]{0,79}$/iu.test(hit.id) ? hit.id : undefined
  return { x: left / width, y: top / height, width: (right - left) / width, height: (bottom - top) / height, tag, id }
}
