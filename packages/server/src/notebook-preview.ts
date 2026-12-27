/**
 * Jupyter notebook (.ipynb) preview formatter with graceful text fallback when
 * an embedded chart image payload is damaged or unreadable (T3 Code #66241).
 */

export interface NotebookPreviewCell {
  index: number
  cellType: 'markdown' | 'code' | 'raw'
  source: string
  executionCount: number | null
  outputs: NotebookPreviewOutput[]
}

export type NotebookPreviewOutput =
  | { kind: 'text', text: string }
  | { kind: 'image', mimeType: 'image/png' | 'image/jpeg' | 'image/svg+xml', dataUrl: string, fallbackText?: string }
  | { kind: 'error', name: string, value: string }

export interface NotebookPreviewResult {
  valid: boolean
  kernelName: string
  cellCount: number
  cells: NotebookPreviewCell[]
  damagedImagesFallbackCount: number
  error?: string
}

function joinLines(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string').join('')
  return ''
}

function isValidBase64Image(raw: string, mimeType: 'image/png' | 'image/jpeg'): boolean {
  const cleaned = raw.replace(/\s+/gu, '')
  if (!cleaned || cleaned.length < 16 || !/^[A-Za-z0-9+/=]+$/u.test(cleaned)) return false
  try {
    const bytes = Buffer.from(cleaned, 'base64')
    if (bytes.length < 8) return false
    if (mimeType === 'image/png') {
      return bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47
    }
    return bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF
  }
  catch {
    return false
  }
}

export function isNotebookFilePath(path: string): boolean {
  return /\.ipynb$/iu.test(path.trim())
}

export function renderNotebookPreview(rawJson: string): NotebookPreviewResult {
  let parsed: Record<string, unknown>
  try {
    const data = JSON.parse(rawJson)
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { valid: false, kernelName: '', cellCount: 0, cells: [], damagedImagesFallbackCount: 0, error: 'Notebook root must be a JSON object.' }
    }
    parsed = data as Record<string, unknown>
  }
  catch {
    return { valid: false, kernelName: '', cellCount: 0, cells: [], damagedImagesFallbackCount: 0, error: 'Notebook JSON could not be parsed.' }
  }

  const metadata = (parsed.metadata && typeof parsed.metadata === 'object' ? parsed.metadata : {}) as Record<string, unknown>
  const kernelspec = (metadata.kernelspec && typeof metadata.kernelspec === 'object' ? metadata.kernelspec : {}) as Record<string, unknown>
  const kernelName = typeof kernelspec.display_name === 'string'
    ? kernelspec.display_name
    : typeof kernelspec.name === 'string' ? kernelspec.name : ''

  const rawCells = Array.isArray(parsed.cells) ? parsed.cells.slice(0, 500) : []
  const cells: NotebookPreviewCell[] = []
  let damagedImagesFallbackCount = 0

  rawCells.forEach((rawCell, index) => {
    if (!rawCell || typeof rawCell !== 'object') return
    const cell = rawCell as Record<string, unknown>
    const cellType = cell.cell_type === 'markdown' || cell.cell_type === 'code' || cell.cell_type === 'raw'
      ? cell.cell_type
      : 'raw'
    const source = joinLines(cell.source)
    const executionCount = typeof cell.execution_count === 'number' ? cell.execution_count : null
    const rawOutputs = Array.isArray(cell.outputs) ? cell.outputs.slice(0, 50) : []
    const outputs: NotebookPreviewOutput[] = []

    for (const rawOut of rawOutputs) {
      if (!rawOut || typeof rawOut !== 'object') continue
      const out = rawOut as Record<string, unknown>
      if (out.output_type === 'stream') {
        const text = joinLines(out.text)
        if (text) outputs.push({ kind: 'text', text })
        continue
      }
      if (out.output_type === 'error') {
        outputs.push({
          kind: 'error',
          name: typeof out.ename === 'string' ? out.ename : 'Error',
          value: typeof out.evalue === 'string' ? out.evalue : '',
        })
        continue
      }
      const data = (out.data && typeof out.data === 'object' ? out.data : null) as Record<string, unknown> | null
      if (!data) continue
      const plainText = joinLines(data['text/plain'])
      const png = joinLines(data['image/png'])
      const jpeg = joinLines(data['image/jpeg'])
      const svg = joinLines(data['image/svg+xml'])

      if (png) {
        if (isValidBase64Image(png, 'image/png')) {
          outputs.push({ kind: 'image', mimeType: 'image/png', dataUrl: `data:image/png;base64,${png.replace(/\s+/gu, '')}`, fallbackText: plainText || undefined })
          continue
        }
        damagedImagesFallbackCount += 1
        outputs.push({ kind: 'text', text: plainText || '[Damaged PNG chart output]' })
        continue
      }
      if (jpeg) {
        if (isValidBase64Image(jpeg, 'image/jpeg')) {
          outputs.push({ kind: 'image', mimeType: 'image/jpeg', dataUrl: `data:image/jpeg;base64,${jpeg.replace(/\s+/gu, '')}`, fallbackText: plainText || undefined })
          continue
        }
        damagedImagesFallbackCount += 1
        outputs.push({ kind: 'text', text: plainText || '[Damaged JPEG chart output]' })
        continue
      }
      if (svg) {
        if (/<svg[\s>]/iu.test(svg)) {
          outputs.push({ kind: 'image', mimeType: 'image/svg+xml', dataUrl: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`, fallbackText: plainText || undefined })
          continue
        }
        damagedImagesFallbackCount += 1
        outputs.push({ kind: 'text', text: plainText || '[Damaged SVG chart output]' })
        continue
      }
      if (plainText) {
        outputs.push({ kind: 'text', text: plainText })
      }
    }

    cells.push({ index, cellType, source, executionCount, outputs })
  })

  return {
    valid: true,
    kernelName,
    cellCount: cells.length,
    cells,
    damagedImagesFallbackCount,
  }
}
