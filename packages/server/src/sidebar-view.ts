import type { DriverKind } from '@buddy/contract'
import type { ThreadSidebarLayout, ThreadSidebarRow } from './thread-sidebar'
import { providerNames } from '@buddy/contract'

/**
 * The two ways to look at the same threads: by what they need, or by project.
 *
 * The host sends one layout. Both the first render and the live sidebar arrange
 * it with the functions here, so switching views needs no request and the two
 * cannot disagree about where a thread belongs.
 */
export type SidebarView = 'inbox' | 'projects'

export interface SidebarPreference {
  view: SidebarView
  /** Sections that are not in their usual state: a closed one that is usually open, or the reverse. */
  toggled: string[]
}

interface RowGlyph { id: string, icon?: string, text?: string, color?: string, label?: string }

export interface SidebarViewSection {
  id: string
  label: string
  workspaceId?: number
  icon?: string
  iconColor?: string
  count?: number
  action?: { id: string, label: string, icon: string, href?: string }
  rows: ThreadSidebarRow[]
}

const cookieName = 'buddy_sidebar'
const sectionId = /^[a-z]+-\d+$/u
const MAX_TOGGLED = 80

/** Kept in a cookie so the first paint already has the right view, with the right sections open. */
export function sidebarPreferenceFromCookie(cookie: string | null): SidebarPreference {
  const value = cookie?.split(';').map(part => part.trim()).find(part => part.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1) ?? ''
  const [view, ...toggled] = value.split('.')
  return { view: view === 'projects' ? 'projects' : 'inbox', toggled: [...new Set(toggled.filter(id => sectionId.test(id)))].slice(0, MAX_TOGGLED).sort() }
}

export function writeSidebarPreference(document: Document, { view, toggled }: SidebarPreference): void {
  const value = [view, ...toggled.slice(-MAX_TOGGLED)].join('.')
  const secure = document.location.protocol === 'https:' ? '; Secure' : ''
  try { document.cookie = `${cookieName}=${value}; Path=/; SameSite=Lax; Max-Age=31536000${secure}` }
  catch { /* The view still changes on this page if storage is unavailable. */ }
}

/** Threads someone put away stay closed until they are asked for. */
export function isSectionCollapsed(id: string, toggled: readonly string[]): boolean {
  return /^(?:settled|snoozed)-/u.test(id) !== toggled.includes(id)
}

const agentLooks: Partial<Record<DriverKind, { icon: string, color?: string }>> = {
  claude: { icon: 'i-hugeicons-claude', color: '#d97757' },
  codex: { icon: 'i-hugeicons-chat-gpt' },
  copilot: { icon: 'i-hugeicons-copilot' },
  grok: { icon: 'i-hugeicons-grok-02' },
  antigravity: { icon: 'i-hugeicons-google-gemini' },
  pi: { icon: 'i-hugeicons-pi' },
}

const attentionLooks = {
  approval: { icon: 'i-f7-exclamationmark-shield-fill', color: 'var(--sidebar-approval)', label: 'Waiting for your approval' },
  input: { icon: 'i-f7-question-circle-fill', color: 'var(--sidebar-question)', label: 'Waiting for your answer' },
  working: { icon: 'sidebar-spinner', color: 'var(--sidebar-working)', label: 'Working' },
  failed: { icon: 'i-f7-exclamationmark-circle-fill', color: 'var(--sidebar-failed)', label: 'Last turn failed' },
  done: { icon: 'i-f7-checkmark-circle-fill', color: 'var(--sidebar-done)', label: 'Finished, not read yet' },
} as const

const PROJECT_COLORS = 8

/** A color per project. A project keeps its own unless an earlier one already took it. */
function projectColors(layout: ThreadSidebarLayout): Map<string, string> {
  const taken = new Set<number>()
  const colors = new Map<string, string>()
  for (const { id, workspaceId } of layout) {
    if (!workspaceId) continue
    if (taken.size === PROJECT_COLORS) taken.clear()
    let color = workspaceId % PROJECT_COLORS
    while (taken.has(color)) color = (color + 1) % PROJECT_COLORS
    taken.add(color)
    colors.set(id, `var(--sidebar-project-${color + 1})`)
  }
  return colors
}

const recent = (a: ThreadSidebarRow, b: ThreadSidebarRow) => b.at - a.at
const byRank = (a: ThreadSidebarRow, b: ThreadSidebarRow) => a.rank - b.rank

/** Arrange the host's layout for one view. */
export function sidebarSections(layout: ThreadSidebarLayout, view: SidebarView): SidebarViewSection[] {
  const kind = (id: string) => id.slice(0, id.indexOf('-'))
  const suffix = layout[0]?.id.split('-').at(-1) ?? '0'
  const counted = (section: ThreadSidebarLayout[number]) => ({ id: section.id, label: section.label, count: section.rows.length, rows: section.rows })
  const parked = layout.filter(section => ['snoozed', 'settled'].includes(kind(section.id))).map(counted)
  const pinned = layout.filter(section => kind(section.id) === 'pinned').map(counted)
  const working = layout.find(section => kind(section.id) === 'working')?.rows ?? []
  const groups = layout.filter(section => ['project', 'projectless'].includes(kind(section.id)))

  if (view === 'projects') {
    const colors = projectColors(layout)
    return [...pinned, ...groups.map(({ id, label, workspaceId, rows }) => ({
      id, label,
      // A thread that is working keeps its place in its project.
      rows: [...rows, ...working.filter(row => row.activeSection === id)].sort(byRank),
      ...(workspaceId
        ? { workspaceId, icon: 'i-f7-folder-fill', iconColor: colors.get(id), action: { id: 'compose', label: `New thread in ${label}`, icon: 'i-hugeicons-pencil-edit-02', href: `/?workspace=${workspaceId}` } }
        : {}),
    })), ...parked]
  }

  const open = groups.flatMap(section => section.rows)
  const needs = (row: ThreadSidebarRow) => row.attention === 'approval' || row.attention === 'input' || (row.attention === 'failed' && row.unread)
  const section = (name: string, label: string, rows: ThreadSidebarRow[], action?: SidebarViewSection['action']) =>
    ({ id: `${name}-${suffix}`, label, count: rows.length, rows, ...(action && { action }) })
  return [
    ...pinned,
    section('needs', 'Needs you', open.filter(needs).sort(recent)),
    section('done', 'Done', open.filter(row => !needs(row) && row.unread).sort(recent),
      { id: 'read-all', label: 'Mark all as read', icon: 'i-hugeicons-tick-double-02' }),
    section('read', 'Already read', open.filter(row => !needs(row) && !row.unread).sort(recent)),
    // Something is always happening in these, so the last activity would keep shuffling them.
    section('working', 'Working', [...working].sort(byRank)),
    ...parked,
  ]
}

/** How long ago, short enough for the end of a row. */
export function shortAge(at: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - at) / 60_000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m`
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h`
  const days = Math.floor(minutes / 1440)
  return days < 7 ? `${days}d` : days < 365 ? `${Math.floor(days / 7)}w` : `${Math.floor(days / 365)}y`
}

/** Everything a row draws around its title, and the same in words. */
export function threadRowLook(row: ThreadSidebarRow, view: SidebarView, project: { label: string, color: string } | undefined, now: number) {
  const agent = agentLooks[row.agent] ?? { icon: 'i-hugeicons-ai-brain-01' }
  const agentName = providerNames[row.agent] ?? 'Agent'
  const attention = row.attention && attentionLooks[row.attention]
  const place = row.worktree
    ? { icon: 'i-hugeicons-git-branch', label: 'In its own worktree' }
    : { icon: 'i-hugeicons-laptop', label: 'In the project folder' }
  const issues = row.issues === 1 ? 'Linked issue' : `${row.issues} linked issues`
  const pulls = row.pulls === 1 ? 'Linked pull request' : `${row.pulls} linked pull requests`
  const after: RowGlyph[] = [
    ...(row.issues ? [{ id: 'issue', icon: 'i-hugeicons-record', label: issues }] : []),
    ...(row.pulls ? [{ id: 'pull', icon: 'i-hugeicons-git-pull-request', label: pulls }] : []),
    attention ? { id: 'status', ...attention } : { id: 'age', text: row.at ? shortAge(row.at, now) : '', label: '' },
    { id: 'agent', ...agent, label: agentName },
  ]
  const showsProject = view === 'inbox'
  return {
    icon: showsProject ? project ? 'i-f7-folder-fill' : 'i-hugeicons-message-01' : place.icon,
    iconColor: showsProject ? project?.color ?? '' : '',
    before: showsProject && row.worktree ? [{ id: 'place', ...place }] as RowGlyph[] : [],
    after,
    unread: row.unread,
    description: [attention && attention.label, project?.label, agentName, row.worktree && place.label, row.issues && issues, row.pulls && pulls].filter(Boolean).join(', '),
  }
}

/** The projects of a layout, as the rows show them. */
export function sidebarProjects(layout: ThreadSidebarLayout): Map<string, { label: string, color: string }> {
  const colors = projectColors(layout)
  return new Map(layout.flatMap(({ id, label }) => colors.has(id) ? [[id, { label, color: colors.get(id)! }] as const] : []))
}

/** The sections as `<Sidebar>` takes them, for the first render. */
export function renderedSidebar(layout: ThreadSidebarLayout, { view, toggled }: SidebarPreference, now = Date.now()) {
  const projects = sidebarProjects(layout)
  return sidebarSections(layout, view).map(({ rows, workspaceId, ...section }) => ({
    ...section,
    collapsed: isSectionCollapsed(section.id, toggled),
    items: rows.map(row => ({ id: String(row.id), label: row.title, href: `/s/${row.id}`, ...threadRowLook(row, view, projects.get(row.activeSection), now) })),
  }))
}
