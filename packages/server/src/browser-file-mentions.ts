import type { DriverKind } from '@harness/contract'
import type { ProviderCommand } from '@harness/drivers'

type Trigger = '@' | '/' | '$'

interface FileMention {
  trigger: Trigger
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
  kind: 'file' | 'folder' | 'thread' | 'command' | 'skill'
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
  /** What the selected agent accepts after `/` or `$`. */
  commands?: () => Promise<ProviderCommand[]>
  /** Carries out a picked command that needs no message. False leaves it to be inserted. */
  run?: (command: string) => boolean
  updateMenu: (menu: FileMentionMenu | null) => void
  inserted: () => void
}

function mentionAtCursor(editor: HTMLTextAreaElement): FileMention | null {
  const { value, selectionStart: cursor, selectionEnd } = editor
  if (cursor !== selectionEnd || editor.readOnly || editor.form?.hidden) return null
  let start = cursor
  while (start > 0 && cursor - start <= 200 && !/\s/u.test(value.charAt(start - 1))) start--
  const trigger = value.charAt(start)
  if (start === cursor || cursor - start > 200) return null
  // An agent reads a command only at the start of a message, and a price is not a skill.
  if (trigger === '/' ? value.slice(0, start).trim() || value.slice(start + 1, cursor).includes('/')
    : trigger === '$' ? /\d/u.test(value.charAt(start + 1)) : trigger !== '@') return null
  let end = cursor
  while (end < value.length && end - start <= 200 && !/\s/u.test(value.charAt(end))) end++
  return end - start <= 200 ? { trigger: trigger as Trigger, start, end, query: value.slice(start + 1, cursor) } : null
}

function sameMention(left: FileMention | null, right: FileMention | null): boolean {
  return Boolean(left && right && left.trigger === right.trigger && left.start === right.start && left.end === right.end && left.query === right.query)
}

export function fileLink(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1).replace(/[\\\[\]*_&<>]/gu, '\\$&').replace(/\s+/gu, ' ')
  const encoded = path.split('/').map(segment => encodeURIComponent(segment)).join('/').replace(/[()]/gu, character => character === '(' ? '%28' : '%29')
  return `[${name}](${encoded})`
}

/** A folder is named rather than linked, since only a file has something to open. */
export function folderPath(path: string): string {
  const fence = '`'.repeat(Math.max(0, ...Array.from(path.matchAll(/`+/gu), match => match[0].length)) + 1)
  return fence.length > 1 ? `${fence} ${path} ${fence}` : fence + path + fence
}

const compactingAgents: readonly DriverKind[] = ['claude', 'codex', 'kiro', 'muse', 'pi']

/** What Harness itself does with a message in an open thread. */
export function harnessCommands(driver: DriverKind): ProviderCommand[] {
  return [
    { prefix: '/', name: 'clear', description: 'Start a fresh session in this thread' },
    ...(compactingAgents.includes(driver) ? [{
      prefix: '/' as const, name: 'compact', description: 'Summarize the conversation to free up context',
      ...(driver === 'pi' ? { argumentHint: '[instructions]' } : {}),
    }] : []),
  ]
}

/** Names that start with the query come first, then names and descriptions that contain it. */
export function matchingCommands(commands: ProviderCommand[], trigger: ProviderCommand['prefix'], query: string): ProviderCommand[] {
  const wanted = query.toLowerCase()
  const rank = ({ name, description }: ProviderCommand) => name.toLowerCase().startsWith(wanted) ? 0
    : name.toLowerCase().includes(wanted) ? 1 : description?.toLowerCase().includes(wanted) ? 2 : 3
  return commands.filter(command => command.prefix === trigger && rank(command) < 3)
    .sort((left, right) => rank(left) - rank(right) || left.name.localeCompare(right.name))
    .slice(0, 50)
}

export function createFileMentionPicker({ editor, popup, scope, threads, commands, run, updateMenu, inserted }: FileMentionOptions) {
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

  async function searchCommands({ trigger, query }: FileMention, signal: AbortSignal): Promise<void> {
    const available = await commands?.().catch(() => null)
    if (signal.aborted) return
    if (!available) return show({ items: [], selected: -1, status: 'error' })
    const items = matchingCommands(available, trigger as ProviderCommand['prefix'], query).map((command): MentionItem => {
      const label = command.prefix + command.name
      return { kind: trigger === '$' ? 'skill' : 'command', key: label, value: label,
        label: command.argumentHint ? `${label} ${command.argumentHint}` : label, detail: command.description ?? '' }
    })
    // A path, a price, or an agent without commands should not leave an empty box over the message.
    show(items.length ? { items, selected: 0, status: 'ready' } : null)
  }

  async function search(mention: FileMention, controller: AbortController): Promise<void> {
    const { signal } = controller
    if (mention.trigger !== '@') return searchCommands(mention, signal)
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
      searches.push(read<string>('/workspace-files/search', new URLSearchParams({ ...scope, q, folders: '1' }), signal)
        .then(paths => paths.map((path): MentionItem => {
          if (path.endsWith('/')) {
            const parent = path.lastIndexOf('/', path.length - 2)
            return { kind: 'folder', key: 'folder:' + path, label: path.slice(parent + 1), detail: path.slice(0, Math.max(0, parent)), value: folderPath(path) }
          }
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
    if (!mention || (mention.trigger === '@' ? !scope && !mention.query.trim() : !commands)) return
    active = mention
    const controller = new AbortController()
    request = controller
    if (mention.trigger !== '@') {
      void search(mention, controller)
      return
    }
    show({ items: [], selected: -1, status: 'loading' })
    timer = setTimeout(() => { void search(mention, controller) }, 110)
  }

  function pick(key: string): void {
    const input = editor()
    const live = input ? mentionAtCursor(input) : null
    const item = menu?.items.find(item => item.key === key)
    if (!input || !live || !sameMention(live, active) || !item) return
    if (item.kind === 'command' && !input.value.slice(live.end).trim() && run?.(item.value)) {
      close()
      return
    }
    const follows = input.value[live.end]
    input.setRangeText(item.value + (!follows || !/\s/u.test(follows) ? ' ' : ''), live.start, live.end, 'end')
    if (follows === ' ') input.setSelectionRange(input.selectionStart + 1, input.selectionEnd + 1)
    close()
    input.focus({ preventScroll: true })
    inserted()
  }

  function keydown(event: KeyboardEvent): boolean {
    if (!menu || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false
    // A command typed out in full is ready to send.
    if (event.key === 'Enter' && active && active.trigger !== '@' && menu.items[menu.selected]?.value === active.trigger + active.query) {
      close()
      return false
    }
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
