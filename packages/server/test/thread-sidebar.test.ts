import type { SessionState, WorkspaceState } from '@buddy/engine'
import { describe, expect, it, test } from 'bun:test'
import { isSectionCollapsed, renderedSidebar, shortAge, sidebarPreferenceFromCookie, sidebarProjects, sidebarSections, threadRowLook } from '../src/sidebar-view'
import { threadSidebarLayout } from '../src/thread-sidebar'

function thread(id: number, state: SessionState['state'], lastTurn?: string): SessionState {
  return { id, workspaceId: 1, state, lastSeq: id, lastActivityAt: Date.UTC(2027, 0, 9) + id, followUps: { entries: [] }, turns: lastTurn ? [{ id, status: lastTurn, prompt: `Thread ${id}` }] : [] } as unknown as SessionState
}

const now = Date.UTC(2027, 0, 10)
const app = { id: 1, path: '/work/app' } as unknown as WorkspaceState

function layoutOf(...threads: SessionState[]) {
  return threadSidebarLayout(1, [app], threads)
}

test('a row knows what its thread needs', () => {
  const rows = new Map(layoutOf(
    thread(1, 'awaiting-approval', 'running'), thread(2, 'awaiting-input', 'running'), thread(3, 'running', 'running'),
    thread(4, 'idle', 'failed'), thread(5, 'failed'), thread(6, 'idle', 'complete'), thread(7, 'idle'),
  ).flatMap(section => section.rows).map(row => [row.id, row]))
  expect([1, 2, 3, 4, 5, 6, 7].map(id => rows.get(id)?.attention)).toEqual(['approval', 'input', 'working', 'failed', 'failed', 'done', ''])
})

describe('the inbox view', () => {
  const seen = { navigation: { readTurnId: 4 } } as Partial<SessionState>
  const layout = layoutOf(
    thread(1, 'awaiting-input', 'running'), thread(2, 'idle', 'complete'), thread(3, 'idle', 'failed'),
    { ...thread(4, 'idle', 'complete'), ...seen }, thread(5, 'running', 'running'),
    { ...thread(6, 'idle', 'complete'), lastActivityAt: Date.UTC(2026, 5, 1) },
  )
  const found = () => Object.fromEntries(sidebarSections(layout, 'inbox').map(section => [section.id, section.rows.map(row => row.id).sort()]))

  it('sorts threads by what they need', () => {
    expect(found()).toMatchObject({ 'needs-1': [1, 3], 'done-1': [2], 'read-1': [4, 6], 'working-1': [5] })
  })

  it('counts a thread that finished before reads were recorded as read', () => {
    expect(layout.flatMap(section => section.rows).find(row => row.id === 6)?.unread).toBe(false)
  })

  it('offers to mark everything done as read', () => {
    expect(sidebarSections(layout, 'inbox').find(section => section.id === 'done-1')?.action?.id).toBe('read-all')
  })
})

describe('the projects view', () => {
  it('keeps a working thread in its project', () => {
    const [project] = sidebarSections(layoutOf(thread(1, 'running', 'running'), thread(2, 'idle', 'complete')), 'projects').filter(section => section.id === 'project-1')
    expect(project).toMatchObject({ label: 'app', workspaceId: 1, action: { href: '/?workspace=1' } })
    expect(project!.rows.map(row => row.id).sort()).toEqual([1, 2])
  })

  it('gives every project its own color while there are enough', () => {
    const projects = [1, 9, 17].map(id => ({ id, path: `/work/p${id}` }) as unknown as WorkspaceState)
    const colors = [...sidebarProjects(threadSidebarLayout(1, projects, [])).values()].map(project => project.color)
    expect(new Set(colors).size).toBe(3)
  })
})

test('a row says the same in words as its icons do', () => {
  const [row] = layoutOf({ ...thread(1, 'awaiting-approval', 'running'), driverKind: 'claude', isolate: true } as unknown as SessionState).flatMap(section => section.rows)
  const look = threadRowLook(row!, 'inbox', { label: 'app', color: 'red' }, now)
  expect(look.description).toBe('Waiting for your approval, app, Claude Code, In its own worktree')
  expect(look.after.map(glyph => glyph.id)).toEqual(['status', 'agent'])
})

test.each([[0, 'now'], [59, 'now'], [60, '1m'], [3600, '1h'], [86_400, '1d'], [7 * 86_400, '1w'], [400 * 86_400, '1y'], [-5, 'now']])('%i seconds is %s', (seconds, text) => {
  expect(shortAge(now - seconds * 1000, now)).toBe(text)
})

describe('the saved view', () => {
  it('comes back from the cookie', () => {
    expect(sidebarPreferenceFromCookie('a=1; buddy_sidebar=projects.settled-1.project-4')).toEqual({ view: 'projects', toggled: ['project-4', 'settled-1'] })
  })

  it('falls back to the inbox and drops what is not a section', () => {
    expect(sidebarPreferenceFromCookie(null)).toEqual({ view: 'inbox', toggled: [] })
    expect(sidebarPreferenceFromCookie('buddy_sidebar=other.<b>.done-1.done-1')).toEqual({ view: 'inbox', toggled: ['done-1'] })
  })

  it('closes put-away sections until they are opened', () => {
    expect(isSectionCollapsed('settled-1', [])).toBe(true)
    expect(isSectionCollapsed('settled-1', ['settled-1'])).toBe(false)
    expect(isSectionCollapsed('done-1', [])).toBe(false)
    expect(renderedSidebar(layoutOf(thread(1, 'idle', 'complete')), { view: 'inbox', toggled: ['done-1'] }, now).find(section => section.id === 'done-1')?.collapsed).toBe(true)
  })
})
