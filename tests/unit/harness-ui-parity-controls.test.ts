import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

describe('Harness STX workspace and usage parity controls', () => {
  const root = join(import.meta.dir, '../..')

  test('harness-usage.stx wires API cost estimate and Harness Wrapped summary using native STX', () => {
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
    expect(source).toContain('/api/composer/suggestions')
    expect(source).toContain('/api/feedback')
  })
})
