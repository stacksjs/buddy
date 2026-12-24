export type ItemKind = 'issue' | 'pull'
export type ItemState = 'open' | 'closed' | 'all'

export interface WorkItem {
  kind: ItemKind
  repository: string
  number: number
  title: string
  state: 'open' | 'closed' | 'merged'
  updatedAt: string
  author: string | null
  bot: boolean
  labels: string[]
}

const excludedAuthors = new Set<string>()

export function workKey(item: WorkItem): string { return `${item.repository}#${item.number}` }

export function diffLines(sign: '+' | '-', text: string): string {
  return text.split('\n').map(line => `${sign} ${line}`).join('\n')
}

/** Where a fix goes, such as `app.ts:12` or `app.ts:12-15`. */
export function fixPlace({ path, line, original }: { path: string, line: number, original: string }): string {
  const lineCount = original.split('\n').length
  return `${fileName(path)}:${lineCount > 1 ? `${line}-${line + lineCount - 1}` : line}`
}

export function fileName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

export function statusLabel(status: string): string {
  return status ? status.charAt(0).toUpperCase() + status.slice(1) : ''
}

export function shortDate(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

export function labelRows(labels: string[]): string[][] {
  const rows: string[][] = []
  for (let index = 0; index < labels.length; index += 3) rows.push(labels.slice(index, index + 3))
  return rows
}

export interface StatusAppearance { text: string, fill: string, icon: string }

export function statusAppearance(status: string): StatusAppearance {
  if (status === 'complete' || status === 'passed' || status === 'open') return { text: 'success', fill: 'successFill', icon: status === 'open' ? 'smallcircle.filled.circle' : 'checkmark.circle.fill' }
  if (status === 'failed') return { text: 'error', fill: 'errorFill', icon: 'xmark.circle.fill' }
  if (status === 'cancelled') return { text: 'muted', fill: 'subtle', icon: 'stop.circle.fill' }
  if (status === 'running') return { text: 'warning', fill: 'warningFill', icon: 'clock' }
  if (status === 'merged') return { text: 'merged', fill: 'mergedFill', icon: 'arrow.triangle.merge' }
  return { text: 'muted', fill: 'subtle', icon: 'circle' }
}

export function workAppearance(item: WorkItem): StatusAppearance {
  if (item.state === 'closed') return item.kind === 'pull'
    ? { text: 'error', fill: 'errorFill', icon: 'arrow.triangle.pull' }
    : { text: 'merged', fill: 'mergedFill', icon: 'checkmark.circle' }
  const appearance = statusAppearance(item.state)
  return item.kind === 'pull' && item.state === 'open' ? { ...appearance, icon: 'arrow.triangle.pull' } : appearance
}

export function gitHubUrl(item: WorkItem): string {
  return `https://github.com/${item.repository}${item.kind === 'pull' ? '/pull/' : '/issues/'}${item.number}`
}

export function visibleItems(
  items: WorkItem[],
  options: {
    kind: ItemKind
    repository?: string
    query: string
    otherAuthors: boolean
    hideBots: boolean
    excludeAuthors?: readonly string[]
  },
): WorkItem[] {
  const query = options.query.trim().toLowerCase()
  const hiddenAuthors = options.excludeAuthors
    ? new Set(options.excludeAuthors.map(author => author.toLowerCase()))
    : excludedAuthors
  return items.filter(item => item.kind === options.kind
    && (!options.repository || item.repository === options.repository)
    && (!options.otherAuthors || !hiddenAuthors.has(item.author?.toLowerCase() ?? ''))
    && (!options.hideBots || !item.bot)
    && (!query || [item.title, item.repository, `#${item.number}`, `@${item.author ?? ''}`, ...item.labels].join(' ').toLowerCase().includes(query)))
}
