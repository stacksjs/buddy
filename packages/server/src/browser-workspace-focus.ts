const focusArea = '[data-workspace-focus]'

function available(element: HTMLElement): boolean {
  return !element.closest('[hidden], [inert], [aria-hidden="true"]')
    && !element.matches(':disabled, [aria-disabled="true"]')
    && element.getClientRects().length > 0
    && element.ownerDocument.defaultView?.getComputedStyle(element).visibility === 'visible'
}

/** Cycle visible areas and restore the last usable control in each area. */
export function createWorkspaceFocus() {
  const remembered = new WeakMap<HTMLElement, HTMLElement>()

  return {
    remember(target: EventTarget | null) {
      if (!(target instanceof HTMLElement)) return
      const area = target.closest<HTMLElement>(focusArea)
      if (area) remembered.set(area, target)
    },
    move(root: HTMLElement, direction: 1 | -1, dialog?: HTMLDialogElement) {
      const document = root.ownerDocument
      if (Array.from(document.querySelectorAll('dialog:modal')).some(open => open !== dialog)) return false
      if (typeof document.defaultView?.HTMLElement.prototype.showPopover === 'function'
        && document.querySelector('[popover]:popover-open')) return false
      const areas = Array.from((dialog ?? root).querySelectorAll<HTMLElement>(focusArea))
        .filter(area => available(area) && (dialog || !area.closest('dialog')))
      if (!areas.length) return false
      const origin = document.activeElement?.closest<HTMLElement>(focusArea)
      const index = origin ? areas.indexOf(origin) : -1
      const start = index === -1 && direction === -1 ? 0 : index
      for (let step = 1; step <= areas.length; step++) {
        const area = areas[(start + direction * step + areas.length) % areas.length]!
        const previous = remembered.get(area)
        const chosen = Array.from(area.querySelectorAll<HTMLElement>('[data-workspace-focus-target], [aria-current="page"]'))
          .find(available)
        const target = previous && area.contains(previous) && available(previous) ? previous : chosen ?? area
        target.focus()
        if (document.activeElement !== target) continue
        if (!target.hasAttribute('data-workspace-focus-ring')) {
          target.setAttribute('data-workspace-focus-ring', '')
          target.addEventListener('blur', () => target.removeAttribute('data-workspace-focus-ring'), { once: true })
        }
        return true
      }
      return false
    },
  }
}
