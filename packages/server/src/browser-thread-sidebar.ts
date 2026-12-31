import type { ThreadDrop } from '@buddy/contract'
import type { SidebarPreference, SidebarView, SidebarViewSection } from './sidebar-view'
import type { ThreadSidebarLayout, ThreadSidebarRow } from './thread-sidebar'
import { isSectionCollapsed, shortAge, sidebarProjects, sidebarSections, threadRowLook, writeSidebarPreference } from './sidebar-view'

const sectionSelector = '[data-sidebar-section], [data-arrangement-section]'
const threadRowSelector = '[data-sidebar-row]:has(a[data-sidebar-item][href^="/s/"])'
const targetRowSelector = `${threadRowSelector}, [data-arrangement-row]`

interface SidebarDrop {
  marker: HTMLElement
  intent: ThreadDrop
  action: string
}

interface SidebarDrag {
  pointerId: number
  grip: HTMLElement
  row: HTMLElement
  section: HTMLElement
  panel: HTMLElement
  viewport: HTMLElement | null
  x: number
  y: number
  started: boolean
}

interface ThreadSidebarOptions {
  root: HTMLElement
  preference: SidebarPreference
  arrangement?: HTMLDialogElement | null
  onLayout?: (profileId: number, layout: ThreadSidebarLayout) => void
  save: (sessionId: number, intent: ThreadDrop, fromArrangement: boolean) => Promise<void>
  rename: (sessionId: number, title: string) => Promise<void>
  attach: (sessionId: number, href: string, files: File[]) => Promise<void>
  /** Someone asked for every thread in a section to count as read. */
  markRead: (sessionIds: number[]) => Promise<void>
}

/** Reconcile the host snapshot using the stx-rendered sidebar controls. */
export function createThreadSidebar({ root, preference, arrangement, onLayout, save, rename, attach, markRead }: ThreadSidebarOptions) {
  const document = root.ownerDocument
  const listeners = new AbortController()
  const options = { signal: listeners.signal }
  const rowTemplate = root.querySelector<HTMLTemplateElement>('template[data-live-sidebar-row]')?.content.querySelector('[data-sidebar-row]')
  const sectionTemplate = (kind: string) => root.querySelector<HTMLTemplateElement>(`template[data-live-sidebar-${kind}]`)?.content.querySelector('[data-sidebar-section]')
  const projectTemplate = sectionTemplate('project')
  const shelfTemplate = sectionTemplate('shelf')
  const renameTemplate = root.querySelector<HTMLTemplateElement>('template[data-live-sidebar-rename]')?.content.querySelector('input')
  let editing: { row: HTMLElement, link: HTMLAnchorElement, input: HTMLInputElement, originalTitle: string } | undefined
  let reconciling = false
  let drag: SidebarDrag | undefined
  let drop: SidebarDrop | undefined
  let suppressClick = false
  let saving = false
  let scrollFrame = 0
  let { view } = preference
  const toggled = new Set(preference.toggled)
  const layouts = new Map<number, ThreadSidebarLayout>()
  const preview = arrangement?.querySelector<HTMLElement>('[data-arrangement-preview]')
  const previewTitle = preview?.querySelector('[data-arrangement-preview-title]')
  const previewAction = preview?.querySelector('[data-arrangement-preview-action]')

  let fileTarget: HTMLElement | undefined

  function markFileTarget(row?: HTMLElement): void {
    if (fileTarget === row) return
    fileTarget?.removeAttribute('data-thread-file-target')
    fileTarget = row
    fileTarget?.setAttribute('data-thread-file-target', '')
  }

  function fileDropRow(event: DragEvent): HTMLElement | undefined {
    if (drag || !event.dataTransfer?.types.includes('Files') || !(event.target instanceof Element)) return
    const row = event.target.closest<HTMLElement>(threadRowSelector)
    if (row && !row.closest('[inert]')) return row
  }

  root.addEventListener('dragover', (event) => {
    const row = fileDropRow(event)
    markFileTarget(row)
    if (!row || !event.dataTransfer) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
  }, options)
  root.addEventListener('dragleave', (event) => {
    if (event.relatedTarget instanceof Node && fileTarget?.contains(event.relatedTarget)) return
    markFileTarget()
  }, options)
  root.addEventListener('drop', (event) => {
    const row = fileDropRow(event)
    markFileTarget()
    const transfer = event.dataTransfer
    const link = row?.querySelector<HTMLAnchorElement>('a[data-sidebar-item][href^="/s/"]')
    const href = link?.getAttribute('href')
    if (!row || !transfer || !href) return
    event.preventDefault()
    const files = transfer.items?.length
      ? Array.from(transfer.items).flatMap((item) => {
          if (item.kind !== 'file' || item.webkitGetAsEntry?.()?.isDirectory) return []
          const file = item.getAsFile()
          return file ? [file] : []
        })
      : Array.from(transfer.files)
    if (files.length) void attach(Number(row.dataset.itemId), href, files)
  }, options)

  function showPreview(): void {
    if (!preview || !drag || drag.panel !== arrangement || !drag.started) return
    const title = drag.row.querySelector('[data-arrangement-title]')?.textContent ?? ''
    const action = drop?.action || (drop ? 'Move' : '')
    if (previewTitle && previewTitle.textContent !== title) previewTitle.textContent = title
    if (previewAction && previewAction.textContent !== action) previewAction.textContent = action
    preview.style.setProperty('--arrangement-preview-y', `${drag.y}px`)
    preview.hidden = false
  }

  function showDrop(next?: SidebarDrop): void {
    if (next?.marker === drop?.marker && next?.intent.anchor?.placement === drop?.intent.anchor?.placement) return
    drop?.marker.removeAttribute('data-pin-insertion')
    drop?.marker.removeAttribute('data-shelf-action')
    drop = next
    drop?.marker.setAttribute('data-pin-insertion', drop.intent.anchor?.placement ?? 'after')
    if (drop?.action) drop.marker.setAttribute('data-shelf-action', drop.action)
  }

  function cancel(): void {
    cancelAnimationFrame(scrollFrame)
    scrollFrame = 0
    const previous = drag
    drag = undefined
    showDrop()
    if (preview) preview.hidden = true
    if (!previous) return
    previous.row.removeAttribute('data-pin-dragging')
    previous.panel.removeAttribute('data-shelf-dragging')
    previous.panel.removeAttribute('data-projectless-drop')
    if (previous.grip.hasPointerCapture(previous.pointerId)) previous.grip.releasePointerCapture(previous.pointerId)
  }

  function scrollAtEdge(): void {
    scrollFrame = 0
    const viewport = drag?.viewport
    if (!drag || !viewport) return
    const { x, y } = drag
    const bounds = viewport.getBoundingClientRect()
    if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) return
    const top = Math.max(0, bounds.top + 30 - y)
    const bottom = Math.max(0, y - bounds.bottom + 30)
    const previous = viewport.scrollTop
    viewport.scrollTop += (bottom - top) * 0.25
    if (viewport.scrollTop === previous) return
    showDrop(dropAt(drag, x, y))
    showPreview()
    scrollFrame = requestAnimationFrame(scrollAtEdge)
  }

  function dropAt(current: SidebarDrag, x: number, y: number): SidebarDrop | undefined {
    const hit = document.elementFromPoint(x, y)
    const section = hit?.closest<HTMLElement>(sectionSelector)
    if (!section || section.closest('[data-space], [data-thread-arrangement]') !== current.panel) return
    const id = section.dataset.sectionId ?? ''
    const origin = current.section.dataset.sectionId ?? ''
    const destination = id.startsWith('pinned-') ? 'pinned' : id.startsWith('settled-') ? 'settled'
      : id === current.row.dataset.threadActiveSection || /^(?:needs|done|read)-/u.test(id) ? 'active' : undefined
    // The inbox sorts itself, so the only thing to drop there is a thread that was put away.
    const isSorted = /^(?:needs|done|read)-/u.test(id)
    if (!destination || (destination === 'settled' && current.section === section) || (isSorted && !/^(?:pinned|snoozed|settled)-/u.test(origin))) return
    if (current.row.hasAttribute('data-arrangement-row') && current.row.dataset[destination === 'settled' ? 'canSettle' : destination === 'pinned' ? 'canPin' : 'canActivate'] === 'false') return
    const hitRow = hit?.closest<HTMLElement>(targetRowSelector)
    if (hitRow === current.row) return
    const marker = destination !== 'settled' && !isSorted && hitRow ? hitRow
      : section.querySelector<HTMLElement>('[data-sidebar-section-header], [data-arrangement-header]:not([hidden])')
    if (!marker) return
    const action = current.section === section ? '' : destination === 'pinned' ? 'Pin' : destination === 'settled' ? 'Settle'
      : origin.startsWith('pinned-') ? 'Unpin' : origin.startsWith('snoozed-') ? 'Wake' : 'Un-settle'
    const intent: ThreadDrop = { destination }
    if (marker === hitRow) {
      const rect = marker.getBoundingClientRect()
      intent.anchor = { sessionId: Number(marker.dataset.itemId), placement: y < rect.top + rect.height / 2 ? 'before' : 'after' }
    }
    return { marker, intent, action }
  }

  function bindPointers(surface: HTMLElement, fromArrangement: boolean): void {
    surface.addEventListener('pointerdown', (event) => {
      if (drag) return
      suppressClick = false
      if (saving || event.button !== 0 || !event.isPrimary || (!fromArrangement && event.pointerType === 'touch')
        || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !(event.target instanceof Element)) return
      const grip = event.target.closest<HTMLElement>(fromArrangement ? '[data-arrangement-grip]:not(:disabled)' : 'a[data-sidebar-item][href^="/s/"]')
      const row = grip?.closest<HTMLElement>(targetRowSelector)
      const section = row?.closest<HTMLElement>(sectionSelector)
      const panel = section?.closest<HTMLElement>('[data-thread-order-ready]')
      if (!grip || !row || !section || !panel || !row.dataset.threadActiveSection || row.hasAttribute('data-thread-working')) return
      grip.setPointerCapture(event.pointerId)
      drag = { pointerId: event.pointerId, grip, row, section, panel, viewport: panel.querySelector('.stx-sidebar-scroll, [data-arrangement-scroll]'), x: event.clientX, y: event.clientY, started: false }
    }, options)

    surface.addEventListener('pointermove', (event) => {
      if (!drag || drag.pointerId !== event.pointerId) return
      if (!drag.started) {
        if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 6) return
        drag.started = true
        suppressClick = true
        drag.row.setAttribute('data-pin-dragging', '')
        drag.panel.setAttribute('data-shelf-dragging', '')
        drag.panel.toggleAttribute('data-projectless-drop', drag.row.dataset.threadActiveSection?.startsWith('projectless-'))
      }
      drag.x = event.clientX
      drag.y = event.clientY
      showDrop(dropAt(drag, drag.x, drag.y))
      showPreview()
      if (!scrollFrame) scrollFrame = requestAnimationFrame(scrollAtEdge)
    }, options)

    surface.addEventListener('pointerup', (event) => {
      if (!drag || event.pointerId !== drag.pointerId) return
      const sessionId = Number(drag.row.dataset.itemId)
      const intent = drop?.intent
      cancel()
      if (!intent) return
      saving = true
      void save(sessionId, intent, fromArrangement).finally(() => { saving = false })
    }, options)

    for (const type of ['pointercancel', 'lostpointercapture'] as const) {
      surface.addEventListener(type, (event) => {
        if (drag?.pointerId === event.pointerId) cancel()
      }, options)
    }
    surface.addEventListener('dragstart', (event) => { if (drag) event.preventDefault() }, options)
    surface.addEventListener('click', (event) => {
      if (!suppressClick || event.detail === 0) return
      suppressClick = false
      event.preventDefault()
      event.stopImmediatePropagation()
    }, { ...options, capture: true })
  }
  bindPointers(root, false)
  if (arrangement) bindPointers(arrangement, true)
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !drag?.started) return
    cancel()
    event.preventDefault()
    event.stopImmediatePropagation()
  }, { ...options, capture: true })

  function finishRename(commit: boolean, restoreFocus = false): void {
    if (!editing) return
    const { row, link, input, originalTitle } = editing
    editing = undefined
    input.remove()
    link.hidden = false
    if (restoreFocus && link.isConnected && !link.closest('[inert]')) link.focus({ preventScroll: true })
    const title = input.value.trim()
    if (commit && row.isConnected && title && title !== originalTitle && title !== link.dataset.label)
      void rename(Number(row.dataset.itemId), title)
  }

  root.addEventListener('keydown', (event) => {
    if (event.key !== 'F2' || event.repeat || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
      || !(event.target instanceof HTMLAnchorElement) || !event.target.matches('a[data-sidebar-item][href^="/s/"]')) return
    const link = event.target
    const row = link.closest<HTMLElement>(threadRowSelector)
    if (!row || !renameTemplate || row.closest('[inert]')) return
    event.preventDefault()
    event.stopPropagation()
    finishRename(true)
    const input = renameTemplate.cloneNode(true) as HTMLInputElement
    input.value = link.dataset.label ?? ''
    editing = { row, link, input, originalTitle: input.value }
    input.addEventListener('keydown', (key) => {
      key.stopPropagation()
      if (key.isComposing || key.keyCode === 229 || (key.key !== 'Enter' && key.key !== 'Escape')) return
      key.preventDefault()
      finishRename(key.key === 'Enter', true)
    })
    input.addEventListener('blur', () => { if (!reconciling && editing?.input === input) finishRename(true) })
    row.append(input)
    link.hidden = true
    input.focus({ preventScroll: true })
    input.select()
  }, options)

  function createSection(summary: SidebarViewSection): HTMLElement | undefined {
    const section = (summary.workspaceId ? projectTemplate : shelfTemplate)?.cloneNode(true) as HTMLElement | undefined
    if (!section) return
    section.dataset.sectionId = summary.id
    section.querySelector('[role="group"]')?.replaceChildren()
    const isExpanded = String(!isSectionCollapsed(summary.id, [...toggled]))
    section.dataset.expanded = isExpanded
    section.querySelector('[data-sidebar-section-header]')?.setAttribute('aria-expanded', isExpanded)
    const icon = section.querySelector<HTMLElement>('[data-sidebar-section-icon]')
    if (icon && summary.iconColor) icon.style.color = summary.iconColor
    const action = section.querySelector<HTMLElement>('[data-sidebar-section-action]')
    if (!summary.action) action?.remove()
    else if (summary.action.href) action?.setAttribute('href', summary.action.href)
    return section
  }

  function setText(element: Element | null | undefined, text: string): void {
    if (element && element.textContent !== text) element.textContent = text
  }

  function setIcon(element: Element, icon: string): void {
    if (element.classList.contains(icon)) return
    element.classList.remove(...Array.from(element.classList).filter(name => name.startsWith('i-') || name === 'sidebar-spinner'))
    element.classList.add(icon)
  }

  /** The marks before or after a title. Each keeps its element while its kind stays, so a spinner is not restarted. */
  function updateGlyphs(link: HTMLElement, side: 'before' | 'after', glyphs: ReturnType<typeof threadRowLook>['after']): void {
    let holder = link.querySelector<HTMLElement>(`[data-sidebar-glyphs="${side}"]`)
    if (!glyphs.length) {
      holder?.remove()
      return
    }
    if (!holder) {
      holder = document.createElement('span')
      holder.dataset.sidebarGlyphs = side
      holder.className = 'flex shrink-0 items-center gap-[6px]'
      holder.setAttribute('aria-hidden', 'true')
      link.querySelector('[data-sidebar-label]')?.[side](holder)
    }
    const existing = new Map(Array.from(holder.querySelectorAll<HTMLElement>('[data-sidebar-glyph]'), glyph => [glyph.dataset.sidebarGlyph, glyph]))
    let next = holder.firstElementChild
    for (const { id, icon, text = '', color = '', label = '' } of glyphs) {
      const glyph = existing.get(id) ?? document.createElement('span')
      if (!existing.delete(id)) {
        glyph.dataset.sidebarGlyph = id
        glyph.className = icon ? 'h-[14px] w-[14px] shrink-0' : 'shrink-0 tabular-nums'
      }
      if (icon) setIcon(glyph, icon)
      setText(glyph, text)
      if (glyph.style.color !== color) glyph.style.color = color
      if (glyph.title !== label) glyph.title = label
      if (glyph === next) next = next.nextElementSibling
      else holder.insertBefore(glyph, next)
    }
    for (const glyph of existing.values()) glyph.remove()
  }

  function updateThreadRow(existing: HTMLElement | undefined, item: ThreadSidebarRow, look: ReturnType<typeof threadRowLook>): HTMLElement | undefined {
    const row = existing ?? rowTemplate?.cloneNode(true) as HTMLElement | undefined
    if (!row) return
    const link = row.querySelector<HTMLAnchorElement>('a[data-sidebar-item]')
    if (!link) return
    if (!existing) {
      row.dataset.itemId = String(item.id)
      link.setAttribute('href', `/s/${item.id}`)
    }
    row.dataset.threadActiveSection = item.activeSection
    row.toggleAttribute('data-thread-working', item.attention === 'working')
    if (link.dataset.label !== item.title) link.dataset.label = item.title
    const label = link.querySelector('[data-sidebar-label]')
    setText(label, item.title)
    label?.classList.toggle('font-semibold', look.unread)
    if (look.unread) link.dataset.unread = 'true'
    else delete link.dataset.unread
    const title = `${item.title}\n${look.description}`
    if (link.title !== title) link.title = title
    if (link.getAttribute('aria-description') !== look.description) link.setAttribute('aria-description', look.description)
    const icon = link.querySelector<HTMLElement>('[data-sidebar-icon]')
    if (icon) {
      setIcon(icon, look.icon)
      if (look.iconColor) icon.style.setProperty('--stx-sidebar-icon', look.iconColor)
      else icon.style.removeProperty('--stx-sidebar-icon')
    }
    updateGlyphs(link, 'before', look.before)
    updateGlyphs(link, 'after', look.after)
    return row
  }

  function applyOrder(panel: HTMLElement, layout: ThreadSidebarLayout): void {
    const focus = document.activeElement instanceof HTMLElement && panel.contains(document.activeElement) ? document.activeElement : null
    const focusSection = focus?.closest(sectionSelector)
    const viewport = panel.querySelector('.stx-sidebar-scroll')
    if (!viewport) return
    const scrollTop = viewport.scrollTop
    const sections = new Map(Array.from(panel.querySelectorAll<HTMLElement>(sectionSelector), section => [section.dataset.sectionId, section]))
    const rows = new Map(Array.from(panel.querySelectorAll<HTMLElement>(threadRowSelector), row => [Number(row.dataset.itemId), row]))

    const projects = sidebarProjects(layout)
    const now = Date.now()
    let nextSection = viewport.querySelector('[data-sidebar-section]')
    for (const summary of sidebarSections(layout, view)) {
      const section = sections.get(summary.id) ?? createSection(summary)
      const group = section?.querySelector<HTMLElement>(':scope > [role="group"]')
      if (!section || !group) continue
      sections.delete(summary.id)
      if (section !== nextSection) {
        if (drag) cancel()
        viewport.insertBefore(section, nextSection)
      }
      nextSection = section.nextElementSibling
      const collapsed = section.dataset.expanded === 'false'
      group.toggleAttribute('data-pin-order-ready', summary.id.startsWith('pinned-'))
      setText(section.querySelector('[data-sidebar-section-label]'), summary.label)
      setText(section.querySelector('[data-sidebar-section-count]'), String(summary.rows.length))
      const action = section.querySelector<HTMLElement>('[data-sidebar-section-action]')
      if (action && summary.action && action.title !== summary.action.label) {
        action.title = summary.action.label
        action.setAttribute('aria-label', summary.action.label)
      }
      if (group.getAttribute('aria-label') !== summary.label) group.setAttribute('aria-label', summary.label)
      let next = group.querySelector(threadRowSelector)
      for (const item of summary.rows) {
        const row = updateThreadRow(rows.get(item.id), item, threadRowLook(item, view, projects.get(item.activeSection), now))
        if (!row) continue
        rows.delete(item.id)
        if (row !== next) {
          if (drag) cancel()
          group.insertBefore(row, next)
        }
        row.toggleAttribute('data-collapsed', collapsed)
        row.toggleAttribute('inert', collapsed)
        next = row.nextElementSibling
      }
    }
    for (const row of rows.values()) {
      if (drag?.row === row) cancel()
      if (editing?.row === row) finishRename(false)
      row.remove()
    }
    for (const section of sections.values()) {
      if (drag?.section === section) cancel()
      section.remove()
    }
    if (focus && (document.activeElement !== focus || focus.closest('[inert]'))) {
      if (focus.isConnected && !focus.closest('[inert]')) focus.focus({ preventScroll: true })
      else {
        if (editing?.input === focus) finishRename(false)
        const header = (focus.closest(sectionSelector) ?? focusSection)?.querySelector<HTMLElement>('[data-sidebar-section-header]')
        const target = header?.getClientRects().length ? header : root.querySelector<HTMLElement>('[data-nav-search]')
        target?.focus({ preventScroll: true })
      }
    }
    if (viewport.scrollTop !== scrollTop) viewport.scrollTop = scrollTop
    panel.setAttribute('data-thread-order-ready', '')
  }

  function draw(profileId: number, layout: ThreadSidebarLayout): void {
    const panel = root.querySelector<HTMLElement>(`[data-space-id="${profileId}"]:not([data-space-deferred])`)
    if (!panel) return
    reconciling = true
    try { applyOrder(panel, layout) }
    finally { reconciling = false }
  }

  root.addEventListener('click', (event) => {
    const action = event.target instanceof Element && event.target.closest<HTMLButtonElement>('button[data-sidebar-section-action="read-all"]')
    if (!action) return
    const ids = Array.from(action.closest(sectionSelector)?.querySelectorAll<HTMLElement>(threadRowSelector) ?? [], row => Number(row.dataset.itemId))
    action.disabled = true
    void markRead(ids).finally(() => { action.disabled = false })
  }, options)

  const collapsing = new MutationObserver((changes) => {
    for (const { target } of changes) {
      if (!(target instanceof HTMLElement) || !target.matches('[data-sidebar-section]') || !target.dataset.sectionId) continue
      const id = target.dataset.sectionId
      if (isSectionCollapsed(id, []) === (target.dataset.expanded === 'false')) toggled.delete(id)
      else toggled.add(id)
    }
    writeSidebarPreference(document, { view, toggled: [...toggled] })
  })
  collapsing.observe(root, { subtree: true, attributes: true, attributeFilter: ['data-expanded'] })

  const ages = setInterval(() => {
    for (const [profileId, layout] of layouts) {
      const rows = new Map(layout.flatMap(section => section.rows).map(row => [String(row.id), row.at]))
      for (const age of root.querySelectorAll(`[data-space-id="${profileId}"] [data-sidebar-glyph="age"]`)) {
        const at = rows.get(age.closest<HTMLElement>('[data-sidebar-row]')?.dataset.itemId ?? '')
        if (at) setText(age, shortAge(at, Date.now()))
      }
    }
  }, 30_000)

  return {
    receive(frame: unknown): boolean {
      const order = frame as { t?: string, profileId?: number, sections?: ThreadSidebarLayout } | null
      if (order?.t !== 'sidebar-order') return false
      if (!Number.isSafeInteger(order.profileId) || !Array.isArray(order.sections)) return true
      const profileId = order.profileId!
      const isChanged = JSON.stringify(layouts.get(profileId)) !== JSON.stringify(order.sections)
      draw(profileId, order.sections)
      if (drag && drag.panel === arrangement && isChanged) cancel()
      layouts.set(profileId, order.sections)
      onLayout?.(profileId, order.sections)
      return true
    },
    setView(next: SidebarView) {
      if (next === view) return
      cancel()
      view = next
      writeSidebarPreference(document, { view, toggled: [...toggled] })
      for (const [profileId, layout] of layouts) draw(profileId, layout)
    },
    cancelArrangement() {
      if (drag && drag.panel === arrangement) cancel()
    },
    dispose() {
      cancel()
      finishRename(false)
      markFileTarget()
      clearInterval(ages)
      collapsing.disconnect()
      listeners.abort()
    },
  }
}
