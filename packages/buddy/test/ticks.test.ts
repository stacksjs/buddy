import { describe, expect, it } from 'bun:test'
import { clearTouchSelections, parseTouchSelections } from '../src/agent/tasks'
import { newlyTicked } from '../src/commands'
import { parseQuickSelection } from '../src/issues'

const parse = (body: string): string[] => parseQuickSelection(body).actions
const box = (isTicked: boolean, action: string): string => `- [${isTicked ? 'x' : ' '}] <!-- quick-action=${action} -->${action}`
const edited = (from: string | undefined, body: string) => ({
  action: 'edited',
  changes: from === undefined ? { title: { from: 'Old title' } } : { body: { from } },
  issue: { body },
})

/**
 * Anyone can tick boxes in their own issue. Buddy looked at every ticked box
 * and at who edited last, so a maintainer fixing a typo started the build an
 * outsider had asked for.
 */
describe('newlyTicked', () => {
  it('success case - a box this edit ticked counts', () => {
    expect(newlyTicked(edited(box(false, 'build'), box(true, 'build')), 'issue', parse)).toEqual(['build'])
  })

  it('failure case - a box that was ticked before does not', () => {
    const before = `Typo\n${box(true, 'build')}`

    expect(newlyTicked(edited(before, before.replace('Typo', 'Fixed')), 'issue', parse)).toEqual([])
  })

  it('edge case - only the new one of two ticked boxes counts', () => {
    const before = `${box(true, 'build')}\n${box(false, 'plan')}`

    expect(newlyTicked(edited(before, `${box(true, 'build')}\n${box(true, 'plan')}`), 'issue', parse)).toEqual(['plan'])
  })

  it('edge case - editing the title ticks nothing', () => {
    expect(newlyTicked(edited(undefined, box(true, 'build')), 'issue', parse)).toEqual([])
  })

  it('success case - whoever opens an issue ticked what it opens with', () => {
    expect(newlyTicked({ action: 'opened', issue: { body: box(true, 'plan') } }, 'issue', parse)).toEqual(['plan'])
  })

  it('edge case - an event about something else decides nothing', () => {
    expect(newlyTicked({ action: 'workflow_dispatch' }, 'issue', parse)).toBeNull()
    expect(newlyTicked(undefined, 'pull_request', parse)).toBeNull()
  })
})

describe('clearTouchSelections', () => {
  it('success case - unticks touches and nothing else', () => {
    const body = ' - [x] <!-- buddy:touch=unit-tests -->Tests\n - [x] My own task'
    const cleared = clearTouchSelections(body)

    expect(parseTouchSelections(cleared)).toEqual([])
    expect(cleared).toContain('- [x] My own task')
  })
})
