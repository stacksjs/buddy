import type { CodeEditorDocument, SelectionDetail } from '@stacksjs/components/code-editor'
import type { WorkspaceFileGitDiff } from './workspace-files'
import { CodeEditorController, createLanguageTokenizer } from '@stacksjs/components/code-editor'

const EXTENSION_LANGUAGES: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  stx: 'html',
  html: 'html',
  htm: 'html',
  vue: 'html',
  svelte: 'html',
  xml: 'xml',
  svg: 'xml',
  css: 'css',
  scss: 'css',
  less: 'css',
  json: 'json',
  jsonc: 'json',
  md: 'markdown',
  mdx: 'markdown',
  py: 'python',
  rs: 'rust',
  go: 'go',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  sql: 'sql',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  rb: 'ruby',
  php: 'php',
  java: 'java',
  kt: 'kotlin',
  swift: 'swift',
  dockerfile: 'dockerfile',
}

const BASENAME_LANGUAGES: Record<string, string> = {
  dockerfile: 'dockerfile',
  makefile: 'makefile',
  '.bashrc': 'bash',
  '.zshrc': 'bash',
  '.env': 'bash',
}

export const SOURCE_HIGHLIGHT_TOKENS = [
  'keyword',
  'string',
  'comment',
  'numeric',
  'constant',
  'function',
  'operator',
  'punctuation',
  'type',
  'variable',
  'tag',
  'attribute',
] as const

export function languageForFilePath(path: string): string {
  const clean = path.trim()
  if (!clean) return 'plaintext'
  const base = clean.split('/').pop()?.toLowerCase() ?? ''
  if (BASENAME_LANGUAGES[base]) return BASENAME_LANGUAGES[base]
  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot === base.length - 1) return 'plaintext'
  const ext = base.slice(dot + 1)
  return EXTENSION_LANGUAGES[ext] ?? 'plaintext'
}

export function languageDisplayName(language: string): string {
  const labels: Record<string, string> = {
    typescript: 'TypeScript',
    javascript: 'JavaScript',
    html: 'HTML / STX',
    css: 'CSS',
    json: 'JSON',
    markdown: 'Markdown',
    python: 'Python',
    rust: 'Rust',
    go: 'Go',
    bash: 'Shell',
    sql: 'SQL',
    yaml: 'YAML',
    toml: 'TOML',
    xml: 'XML',
    c: 'C',
    cpp: 'C++',
    ruby: 'Ruby',
    php: 'PHP',
    java: 'Java',
    kotlin: 'Kotlin',
    swift: 'Swift',
    dockerfile: 'Dockerfile',
    makefile: 'Makefile',
    plaintext: 'Plain text',
  }
  return labels[language] ?? language
}

export interface WorkspaceCodeEditorHooks {
  onChange: (path: string, value: string) => void
  onCursor?: (line: number, column: number) => void
  onSave?: () => void
  onCloseTab?: () => void
  onQuickOpen?: () => void
  onSwitchTab?: (index: number) => void
}

export interface WorkspaceCodeEditorHandle {
  openDocument: (path: string, value: string, gitDiff?: WorkspaceFileGitDiff | null, line?: number) => void
  setGitDiff: (gitDiff?: WorkspaceFileGitDiff | null) => void
  closeDocument: (path: string) => void
  resetDocument: (path: string) => void
  setValue: (value: string) => void
  setLine: (line: number, column?: number) => void
  focus: () => void
  relayout: () => void
  undo: () => boolean
  redo: () => boolean
  destroy: () => void
}

function gutterLookup(gitDiff: WorkspaceFileGitDiff | null | undefined) {
  return {
    added: new Set(gitDiff?.added ?? []),
    modified: new Set(gitDiff?.modified ?? []),
    deleted: new Set(gitDiff?.deleted ?? []),
  }
}

export function createWorkspaceCodeEditor(root: HTMLElement, hooks: WorkspaceCodeEditorHooks): WorkspaceCodeEditorHandle {
  const documents = new Map<string, CodeEditorDocument>()
  let activePath = ''
  let suppressChange = false
  let currentGitDiff: WorkspaceFileGitDiff | null = null
  let sets = gutterLookup(null)

  const controller = new CodeEditorController(root, {
    value: '',
    language: 'plaintext',
    tabSize: 2,
    insertSpaces: true,
    lineNumbers: true,
    highlight: true,
    autoComplete: false,
    hover: false,
    signatureHelp: false,
    inlineDiagnostics: false,
  }, {
    onChange(value) {
      if (suppressChange || !activePath) return
      hooks.onChange(activePath, value)
    },
    onSelection(detail: SelectionDetail) {
      hooks.onCursor?.(detail.line + 1, detail.column + 1)
    },
  })

  const gutterRows = root.querySelector<HTMLElement>('[data-ce="gutter-rows"]')
  const scroller = root.querySelector<HTMLElement>('[data-ce="scroller"]')

  function paintGitGutter(): void {
    if (!gutterRows) return
    const hasBeforeFirst = sets.deleted.has(0)
    const rows = gutterRows.children
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index] as HTMLElement
      const line = Number.parseInt(row.textContent ?? '', 10)
      if (!Number.isFinite(line) || line < 1) continue
      const kind = sets.modified.has(line) ? 'modified' : sets.added.has(line) ? 'added' : ''
      if ((row.dataset.gitDiff ?? '') !== kind) {
        if (kind) row.dataset.gitDiff = kind
        else delete row.dataset.gitDiff
      }
      const deletedAfter = sets.deleted.has(line)
      if (row.hasAttribute('data-git-deleted-after') !== deletedAfter) row.toggleAttribute('data-git-deleted-after', deletedAfter)
      const deletedBefore = line === 1 && hasBeforeFirst
      if (row.hasAttribute('data-git-deleted-before') !== deletedBefore) row.toggleAttribute('data-git-deleted-before', deletedBefore)
    }
  }

  let observer: MutationObserver | undefined
  if (gutterRows && typeof MutationObserver !== 'undefined') {
    observer = new MutationObserver(paintGitGutter)
    observer.observe(gutterRows, { childList: true, characterData: true, subtree: true })
  }

  const onScroll = () => paintGitGutter()
  scroller?.addEventListener('scroll', onScroll, { passive: true })

  const onKeydown = (event: KeyboardEvent) => {
    if (event.isComposing || event.altKey || event.shiftKey) return
    if (!event.metaKey && !event.ctrlKey) return
    const key = event.key.toLowerCase()
    if (key === 's') {
      event.preventDefault()
      event.stopPropagation()
      hooks.onSave?.()
      return
    }
    if (key === 'w') {
      event.preventDefault()
      event.stopPropagation()
      hooks.onCloseTab?.()
      return
    }
    if (key === 'p') {
      event.preventDefault()
      event.stopPropagation()
      hooks.onQuickOpen?.()
      return
    }
    if (key >= '1' && key <= '9') {
      event.preventDefault()
      event.stopPropagation()
      hooks.onSwitchTab?.(Number(key) - 1)
    }
  }
  root.addEventListener('keydown', onKeydown, true)

  function openDocument(path: string, value: string, gitDiff?: WorkspaceFileGitDiff | null, line = 0): void {
    if (activePath && activePath !== path) {
      documents.set(activePath, controller.getDocument())
    }
    const switched = activePath !== path
    activePath = path
    controller.setLanguage(languageForFilePath(path))
    setGitDiff(gitDiff ?? null)

    const saved = documents.get(path)
    suppressChange = true
    try {
      if (switched) {
        // Restore per-tab selection, scroll position, and undo history when text still matches.
        if (saved && saved.value === value) controller.setDocument(saved)
        else controller.setDocument({ value })
      }
      else if (controller.value !== value) {
        controller.setValue(value)
      }
      if (line > 0) setLine(line, 1)
    }
    finally {
      suppressChange = false
    }
    controller.relayout()
    paintGitGutter()
    const selection = controller.selection
    hooks.onCursor?.(selection.line + 1, selection.column + 1)
  }

  function setGitDiff(gitDiff?: WorkspaceFileGitDiff | null): void {
    currentGitDiff = gitDiff ?? null
    sets = gutterLookup(currentGitDiff)
    paintGitGutter()
  }

  function closeDocument(path: string): void {
    documents.delete(path)
    if (activePath === path) activePath = ''
  }

  function resetDocument(path: string): void {
    documents.delete(path)
  }

  function setValue(value: string): void {
    if (controller.value === value) return
    suppressChange = true
    try { controller.setValue(value) }
    finally { suppressChange = false }
    paintGitGutter()
  }

  function setLine(line: number, column = 1): void {
    const safeLine = Math.max(0, Math.min(controller.core.doc.lineCount - 1, Math.trunc(line) - 1))
    const safeColumn = Math.max(0, Math.trunc(column) - 1)
    controller.setCursor({ line: safeLine, column: safeColumn })
    paintGitGutter()
  }

  return {
    openDocument,
    setGitDiff,
    closeDocument,
    resetDocument,
    setValue,
    setLine,
    focus: () => controller.focus(),
    relayout: () => { controller.relayout(); paintGitGutter() },
    undo: () => controller.core.undo(),
    redo: () => controller.core.redo(),
    destroy() {
      root.removeEventListener('keydown', onKeydown, true)
      scroller?.removeEventListener('scroll', onScroll)
      observer?.disconnect()
      documents.clear()
      controller.destroy()
    },
  }
}

let sourceHighlightGeneration = 0

/** Clear any CSS Custom Highlight ranges applied to the read-only source preview. */
export function clearSourceHighlights(): void {
  if (typeof CSS === 'undefined' || !('highlights' in CSS)) return
  const registry = (CSS as unknown as { highlights: Map<string, unknown> }).highlights
  for (const token of SOURCE_HIGHLIGHT_TOKENS) registry.delete(`ce-${token}`)
}

/**
 * Color the read-only source `<pre>` using the CSS Custom Highlight API so its
 * single text node stays intact for line selection and chat quoting.
 */
export async function highlightSourceElement(element: HTMLElement | null | undefined, path: string, text: string): Promise<void> {
  const generation = ++sourceHighlightGeneration
  clearSourceHighlights()
  if (!element || !text || typeof CSS === 'undefined' || !('highlights' in CSS) || typeof Highlight === 'undefined') return
  const language = languageForFilePath(path)
  if (language === 'plaintext') return
  const tokenizer = await createLanguageTokenizer(language)
  if (!tokenizer || generation !== sourceHighlightGeneration) return
  const node = element.firstChild
  if (!node || node.nodeType !== 3 || node.textContent !== text) return

  const buckets = new Map<string, Range[]>()
  const doc = element.ownerDocument
  let state = tokenizer.initialState()
  let offset = 0
  const lines = text.split('\n')
  const maxLines = Math.min(lines.length, 2500)
  for (let index = 0; index < maxLines; index++) {
    const lineText = lines[index] ?? ''
    const result = tokenizer.tokenizeLine(lineText, state)
    state = result.endState
    let lineOffset = 0
    for (const token of result.tokens) {
      const length = token.content.length
      if (token.type && length > 0) {
        const range = doc.createRange()
        range.setStart(node, offset + lineOffset)
        range.setEnd(node, offset + lineOffset + length)
        let list = buckets.get(token.type)
        if (!list) {
          list = []
          buckets.set(token.type, list)
        }
        list.push(range)
      }
      lineOffset += length
    }
    offset += lineText.length + 1
  }

  if (generation !== sourceHighlightGeneration) return
  const registry = (CSS as unknown as { highlights: Map<string, unknown> }).highlights
  for (const [token, ranges] of buckets) {
    if (ranges.length > 0) registry.set(`ce-${token}`, new Highlight(...ranges))
  }
}
