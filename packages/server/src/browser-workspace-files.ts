import type { NativeClipboard } from './browser-clipboard'
import type { WorkspaceFileEntry, WorkspaceFileGitDiff, WorkspaceFilePreview, WorkspaceTerminalTarget } from './workspace-files'
import { writeClipboardText } from './browser-clipboard'
import { fileLink } from './browser-file-mentions'

type Scope = { session: string } | { workspace: string }
type Folder = { root: string, entries: WorkspaceFileEntry[], next: number | null, truncated: boolean }
type Row = WorkspaceFileEntry & { depth: number, open?: boolean } | { kind: 'more', path: string, depth: number }

export interface WorkspaceOpenTab {
  path: string
  name: string
  /** Disambiguated label when two open tabs share the same filename. */
  label: string
  dirty: boolean
  gitStatus?: WorkspaceFileGitDiff['status']
}

export interface WorkspaceGitGutterLine {
  line: number
  kind: '' | 'added' | 'modified' | 'deleted'
}

type ViewFile = WorkspaceFilePreview & {
  content: string
  download: string
  numbers: string
  lines: number
  gitGutter: WorkspaceGitGutterLine[]
  gitSummary: string
}

export interface WorkspaceFilesState {
  /** The project folder on the host, once a folder has been listed. */
  root: string
  rows: Row[]
  query: string
  folder: string
  treeBusy: boolean
  treeError: string
  selected: string
  tabs: WorkspaceOpenTab[]
  preview: ViewFile | null
  previewBusy: boolean
  previewError: string
  draft: WorkspaceFileDraft | null
  saving: boolean
  saveError: string
  /** The file on disk is not the version the draft was typed over. */
  conflict: boolean
}

/** Text typed over a file and not saved yet, with the version it was typed over. */
export interface WorkspaceFileDraft {
  text: string
  version: string
}

/** Unsaved text for each file, kept for this tab so that no navigation loses it. */
function fileDrafts(scope: Scope) {
  const key = (path: string) => `harness.file-draft:${new URLSearchParams({ ...scope, path })}`
  // A full or disabled store still keeps the text while this page is open.
  const unstored = new Map<string, WorkspaceFileDraft>()
  return {
    read(path: string): WorkspaceFileDraft | null {
      try {
        const draft = unstored.get(path) ?? JSON.parse(sessionStorage.getItem(key(path)) ?? 'null')
        return typeof draft?.text === 'string' && typeof draft.version === 'string' ? draft : null
      }
      catch { return null }
    },
    write(path: string, draft: WorkspaceFileDraft | null): void {
      unstored.delete(path)
      try {
        if (draft) sessionStorage.setItem(key(path), JSON.stringify(draft))
        else sessionStorage.removeItem(key(path))
      }
      catch { if (draft) unstored.set(path, draft) }
    },
  }
}

/** Compute unique tab labels so duplicate basenames show their parent directory like Zed. */
export function buildOpenTabs(
  paths: readonly string[],
  dirtyFor: (path: string) => boolean,
  gitStatusFor: (path: string) => WorkspaceFileGitDiff['status'] | undefined,
): WorkspaceOpenTab[] {
  const counts = new Map<string, number>()
  for (const path of paths) {
    const name = path.split('/').pop() || path
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  return paths.map((path) => {
    const parts = path.split('/')
    const name = parts[parts.length - 1] || path
    const duplicate = (counts.get(name) ?? 0) > 1
    const parent = parts.length > 1 ? parts[parts.length - 2] : ''
    const label = duplicate && parent ? `${parent}/${name}` : name
    const gitStatus = gitStatusFor(path)
    return {
      path,
      name,
      label,
      dirty: dirtyFor(path),
      ...(gitStatus && gitStatus !== 'clean' ? { gitStatus } : {}),
    }
  })
}

function buildGitGutter(lines: number, gitDiff?: WorkspaceFileGitDiff): { gitGutter: WorkspaceGitGutterLine[], gitSummary: string } {
  if (!gitDiff || lines <= 0) return { gitGutter: [], gitSummary: '' }
  const added = new Set(gitDiff.added)
  const modified = new Set(gitDiff.modified)
  const deleted = new Set(gitDiff.deleted)
  const hasMarkers = added.size > 0 || modified.size > 0 || deleted.size > 0
  const gitGutter: WorkspaceGitGutterLine[] = hasMarkers
    ? Array.from({ length: lines }, (_, index) => {
        const line = index + 1
        const kind: WorkspaceGitGutterLine['kind'] = modified.has(line) ? 'modified' : added.has(line) ? 'added' : (deleted.has(line) || (line === 1 && deleted.has(0))) ? 'deleted' : ''
        return { line, kind }
      })
    : []
  const parts: string[] = []
  if (added.size) parts.push(`+${added.size}`)
  if (modified.size) parts.push(`~${modified.size}`)
  if (deleted.size) parts.push(`-${deleted.size}`)
  return { gitGutter, gitSummary: parts.join(' ') }
}

export function createWorkspaceFiles(scope: Scope, changed: (state: WorkspaceFilesState) => void) {
  const folders = new Map<string, Folder>()
  const expanded = new Set<string>()
  const loading = new Map<string, AbortController>()
  const openPaths: string[] = []
  const baselineText = new Map<string, string>()
  const tabGitStatus = new Map<string, WorkspaceFileGitDiff['status']>()
  let fileRequest: AbortController | undefined
  let searchRequest: AbortController | undefined
  let searchDelay: ReturnType<typeof setTimeout> | undefined
  let current: WorkspaceFilesState = {
    root: '', rows: [], query: '', folder: '', treeBusy: false, treeError: '', selected: '', tabs: [], preview: null, previewBusy: false, previewError: '',
    draft: null, saving: false, saveError: '', conflict: false,
  }
  const drafts = fileDrafts(scope)

  function isTabDirty(path: string): boolean {
    const draft = path === current.selected ? current.draft : drafts.read(path)
    if (!draft) return false
    const saved = baselineText.get(path)
    return saved === undefined ? true : draft.text !== saved
  }

  function nextTabs(): WorkspaceOpenTab[] {
    return buildOpenTabs(openPaths, isTabDirty, path => tabGitStatus.get(path))
  }

  function ensureTab(path: string): void {
    if (!path) return
    if (!openPaths.includes(path)) openPaths.push(path)
  }

  function set(patch: Partial<WorkspaceFilesState>): void {
    current = { ...current, ...patch }
    if (!('tabs' in patch)) current = { ...current, tabs: nextTabs() }
    changed(current)
  }

  function endpoint(action: string, extras: Record<string, string>): string {
    return `/workspace-files/${action}?${new URLSearchParams({ ...scope, ...extras })}`
  }

  async function request<T>(action: string, extras: Record<string, string>, signal: AbortSignal): Promise<T> {
    const response = await fetch(endpoint(action, extras), { signal })
    if (!response.ok) throw new Error('Workspace request failed')
    return response.json() as Promise<T>
  }

  function showTree(): void {
    const rows: Row[] = []
    function add(path: string, depth: number): boolean {
      const folder = folders.get(path)
      if (!folder) return false
      let truncated = folder.truncated
      for (const entry of folder.entries) {
        const open = expanded.has(entry.path)
        rows.push({ ...entry, depth, open })
        if (open) truncated = add(entry.path, depth + 1) || truncated
      }
      if (folder.next !== null) rows.push({ kind: 'more', path, depth })
      return truncated
    }
    const truncated = add(current.folder, 0)
    set({ rows, treeBusy: loading.size > 0, treeError: truncated ? 'This folder has more entries than the browser can list.' : '' })
  }

  async function loadFolder(path: string, append = false): Promise<void> {
    if (loading.has(path)) return
    const previous = folders.get(path)
    if (append && (previous?.next === null || previous === undefined)) return
    const controller = new AbortController()
    loading.set(path, controller)
    if (!current.query.trim()) set({ treeBusy: true, treeError: '' })
    try {
      const folder = await request<Folder>('tree', { path, offset: String(append ? previous?.next ?? 0 : 0) }, controller.signal)
      if (controller.signal.aborted) return
      if (append) {
        const unique = new Map([...(previous?.entries ?? []), ...folder.entries].map(entry => [entry.path, entry]))
        folder.entries = Array.from(unique.values())
      }
      folders.set(path, folder)
      if (folder.root !== current.root) set({ root: folder.root })
      if (!current.query.trim()) showTree()
    }
    catch {
      if (!controller.signal.aborted && !current.query.trim()) set({ treeError: 'Could not list this folder.' })
    }
    finally {
      if (loading.get(path) === controller) {
        loading.delete(path)
        if (!current.query.trim()) set({ treeBusy: loading.size > 0 })
      }
    }
  }

  function toggleFolder(path: string): void {
    if (expanded.delete(path)) showTree()
    else {
      expanded.add(path)
      showTree()
      if (!folders.has(path)) void loadFolder(path)
    }
  }

  function clearSearchRequest(): void {
    if (searchDelay !== undefined) clearTimeout(searchDelay)
    searchRequest?.abort()
  }

  function search(query: string, refresh = false): void {
    clearSearchRequest()
    set({ query })
    if (!query.trim()) { showTree(); return }
    const controller = new AbortController()
    searchRequest = controller
    set({ rows: [], treeBusy: true, treeError: '' })
    searchDelay = setTimeout(async () => {
      try {
        const params: Record<string, string> = { q: query }
        if (refresh) params.refresh = '1'
        const { results } = await request<{ results: string[] }>('search', params, controller.signal)
        if (controller.signal.aborted) return
        set({ rows: results.map(path => ({ kind: 'file', path, name: path, depth: 0 })), treeBusy: false })
      }
      catch {
        if (!controller.signal.aborted) set({ treeBusy: false, treeError: 'Could not search workspace files.' })
      }
    }, 120)
  }

  async function openFile(path: string): Promise<void> {
    fileRequest?.abort()
    const controller = new AbortController()
    fileRequest = controller
    ensureTab(path)
    set({ selected: path, preview: null, previewBusy: true, previewError: '', draft: null, saving: false, saveError: '', conflict: false })
    try {
      const file = await request<WorkspaceFilePreview>('preview', { path }, controller.signal)
      if (controller.signal.aborted) return
      if (file.text !== undefined) baselineText.set(path, file.text)
      if (file.gitDiff) tabGitStatus.set(path, file.gitDiff.status)
      else tabGitStatus.delete(path)
      const draft = drafts.read(path)
      set({ previewBusy: false, preview: shown(file), draft, conflict: Boolean(draft && draft.version !== file.version) })
    }
    catch {
      if (!controller.signal.aborted) set({ previewBusy: false, previewError: 'Could not open this file.' })
    }
  }

  function shown(file: WorkspaceFilePreview): ViewFile {
    const { path, version } = file
    const lines = file.text === undefined ? 0 : file.text.split('\n').length
    const numbers = Array.from({ length: lines }, (_, index) => index + 1).join('\n')
    const { gitGutter, gitSummary } = buildGitGutter(lines, file.gitDiff)
    // The version makes a formatted page reload after a save.
    return {
      ...file,
      lines,
      numbers,
      gitGutter,
      gitSummary,
      content: endpoint('content', { path, ...(version && { version }) }),
      download: endpoint('download', { path }),
    }
  }

  function edit(): void {
    const preview = current.preview
    if (!preview?.version || current.draft) return
    if (preview.text !== undefined) baselineText.set(current.selected, preview.text)
    set({ draft: { text: preview.text ?? '', version: preview.version }, saveError: '', conflict: false })
  }

  function change(text: string): void {
    if (!current.draft) return
    const draft = { ...current.draft, text }
    drafts.write(current.selected, draft)
    set({ draft, saveError: '' })
  }

  function discard(): void {
    drafts.write(current.selected, null)
    const reload = current.conflict
    set({ draft: null, saveError: '', conflict: false })
    if (reload && current.selected) void openFile(current.selected)
  }

  /** Close a tab, clearing any unsaved draft for it, and return the next active tab path (or empty string). */
  function closeTab(path: string): string {
    const index = openPaths.indexOf(path)
    if (index < 0) return current.selected
    openPaths.splice(index, 1)
    drafts.write(path, null)
    baselineText.delete(path)
    tabGitStatus.delete(path)
    if (current.selected !== path) {
      set({ tabs: nextTabs() })
      return current.selected
    }
    const next = openPaths[index] ?? openPaths[index - 1] ?? ''
    if (!next) {
      back()
      return ''
    }
    void openFile(next)
    return next
  }

  async function switchTab(index: number): Promise<string> {
    if (index < 0 || index >= openPaths.length) return current.selected
    const target = openPaths[index]!
    if (target !== current.selected) await openFile(target)
    return target
  }

  async function quickSearch(query: string, signal: AbortSignal): Promise<string[]> {
    const { results } = await request<{ results: string[] }>('search', { q: query }, signal)
    return results
  }

  /** Create a new workspace-confined file, refresh the folder listing, and open it in edit mode. */
  async function createFile(path: string, text = ''): Promise<{ ok: boolean, path?: string, error?: string }> {
    const clean = path.trim()
    if (!clean) return { ok: false, error: 'Enter a file path.' }
    try {
      const response = await fetch(endpoint('content', { path: clean }), {
        method: 'POST',
        mode: 'same-origin',
        headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({ text }),
      })
      const result = await response.json().catch(() => null) as { path?: string, error?: string } | null
      if (!response.ok || !result?.path) return { ok: false, error: result?.error || 'Could not create this file.' }
      const createdPath = result.path
      const segments = createdPath.split('/')
      for (let depth = 1; depth < segments.length; depth++) expanded.add(segments.slice(0, depth).join('/'))
      folders.clear()
      void loadFolder(current.folder)
      for (const dir of expanded) void loadFolder(dir)
      await openFile(createdPath)
      edit()
      return { ok: true, path: createdPath }
    }
    catch {
      return { ok: false, error: 'Could not reach Buddy to create this file.' }
    }
  }

  /** Save the text. `replace` also replaces a version of the file it was not typed over. */
  async function save(replace = false): Promise<boolean> {
    const path = current.selected
    const draft = current.draft
    if (!draft || current.saving) return false
    set({ saving: true, saveError: '' })
    const here = () => current.selected === path && current.draft !== null
    try {
      const signal = AbortSignal.timeout(20_000)
      const version = replace ? (await request<WorkspaceFilePreview>('preview', { path }, signal)).version : draft.version
      const response = await fetch(endpoint('content', { path }), {
        method: 'PUT', mode: 'same-origin', headers: { 'content-type': 'application/json' }, signal,
        body: JSON.stringify({ text: draft.text, version: version ?? draft.version }),
      })
      const result = await response.json().catch(() => null) as { version?: string, size?: number, gitDiff?: WorkspaceFileGitDiff, error?: string, conflict?: boolean } | null
      if (!response.ok || !result?.version) {
        if (here()) set({ saving: false, conflict: Boolean(result?.conflict), saveError: result?.conflict ? '' : result?.error || 'Could not save this file.' })
        return false
      }
      baselineText.set(path, draft.text)
      if (result.gitDiff) {
        tabGitStatus.set(path, result.gitDiff.status)
        const nextBadge = result.gitDiff.status === 'clean'
          ? undefined
          : result.gitDiff.status === 'untracked'
            ? '?'
            : result.gitDiff.status === 'added'
              ? 'A'
              : 'M'
        let treeUpdated = false
        for (const folder of folders.values()) {
          for (const entry of folder.entries) {
            if (entry.path === path) {
              entry.gitStatus = nextBadge
              treeUpdated = true
            }
          }
        }
        if (treeUpdated && !current.query.trim()) showTree()
      }
      // Text typed while the save ran stays, over the version just written.
      const newer = here() ? current.draft! : drafts.read(path)
      const rest = newer && newer.text !== draft.text ? { text: newer.text, version: result.version } : null
      drafts.write(path, rest)
      if (here()) {
        const preview = shown({
          ...current.preview!,
          text: draft.text,
          size: result.size ?? current.preview!.size,
          version: result.version,
          ...(result.gitDiff ? { gitDiff: result.gitDiff } : {}),
        })
        set({ saving: false, draft: rest, conflict: false, preview })
      }
      return true
    }
    catch {
      if (here()) set({ saving: false, saveError: 'Could not reach Buddy to save this file. Your text is kept here.' })
      return false
    }
  }

  function back(): void {
    fileRequest?.abort()
    set({ selected: '', preview: null, previewBusy: false, previewError: '', draft: null, saving: false, saveError: '', conflict: false })
  }

  function openFolder(path: string): void {
    clearSearchRequest()
    for (const controller of loading.values()) controller.abort()
    loading.clear()
    back()
    set({ folder: path, query: '' })
    showTree()
    if (!folders.has(path)) void loadFolder(path)
  }

  function refresh(): void {
    const base = current.folder
    const visibleFolders = [...folders.keys()].filter(path => path && path !== base && expanded.has(path))
    for (const controller of loading.values()) controller.abort()
    loading.clear()
    folders.clear()
    if (current.query.trim()) search(current.query, true)
    void loadFolder(base)
    for (const path of visibleFolders) void loadFolder(path)
    if (current.selected) void openFile(current.selected)
  }

  function dispose(): void {
    clearSearchRequest()
    fileRequest?.abort()
    for (const controller of loading.values()) controller.abort()
    loading.clear()
  }

  return { open: () => folders.has(current.folder) ? undefined : loadFolder(current.folder), openFolder, toggleFolder,
    resolveTerminalTarget: (path: string, signal: AbortSignal, cwd?: string) =>
      request<WorkspaceTerminalTarget>('terminal-target', cwd ? { path, cwd } : { path }, signal),
    loadMore: (path: string) => loadFolder(path, true), search, quickSearch, openFile, edit, change, discard, save, closeTab, switchTab, isTabDirty, createFile, back, refresh, dispose }
}

export function workspaceFileLocation(element: Element | null | undefined): { path: string, line: number, column: number } | null {
  const url = element?.ownerDocument.location
  if (!url) return null
  const params = new URLSearchParams(url.search)
  const path = params.get('file')
  return path ? { path, line: Number(params.get('line')) || 0, column: Number(params.get('column')) || 0 } : null
}

export function copyWorkspaceFileLink(element: Element, path: string, line: number, column: number, native?: NativeClipboard): Promise<void> {
  const location = element.ownerDocument.location
  const url = new URL(location.href)
  url.searchParams.set('file', path)
  if (line > 0) url.searchParams.set('line', String(line))
  else url.searchParams.delete('line')
  if (line > 0 && column > 0) url.searchParams.set('column', String(column))
  else url.searchParams.delete('column')
  url.hash = ''
  return writeClipboardText(element, url.href, native)
}

/** The full path on the host, for pasting into another app. */
export function workspaceFilePath(root: string, path: string): string {
  const windows = /^(?:[a-z]:)?\\/iu.test(root) || /^[a-z]:/iu.test(root)
  const separator = windows ? '\\' : '/'
  return root.replace(/[\\/]+$/u, '') + separator + (windows ? path.replaceAll('/', separator) : path)
}

export function copyWorkspaceFilePath(element: Element, root: string, path: string, native?: NativeClipboard): Promise<void> {
  return writeClipboardText(element, workspaceFilePath(root, path), native)
}

export interface WorkspaceLines {
  start: number
  end: number
}

/** Whole lines touched by the selection inside the source view. */
export function selectedWorkspaceLines(element: HTMLElement | null | undefined): WorkspaceLines | null {
  const node = element?.querySelector('pre[data-workspace-source-text]')?.firstChild
  const selection = element?.ownerDocument.getSelection()
  if (!node || !selection || selection.isCollapsed || !selection.rangeCount) return null
  const range = selection.getRangeAt(0)
  if (range.startContainer !== node && range.endContainer !== node) return null
  const text = node.textContent ?? ''
  // A drag can begin or finish outside the text, which selects up to that edge.
  const from = range.startContainer === node ? range.startOffset : 0
  const to = range.endContainer === node ? range.endOffset : text.length
  return linesBetween(text, from, to)
}

export function linesBetween(text: string, from: number, to: number): WorkspaceLines | null {
  if (to <= from) return null
  const line = (offset: number) => text.slice(0, offset).split('\n').length
  // Dragging to the start of the next line does not select that line.
  return { start: line(from), end: line(text[to - 1] === '\n' ? to - 1 : to) }
}

/** A code fence longer than any inside the code. */
export function fenceFor(code: string): string {
  return '`'.repeat(Math.max(3, ...Array.from(code.matchAll(/`+/gu), match => match[0].length + 1)))
}

/** Put a block in the message at the caret, apart from what precedes it. */
export function insertBlock(editor: HTMLTextAreaElement, block: string): void {
  const { selectionStart, selectionEnd, value } = editor
  const before = value.slice(0, selectionStart)
  const gap = !before || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n'
  editor.setRangeText(gap + block, selectionStart, selectionEnd, 'end')
}

/** Put the lines in the message at the caret, as a link and a code block. */
export function quoteWorkspaceLines(editor: HTMLTextAreaElement, path: string, source: string, { start, end }: WorkspaceLines): void {
  const code = source.split('\n').slice(start - 1, end).join('\n')
  const fence = fenceFor(code)
  const extension = /\.([a-z0-9]+)$/iu.exec(path)?.[1]?.toLowerCase() ?? ''
  const lines = start === end ? `line ${start}` : `lines ${start}-${end}`
  insertBlock(editor, `${fileLink(path)}, ${lines}:\n${fence}${extension}\n${code}\n${fence}\n`)
}

export function scrollWorkspaceFileLine(element: HTMLElement | undefined, line: number, column = 0): void {
  const text = element?.querySelector<HTMLElement>('pre[data-workspace-source-text]')
  if (!element || !text) return
  const lineHeight = Number.parseFloat(text.ownerDocument.defaultView!.getComputedStyle(text).lineHeight)
  element.scrollTop = Math.max(0, (line - 1) * lineHeight - element.clientHeight / 3)
  const node = text.firstChild
  if (!column || !node || node.nodeType !== 3) return
  const lines = (node.textContent ?? '').split('\n')
  if (lines.length < line) return
  let offset = 0
  for (let index = 0; index < line - 1; index++) offset += lines[index]!.length + 1
  offset += Math.min(lines[line - 1]!.length, column - 1)
  const range = text.ownerDocument.createRange()
  range.setStart(node, offset)
  range.collapse(true)
  const bounds = element.getBoundingClientRect()
  const { left } = range.getBoundingClientRect()
  const body = text.parentElement
  if (body) body.style.setProperty('--workspace-file-column-offset', (left - body.getBoundingClientRect().left) + 'px')
  if (left < bounds.left || left >= bounds.right) element.scrollLeft += left - bounds.left - element.clientWidth / 3
}
