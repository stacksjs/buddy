import { describe, expect, test } from 'bun:test'
import { isTestChangedFile } from '../src/browser-diff'
import { chordFromEvent } from '../src/keybindings'
import { cloneRemote } from '../src/project-clone-url'
import { trimTerminalHistoryRows } from '../src/terminal-history'
import { isValidDeliveryFilter, matchesScheduledTaskFilter, readScheduledTaskFields } from '../src/workflows/scheduled-tasks'

describe('T3 Code v0.1.19 targeted parity fixes', () => {
  test('classifies F# test files in diffs (#66158)', () => {
    expect(isTestChangedFile('src/OrderTests.fs')).toBe(true)
    expect(isTestChangedFile('src/Order.Tests.fs')).toBe(true)
    expect(isTestChangedFile('src/OrderSpec.fs')).toBe(true)
    expect(isTestChangedFile('scripts/SmokeTests.fsx')).toBe(true)
    expect(isTestChangedFile('src/Order.fs')).toBe(false)
  })

  test('clones GitHub non-root page URLs and Bitbucket downloads URLs (#66157, #66227)', () => {
    expect(cloneRemote('https://github.com/stacksjs/harness/labels')).toEqual({
      remote: 'https://github.com/stacksjs/harness.git',
      directory: 'harness',
    })
    expect(cloneRemote('https://github.com/stacksjs/harness/labels/bug?sort=updated')).toEqual({
      remote: 'https://github.com/stacksjs/harness.git',
      directory: 'harness',
    })
    expect(cloneRemote('https://github.com/stacksjs/harness/milestones/1')).toEqual({
      remote: 'https://github.com/stacksjs/harness.git',
      directory: 'harness',
    })
    expect(cloneRemote('https://github.com/stacksjs/harness/security/advisories')).toEqual({
      remote: 'https://github.com/stacksjs/harness.git',
      directory: 'harness',
    })
    expect(cloneRemote('https://github.com/stacksjs/harness/insights')).toEqual({
      remote: 'https://github.com/stacksjs/harness.git',
      directory: 'harness',
    })
    expect(cloneRemote('https://bitbucket.org/acme/widget/downloads/?tab=tags')).toEqual({
      remote: 'https://bitbucket.org/acme/widget.git',
      directory: 'widget',
    })
    expect(cloneRemote('https://bitbucket.org/acme/widget/src/main/README.md')).toEqual({
      remote: 'https://bitbucket.org/acme/widget.git',
      directory: 'widget',
    })
    // Still rejects embedded credentials.
    expect(() => cloneRemote('https://user:pass@github.com/stacksjs/harness/labels')).toThrow()
  })

  test('rejects empty or trailing dot segments in webhook delivery filters (#61565)', () => {
    expect(isValidDeliveryFilter('body.action=opened')).toBe(true)
    expect(isValidDeliveryFilter('x-github-event=push')).toBe(true)
    expect(isValidDeliveryFilter('push')).toBe(true)
    expect(isValidDeliveryFilter('body..action=opened')).toBe(false)
    expect(isValidDeliveryFilter('.action=opened')).toBe(false)
    expect(isValidDeliveryFilter('body.action.=opened')).toBe(false)
    expect(isValidDeliveryFilter('=opened')).toBe(false)

    expect(readScheduledTaskFields({
      title: 'Deploy hook',
      prompt: 'Check deploy',
      deliveryFilter: 'body.action.=opened',
    })).toEqual({ error: 'delivery-filter' })

    expect(matchesScheduledTaskFilter('body.pull_request.action=opened', {}, { pull_request: { action: 'opened' } })).toBe(true)
    expect(matchesScheduledTaskFilter('body.pull_request.action=closed', {}, { pull_request: { action: 'opened' } })).toBe(false)
    expect(matchesScheduledTaskFilter('body.pull_request.=opened', {}, { pull_request: { action: 'opened' } })).toBe(false)
  })

  test('maps macOS US Option and Option+Shift glyphs when event.code is unavailable (#61567)', () => {
    const optShiftF = chordFromEvent({
      key: 'Ï',
      code: '',
      metaKey: false,
      ctrlKey: false,
      altKey: true,
      shiftKey: true,
    } as KeyboardEvent)
    expect(optShiftF).toEqual({ key: 'F', mod: false, ctrl: false, alt: true, shift: true })

    const optShiftW = chordFromEvent({
      key: '„',
      code: '',
      metaKey: false,
      ctrlKey: false,
      altKey: true,
      shiftKey: true,
    } as KeyboardEvent)
    expect(optShiftW).toEqual({ key: 'W', mod: false, ctrl: false, alt: true, shift: true })
  })

  test('trims oversized terminal scrollback rows within byte budget (#66162)', () => {
    const rows = Array.from({ length: 100 }, (_, i) => `row-${i}-${'x'.repeat(40)}`)
    const serialized = JSON.stringify(rows)
    const trimmed = trimTerminalHistoryRows(serialized, 600)
    expect(Buffer.byteLength(trimmed, 'utf8')).toBeLessThanOrEqual(600)
    const kept = JSON.parse(trimmed) as string[]
    expect(kept.length).toBeGreaterThan(0)
    expect(kept.at(-1)).toBe(rows.at(-1))
  })
})
