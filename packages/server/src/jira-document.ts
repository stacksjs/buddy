/**
 * Jira Cloud's rich text (Atlassian Document Format) to and from the Markdown
 * people edit in Harness. Reading keeps what Markdown can say and names the
 * rest. Writing makes only nodes Jira's schema accepts where Markdown put them,
 * because Jira refuses a whole document over one bad node.
 *
 * Adapted from T3 Code pull request #38003 (MIT).
 */
import type { Token } from 'markdown-it'
import MarkdownIt from 'markdown-it'

type Mark = { type: string, attrs?: Record<string, unknown> }
export interface JiraNode {
  type: string
  text?: string
  attrs?: Record<string, unknown>
  marks?: Mark[]
  content?: JiraNode[]
}

const isNode = (value: unknown): value is JiraNode => typeof value === 'object' && value !== null && typeof (value as JiraNode).type === 'string'
const children = (node: JiraNode): JiraNode[] => Array.isArray(node.content) ? node.content.filter(isNode) : []
const attr = (node: JiraNode, key: string) => {
  const value = node.attrs?.[key]
  return typeof value === 'string' && value ? value : null
}

/** Literal characters Markdown would read as syntax. `_` inside a word is inert. */
const escape = (text: string) => text.replace(/[\\`*~[\]<&]|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, '\\$&')
/** Line openers that would turn a paragraph into a heading, quote, list or underline. */
const escapeLineStarts = (text: string) => text.replace(/^([ \t]*)([#>+=-])/gmu, '$1\\$2').replace(/^([ \t]*\d+)([.)])/gmu, '$1\\$2')
/** A run of backticks longer than any inside, so code cannot close its own fence. */
const fence = (code: string, least: number) => '`'.repeat(Math.max(least, ...(code.match(/`+/gu) ?? []).map(run => run.length + 1)))

function codeSpan(code: string) {
  const pad = /^`|`$|^ .*[^ ].* $/su.test(code) ? ' ' : ''
  const ticks = fence(code, 1)
  return ticks + pad + code + pad + ticks
}

const attachment = '_(attachment, open in Jira to view)_'
/** An address the Markdown reader turns back into the same link by itself. */
const bareAddress = /^https?:\/\/[^\s<>()[\]*_~`\\|&]*[a-z\d/]$/iu

function linked(text: string, raw: string, marks: Mark[]) {
  const href = marks.find(mark => mark.type === 'link')?.attrs?.href
  if (typeof href !== 'string') return text
  if (raw === href && marks.length === 1 && bareAddress.test(href)) return href
  return '[' + text + '](' + (/\s/u.test(href) ? '<' + href.replace(/[\\<>]/gu, '\\$&') + '>' : href.replace(/[\\()]/gu, '\\$&')) + ')'
}

function inline(node: JiraNode): string {
  switch (node.type) {
    case 'text': {
      const marks = node.marks ?? []
      const raw = node.text ?? ''
      if (marks.some(mark => mark.type === 'code')) return linked(codeSpan(raw), '', marks)
      // A delimiter beside a space does not close, so edge spaces stay outside the marks.
      const [, before = '', core = '', after = ''] = /^(\s*)(.*?)(\s*)$/su.exec(raw) ?? []
      if (!core) return raw
      let text = escape(core)
      for (const mark of marks) {
        if (mark.type === 'strong') text = '**' + text + '**'
        else if (mark.type === 'em') text = '*' + text + '*'
        else if (mark.type === 'strike') text = '~~' + text + '~~'
      }
      return before + linked(text, core, marks) + after
    }
    case 'mention': return attr(node, 'text') ?? '@someone'
    case 'emoji': return attr(node, 'text') ?? attr(node, 'shortName') ?? ''
    case 'inlineCard': return attr(node, 'url') ?? ''
    case 'status': return attr(node, 'text') ?? ''
    case 'date': {
      const at = Number(node.attrs?.timestamp)
      return Number.isFinite(at) && Math.abs(at) < 8e15 ? new Date(at).toISOString().slice(0, 10) : ''
    }
    case 'mediaInline': return attachment
    default: return inlines(node)
  }
}

function inlines(node: JiraNode): string {
  const nodes = children(node)
  // A lone line break is a line break here too. Repeated ones need the explicit
  // form, or the empty line between them would start a new paragraph.
  return nodes.map((item, index) => item.type !== 'hardBreak' ? inline(item)
    : !index || index === nodes.length - 1 || nodes[index - 1]!.type === 'hardBreak' || nodes[index + 1]!.type === 'hardBreak' ? '\\\n' : '\n').join('')
}

const indent = (text: string, prefix: string) => text.split('\n').map(line => line ? prefix + line : prefix.trimEnd()).join('\n')

function list(node: JiraNode, marker: (index: number) => string) {
  return children(node).map((item, index) => {
    const lead = marker(index)
    const body = children(item).map((child, at, all) => {
      const next = all[at + 1]
      if (!next) return block(child)
      // Without a blank line, Markdown joins these to the paragraph before.
      const loose = next.type === 'paragraph' || (next.type === 'orderedList' && (Number(next.attrs?.order) || 1) !== 1)
      return block(child) + (loose ? '\n\n' : '\n')
    }).join('')
    return lead + indent(body, ' '.repeat(lead.length)).slice(lead.length)
  }).join('\n')
}

const oneLine = (text: string) => text.replaceAll('\\\n', ' ').replaceAll('\n', ' ')

function table(node: JiraNode) {
  const rows = children(node).map(row => children(row).map(cell => oneLine(blocks(children(cell), ' ')).replaceAll('|', '\\|')))
  // Merged cells leave rows of different lengths. The widest one sets the columns.
  const width = Math.max(0, ...rows.map(row => row.length))
  const [head, ...rest] = rows
  if (!head || !width) return ''
  const line = (cells: string[]) => '| ' + [...cells, ...Array<string>(width - cells.length).fill('')].join(' | ') + ' |'
  return [line(head), line(Array<string>(width).fill('---')), ...rest.map(line)].join('\n')
}

function block(node: JiraNode): string {
  switch (node.type) {
    case 'paragraph': return escapeLineStarts(inlines(node))
    case 'heading': return '#'.repeat(Math.min(6, Math.max(1, Number(node.attrs?.level) || 1))) + ' ' + oneLine(inlines(node)).replace(/#+$/u, '\\$&')
    case 'bulletList': return list(node, () => '- ')
    case 'orderedList': return list(node, index => (Number(node.attrs?.order) || 1) + index + '. ')
    case 'taskList': return children(node).map(item => '- [' + (item.attrs?.state === 'DONE' ? 'x' : ' ') + '] ' + inlines(item)).join('\n')
    case 'codeBlock': {
      const code = children(node).map(child => child.text ?? '').join('')
      const ticks = fence(code, 3)
      return ticks + (attr(node, 'language') ?? '') + '\n' + code + '\n' + ticks
    }
    case 'blockquote':
    case 'panel': return indent(blocks(children(node)), '> ')
    case 'rule': return '---'
    case 'expand':
    case 'nestedExpand': {
      const title = attr(node, 'title')
      return [...(title ? ['**' + title + '**'] : []), blocks(children(node))].join('\n\n')
    }
    case 'table': return table(node)
    case 'mediaSingle':
    case 'mediaGroup': return attachment
    case 'blockCard':
    case 'embedCard': return attr(node, 'url') ?? ''
    default: return node.content ? blocks(children(node)) : inline(node)
  }
}

function blocks(nodes: JiraNode[], separator = '\n\n') {
  return nodes.map(block).filter(Boolean).join(separator)
}

/** Markdown for a description or comment. Jira sends null for no text. */
export function jiraMarkdown(document: unknown): string {
  return typeof document === 'string' ? document : isNode(document) ? blocks(children(document)) : ''
}

const unwritable = new Set(['media', 'mediaSingle', 'mediaGroup', 'mediaInline', 'extension', 'bodiedExtension', 'inlineExtension',
  'layoutSection', 'decisionList', 'mention', 'emoji', 'status', 'date', 'expand', 'nestedExpand', 'panel', 'inlineCard', 'blockCard', 'embedCard'])
const writableMarks = new Set(['link', 'code', 'strong', 'em', 'strike'])

/** Whether saving the Markdown back would lose something that is in Jira now. */
export function losesFormatting(document: unknown): boolean {
  if (!isNode(document)) return false
  const nodes = children(document)
  const cell = document.type === 'tableCell' || document.type === 'tableHeader'
  return unwritable.has(document.type)
    || Number(document.attrs?.colspan ?? 1) > 1 || Number(document.attrs?.rowspan ?? 1) > 1
    // A Markdown table always has headers in its first row and nowhere else.
    || (document.type === 'table' && nodes.some((row, index) => children(row).some(item => item.type !== (index ? 'tableCell' : 'tableHeader'))))
    // A cell is written back as one paragraph on one line, and a heading as one line.
    || (cell && (nodes.length > 1 || nodes.some(item => item.type !== 'paragraph' || children(item).some(leaf => leaf.type === 'hardBreak'))))
    || (document.type === 'heading' && nodes.some(item => item.type === 'hardBreak'))
    // A checklist is written back flat.
    || (document.type === 'taskList' && nodes.some(item => item.type === 'taskList'))
    || (document.marks ?? []).some(mark => !writableMarks.has(mark.type))
    || nodes.some(losesFormatting)
}

const markdown = new MarkdownIt({ html: false, breaks: true, linkify: true })

/** Jira takes one mark of each kind, and code beside nothing but a link. */
function textNode(value: string, marks: Mark[]): JiraNode[] {
  if (!value) return []
  const code = marks.some(mark => mark.type === 'code')
  const kept = marks.filter((mark, index) => marks.findIndex(other => other.type === mark.type) === index
    && (!code || mark.type === 'code' || mark.type === 'link'))
  return [{ type: 'text', text: value, ...(kept.length ? { marks: kept } : {}) }]
}

const markOf: Record<string, string> = { strong: 'strong', em: 'em', s: 'strike', link: 'link' }

function inlineNodes(tokens: Token[]): JiraNode[] {
  const nodes: JiraNode[] = []
  const marks: Mark[] = []
  for (const token of tokens) {
    const mark = markOf[token.type.replace(/_(?:open|close)$/u, '')]
    if (mark && token.nesting === 1) marks.push(mark === 'link' ? { type: mark, attrs: { href: token.attrGet('href') ?? '' } } : { type: mark })
    else if (mark && token.nesting === -1) marks.splice(marks.findLastIndex(item => item.type === mark), 1)
    else if (token.type === 'softbreak' || token.type === 'hardbreak') nodes.push({ type: 'hardBreak' })
    else if (token.type === 'code_inline') nodes.push(...textNode(token.content, [...marks, { type: 'code' }]))
    else if (token.type === 'image') {
      const href = String(token.attrGet('src') ?? '')
      nodes.push(...textNode(token.content || href, [...marks, { type: 'link', attrs: { href } }]))
    }
    else nodes.push(...textNode(token.content, marks))
  }
  return nodes
}

type Branch = { token: Token, inline: JiraNode[], children: Branch[] }

/** markdown-it answers with a flat list of opening and closing tokens. */
function tree(tokens: Token[]): Branch[] {
  const root: Branch[] = []
  const open: Branch[] = []
  for (const token of tokens) {
    const parent = open.at(-1)
    if (token.nesting === -1) open.pop()
    else if (token.type === 'inline') parent?.inline.push(...inlineNodes(token.children ?? []))
    else {
      const branch = { token, inline: [], children: [] }
      ;(parent?.children ?? root).push(branch)
      if (token.nesting === 1) open.push(branch)
    }
  }
  return root
}

const paragraph = (branch: Branch): JiraNode => ({ type: 'paragraph', content: branch.inline })

/** The box at the start of a list item, and the item without it. */
function checkbox(item: Branch) {
  const [first] = item.children
  const lead = first?.token.type === 'paragraph_open' ? first.inline[0] : undefined
  const box = lead?.type === 'text' && !lead.marks ? /^\[([ x])\] +/iu.exec(lead.text ?? '') : null
  return box ? { done: box[1] !== ' ', content: [...textNode(lead!.text!.slice(box[0].length), []), ...first!.inline.slice(1)] } : null
}

/** `nested` is inside a list item or quote, where Jira takes only text, lists and code. */
function documentNodes(branch: Branch, nested: boolean): JiraNode[] {
  const { token } = branch
  switch (token.type) {
    case 'paragraph_open': return [paragraph(branch)]
    case 'heading_open': return nested ? [paragraph(branch)] : [{ type: 'heading', attrs: { level: Number(token.tag.slice(1)) }, content: branch.inline }]
    case 'fence':
    case 'code_block': {
      const language = token.info.trim().split(/\s/u)[0]
      return [{ type: 'codeBlock', ...(language ? { attrs: { language } } : {}), content: textNode(token.content.replace(/\n$/u, ''), []) }]
    }
    case 'hr': return nested ? [] : [{ type: 'rule' }]
    case 'blockquote_open': {
      const content = branch.children.flatMap(child => documentNodes(child, true))
      return nested ? content : content.length ? [{ type: 'blockquote', content }] : []
    }
    case 'bullet_list_open':
    case 'ordered_list_open': {
      const ordered = token.type === 'ordered_list_open'
      const boxes = branch.children.map(checkbox)
      if (!nested && !ordered && boxes.every(box => box) && branch.children.every(item => item.children.length === 1)) {
        // Jira asks for an id on each task that is unique in the document.
        const at = 'task-' + token.map?.[0]
        return [{ type: 'taskList', attrs: { localId: at }, content: boxes.map((box, index) => ({
          type: 'taskItem', attrs: { localId: at + '-' + index, state: box!.done ? 'DONE' : 'TODO' }, content: box!.content,
        })) }]
      }
      const start = Number(token.attrGet('start') ?? 1) || 1
      return [{ type: ordered ? 'orderedList' : 'bulletList', ...(ordered && start !== 1 ? { attrs: { order: start } } : {}),
        content: branch.children.map((item) => {
          const content = item.children.flatMap(child => documentNodes(child, true))
          return { type: 'listItem', content: content[0]?.type === 'paragraph' ? content : [{ type: 'paragraph', content: [] }, ...content] }
        }) }]
    }
    case 'table_open': {
      const rows = branch.children.flatMap(section => section.children).map((row, index) => ({
        type: 'tableRow', content: row.children.map(cell => ({ type: index ? 'tableCell' : 'tableHeader', content: [paragraph(cell)] })),
      }))
      return nested ? rows.flatMap(row => row.content.flatMap(cell => cell.content)) : [{ type: 'table', content: rows }]
    }
    default: return branch.children.flatMap(child => documentNodes(child, nested))
  }
}

export function jiraDocument(text: string): JiraNode & { version: 1 } {
  return { version: 1, type: 'doc', content: tree(markdown.parse(text, {})).flatMap(branch => documentNodes(branch, false)) }
}
