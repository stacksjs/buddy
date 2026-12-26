interface FileMention {
  start: number
  end: number
  query: string
}

interface FileMentionMenu {
  items: MentionItem[]
  selected: number
  status: 'loading' | 'ready' | 'error'
}

interface MentionItem {
  kind: 'file' | 'thread'
  key: string
  label: string
  detail: string
  value: string
}

interface FileMentionOptions {
  editor: () => HTMLTextAreaElement | null | undefined
  popup: () => HTMLElement | null | undefined
  scope?: { session: string } | { workspace: string }
  threads?: { profile: string, session?: string }
  updateMenu: (menu: FileMentionMenu | null) => void
  inserted: () => void
}

function mentionAtCursor(editor: HTMLTextAreaElement): FileMention | null {
  const { value, selectionStart: cursor, selectionEnd } = editor
  if (cursor !== selectionEnd || editor.readOnly || editor.form?.hidden) return null
  let start = cursor
  while (start > 0 && cursor - start <= 200 && !/\s/u.test(value.charAt(start - 1))) start--
  if (value[start] !== '@' || start === cursor || cursor - start > 200) return null
  let end = cursor
  while (end < value.length && end - start <= 200 && !/\s/u.test(value.charAt(end))) end++
  return end - start <= 200 ? { start, end, query: value.slice(start + 1, cursor) } : null
}

function sameMention(left: FileMention | null, right: FileMention | null): boolean {
  return Boolean(left && right && left.start === right.start && left.end === right.end && left.query === right.query)
}

export function fileLink(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1).replace(/[\\\[\]*_&<>]/gu, '\\$&').replace(/\s+/gu, ' ')
  const encoded = path.split('/').map(segment => encodeURIComponent(segment)).join('/').replace(/[()]/gu, character => character === '(' ? '%28' : '%29')
  return `[${name}](${encoded})`
}

export function createFileMentionPicker({ editor, popup, scope, threads, updateMenu, inserted }: FileMentionOptions) {
  let active: FileMention | null = null
  let menu: FileMentionMenu | null = null
  let request: AbortController | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  function show(next: FileMentionMenu | null): void {
    menu = next
    updateMenu(next)
  }

  function close(): void {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    request?.abort()
    request = undefined
    active = null
    if (menu) show(null)
  }

  async function read<T>(endpoint: string, params: URLSearchParams, signal: AbortSignal): Promise<T[]> {
    const response = await fetch(endpoint + '?' + params, { signal })
    if (!response.ok) throw new Error('Mention search failed')
    return (await response.json() as { results: T[] }).results
  }

  async function search(mention: FileMention, controller: AbortController): Promise<void> {
    const { signal } = controller
    const q = mention.query
    const searches: Array<Promise<MentionItem[]>> = []
    if (threads && q.trim()) {
      searches.push(read<{ id: number, title: string, project: string }>('/threads/search', new URLSearchParams({ ...threads, q, mode: 'mention' }), signal)
        .then(rows => rows.map(({ id, title, project }) => {
          const label = title.replace(/[\[\]\\\r\n]/gu, ' ').trim() || 'Thread'
          return { kind: 'thread', key: 'thread:' + id, label: title, detail: project, value: `[${label}](/s/${id})` }
        })))
    }
    if (scope) {
      searches.push(read<string>('/workspace-files/search', new URLSearchParams({ ...scope, q }), signal)
        .then(paths => paths.map((path) => {
          const slash = path.lastIndexOf('/')
          return { kind: 'file', key: 'file:' + path, label: path.slice(slash + 1), detail: slash === -1 ? '' : path.slice(0, slash), value: fileLink(path) }
        })))
    }
    const results = await Promise.allSettled(searches)
    if (signal.aborted) return
    const items = results.flatMap(result => result.status === 'fulfilled' ? result.value : [])
    show({ items, selected: items.length ? 0 : -1, status: results.every(result => result.status === 'rejected') ? 'error' : 'ready' })
  }

  function update(): void {
    const input = editor()
    const mention = input ? mentionAtCursor(input) : null
    if (sameMention(mention, active)) return
    close()
    if (!mention || (!scope && !mention.query.trim())) return
    active = mention
    const controller = new AbortController()
    request = controller
    show({ items: [], selected: -1, status: 'loading' })
    timer = setTimeout(() => { void search(mention, controller) }, 110)
  }

  function pick(key: string): void {
    const input = editor()
    const live = input ? mentionAtCursor(input) : null
    const item = menu?.items.find(item => item.key === key)
    if (!input || !live || !sameMention(live, active) || !item) return
    const follows = input.value[live.end]
    input.setRangeText(item.value + (!follows || !/\s/u.test(follows) ? ' ' : ''), live.start, live.end, 'end')
    if (follows === ' ') input.setSelectionRange(input.selectionStart + 1, input.selectionEnd + 1)
    close()
    input.focus({ preventScroll: true })
    inserted()
  }

  function keydown(event: KeyboardEvent): boolean {
    if (!menu || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false
    if (event.key === 'Escape') close()
    else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && menu.items.length) {
      const delta = event.key === 'ArrowDown' ? 1 : -1
      const selected = (menu.selected + delta + menu.items.length) % menu.items.length
      show({ ...menu, selected })
      popup()?.querySelector(`#composer-file-option-${selected}`)?.scrollIntoView({ block: 'nearest' })
    }
    else if ((event.key === 'Enter' || event.key === 'Tab') && menu.items[menu.selected]) pick(menu.items[menu.selected]!.key)
    else if (event.key !== 'Enter' || menu.status !== 'loading') return false
    event.preventDefault()
    return true
  }

  return { update, close, pick, keydown }
}
