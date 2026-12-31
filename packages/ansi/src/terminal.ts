/**
 * The emulator core: an escape stream in, a cell grid out.
 *
 * This is deliberately a pure state machine — no PTY, no rendering, no timers.
 * PLAN.md's M6 named the missing piece precisely ("nothing that renders ANSI"),
 * and the missing piece is this model, not the chrome around it: once bytes
 * become a grid of styled cells, a terminal surface is a renderer over it, and
 * tool output in a transcript is the same renderer with a smaller viewport.
 *
 * Coverage is the common-output subset, chosen the way the drivers choose
 * events: what real CLIs emit. SGR in all three color widths, cursor motion,
 * erase, deferred wrap, scrollback, the alternate screen. Unknown sequences
 * are consumed and dropped — for a transcript renderer, silently skipping a
 * sequence we do not model beats leaking half of it as text. Known punts, so
 * nobody rediscovers them: scroll regions (DECSTBM) and tab stops other than
 * every 8 columns.
 */

import { eastAsianWidth } from 'get-east-asian-width'
import { countGraphemes } from 'unicode-segmenter/grapheme'
import { MAX_TERMINAL_URL, terminalLinkUrl } from './links'

/** One cell's appearance. Shared by reference; never mutated after creation. */
export interface Style {
  /** `null` = default; 0-255 = indexed; '#rrggbb' = truecolor. */
  fg: number | string | null
  bg: number | string | null
  bold: boolean
  dim: boolean
  italic: boolean
  underline: boolean
  inverse: boolean
  strike: boolean
  link?: string
}

export interface Cell {
  ch: string
  style: Style
  /** A two-column grapheme, or its trailing cell. Ordinary cells omit width. */
  width?: 0 | 2
}

export interface TerminalRow extends Array<Cell> {
  /** Width of the preceding row at automatic wrap, or -1 if it was clipped. */
  wrapFrom?: number
  /** OSC 7 file URI in effect when the logical line was written. */
  cwd?: string
}

export const DEFAULT_STYLE: Style = Object.freeze({
  fg: null,
  bg: null,
  bold: false,
  dim: false,
  italic: false,
  underline: false,
  inverse: false,
  strike: false,
})

const BLANK: Cell = Object.freeze({ ch: ' ', style: DEFAULT_STYLE })
const maxGraphemeLength = 64

function trailingCell(style: Style): Cell {
  return { ch: '', style, width: 0 }
}

function graphemeWidth(text: string): 0 | 1 | 2 {
  const first = text.codePointAt(0)!
  if (first < 0x7F && text.length === 1) return 1
  if (/^[\p{Mark}\p{Default_Ignorable_Code_Point}]+$/u.test(text)) return 0
  if (/\p{Emoji_Presentation}/u.test(text)
    || /\p{Emoji}\uFE0F/u.test(text)
    || /^[#*0-9]\u20E3$/u.test(text)) return 2
  return eastAsianWidth(first)
}

function blankRow(cols: number): TerminalRow {
  return Array<Cell>(cols).fill(BLANK)
}

type PackedGlyph = [offset: number, length: number, width: 1 | 2]
type PackedStyle = Style & { wrapFrom?: number, cwd?: string, glyphs?: PackedGlyph[] }
type PackedRow = Array<[text: string, style: PackedStyle | null]>

function packRow(row: TerminalRow): PackedRow {
  const result: PackedRow = []
  let lastStyle: Style | undefined
  for (const { ch, style, width } of row) {
    if (width === 0) continue
    if (style !== lastStyle) result.push(['', style === DEFAULT_STYLE ? null : style])
    const run = result.at(-1)!
    // Keep the original text/style tuple so older clients still see its text.
    // Save explicit cell boundaries only for wide or multi-code-point glyphs.
    if (width === 2 || ch.length > (ch.codePointAt(0)! > 0xFFFF ? 2 : 1)) {
      if (!run[1]?.glyphs) run[1] = { ...(run[1] ?? DEFAULT_STYLE), glyphs: [] }
      run[1].glyphs!.push([run[0].length, ch.length, width ?? 1])
    }
    run[0] += ch
    lastStyle = style
  }
  const first = result[0]
  if (first && row.cwd) first[1] = { ...(first[1] ?? DEFAULT_STYLE), cwd: row.cwd }
  return result
}

function unpackRow(row: PackedRow, wrapFrom?: number): TerminalRow {
  const cells: TerminalRow = []
  for (const [text, packed] of row) {
    let style: Style = packed ?? DEFAULT_STYLE
    if (packed && (packed.cwd !== undefined || packed.wrapFrom !== undefined || packed.glyphs !== undefined)) {
      const display = { ...packed }
      delete display.cwd
      delete display.wrapFrom
      delete display.glyphs
      style = display
    }
    const glyphs = packed?.glyphs
    let glyphIndex = 0
    for (let offset = 0; offset < text.length;) {
      const glyph = glyphs?.[glyphIndex]
      if (glyph && glyph[0] === offset) {
        const ch = text.slice(offset, offset + glyph[1])
        if (glyph[2] === 2) cells.push({ ch, style, width: 2 }, trailingCell(style))
        else cells.push({ ch, style })
        offset += glyph[1]
        glyphIndex++
      }
      else {
        const ch = String.fromCodePoint(text.codePointAt(offset)!)
        cells.push(ch === ' ' && style === DEFAULT_STYLE ? BLANK : { ch, style })
        offset += ch.length
      }
    }
  }
  if (wrapFrom) cells.wrapFrom = wrapFrom
  if (row[0]?.[1]?.cwd) cells.cwd = row[0][1].cwd
  return cells
}

function packedWraps(rows: TerminalRow[]): number[] | undefined {
  if (rows.some(row => row.wrapFrom !== undefined)) return rows.map(row => row.wrapFrom ?? 0)
}

function packHistoryRow(row: TerminalRow): string {
  const cells = packRow(row)
  // Keep the original run tuple shape so older hosts can read the text.
  const first = cells[0]
  if (first && row.wrapFrom !== undefined) first[1] = { ...(first[1] ?? DEFAULT_STYLE), wrapFrom: row.wrapFrom }
  return JSON.stringify(cells)
}

function validHistoryColor(value: unknown): boolean {
  return value === null
    || (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 255)
    || (typeof value === 'string' && /^#[\da-f]{6}$/iu.test(value))
}

function directoryUri(value: string): string | null {
  return /^file:\/\//iu.test(value) && !value.includes('#') ? terminalLinkUrl(value) : null
}

function validHistoryStyle(value: unknown): boolean {
  if (value === null) return true
  if (!value || typeof value !== 'object') return false
  const style = value as Record<string, unknown>
  return validHistoryColor(style.fg) && validHistoryColor(style.bg)
    && ['bold', 'dim', 'italic', 'underline', 'inverse', 'strike'].every(key => typeof style[key] === 'boolean')
    && (style.link === undefined || (typeof style.link === 'string' && terminalLinkUrl(style.link) === style.link))
    && (style.cwd === undefined || (typeof style.cwd === 'string' && directoryUri(style.cwd) === style.cwd))
    && (style.wrapFrom === undefined || style.wrapFrom === -1
      || (typeof style.wrapFrom === 'number' && Number.isInteger(style.wrapFrom) && style.wrapFrom >= 1 && style.wrapFrom <= 500))
}

function savedGlyphColumns(text: string, glyphs: unknown): number | null {
  let columns = [...text].length
  if (glyphs === undefined) return columns
  if (!Array.isArray(glyphs) || glyphs.length > 500) return null
  let end = 0
  for (const glyph of glyphs) {
    if (!Array.isArray(glyph) || glyph.length !== 3) return null
    const [start, length, width] = glyph
    if (!Number.isInteger(start) || start < end || !Number.isInteger(length) || length < 1
      || length > maxGraphemeLength || start + length > text.length || (width !== 1 && width !== 2)) return null
    end = start + length
    if ((text.charCodeAt(start) & 0xFC00) === 0xDC00 || (text.charCodeAt(end) & 0xFC00) === 0xDC00) return null
    columns += width - [...text.slice(start, end)].length
  }
  return columns
}

function validHistoryRow(value: unknown): value is PackedRow {
  if (!Array.isArray(value) || value.length > 500) return false
  let columns = 0
  for (const run of value) {
    if (!Array.isArray(run) || run.length !== 2 || typeof run[0] !== 'string' || !validHistoryStyle(run[1])) return false
    if (run[0].length > 500 * maxGraphemeLength || /[\u0000-\u001F\u007F]/u.test(run[0])) return false
    const width = savedGlyphColumns(run[0], run[1]?.glyphs)
    if (width === null) return false
    columns += width
    if (columns > 500) return false
  }
  return true
}

function unpackHistoryRow(row: PackedRow): TerminalRow {
  const first = row[0]
  if (first?.[1]?.wrapFrom === undefined) return unpackRow(row)
  const { wrapFrom, ...style } = first[1]
  return unpackRow([[first[0], style], ...row.slice(1)], wrapFrom)
}

const ParseState = {
  Ground: 0,
  Escape: 1,
  Csi: 2,
  Osc: 3,
  /** ESC ( or ESC ) — charset designation; the next byte is consumed. */
  Charset: 4,
} as const
type ParseState = typeof ParseState[keyof typeof ParseState]

export interface TerminalOptions {
  cols?: number
  rows?: number
  /** Lines kept above the viewport once they scroll off. */
  scrollback?: number
  /** Optional budget for the packed scrollback representation, in UTF-8 bytes. */
  scrollbackBytes?: number
  /**
   * Treat `\n` as `\r\n`. Defaults on, because the near consumer is *piped*
   * tool output, where no PTY line discipline has done the translation and a
   * strict emulator renders every LF-only stream as a staircase (the recorded
   * git fixture is exactly such a stream). A real PTY transport, whose ONLCR
   * already sends `\r\n`, can pass false — with it on, the extra `\r` is
   * idempotent anyway.
   */
  convertEol?: boolean
}

type ShellPhase = 'unavailable' | 'prompt' | 'ready' | 'running'
type Position = { x: number, y: number }
const cursorShapes = ['block', 'block', 'block', 'underline', 'underline', 'bar', 'bar'] as const
type CursorShape = typeof cursorShapes[number]

type Screen = Position & {
  grid: TerminalRow[]
  wrap?: boolean
  cursor?: Position | null
  promptStart?: Position | null
}

function visibleCell(cell: Cell): boolean {
  return cell.ch !== ' ' || cell.style.bg !== null || cell.style.inverse
    || cell.style.underline || cell.style.strike || cell.style.link !== undefined
}

/** A write touching either half of a wide glyph removes the whole glyph. */
function eraseCells(row: TerminalRow, from: number, to: number): void {
  if (row[from]?.width === 0) from--
  if (row[to - 1]?.width === 2) to++
  row.fill(BLANK, from, to)
}

/** Join recorded soft wraps and map each position by its offset in the line. */
function reflowRows(rows: TerminalRow[], cols: number, points: Position[], deferredWrap: boolean): {
  rows: TerminalRow[], points: Position[], wrap: boolean
} {
  const result: TerminalRow[] = []
  const mapped: Position[] = []
  let pendingWrap = false
  let line: Cell[] = []
  let positions: Array<{ key: number, offset: number, deferred: boolean }> = []
  let incomplete = false
  let cwd: string | undefined

  function finishLine() {
    let extent = Math.max(1, line.length)
    // Run through the last occupied column or any insertion point on a blank row.
    for (const position of positions) extent = Math.max(extent, position.offset + 1)
    let previousWidth = incomplete ? -1 : undefined
    for (let start = 0; start < extent;) {
      const end = start + cols - Number(line[start + cols - 1]?.width === 2)
      for (const position of positions) {
        if (mapped[position.key] || position.offset < start) continue
        const onBoundary = position.deferred && position.offset === end && end - start === cols
        if (position.offset >= end && !onBoundary) continue
        mapped[position.key] = { x: position.offset - start - Number(onBoundary), y: result.length }
        if (position.key === 0) pendingWrap = onBoundary
      }
      // A pending cursor on the last cell does not need an empty following row.
      if (start > 0 && start >= line.length
        && positions.every(position => (mapped[position.key]?.y ?? Infinity) < result.length)) break
      const row: TerminalRow = line.slice(start, end)
      if (row.length < cols) row.push(...blankRow(cols - row.length))
      if (previousWidth !== undefined) row.wrapFrom = previousWidth
      if (cwd) row.cwd = cwd
      result.push(row)
      previousWidth = end - start
      start = end
    }
    line = []
    positions = []
    incomplete = false
    cwd = undefined
  }

  for (const [index, row] of rows.entries()) {
    if (line.length === 0) {
      incomplete = row.wrapFrom !== undefined
      cwd = row.cwd
    }
    const nextWidth = rows[index + 1]?.wrapFrom
    const soft = nextWidth !== undefined && nextWidth >= 1 && nextWidth <= row.length
      && (nextWidth === row.length || !row.slice(nextWidth).some(visibleCell))
    const width = soft ? nextWidth : row.findLastIndex(visibleCell) + 1
    const offset = line.length

    for (const [key, point] of points.entries()) {
      if (point.y !== index) continue
      // The live cursor is first. Saved positions represent a cell, not a pending write.
      const deferred = key === 0 && deferredWrap
      positions.push({ key, offset: offset + point.x + Number(deferred), deferred })
    }

    line.push(...row.slice(0, width))
    if (!soft) finishLine()
  }
  return { rows: result, points: mapped, wrap: pendingWrap }
}

export class Terminal {
  private _cols: number
  private _rows: number
  private readonly scrollbackLimit: number
  private readonly scrollbackByteLimit: number
  private scrollbackBytes = 0
  private scrollbackRowBytes: number[] = []
  private readonly convertEol: boolean

  private grid: TerminalRow[]
  scrollback: TerminalRow[] = []
  private x = 0
  private y = 0
  private style: Style = DEFAULT_STYLE
  /**
   * Deferred wrap, the way real terminals do it: writing the last column
   * parks the cursor instead of wrapping, and the *next* printable wraps.
   * Eager wrap would put every exactly-`cols`-wide progress bar on two lines.
   */
  private pendingWrap = false
  private canExtendGlyph = false

  private state: ParseState = ParseState.Ground
  private csiParams = ''
  private csiPrivate = false
  private csiIntermediate = ''
  private cursorVisible = true
  private cursorShape: CursorShape = 'block'
  private cursorBlinking = true
  private oscEscape = false
  private oscData = ''
  private oscOverflow = false
  private bracketedPaste = false
  private shellPhase: ShellPhase = 'unavailable'
  private lastExitStatus: number | null = null
  private cwd: string | undefined

  /** The main buffer, parked while the alternate screen is active. */
  private savedMain: Screen | null = null
  private savedCursor: Position | null = null
  // May be above the viewport while a long prompt or input wraps.
  private promptStart: Position | null = null

  constructor(options: TerminalOptions = {}) {
    this._cols = Math.max(2, options.cols ?? 80)
    this._rows = Math.max(1, options.rows ?? 24)
    this.scrollbackLimit = options.scrollback ?? 1000
    this.scrollbackByteLimit = options.scrollbackBytes ?? Infinity
    this.convertEol = options.convertEol ?? true
    this.grid = Array.from({ length: this.rows }, () => blankRow(this.cols))
  }

  get cols(): number {
    return this._cols
  }

  get rows(): number {
    return this._rows
  }

  formatPaste(text: string): string {
    if (!text || !this.bracketedPaste) return text
    return '\x1B[200~' + text.replaceAll('\x1B[201~', '') + '\x1B[201~'
  }

  get shellActivity(): { phase: ShellPhase, lastExitStatus: number | null } {
    return { phase: this.shellPhase, lastExitStatus: this.lastExitStatus }
  }

  get onAltScreen(): boolean {
    return this.savedMain !== null
  }

  /** Cell coordinates relative to the same scrollback origin as snapshot(). */
  get cursor() {
    if (!this.cursorVisible) return null
    return {
      x: this.x,
      y: this.y + (this.onAltScreen ? 0 : this.scrollback.length),
      shape: this.cursorShape,
      blinking: this.cursorBlinking,
      ...(this.grid[this.y]?.[this.x]?.width === 2 && { width: 2 }),
    }
  }

  /** Discard both display buffers while keeping the live program's modes and parser. */
  clearOutput(): void {
    this.eraseDisplay(3)
    this.x = 0
    this.y = 0
    this.pendingWrap = false
    this.canExtendGlyph = false
    if (this.savedMain) {
      this.savedMain = {
        ...this.savedMain,
        grid: this.savedMain.grid.map(() => blankRow(this.cols)),
        x: 0, y: 0, wrap: false, promptStart: null,
      }
    }
  }

  private rememberRow(row: TerminalRow): void {
    const bytes = Number.isFinite(this.scrollbackByteLimit) ? new TextEncoder().encode(packHistoryRow(row)).length + 1 : 0
    this.scrollback.push(row)
    this.scrollbackRowBytes.push(bytes)
    this.scrollbackBytes += bytes
    while (this.scrollback.length > this.scrollbackLimit || this.scrollbackBytes > this.scrollbackByteLimit) {
      this.scrollback.shift()
      this.scrollbackBytes -= this.scrollbackRowBytes.shift() ?? 0
    }
  }

  /** Capture the buffers and parser position so split escape sequences can finish after a reconnect. */
  checkpoint() {
    const gridWraps = packedWraps(this.grid)
    const historyWraps = packedWraps(this.scrollback)
    const mainWraps = this.savedMain ? packedWraps(this.savedMain.grid) : undefined
    return {
      cols: this.cols, rows: this.rows, grid: this.grid.map(packRow), history: this.scrollback.map(packRow),
      x: this.x, y: this.y, cursor: this.savedCursor, style: this.style, wrap: this.pendingWrap,
      ...(this.canExtendGlyph && { canExtendGlyph: true }),
      main: this.savedMain && { ...this.savedMain, grid: this.savedMain.grid.map(packRow) },
      ...(gridWraps && { gridWraps }),
      ...(historyWraps && { historyWraps }),
      ...(mainWraps && { mainWraps }),
      parser: this.state, csi: this.csiParams, csiPrivate: this.csiPrivate, osc: this.oscData, oscEscape: this.oscEscape,
      ...(this.state === ParseState.Csi && this.csiIntermediate && { csiIntermediate: this.csiIntermediate }),
      ...(!this.cursorVisible && { cursorHidden: true }),
      ...(this.cursorShape !== 'block' && { cursorShape: this.cursorShape }),
      ...(!this.cursorBlinking && { cursorSteady: true }),
      ...(this.oscOverflow && { oscOverflow: true }),
      ...(this.cwd && { cwd: this.cwd }),
      ...(this.promptStart && { promptStart: this.promptStart }),
      bracketedPaste: this.bracketedPaste, shellPhase: this.shellPhase, lastExitStatus: this.lastExitStatus,
    }
  }

  static fromCheckpoint(checkpoint: TerminalCheckpoint, options: TerminalOptions = {}): Terminal {
    const terminal = new Terminal({ ...options, cols: checkpoint.cols, rows: checkpoint.rows })
    terminal.grid = checkpoint.grid.map((row, index) => unpackRow(row, checkpoint.gridWraps?.[index]))
    for (const [index, row] of checkpoint.history.entries())
      terminal.rememberRow(unpackRow(row, checkpoint.historyWraps?.[index]))
    terminal.x = checkpoint.x
    terminal.y = checkpoint.y
    terminal.savedCursor = checkpoint.cursor
    terminal.style = checkpoint.style
    terminal.pendingWrap = checkpoint.wrap
    terminal.canExtendGlyph = checkpoint.canExtendGlyph === true
    terminal.savedMain = checkpoint.main && {
      ...checkpoint.main,
      grid: checkpoint.main.grid.map((row, index) => unpackRow(row, checkpoint.mainWraps?.[index])),
    }
    terminal.state = checkpoint.parser
    terminal.csiParams = checkpoint.csi
    terminal.csiPrivate = checkpoint.csiPrivate
    terminal.csiIntermediate = checkpoint.csiIntermediate ?? ''
    terminal.cursorVisible = checkpoint.cursorHidden !== true
    terminal.cursorShape = checkpoint.cursorShape ?? 'block'
    terminal.cursorBlinking = checkpoint.cursorSteady !== true
    terminal.oscData = checkpoint.osc
    terminal.oscEscape = checkpoint.oscEscape
    terminal.oscOverflow = checkpoint.oscOverflow === true
    terminal.cwd = checkpoint.cwd
    terminal.promptStart = checkpoint.promptStart ?? null
    terminal.bracketedPaste = checkpoint.bracketedPaste
    terminal.shellPhase = checkpoint.shellPhase
    terminal.lastExitStatus = checkpoint.lastExitStatus
    return terminal
  }

  /** Save the main screen and scrollback as styled rows, without live PTY state. */
  saveHistory(): string {
    const screen = this.savedMain?.grid ?? this.grid
    const cursorLine = this.savedMain?.y ?? this.y
    const lastLine = Math.max(cursorLine - 1, screen.findLastIndex(row => row.wrapFrom !== undefined
      || row.some(cell => cell.ch !== ' ' || cell.style !== DEFAULT_STYLE)))
    const rows: string[] = []
    const encoder = new TextEncoder()
    let bytes = 2 // JSON array brackets
    for (let index = this.scrollback.length + lastLine; index >= 0 && rows.length < this.scrollbackLimit; index--) {
      const row = index >= this.scrollback.length ? screen[index - this.scrollback.length] : this.scrollback[index]
      if (!row) continue
      const packed = packHistoryRow(row)
      // The scrollback budget already measured these immutable rows, including a delimiter.
      const rowBytes = this.scrollbackRowBytes[index] || encoder.encode(packed).length + 1
      bytes += rowBytes - (rows.length ? 0 : 1)
      if (bytes > this.scrollbackByteLimit) break
      rows.push(packed)
    }
    return `[${rows.reverse().join(',')}]`
  }

  /** Load display rows into a fresh terminal, with its default modes and empty grid. */
  restoreHistory(saved: string): boolean {
    if (saved.length > this.scrollbackByteLimit || new TextEncoder().encode(saved).length > this.scrollbackByteLimit) return false
    let rows: unknown
    try { rows = JSON.parse(saved) }
    catch { return false }
    if (!Array.isArray(rows) || rows.length > this.scrollbackLimit || !rows.every(validHistoryRow)) return false
    const history = rows.map(unpackHistoryRow)
    const restored = history.some(row => row.length !== this.cols)
      ? reflowRows(history, this.cols, [], false).rows : history
    for (const row of restored.slice(Math.max(0, restored.length - this.scrollbackLimit))) this.rememberRow(row)
    return rows.length > 0
  }

  /** Reflow main output at the new width. The alternate screen is a fixed grid. */
  resize(cols: number, rows: number): void {
    const nextCols = Math.max(2, Math.floor(cols))
    const nextRows = Math.max(1, Math.floor(rows))
    if (nextCols === this._cols && nextRows === this._rows) return

    const current = { grid: this.grid, x: this.x, y: this.y, wrap: this.pendingWrap, cursor: this.savedCursor, promptStart: this.promptStart }
    let screen: Screen
    if (this.savedMain) {
      this.savedMain = this.resizeMain(this.savedMain, nextCols, nextRows)
      screen = this.resizeAlternate(current, nextCols, nextRows)
    }
    else screen = this.resizeMain(current, nextCols, nextRows)

    this._cols = nextCols
    this._rows = nextRows
    this.grid = screen.grid
    this.x = screen.x
    this.y = screen.y
    this.pendingWrap = screen.wrap ?? false
    this.canExtendGlyph = false
    this.savedCursor = screen.cursor ?? null
    this.promptStart = screen.promptStart ?? null
  }

  private resizeMain(screen: Screen, cols: number, rows: number): Screen {
    const last = Math.max(screen.y, screen.cursor?.y ?? 0, screen.promptStart?.y ?? 0,
      screen.grid.findLastIndex(row => row.wrapFrom !== undefined || row.some(visibleCell)))
    const drawn = screen.grid.slice(0, last + 1)
    if (cols === this.cols) {
      const top = Math.min(screen.y, Math.max(0, drawn.length - rows))
      for (const row of drawn.slice(0, top)) this.rememberRow(row)
      const grid = drawn.slice(top, top + rows)
      while (grid.length < rows) grid.push(blankRow(cols))
      const cursor = screen.cursor && { x: screen.cursor.x, y: clamp(screen.cursor.y - top, 0, rows - 1) }
      const prompt = screen.promptStart
      const promptStart = prompt && prompt.y < top + rows ? { x: prompt.x, y: prompt.y - top } : null
      return { ...screen, grid, y: screen.y - top, cursor, promptStart }
    }

    const historyLength = this.scrollback.length
    const points = [{ x: screen.x, y: historyLength + screen.y }, { x: 0, y: historyLength }]
    const savedIndex = points.length
    if (screen.cursor) points.push({ x: screen.cursor.x, y: historyLength + screen.cursor.y })
    const promptIndex = points.length
    if (screen.promptStart) points.push({
      x: screen.promptStart.y < -historyLength ? 0 : screen.promptStart.x,
      y: Math.max(0, historyLength + screen.promptStart.y),
    }) - 1
    const layout = reflowRows([...this.scrollback, ...drawn], cols, points, screen.wrap ?? false)
    const [active, visibleStart] = layout.points
    // Keep the active cursor on screen even when content below it wraps.
    const top = Math.min(active!.y, Math.max(visibleStart!.y, layout.rows.length - rows))
    this.scrollback = []
    this.scrollbackRowBytes = []
    this.scrollbackBytes = 0
    for (const row of layout.rows.slice(Math.max(0, top - this.scrollbackLimit), top)) this.rememberRow(row)
    const grid = layout.rows.slice(top, top + rows)
    while (grid.length < rows) grid.push(blankRow(cols))
    const saved = screen.cursor && layout.points[savedIndex]
    const cursor = saved && { x: saved.x, y: clamp(saved.y - top, 0, rows - 1) }
    const prompt = layout.points[promptIndex]
    const promptStart = prompt && prompt.y < top + rows ? { x: prompt.x, y: prompt.y - top } : null
    return { grid, x: active!.x, y: active!.y - top, wrap: layout.wrap, cursor, promptStart }
  }

  private resizeAlternate(screen: Screen, cols: number, rows: number): Screen {
    const top = Math.max(0, this.rows - rows)
    const grid = screen.grid.slice(top).map((row, index) => {
      if (row.length === cols) return row
      const fitted: TerminalRow = row.slice(0, cols)
      if (fitted.at(-1)?.width === 2) fitted[fitted.length - 1] = BLANK
      if (row.cwd) fitted.cwd = row.cwd
      if (fitted.length < cols) fitted.push(...blankRow(cols - fitted.length))
      if (row.wrapFrom !== undefined) {
        const previous = screen.grid[top + index - 1]
        const clipped = row.wrapFrom > cols || row.slice(cols).some(visibleCell)
        fitted.wrapFrom = clipped || !previous ? -1 : row.wrapFrom
      }
      return fitted
    })
    while (grid.length < rows) grid.push(blankRow(cols))
    const cursor = screen.cursor && { x: Math.min(screen.cursor.x, cols - 1), y: clamp(screen.cursor.y - top, 0, rows - 1) }
    return { grid, x: Math.min(screen.x, cols - 1), y: clamp(screen.y - top, 0, rows - 1),
      wrap: screen.wrap && cols === this.cols, cursor }
  }

  write(text: string): void {
    for (const ch of text) this.consume(ch)
  }

  private consume(ch: string): void {
    switch (this.state) {
      case ParseState.Ground:
        return this.ground(ch)

      case ParseState.Escape:
        if (ch === '[') {
          this.state = ParseState.Csi
          this.csiParams = ''
          this.csiPrivate = false
          this.csiIntermediate = ''
        }
        else if (ch === ']') {
          this.state = ParseState.Osc
          this.oscEscape = false
          this.oscData = ''
          this.oscOverflow = false
        }
        else if (ch === '(' || ch === ')') {
          this.state = ParseState.Charset
        }
        else if (ch === '7') {
          this.savedCursor = { x: this.x, y: this.y }
          this.state = ParseState.Ground
        }
        else if (ch === '8') {
          if (this.savedCursor) ({ x: this.x, y: this.y } = this.savedCursor)
          this.pendingWrap = false
          this.state = ParseState.Ground
        }
        else {
          // ESC M, ESC =, ESC > and friends — consumed, not modelled.
          this.state = ParseState.Ground
        }
        return

      case ParseState.Csi:
        if (ch === '?' && this.csiParams === '' && !this.csiIntermediate) {
          this.csiPrivate = true
        }
        else if ((ch >= '0' && ch <= '9') || ch === ';') {
          this.csiParams += ch
        }
        else if (ch >= ' ' && ch <= '/') {
          this.csiIntermediate = this.csiIntermediate ? 'unsupported' : ch
        }
        else if (ch >= '@' && ch <= '~') {
          this.state = ParseState.Ground
          this.csi(ch)
        }
        return

      case ParseState.Osc:
        if (ch === '\x07' || (this.oscEscape && ch === '\\')) {
          this.state = ParseState.Ground
          if (this.oscData.startsWith('8;')) this.applyHyperlink()
          else if (!this.oscOverflow && this.oscData.startsWith('7;')) {
            const cwd = directoryUri(this.oscData.slice(2))
            if (cwd) this.cwd = cwd
          }
          else if (!this.oscOverflow) this.applyShellMarker()
        }
        else if (ch === '\x1b') {
          this.oscEscape = true
        }
        else {
          // OSC 7 and 8 carry URIs. Discard overflow rather than using a
          // truncated directory or hyperlink.
          const limit = /^[78];/u.test(this.oscData) ? MAX_TERMINAL_URL + 128 : 32
          const payload = (this.oscEscape ? '\x1b' : '') + ch
          if (this.oscData.length + payload.length <= limit && !this.oscOverflow) this.oscData += payload
          else this.oscOverflow = true
          this.oscEscape = false
        }
        return

      case ParseState.Charset:
        this.state = ParseState.Ground
    }
  }

  private applyHyperlink(): void {
    const separator = this.oscData.indexOf(';', 2)
    const link = separator < 0 || this.oscOverflow ? null : terminalLinkUrl(this.oscData.slice(separator + 1))
    if (link) this.style = Object.freeze({ ...this.style, link })
    else if (this.style.link !== undefined) {
      const style = { ...this.style }
      delete style.link
      this.style = Object.freeze(style)
    }
  }

  private applyShellMarker(): void {
    if (this.oscData === '6973;S') {
      if (!this.onAltScreen) this.promptStart = { x: this.x, y: this.y }
    }
    else if (this.oscData === '6973;R') this.clearPrompt()
    else if (this.oscData === '133;A') this.shellPhase = 'prompt'
    else if (this.oscData === '133;B') this.shellPhase = 'ready'
    else if (this.oscData === '133;C') {
      this.shellPhase = 'running'
      this.promptStart = null
    }
    else {
      const result = /^133;D(?:;(-?\d{1,10}))?$/.exec(this.oscData)
      if (result) {
        this.shellPhase = 'prompt'
        this.promptStart = null
        if (result[1] !== undefined) this.lastExitStatus = Number(result[1])
      }
    }
  }

  /** Clear the editable prompt from its reflowed start, preserving earlier output. */
  private clearPrompt(): void {
    const start = this.promptStart
    if (!start || this.onAltScreen) return

    this.x = start.x
    this.y = start.y
    if (start.y < 0) {
      const index = this.scrollback.length + start.y
      const [row] = this.scrollback.splice(Math.max(0, index))
      for (const bytes of this.scrollbackRowBytes.splice(Math.max(0, index))) this.scrollbackBytes -= bytes
      this.grid[0] = row ?? blankRow(this.cols)
      this.x = index >= 0 ? start.x : 0
      this.y = 0
      this.promptStart = { x: this.x, y: 0 }
    }
    this.pendingWrap = false
    this.eraseDisplay(0)
  }

  private ground(ch: string): void {
    if (ch < ' ') this.canExtendGlyph = false
    switch (ch) {
      case '\x1b':
        this.state = ParseState.Escape
        return
      case '\n':
        this.pendingWrap = false
        if (this.convertEol) this.x = 0
        this.lineFeed()
        return
      case '\r':
        this.x = 0
        this.pendingWrap = false
        return
      case '\b':
        this.x = Math.max(0, this.x - 1)
        this.pendingWrap = false
        return
      case '\t':
        this.x = Math.min(this.cols - 1, (Math.floor(this.x / 8) + 1) * 8)
        this.pendingWrap = false
        return
      case '\x07':
        return
      default:
        if (ch < ' ') return
        this.print(ch)
    }
  }

  private print(ch: string): void {
    if (ch.charCodeAt(0) > 0x7F && this.canExtendGlyph && this.extendGlyph(ch)) return
    const width = graphemeWidth(ch)
    if (width === 0) return
    if (this.pendingWrap) {
      this.pendingWrap = false
      this.x = 0
      this.lineFeed(this.cols)
    }
    else if (width === 2 && this.x === this.cols - 1) {
      const filled = this.x
      eraseCells(this.grid[this.y]!, filled, this.cols)
      this.x = 0
      this.lineFeed(filled)
    }
    this.placeGlyph(ch, this.style, width)
  }

  private extendGlyph(ch: string): boolean {
    const row = this.grid[this.y]!
    let column = this.x - Number(!this.pendingWrap)
    if (row[column]?.width === 0) column--
    const previous = row[column]
    if (!previous || previous.ch.length + ch.length > maxGraphemeLength) return false
    const combined = previous.ch + ch
    if (countGraphemes(combined) !== 1) return false
    const width = Math.max(previous.width ?? 1, graphemeWidth(combined)) as 1 | 2
    this.x = column
    this.pendingWrap = false
    if (width === 2 && column === this.cols - 1) {
      eraseCells(row, column, this.cols)
      this.x = 0
      this.lineFeed(column)
    }
    this.placeGlyph(combined, previous.style, width)
    return true
  }

  private placeGlyph(ch: string, style: Style, width: 1 | 2): void {
    const row = this.grid[this.y]!
    if (this.x === 0 && row.wrapFrom === undefined) {
      if (this.cwd) row.cwd = this.cwd
      else delete row.cwd
    }
    eraseCells(row, this.x, this.x + width)
    row[this.x] = width === 2 ? { ch, style, width } : { ch, style }
    if (width === 2) row[this.x + 1] = trailingCell(style)
    const next = this.x + width
    this.x = Math.min(next, this.cols - 1)
    this.pendingWrap = next === this.cols
    this.canExtendGlyph = true
  }

  private lineFeed(wrapFrom?: number): void {
    const cwd = this.grid[this.y]!.cwd
    if (this.y < this.rows - 1) this.y += 1
    else {
      const scrolled = this.grid.shift()!
      this.grid.push(blankRow(this.cols))
      // The alternate screen's offscreen rows are repaint debris.
      if (!this.onAltScreen) this.rememberRow(scrolled)
      if (this.promptStart) this.promptStart = { x: this.promptStart.x, y: this.promptStart.y - 1 }
    }
    const row = this.grid[this.y]!
    if (wrapFrom === undefined) delete row.wrapFrom
    else {
      row.wrapFrom = wrapFrom
      if (cwd) row.cwd = cwd
      else delete row.cwd
    }
  }

  private csi(final: string): void {
    const params = this.csiParams.split(';').map(p => (p === '' ? Number.NaN : Number.parseInt(p, 10)))
    const p = (index: number, fallback: number): number =>
      Number.isNaN(params[index]) || params[index] === undefined ? fallback : params[index]

    if (this.csiIntermediate) {
      if (!this.csiPrivate && this.csiIntermediate === ' ' && final === 'q') {
        const style = p(0, 0)
        const shape = cursorShapes[style]
        if (shape) {
          this.cursorShape = shape
          this.cursorBlinking = style === 0 || style % 2 === 1
        }
      }
      return
    }

    if (this.csiPrivate) {
      if (final !== 'h' && final !== 'l') return
      if (params.includes(12)) this.cursorBlinking = final === 'h'
      if (params.includes(25)) this.cursorVisible = final === 'h'
      if (params.includes(2004)) this.bracketedPaste = final === 'h'
      // 1049 and its older variants select the alternate screen.
      if (params.some(mode => mode === 1049 || mode === 47 || mode === 1047)) {
        if (final === 'h') this.enterAlt()
        else this.exitAlt()
      }
      return
    }

    switch (final) {
      case 'm':
        return this.sgr(params)
      case 'H':
      case 'f':
        this.y = clamp(p(0, 1) - 1, 0, this.rows - 1)
        this.x = clamp(p(1, 1) - 1, 0, this.cols - 1)
        this.pendingWrap = false
        return
      case 'A':
        this.y = Math.max(0, this.y - p(0, 1))
        return
      case 'B':
        this.y = Math.min(this.rows - 1, this.y + p(0, 1))
        return
      case 'C':
        this.x = Math.min(this.cols - 1, this.x + p(0, 1))
        this.pendingWrap = false
        return
      case 'D':
        this.x = Math.max(0, this.x - p(0, 1))
        this.pendingWrap = false
        return
      case 'G':
        this.x = clamp(p(0, 1) - 1, 0, this.cols - 1)
        this.pendingWrap = false
        return
      case 'J':
        return this.eraseDisplay(p(0, 0))
      case 'K':
        return this.eraseLine(p(0, 0))
      case 's':
        this.savedCursor = { x: this.x, y: this.y }
        return
      case 'u':
        if (this.savedCursor) ({ x: this.x, y: this.y } = this.savedCursor)
        this.pendingWrap = false
        return
      default:
        // DECSTBM, insert/delete line, device queries — consumed, not modelled.
    }
  }

  private eraseDisplay(mode: number): void {
    if (mode === 0) {
      this.eraseLine(0)
      for (let row = this.y + 1; row < this.rows; row++) this.grid[row] = blankRow(this.cols)
    }
    else if (mode === 1) {
      this.eraseLine(1)
      for (let row = 0; row < this.y; row++) this.grid[row] = blankRow(this.cols)
    }
    else if (mode === 2 || mode === 3) {
      for (let row = 0; row < this.rows; row++) this.grid[row] = blankRow(this.cols)
      this.promptStart = null
      if (mode === 3) {
        this.scrollback = []
        this.scrollbackRowBytes = []
        this.scrollbackBytes = 0
      }
    }
  }

  private eraseLine(mode: number): void {
    const row = this.grid[this.y]!
    const [from, to] = mode === 0 ? [this.x, this.cols] : mode === 1 ? [0, this.x + 1] : [0, this.cols]
    eraseCells(row, from, to)
    if (from === 0 && to === this.cols) delete row.wrapFrom
  }

  private enterAlt(): void {
    if (this.onAltScreen) return
    this.savedMain = { grid: this.grid, x: this.x, y: this.y, wrap: this.pendingWrap, cursor: this.savedCursor, promptStart: this.promptStart }
    this.grid = Array.from({ length: this.rows }, () => blankRow(this.cols))
    this.x = 0
    this.y = 0
    this.pendingWrap = false
    this.savedCursor = null
    this.promptStart = null
  }

  private exitAlt(): void {
    if (!this.savedMain) return
    this.grid = this.savedMain.grid
    this.x = this.savedMain.x
    this.y = this.savedMain.y
    this.pendingWrap = this.savedMain.wrap ?? false
    this.savedCursor = this.savedMain.cursor ?? null
    this.promptStart = this.savedMain.promptStart ?? null
    this.savedMain = null
  }

  private sgr(params: number[]): void {
    // An empty CSI m is CSI 0 m.
    if (params.length === 1 && Number.isNaN(params[0])) params = [0]

    const next = { ...this.style }
    for (let i = 0; i < params.length; i++) {
      const raw = params[i]
      const code = raw === undefined || Number.isNaN(raw) ? 0 : raw
      switch (code) {
        case 0: Object.assign(next, DEFAULT_STYLE); break
        case 1: next.bold = true; break
        case 2: next.dim = true; break
        case 3: next.italic = true; break
        case 4: next.underline = true; break
        case 7: next.inverse = true; break
        case 9: next.strike = true; break
        case 22: next.bold = false; next.dim = false; break
        case 23: next.italic = false; break
        case 24: next.underline = false; break
        case 27: next.inverse = false; break
        case 29: next.strike = false; break
        case 39: next.fg = null; break
        case 49: next.bg = null; break
        case 38:
        case 48: {
          // 38;5;n and 38;2;r;g;b — the parameters belong to this code, so
          // the loop index must advance past what it consumes.
          const isFg = code === 38
          const kind = params[i + 1]
          if (kind === 5) {
            const value = clamp(params[i + 2] ?? 0, 0, 255)
            if (isFg) next.fg = value
            else next.bg = value
            i += 2
          }
          else if (kind === 2) {
            const [r, g, b] = [params[i + 2], params[i + 3], params[i + 4]]
              .map(v => clamp(v === undefined || Number.isNaN(v) ? 0 : v, 0, 255)) as [number, number, number]
            const hex = `#${[r, g, b].map(v => v.toString(16).padStart(2, '0')).join('')}`
            if (isFg) next.fg = hex
            else next.bg = hex
            i += 4
          }
          break
        }
        default:
          if (code >= 30 && code <= 37) next.fg = code - 30
          else if (code >= 90 && code <= 97) next.fg = code - 90 + 8
          else if (code >= 40 && code <= 47) next.bg = code - 40
          else if (code >= 100 && code <= 107) next.bg = code - 100 + 8
        // Anything else (blink, fonts, ideogram attrs) is dropped.
      }
    }
    this.style = Object.freeze(next)
  }

  /** The viewport rows, top to bottom. Live references — do not mutate. */
  viewport(): TerminalRow[] {
    return this.grid
  }

  /** Scrollback + viewport, trailing blank rows dropped. */
  snapshot(keepWrapBoundary = false): TerminalRow[] {
    const all = this.onAltScreen ? this.grid : [...this.scrollback, ...this.grid]
    let end = all.length
    while (end > 0 && (!keepWrapBoundary || all[end - 1]!.wrapFrom === undefined)
      && all[end - 1]!.every(cell => cell.ch === ' ')) end -= 1
    return all.slice(0, end)
  }

  /** Plain text of the snapshot — what `stripAnsi` would have produced, plus layout. */
  toText(): string {
    return this.snapshot()
      .map(row => row.map(cell => cell.ch).join('').replace(/ +$/, ''))
      .join('\n')
  }
}

export type TerminalCheckpoint = ReturnType<Terminal['checkpoint']>

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/**
 * Strip escapes without a grid — for one-line labels and logs where layout
 * (cursor motion, overwrites) cannot matter. Anything that *renders* output
 * should go through the Terminal instead, or `\r` tricks reappear as garbage.
 */
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1B(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)?|[()][\x20-\x7E]|[@-Z\\-_])/g, '')
    .replace(/[\x00-\x08\x0B-\x1F\x7F]/g, '')
}
