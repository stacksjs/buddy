/** A reply's Markdown as rows a native list can draw. */

export interface Span {
  text: string
  fontWeight?: '600'
  fontStyle?: 'italic'
  fontFamily?: 'monospace'
  href?: string
}

export interface ReplyBlock {
  kind: 'text' | 'heading' | 'item' | 'quote' | 'code' | 'rule'
  /** The words alone, for a host that draws one style. */
  text: string
  spans: Span[]
  /** `1.`, `•`, or a checkbox, for an item. */
  marker?: string
  depth?: number
  language?: string
}

const inline = /(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)|\*\*([^\s*](?:[\s\S]*?[^\s*])?)\*\*|(?<!\w)__([^\s_](?:[\s\S]*?[^\s_])?)__(?!\w)|(?<![\w*])\*([^\s*](?:[^*]*[^\s*])?)\*(?![\w*])|(?<!\w)_([^\s_](?:[^_]*[^\s_])?)_(?!\w)|!?\[([^\]]*)\]\(<?([^)\s>]+)>?(?:\s+"[^"]*")?\)|(https?:\/\/[^\s<>()[\]]+[^\s<>()[\].,;:!?'"])/u

export function inlineSpans(source: string, style: Omit<Span, 'text'> = {}): Span[] {
  const spans: Span[] = []
  const plain = (text: string) => { if (text) spans.push({ ...style, text: text.replace(/\\([\\`*_{}[\]()#+.!|<>~-])/gu, '$1') }) }
  let rest = source
  for (let match = inline.exec(rest); match; match = inline.exec(rest)) {
    // An escaped mark is a character, not the start of a style.
    if (rest[match.index - 1] === '\\') {
      plain(rest.slice(0, match.index + 1))
      rest = rest.slice(match.index + 1)
      continue
    }
    plain(rest.slice(0, match.index))
    const [, , code, bold, underBold, italic, underItalic, label, target, url] = match
    if (code !== undefined) spans.push({ ...style, text: /^ .*\S.* $/su.test(code) ? code.slice(1, -1) : code, fontFamily: 'monospace' })
    else if (bold ?? underBold) spans.push(...inlineSpans((bold ?? underBold)!, { ...style, fontWeight: '600' }))
    else if (italic ?? underItalic) spans.push(...inlineSpans((italic ?? underItalic)!, { ...style, fontStyle: 'italic' }))
    else if (url) spans.push({ ...style, text: url, href: url })
    // Only a web address can be opened from the phone. A file is on the computer.
    else spans.push(...inlineSpans(label || target!, { ...style, ...(/^https?:\/\//iu.test(target!) && { href: target! }) }))
    rest = rest.slice(match.index + match[0].length)
  }
  plain(rest)
  return spans
}

const block = (kind: ReplyBlock['kind'], source: string, extra: Partial<ReplyBlock> = {}): ReplyBlock => {
  const spans = inlineSpans(source)
  return { kind, spans, text: spans.map(span => span.text).join(''), ...extra }
}
const verbatim = (text: string, language = ''): ReplyBlock => ({ kind: 'code', text, spans: [{ text, fontFamily: 'monospace' }], ...(language && { language }) })

/** Lines a table up, since a phone has no room for its borders. */
function table(rows: string[]): ReplyBlock {
  const cells = rows.map(row => row.trim().replace(/^\||\|$/gu, '').split(/(?<!\\)\|/u).map(cell => inlineSpans(cell.trim()).map(span => span.text).join('')))
  const kept = cells.filter((_, index) => index !== 1)
  const widths = kept.reduce<number[]>((all, row) => row.map((cell, index) => Math.max(all[index] ?? 0, cell.length)), [])
  return verbatim(kept.map(row => row.map((cell, index) => index === row.length - 1 ? cell : cell.padEnd(widths[index] ?? 0)).join('  ')).join('\n'))
}

export function replyBlocks(source: string): ReplyBlock[] {
  const blocks: ReplyBlock[] = []
  const lines = source.replace(/\r\n?/gu, '\n').split('\n')
  let words: string[] = []
  const flush = () => {
    if (words.length) blocks.push(block('text', words.join('\n')))
    words = []
  }
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!
    const fence = /^(\s*)(`{3,}|~{3,})\s*([\w+#.-]*)[^`]*$/u.exec(line)
    if (fence) {
      flush()
      const held: string[] = []
      const close = new RegExp(`^\\s*${fence[2]![0]}{${fence[2]!.length},}\\s*$`, 'u')
      // An unfinished block is still being written.
      while (++index < lines.length && !close.test(lines[index]!)) held.push(lines[index]!.startsWith(fence[1]!) ? lines[index]!.slice(fence[1]!.length) : lines[index]!)
      blocks.push(verbatim(held.join('\n'), fence[3]))
      continue
    }
    if (!line.trim()) { flush(); continue }
    if (line.includes('|') && /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/u.test(lines[index + 1] ?? '') && lines[index + 1]!.includes('|')) {
      flush()
      const rows = [line]
      while (index + 1 < lines.length && lines[index + 1]!.includes('|')) rows.push(lines[++index]!)
      blocks.push(table(rows))
      continue
    }
    const heading = /^\s{0,3}#{1,6}\s+(.+?)\s*#*$/u.exec(line)
    if (heading) { flush(); blocks.push(block('heading', heading[1]!)); continue }
    if (/^\s{0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/u.test(line)) { flush(); blocks.push({ kind: 'rule', text: '', spans: [] }); continue }
    const item = /^(\s*)(?:[-*+]|(\d{1,9})[.)])\s+(?:\[([ x])\]\s+)?(.*)$/iu.exec(line)
    if (item) {
      flush()
      const held = [item[4]!]
      while (index + 1 < lines.length && /^\s{2,}\S/u.test(lines[index + 1]!) && !/^\s*(?:[-*+]|\d{1,9}[.)])\s|^\s*(?:`{3}|~{3})/u.test(lines[index + 1]!)) held.push(lines[++index]!.trim())
      blocks.push(block('item', held.join('\n'), {
        depth: Math.min(3, Math.floor(item[1]!.replace(/\t/gu, '  ').length / 2)),
        marker: item[3] === undefined ? item[2] ? `${item[2]}.` : '•' : item[3] === ' ' ? '☐' : '☑',
      }))
      continue
    }
    if (/^\s{0,3}>/u.test(line)) {
      flush()
      const held = [line]
      while (index + 1 < lines.length && /^\s{0,3}>/u.test(lines[index + 1]!)) held.push(lines[++index]!)
      blocks.push(block('quote', held.map(row => row.replace(/^\s{0,3}>\s?/u, '')).join('\n')))
      continue
    }
    words.push(line.trim())
  }
  flush()
  return blocks
}
