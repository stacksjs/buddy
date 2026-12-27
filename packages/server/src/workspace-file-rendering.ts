import { isEpubFilePath, parseEpubDocument } from './epub-reader'
import { isNotebookFilePath, renderNotebookPreview } from './notebook-preview'
import { escapeTranscriptText, renderTranscriptMarkdown } from './transcript-markdown'

const style = `
:root { color-scheme: light dark; background: Canvas; color: CanvasText; font: 14px/1.6 ui-sans-serif, system-ui, sans-serif; }
body { max-width: 72ch; margin: 0 auto; padding: 16px; overflow-wrap: anywhere; }
h1, h2, h3, h4 { line-height: 1.3; }
pre { overflow-x: auto; padding: 10px 12px; border: 1px solid color-mix(in srgb, currentColor 18%, transparent); border-radius: 8px; white-space: pre-wrap; }
pre, code { font: 12px/1.6 ui-monospace, monospace; }
img { max-width: 100%; height: auto; }
.table, .transcript-table-scroll { overflow-x: auto; }
table { border-collapse: collapse; }
td, th { padding: 4px 8px; border: 1px solid color-mix(in srgb, currentColor 18%, transparent); text-align: start; }
blockquote { margin-inline: 0; padding-inline-start: 12px; border-inline-start: 3px solid color-mix(in srgb, currentColor 30%, transparent); }
.note { opacity: .7; font-size: 12px; }
section + section { margin-block-start: 24px; }`

const text = escapeTranscriptText

function notebook(source: string): string {
  const result = renderNotebookPreview(source)
  if (!result.valid) return `<p>${text(result.error ?? 'This notebook could not be read.')}</p>`
  return result.cells.map((cell) => {
    if (cell.cellType === 'markdown') return `<section>${renderTranscriptMarkdown(cell.source)}</section>`
    const count = cell.cellType === 'code' ? `<p class="note">In [${cell.executionCount ?? ' '}]</p>` : ''
    const outputs = cell.outputs.map((output) => {
      if (output.kind === 'image') return `<p><img src="${text(output.dataUrl)}" alt="${text(output.fallbackText || 'Chart output')}"></p>`
      return `<pre>${text(output.kind === 'error' ? `${output.name}: ${output.value}` : output.text)}</pre>`
    }).join('')
    return `<section>${count}<pre><code>${text(cell.source)}</code></pre>${outputs}</section>`
  }).join('') || '<p>This notebook is empty.</p>'
}

function epub(bytes: Uint8Array): string {
  const book = parseEpubDocument(bytes)
  const chapters = book.chapters.map(({ title, text: body }) => {
    const paragraphs = body.split(/\n{2,}/u).map(part => part.trim()).filter(Boolean)
    // The chapter text usually opens with its own heading.
    if (paragraphs[0] === title) paragraphs.shift()
    return `<section><h2>${text(title)}</h2>${paragraphs.map(part => `<p>${text(part)}</p>`).join('')}</section>`
  })
  return `<h1>${text(book.title)}</h1>${book.creator ? `<p class="note">${text(book.creator)}</p>` : ''}${chapters.join('')}`
}

/** Files that read better formatted than as their source. */
export function rendersAsDocument(path: string): boolean {
  return /\.(?:md|markdown)$/iu.test(path) || isNotebookFilePath(path) || isEpubFilePath(path)
}

/** The largest notebook or book opened as a document. A chart alone can pass the source limit. */
export const MAX_DOCUMENT_BYTES = 32 * 1024 * 1024

/** The body Harness writes for a Markdown, notebook, or EPUB file, in a page of its own. */
export function renderWorkspaceDocument(path: string, bytes: Uint8Array, source: string | null): string {
  const body = isEpubFilePath(path) ? epub(bytes)
    : source === null ? '<p>This file is not readable text.</p>'
      : isNotebookFilePath(path) ? notebook(source) : renderTranscriptMarkdown(source)
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${text(path.split('/').at(-1)!)}</title><style>${style}</style></head><body>${body}</body></html>`
}
