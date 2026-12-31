export async function loadOlderAzureComments(event: MouseEvent) {
  const link = event.currentTarget as HTMLAnchorElement | null
  if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  const view = link.ownerDocument.defaultView
  const section = link.closest('[data-issue-comments]')
  const rows = section?.querySelector('[data-issue-activity-rows]')
  const status = section?.querySelector<HTMLElement>('[data-issue-activity-status]')
  if (!view || !rows || !status) return
  const url = new URL(link.href)
  if (url.origin !== view.location.origin || url.pathname !== '/issues') return
  event.preventDefault()
  if (link.getAttribute('aria-disabled') === 'true') return
  const label = link.textContent
  const previousCursor = url.searchParams.get('activityBefore')
  url.pathname = '/issues/activity'
  url.hash = ''
  link.setAttribute('aria-disabled', 'true')
  link.textContent = 'Loading older comments…'
  rows.setAttribute('aria-busy', 'true')
  status.hidden = true
  try {
    const response = await view.fetch(url, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(65_000) })
    if (!response.ok) throw new Error('Could not load activity')
    const page: { html?: unknown, olderHref?: unknown } = await response.json()
    if (!link.isConnected || !rows.isConnected) return
    if (typeof page.html !== 'string' || typeof page.olderHref !== 'string') throw new Error('Invalid activity response')
    if (page.olderHref) {
      const next = new URL(page.olderHref, url.origin)
      if (next.origin !== url.origin || next.pathname !== '/issues' || !next.searchParams.get('activityBefore')
        || next.searchParams.get('activityBefore') === previousCursor
        || ['profile', 'selected', 'issue'].some(key => next.searchParams.get(key) !== url.searchParams.get(key)))
        throw new Error('Invalid activity continuation')
    }

    const source = new DOMParser().parseFromString(page.html, 'text/html')
    const present = new Set([...rows.children].map(row => row.getAttribute('data-issue-activity-id')))
    const incoming = [...source.querySelectorAll<HTMLElement>('article[data-issue-activity-id]')]
      .sort((left, right) => activityTime(left) - activityTime(right))
    let successor = rows.firstElementChild
    let first: HTMLElement | undefined
    for (const comment of incoming) {
      const id = comment.getAttribute('data-issue-activity-id')
      if (!id || present.has(id)) continue
      present.add(id)
      while (successor && activityTime(successor) < activityTime(comment)) successor = successor.nextElementSibling
      rows.insertBefore(comment, successor)
      first ??= comment
    }
    if (first) section?.querySelector<HTMLElement>('[data-issue-activity-empty]')?.setAttribute('hidden', '')
    if (page.olderHref) link.setAttribute('href', page.olderHref)
    else {
      const focusTarget = link === link.ownerDocument.activeElement
        ? first ?? section?.querySelector<HTMLElement>('#issue-comments') : undefined
      if (focusTarget) focusTarget.focus({ preventScroll: true })
      link.remove()
      // A sticky composer can cover a comment inserted just below the removed link.
      if (focusTarget) focusTarget.scrollIntoView({ block: 'center', behavior: 'instant' })
    }
    status.textContent = first ? 'Older comments loaded.' : 'No additional comments on this page.'
    status.classList.add('sr-only')
    status.hidden = false
  }
  catch {
    if (link.isConnected) {
      status.textContent = 'Could not load older comments. Try again.'
      status.classList.remove('sr-only')
      status.hidden = false
    }
  }
  finally {
    link.removeAttribute('aria-disabled')
    link.textContent = label
    rows.removeAttribute('aria-busy')
  }
}

function activityTime(row: Element) {
  return Number(row.getAttribute('data-issue-activity-at')) || 0
}
