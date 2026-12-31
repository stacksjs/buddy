/**
 * Switch between threads by visit history: tap to go back, hold Control to choose.
 *
 * Adapted from T3 Code v0.1.18, apps/web/src/components/recentThreads at
 * 54edf6af83e72fefa86c2977afdd762b9075101c (MIT). See T3CODE-LICENSE.md.
 */
export const recentThreadLimit = 10
const storageKey = 'harness.recent-threads'
const showDelay = 200
const threadLink = 'a[data-sidebar-item][href^="/s/"]'

export interface RecentThread {
  id: number
  title: string
  section: string
}

export interface RecentThreadsView {
  threads: readonly RecentThread[]
  highlight: number
  /** The open page is not in the list, so its first row can be chosen too. */
  covered: boolean
  shown: boolean
}

/** Visits come first and are never cut; the remaining sidebar threads fill the list. */
export function recentThreadOrder(visits: readonly number[], available: readonly number[]): { order: number[], visited: number } {
  const open = new Set(available)
  const order = visits.filter(id => open.has(id))
  const visited = order.length
  for (const id of available) {
    if (order.length >= recentThreadLimit) break
    if (!order.includes(id)) order.push(id)
  }
  return { order, visited }
}

/** Where the list opens, or -1 when there is nowhere else to go. */
export function firstRecentThread(count: number, visited: number, covered: boolean, backwards: boolean): number {
  if (!count || (count === 1 && !covered)) return -1
  if (covered) return 0
  return backwards ? (visited >= 2 ? visited : count) - 1 : 1
}

interface RecentThreadsOptions {
  root: HTMLElement
  storage: Storage
  sessionId: number
  profile: () => string
  render: (view: RecentThreadsView | null) => void
  open: (sessionId: number) => void
}

function readVisits(storage: Storage): number[] {
  try {
    const stored: unknown = JSON.parse(storage.getItem(storageKey) ?? '[]')
    return Array.isArray(stored) ? stored.filter(id => Number.isSafeInteger(id) && id > 0) : []
  }
  catch {
    return []
  }
}

export function createRecentThreads(options: RecentThreadsOptions) {
  let view: RecentThreadsView | null = null
  let showTimer: ReturnType<typeof setTimeout> | undefined

  // A window's own history: session storage outlives its page loads and is not shared.
  if (options.sessionId) {
    try {
      const visits = readVisits(options.storage).filter(id => id !== options.sessionId)
      options.storage.setItem(storageKey, JSON.stringify([options.sessionId, ...visits].slice(0, 50)))
    }
    catch { /* Switching still works from the sidebar's order. */ }
  }

  function sidebarThreads(): Map<number, RecentThread> {
    const panel = options.root.querySelector(`[data-space-id="${CSS.escape(options.profile())}"]:not([data-space-deferred])`)
    const threads = new Map<number, RecentThread>()
    for (const link of panel?.querySelectorAll<HTMLAnchorElement>(threadLink) ?? []) {
      const id = Number(link.getAttribute('href')!.slice(3))
      const section = link.closest('[data-sidebar-section]')?.querySelector('[data-sidebar-section-header]')?.textContent?.trim() ?? ''
      if (Number.isSafeInteger(id) && !threads.has(id)) threads.set(id, { id, title: link.textContent!.trim(), section })
    }
    return threads
  }

  function update(next: RecentThreadsView | null): void {
    view = next
    if (!view) clearTimeout(showTimer)
    options.render(view)
  }

  function choose(index: number): void {
    const target = view?.threads[index]
    const stays = !view?.covered && index === 0
    update(null)
    // A thread archived or deleted while the list was open is not opened.
    if (target && !stays && sidebarThreads().has(target.id)) options.open(target.id)
  }

  function move(direction: number): void {
    if (view) update({ ...view, shown: true, highlight: (view.highlight + direction + view.threads.length) % view.threads.length })
  }

  return {
    isOpen: () => view !== null,
    start(event: KeyboardEvent, backwards: boolean): void {
      const available = sidebarThreads()
      const { order, visited } = recentThreadOrder(readVisits(options.storage), [...available.keys()])
      const covered = order[0] !== options.sessionId
      const highlight = firstRecentThread(order.length, visited, covered, backwards)
      if (highlight < 0) return
      update({ threads: order.map(id => available.get(id)!), highlight, covered, shown: false })
      // Only Control is held for the list. Any other shortcut switches at once.
      if (!event.ctrlKey) choose(highlight)
      else showTimer = setTimeout(() => view && update({ ...view, shown: true }), showDelay)
    },
    /** A key pressed while the list is open. `command` is what it would otherwise run. */
    keydown(event: KeyboardEvent, command: string | null): void {
      if (event.key === 'Escape') update(null)
      // Control was released over another window.
      else if (!event.ctrlKey || event.key === 'Enter') choose(view?.highlight ?? -1)
      else if (command === 'thread.recentNext') move(1)
      else if (command === 'thread.recentPrevious') move(-1)
      else if (event.key === 'Tab') move(event.shiftKey ? -1 : 1)
    },
    keyup(event: KeyboardEvent): void {
      if (view && event.key === 'Control') choose(view.highlight)
    },
    choose,
    cancel(): void {
      if (view) update(null)
    },
  }
}
