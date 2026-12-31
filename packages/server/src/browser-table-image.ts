/** Draws a transcript table as a PNG, for places that show pictures but not tables. */

const FONT = 'ui-sans-serif, system-ui, sans-serif'
const FONT_SIZE = 13
const LINE_HEIGHT = 20
const CELL_X = 12
const CELL_Y = 8
const MARGIN = 12
const MAX_COLUMN = 360
/** The longest side every current browser can draw. */
const MAX_SIDE = 16_384

export interface TableLayout { width: number, height: number, columns: number[], rows: { height: number, cells: string[][] }[] }

/** Breaks text at spaces, and inside a word only when the word alone is too long. */
export function wrapText(text: string, width: number, measure: (text: string) => number): string[] {
  const lines: string[] = []
  for (const paragraph of text.split('\n')) {
    let line = ''
    for (const word of paragraph.trim().split(/\s+/u)) {
      const joined = line ? line + ' ' + word : word
      if (measure(joined) <= width) {
        line = joined
        continue
      }
      if (line) lines.push(line)
      line = ''
      for (const { segment } of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(word)) {
        if (line && measure(line + segment) > width) {
          lines.push(line)
          line = ''
        }
        line += segment
      }
    }
    lines.push(line)
  }
  return lines
}

export function layoutTable(rows: readonly (readonly string[])[], measure: (text: string, header: boolean) => number): TableLayout {
  const wrapped = rows.map((row, index) => row.map(cell => wrapText(cell, MAX_COLUMN, text => measure(text, index === 0))))
  const count = Math.max(0, ...rows.map(row => row.length))
  const columns = Array.from({ length: count }, (_, column) => Math.ceil(Math.max(24, ...wrapped.map((row, index) =>
    Math.max(0, ...(row[column] ?? []).map(line => measure(line, index === 0)))))) + CELL_X * 2)
  const laidOut = wrapped.map(cells => ({ cells, height: Math.max(1, ...cells.map(lines => lines.length)) * LINE_HEIGHT + CELL_Y * 2 }))
  return {
    columns, rows: laidOut,
    width: columns.reduce((sum, column) => sum + column, MARGIN * 2),
    height: laidOut.reduce((sum, row) => sum + row.height, MARGIN * 2),
  }
}

/** A page's text color says whether its background is dark, however the color is written. */
function isLight(color: string, context: CanvasRenderingContext2D): boolean {
  context.fillStyle = color
  context.fillRect(0, 0, 1, 1)
  const [red = 0, green = 0, blue = 0] = context.getImageData(0, 0, 1, 1).data
  return red * 0.299 + green * 0.587 + blue * 0.114 > 128
}

export async function tableImage(table: HTMLTableElement, cellText: (cell: HTMLTableCellElement) => string): Promise<Blob> {
  const canvas = table.ownerDocument.createElement('canvas')
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) throw new Error('This browser cannot draw the table.')
  const dark = isLight(getComputedStyle(table).color, context)
  const font = (header: boolean) => `${header ? 600 : 400} ${FONT_SIZE}px ${FONT}`
  const rows = [...table.rows]
  const layout = layoutTable(rows.map(row => [...row.cells].map(cell => cellText(cell).trim())), (text, header) => {
    context.font = font(header)
    return context.measureText(text).width
  })
  const scale = Math.min(2, MAX_SIDE / layout.width, MAX_SIDE / layout.height)
  if (scale < 1) throw new Error('This table is too large to copy as an image.')
  canvas.width = Math.ceil(layout.width * scale)
  canvas.height = Math.ceil(layout.height * scale)
  context.scale(scale, scale)
  context.fillStyle = dark ? '#181a1e' : '#ffffff'
  context.fillRect(0, 0, layout.width, layout.height)
  context.textBaseline = 'middle'
  const alignments = [...rows[0]?.cells ?? []].map(cell => cell.style.textAlign)
  let y = MARGIN
  layout.rows.forEach((row, index) => {
    context.fillStyle = dark ? '#343942' : '#d8dde6'
    if (index) context.fillRect(MARGIN, y, layout.width - MARGIN * 2, 1)
    context.fillStyle = dark ? '#24272e' : '#f4f5f7'
    if (!index) context.fillRect(MARGIN, y, layout.width - MARGIN * 2, row.height)
    context.fillStyle = dark ? '#f3f4f6' : '#111827'
    context.font = font(!index)
    let x = MARGIN
    layout.columns.forEach((width, column) => {
      const align = alignments[column]
      context.textAlign = align === 'right' || align === 'center' ? align : 'left'
      const at = align === 'right' ? x + width - CELL_X : align === 'center' ? x + width / 2 : x + CELL_X
      row.cells[column]?.forEach((line, number) => context.fillText(line, at, y + CELL_Y + LINE_HEIGHT * (number + 0.5)))
      x += width
    })
    y += row.height
  })
  const image = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'))
  if (!image) throw new Error('This browser cannot draw the table.')
  return image
}
