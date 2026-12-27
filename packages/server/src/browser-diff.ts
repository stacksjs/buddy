import type { FileChange, WorkspaceReviewMode } from './diff'
import type { DiffHunk, DiffLine } from './diff-patch'
import type { NativeClipboard } from './browser-clipboard'
import { writeClipboardText } from './browser-clipboard'
import { splitPatchRows } from './diff-patch'

export { parseWorkspacePatch } from './diff-patch'

export interface DiffLineLocation {
  path: string
  side: 'before' | 'after'
  line: number
}

export interface DiffLineLink extends DiffLineLocation {
  mode: WorkspaceReviewMode | 'session'
  target?: string
  repository?: string
  ignoreWhitespace?: boolean
}

interface DiffRow {
  id: number
  key: string
  header?: string
  gap?: DiffGap
  cells: (DiffLine | null)[]
}

interface DiffGap {
  index: number
  before: number
  after: number
  count: number
  above: boolean
  below: boolean
}

interface VisibleContext {
  lines: string[]
  revealed: ReadonlyMap<number, { start: number, end: number }>
}

// Test, mock, and generated-file rules adapted from T3 Code's MIT-licensed
// packages/shared/src/changedFileKind.ts at 431da7f4e55b82b386e68a9f32c543fac2efedf5.
// Copyright (c) 2026 T3 Tools Inc. See packages/drivers/T3CODE-LICENSE.md.
const GENERATED_FILES = new Set([
  'bun.lock',
  'bun.lockb',
  'cargo.lock',
  'composer.lock',
  'deno.lock',
  'flake.lock',
  'gemfile.lock',
  'go.sum',
  'gradle-wrapper.properties',
  'gradle.lockfile',
  'gradlew',
  'gradlew.bat',
  'maven-wrapper.properties',
  'mix.lock',
  'mvnw',
  'mvnw.cmd',
  'next-env.d.ts',
  'npm-shrinkwrap.json',
  'package-lock.json',
  'packages.lock.json',
  'pipfile.lock',
  'pnpm-lock.yaml',
  'podfile.lock',
  'poetry.lock',
  'pubspec.lock',
  'uv.lock',
  'worker-configuration.d.ts',
  'yarn.lock',
])
const GENERATED_NAME =
  /(\.generated\.|\.gen\.|\.g\.dart$|\.pb\.go$|_pb2(_grpc)?\.py$|\.pb\.(cc|h)$|\.min\.(js|css)$|\.(js|css)\.map$|\.meta$)/
const GENERATED_DIRS = new Set(['__generated__', '_generated', 'generated'])
const ROOM_SCHEMA_PATH = /(?:^|\/)schemas\/[^/]+\/\d+\.json$/i

const MOCK_NAME = /(\.snap$|\.(mocks?|fixtures?|stubs?|fakes?)\.[^.]+$)/i
// Case-sensitive after the prefix: `MockClock.ts` is a mock, `Mockup.ts` is not.
const MOCK_PREFIX = /^([Mm]ocks?|[Ff]ixtures?|[Ss]tubs?|[Ff]akes?)([-_.A-Z]|$)/
const MOCK_DIRS = new Set([
  '__fixtures__',
  '__mocks__',
  '__snapshots__',
  'fakes',
  'fixture',
  'fixtures',
  'mock',
  'mocks',
  'stubs',
  'testdata',
])

const TEST_NAME =
  /(\.(test|spec|e2e|eval|stories)\.[^.]+$|_(test|spec)\.[^.]+$|^test_.+\.py$|^conftest\.py$|^(vitest|jest)\.setup\.[^.]+$)/i
// Case-sensitive: `FooTest.java` and `OrderTests.fs` are test files, `Latest.java` is not.
const CLASS_TEST_NAME = /(Tests?|Spec)\.(java|kt|kts|scala|groovy|cs|fs|fsx|php|swift|m)$/
const TEST_DIRS = new Set([
  '__tests__',
  '__test__',
  'cypress',
  'e2e',
  'evals',
  'spec',
  'specs',
  'test',
  'tests',
])

export function isTestChangedFile(path: string): boolean {
  const normalized = path.replaceAll('\\', '/')
  const segments = normalized.split('/')
  const name = segments.pop() ?? ''
  const dirs = segments.map(segment => segment.toLowerCase())
  if (GENERATED_FILES.has(name.toLowerCase()) || GENERATED_NAME.test(name) || ROOM_SCHEMA_PATH.test(normalized) || dirs.some(dir => GENERATED_DIRS.has(dir))) return false
  return MOCK_NAME.test(name) || MOCK_PREFIX.test(name) || dirs.some(dir => MOCK_DIRS.has(dir))
    || TEST_NAME.test(name) || CLASS_TEST_NAME.test(name) || dirs.some(dir => TEST_DIRS.has(dir))
}

export function isGeneratedChangedFile(path: string): boolean {
  const normalized = path.replaceAll('\\', '/')
  const segments = normalized.split('/')
  const name = segments.pop() ?? ''
  const dirs = segments.map(segment => segment.toLowerCase())
  return GENERATED_FILES.has(name.toLowerCase())
    || GENERATED_NAME.test(name)
    || ROOM_SCHEMA_PATH.test(normalized)
    || dirs.some(dir => GENERATED_DIRS.has(dir))
}

const CONTEXT_STEP = 20

export function workspaceDiffContextKey(hunks?: DiffHunk[]): string | undefined {
  const object = hunks?.[0]?.beforeObject
  if (!object || /^0+$/u.test(object) || !hunks?.every(hunk => {
    let before = 0
    let after = 0
    for (const line of hunk.lines) {
      if (line.before !== null) before++
      if (line.after !== null) after++
    }
    return before === hunk.beforeCount && after === hunk.afterCount
  })) return
  return `${object}:${hunks.map(hunk => hunk.header).join('\n')}`
}

function* diffContextGaps(hunks: DiffHunk[], lines: string[]): Generator<DiffGap> {
  let before = 1
  let after = 1
  for (let index = 0; index <= hunks.length; index++) {
    const hunk = hunks[index]
    const startBefore = hunk ? hunk.beforeStart + Number(hunk.beforeCount === 0) : lines.length + 1
    const startAfter = hunk ? hunk.afterStart + Number(hunk.afterCount === 0) : after + (startBefore - before)
    const count = startBefore - before
    if (count > 0 && startAfter - after === count && startBefore <= lines.length + 1)
      yield { index, before, after, count, above: Boolean(hunk), below: index > 0 }
    if (hunk) {
      before = startBefore + hunk.beforeCount
      after = startAfter + hunk.afterCount
    }
  }
}

export function expandWorkspaceDiffGap(context: VisibleContext, gap: DiffGap, action: 'above' | 'below' | 'all'): VisibleContext {
  const current = context.revealed.get(gap.index) ?? { start: 0, end: 0 }
  const step = action === 'all' ? gap.count : Math.min(CONTEXT_STEP, gap.count)
  const updated = action === 'above' ? { ...current, end: current.end + step } : { ...current, start: current.start + step }
  return { ...context, revealed: new Map(context.revealed).set(gap.index, updated) }
}

export function revealWorkspaceDiffContext(hunks: DiffHunk[], context: VisibleContext, location: DiffLineLocation): VisibleContext | undefined {
  for (const gap of diffContextGaps(hunks, context.lines)) {
    const offset = location.line - gap[location.side]
    if (offset >= 0 && offset < gap.count) return expandWorkspaceDiffGap(context, gap, 'all')
  }
}

export function workspaceDiffRows(hunks: DiffHunk[], split: boolean, limit: number, context?: VisibleContext): { rows: DiffRow[], more: boolean } {
  const rows: DiffRow[] = []
  for (const row of diffRows(hunks, split, context)) {
    if (rows.length === limit) return { rows, more: true }
    rows.push(row)
  }
  return { rows, more: false }
}

function* diffRows(hunks: DiffHunk[], split: boolean, context?: VisibleContext): Generator<DiffRow> {
  let id = 0
  const gaps = context ? new Map([...diffContextGaps(hunks, context.lines)].map(gap => [gap.index, gap])) : undefined
  for (let hunkIndex = 0; hunkIndex <= hunks.length; hunkIndex++) {
    const gap = gaps?.get(hunkIndex)
    if (gap && context) {
      const shown = context.revealed.get(hunkIndex) ?? { start: 0, end: 0 }
      const hiddenEnd = gap.count - shown.end
      for (let offset = 0; offset < gap.count; offset++) {
        if (offset >= shown.start && offset < hiddenEnd) {
          yield { id: id++, key: `gap-${hunkIndex}`, cells: [], gap: { ...gap, before: gap.before + offset, after: gap.after + offset, count: hiddenEnd - offset } }
          offset = hiddenEnd - 1
          continue
        }
        const before = gap.before + offset
        const after = gap.after + offset
        const line = { kind: 'context', before, after, text: context.lines[before - 1]! } as const
        yield { id: id++, key: `context-${before}`, cells: split ? [line, line] : [line] }
      }
    }
    const hunk = hunks[hunkIndex]
    if (!hunk) break
    yield { id: id++, key: `hunk-${hunkIndex}`, header: hunk.header, cells: [] }
    if (!split) {
      for (const line of hunk.lines)
        yield { id: id++, key: `line-${line.before ?? ''}-${line.after ?? ''}`, cells: [line] }
      continue
    }
    for (const [before, after] of splitPatchRows(hunk.lines)) {
      if (before?.kind === 'context') {
        yield { id: id++, key: `line-${before.before ?? ''}-${before.after ?? ''}`, cells: [before, before] }
      }
      else yield { id: id++, key: `edit-${before?.before ?? ''}-${after?.after ?? ''}`, cells: [before, after] }
    }
  }
}

/** Render at most a page around a linked line, even when the patch has thousands of rows. */
export function workspaceDiffLinkedRows(hunks: DiffHunk[], split: boolean, limit: number, location: DiffLineLocation, pageSize = limit, context?: VisibleContext) {
  const lead = Math.min(24, Math.floor(pageSize / 2))
  const id = linkedRowId(hunks, split, location, context)
  const start = id === undefined || id < pageSize ? 0 : id - lead
  const rows: DiffRow[] = []
  for (const row of diffRows(hunks, split, context)) {
    if (row.id < start) continue
    if (rows.length === limit) return { rows, earlier: start > 0, more: true }
    rows.push(row)
  }
  return { rows, earlier: start > 0, more: false }
}

function linkedRowId(hunks: DiffHunk[], split: boolean, location: DiffLineLocation, context?: VisibleContext): number | undefined {
  for (const row of diffRows(hunks, split, context)) {
    const cells = split ? [row.cells[location.side === 'before' ? 0 : 1]] : row.cells
    if (cells.some(cell => cell?.[location.side] === location.line)) return row.id
  }
}

export function hasWorkspaceDiffLine(hunks: DiffHunk[] | undefined, location: DiffLineLocation, context?: VisibleContext): boolean {
  if (!hunks) return false
  if (hunks.some(hunk => hunk.lines.some(line => line[location.side] === location.line))) return true
  if (!context) return false
  for (const gap of diffContextGaps(hunks, context.lines)) {
    const offset = location.line - gap[location.side]
    const revealed = context.revealed.get(gap.index)
    if (revealed && offset >= 0 && offset < gap.count)
      return offset < revealed.start || offset >= gap.count - revealed.end
  }
  return false
}

export function workspaceDiffLocation(hash: string): DiffLineLink | null {
  if (!hash.startsWith('#diff?')) return null
  const params = new URLSearchParams(hash.slice('#diff?'.length))
  const path = params.get('file')
  const side = params.get('side')
  const line = params.get('line')
  const mode = params.get('mode')
  const target = params.get('target') || undefined
  if (!path || path.includes('\0') || (side !== 'before' && side !== 'after') || !positiveInteger(line)) return null
  if (mode === 'commit' && !/^[\da-f]{40}(?:[\da-f]{24})?$/u.test(target ?? '')) return null
  if (mode === 'turn' && !positiveInteger(target)) return null
  if (mode === 'branch' && target && !/^refs\/(?:heads|remotes)\/.+/u.test(target)) return null
  if (mode !== 'commit' && mode !== 'turn' && mode !== 'branch' && mode !== 'session' && mode !== 'uncommitted') return null
  const repository = params.get('repository') || undefined
  if (repository && (mode === 'session' || repository.includes('\0'))) return null
  const ignoreWhitespace = params.get('ignoreWhitespace') === '1'
  return { path, side, line: Number(line), mode, target, ...(repository && { repository }), ...(ignoreWhitespace && { ignoreWhitespace }) }
}

function positiveInteger(value: string | null | undefined): boolean {
  return /^[1-9]\d*$/u.test(value ?? '') && Number.isSafeInteger(Number(value))
}

export function workspaceDiffLink(href: string, location: DiffLineLink): string {
  const url = new URL(href)
  const profile = url.searchParams.get('profile')
  url.search = ''
  if (profile && positiveInteger(profile)) url.searchParams.set('profile', profile)
  const params = new URLSearchParams({ file: location.path, side: location.side, line: String(location.line), mode: location.mode })
  if (location.target) params.set('target', location.target)
  if (location.repository) params.set('repository', location.repository)
  if (location.ignoreWhitespace) params.set('ignoreWhitespace', '1')
  url.hash = `diff?${params}`
  return url.href
}

export function currentWorkspaceDiffLink(element?: Element | null): DiffLineLink | null {
  return workspaceDiffLocation(element?.ownerDocument.location.hash ?? '')
}

export function copyWorkspaceDiffLink(element: Element, location: DiffLineLink, native?: NativeClipboard): Promise<void> {
  return writeClipboardText(element, workspaceDiffLink(element.ownerDocument.location.href, location), native)
}

export function revealWorkspaceDiffLine(pane: Element | undefined, location: DiffLineLocation, focus = false): void {
  const body = pane?.querySelector<HTMLElement>('[data-diff-body]')
  const patch = pane?.querySelector<HTMLElement>(`[data-diff-path="${CSS.escape(location.path)}"]`)
  const line = patch?.querySelector<HTMLButtonElement>(`[data-diff-side="${location.side}"][data-diff-number="${location.line}"]:not([hidden])`)
  if (!body || !patch || !line) return
  if (focus) line.focus({ preventScroll: true })
  const bodyBounds = body.getBoundingClientRect()
  const patchBounds = patch.getBoundingClientRect()
  const lineBounds = line.getBoundingClientRect()
  if (lineBounds.top < bodyBounds.top || lineBounds.bottom > bodyBounds.bottom)
    body.scrollTop += lineBounds.top - bodyBounds.top - (body.clientHeight - lineBounds.height) / 2
  if (lineBounds.left < patchBounds.left) patch.scrollLeft += lineBounds.left - patchBounds.left
  else if (lineBounds.right > patchBounds.right) patch.scrollLeft += lineBounds.right - patchBounds.right
}

export function observeWorkspaceDiffLineLayout(pane: Element | undefined, location: DiffLineLocation): (() => void) | undefined {
  const body = pane?.querySelector('[data-diff-body]')
  if (!body) return
  const observer = new ResizeObserver(() => {
    const active = body.ownerDocument.activeElement
    if (active?.getAttribute('data-diff-side') === location.side
      && active.getAttribute('data-diff-number') === String(location.line)
      && active.closest('[data-diff-path]')?.getAttribute('data-diff-path') === location.path
      && body.contains(active))
      revealWorkspaceDiffLine(pane, location)
  })
  observer.observe(body)
  return () => observer.disconnect()
}

interface DiffDirectory {
  directories: Map<string, DiffDirectory>
  files: FileChange[]
}

type WorkspaceDiffTreeRow =
  | { kind: 'directory', path: string, name: string, depth: number, position: number, siblings: number }
  | { kind: 'file', path: string, name: string, depth: number, position: number, siblings: number, file: FileChange }

export function workspaceDiffTreeRows(files: readonly FileChange[]): WorkspaceDiffTreeRow[] {
  const root: DiffDirectory = { directories: new Map(), files: [] }
  for (const file of files) {
    const parts = file.path.split('/')
    let directory = root
    for (const part of parts.slice(0, -1)) {
      let child = directory.directories.get(part)
      if (!child) {
        child = { directories: new Map(), files: [] }
        directory.directories.set(part, child)
      }
      directory = child
    }
    directory.files.push(file)
  }

  const rows: WorkspaceDiffTreeRow[] = []
  function append(directory: DiffDirectory, parent: string, depth: number) {
    const siblings = directory.directories.size + directory.files.length
    let position = 0
    for (const [name, children] of directory.directories) {
      let label = name
      let branch = children
      while (!branch.files.length && branch.directories.size === 1) {
        const [segment, child] = branch.directories.entries().next().value!
        label += '/' + segment
        branch = child
      }
      const path = parent + label
      rows.push({ kind: 'directory', path, name: label, depth, position: ++position, siblings })
      append(branch, path + '/', depth + 1)
    }
    for (const file of directory.files)
      rows.push({ kind: 'file', path: file.path, name: file.path.slice(parent.length), depth, position: ++position, siblings, file })
  }
  append(root, '', 0)
  return rows
}

export function moveWorkspaceDiffTreeFocus(event: KeyboardEvent): void {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
  const key = event.key
  if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) return
  const nodes = Array.from((event.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-diff-tree-node]'))
  const index = nodes.indexOf(event.target as HTMLButtonElement)
  if (index < 0) return
  event.preventDefault()
  const current = nodes[index]
  if (!current) return
  const expanded = current.getAttribute('aria-expanded')
  if ((key === 'ArrowRight' && expanded === 'false') || (key === 'ArrowLeft' && expanded === 'true')) {
    current.click()
    return
  }
  const depth = Number(current.getAttribute('aria-level'))
  const next = key === 'ArrowLeft' ? nodes.slice(0, index).findLast(row => Number(row.getAttribute('aria-level')) < depth)
    : key === 'Home' ? nodes[0]
      : key === 'End' ? nodes.at(-1)
        : nodes[index + (key === 'ArrowUp' ? -1 : 1)]
  if (next) {
    next.focus({ preventScroll: true })
    revealWorkspaceDiffTreeRow(next)
  }
}

function revealWorkspaceDiffTreeRow(row: Element): void {
  const tree = row.closest<HTMLElement>('[data-diff-tree]:not([hidden])')
  const header = tree?.querySelector('[data-diff-tree-header]')
  if (!tree || !header) return
  const top = header.getBoundingClientRect().bottom
  const bottom = tree.getBoundingClientRect().bottom
  const bounds = row.getBoundingClientRect()
  if (bounds.top < top) tree.scrollTop += bounds.top - top
  else if (bounds.bottom > bottom) tree.scrollTop += bounds.bottom - bottom
}

export function revealWorkspaceDiffTreeSelection(pane: Element | undefined): void {
  const selected = pane?.querySelector('[data-diff-tree-node][aria-selected="true"]')
  if (selected) revealWorkspaceDiffTreeRow(selected)
}

export function focusWorkspaceDiffFile(pane: Element | undefined, path: string): void {
  const button = pane?.querySelector<HTMLButtonElement>(`[data-diff-file="${CSS.escape(path)}"] [data-diff-file-toggle]`)
  button?.focus({ preventScroll: true })
  button?.scrollIntoView({ block: 'nearest' })
}

export function moveWorkspaceDiffLine(event: KeyboardEvent): DiffLineLocation | null {
  if (event.altKey || event.metaKey || event.ctrlKey) return null
  // Shift extends the selection, which stays on one side.
  if (!(event.shiftKey ? ['ArrowDown', 'ArrowUp'] : ['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End']).includes(event.key)) return null
  const patch = event.currentTarget as HTMLElement
  const active = (event.target as Element).closest<HTMLButtonElement>('[data-diff-side]')
  const rows = [...patch.querySelectorAll('[data-diff-row]:not([hidden])')]
  const activeIndex = rows.indexOf(active?.closest('[data-diff-row]') ?? patch)
  const horizontal = event.key === 'ArrowLeft' || event.key === 'ArrowRight'
  let index = activeIndex
  if (event.key === 'Home') index = 0
  else if (event.key === 'End') index = rows.length - 1
  else if (event.key === 'ArrowDown') index++
  else if (event.key === 'ArrowUp') index = activeIndex < 0 ? rows.length - 1 : activeIndex - 1

  const side = horizontal ? (event.key === 'ArrowLeft' ? 'before' : 'after') : active?.dataset.diffSide
  const buttons = rows[index]?.querySelectorAll<HTMLButtonElement>('[data-diff-side]:not([hidden]):not(:disabled)')
  if (!buttons?.length) return null
  const matching = [...buttons].find(button => button.dataset.diffSide === side)
  const next = matching ?? (horizontal ? undefined : buttons[0])
  if (!next || !patch.dataset.diffPath) return null
  event.preventDefault()
  next.focus()
  return { path: patch.dataset.diffPath, side: next.dataset.diffSide === 'before' ? 'before' : 'after', line: Number(next.dataset.diffNumber) }
}
