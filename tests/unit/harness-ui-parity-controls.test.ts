import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

describe('Buddy STX workspace and usage parity controls', () => {
  const root = join(import.meta.dir, '../..')

  test('harness-usage.stx wires API cost estimate and Buddy Wrapped summary using native STX', () => {
    const source = readFileSync(join(root, 'resources/views/harness-usage.stx'), 'utf8')
    expect(source).toContain('data-usage-wrapped-toggle')
    expect(source).toContain('data-usage-wrapped-panel')
    expect(source).toContain('data-usage-estimated-cost')
    expect(source).toContain('/api/usage/wrapped?')
    expect(source).not.toContain('—')
  })

  test('harness.stx wires host health warning pill, triage quick-jump, prompt suggestions, MCP popover, Read Aloud, and feedback panel using native STX', () => {
    const source = readFileSync(join(root, 'resources/views/harness.stx'), 'utf8')
    expect(source).toContain('data-host-health-pill')
    expect(source).toContain('data-header-triage')
    expect(source).toContain('data-composer-suggestions')
    expect(source).toContain('data-feedback-trigger')
    expect(source).toContain('data-feedback-panel')
    const menu = readFileSync(join(root, 'resources/partials/harness-thread-actions.stx'), 'utf8')
    expect(menu).toContain('data-thread-capabilities-trigger')
    expect(menu).toContain('data-thread-capabilities-panel')
    expect(readFileSync(join(root, 'resources/partials/harness-server-transcript.stx'), 'utf8')).toContain('data-read-aloud-trigger')
    expect(source).toContain('/api/host/health')
    expect(source).toContain('/api/triage?')
    expect(source).toContain('/api/feedback')
    expect(source).toContain('data-navigation-buddies')
    expect(source).toContain('data-buddies-nav-urgent')
    expect(source).toContain('data-buddies-nav-suggestions')
    expect(source).toContain('/api/buddies/summary')
  })

  test('harness-buddies.stx uses buddies terminology, STX callable signals, 150ms transitions, and zero em-dashes', () => {
    const source = readFileSync(join(root, 'resources/views/harness-buddies.stx'), 'utf8')
    expect(source).toContain('data-buddies-page')
    expect(source).toContain('Buddies Board')
    expect(source).toContain('data-filter-lane="urgent"')
    expect(source).toContain('data-filter-lane="active"')
    expect(source).toContain('data-filter-lane="cli"')
    expect(source).toContain('data-filter-lane="done"')
    expect(source).toContain('data-run-suggestion="true"')
    expect(source).toContain('data-open-suggest-form="true"')
    expect(source).toContain('data-dismiss-suggestion="true"')
    expect(source).toContain('data-sync-github="true"')
    expect(source).toContain('data-rules-drawer="true"')
    expect(source).toContain('data-workday-modal="true"')
    expect(source).toContain('data-overseer-sidebar="true"')
    expect(source).toContain('duration-150 ease-in-out transition-colors')
    expect(source).toContain('prefers-reduced-motion: reduce')
    expect(source).not.toContain('—')
    expect(source).not.toContain('–')

    const clientScriptMatch = /<script client>([\s\S]*?)<\/script>/u.exec(source)
    expect(clientScriptMatch).not.toBeNull()
    const clientScript = clientScriptMatch?.[1] ?? ''
    expect(clientScript).not.toMatch(/\bvar\s+/u)
    expect(clientScript).not.toContain('document.')
    expect(clientScript).not.toContain('window.')
  })
})
