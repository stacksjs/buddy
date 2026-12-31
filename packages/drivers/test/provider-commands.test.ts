import { describe, expect, it } from 'bun:test'
import { providerCommands } from '../src/provider-commands'

describe('agent commands', () => {
  it('keeps what can be typed back, once each, on one short line', () => {
    expect(providerCommands('/', [
      { name: '/review', description: 'Check the\n  current changes', argumentHint: '<branch>' },
      { name: 'review', description: 'A second copy' },
      { name: 'two words' }, { name: '' }, { name: 7 }, null,
      { name: 'plugin:deploy', description: 'x'.repeat(400) },
    ])).toEqual([
      { prefix: '/', name: 'review', description: 'Check the current changes', argumentHint: '<branch>' },
      { prefix: '/', name: 'plugin:deploy', description: 'x'.repeat(237) + '...' },
    ])
    expect(providerCommands('$', undefined)).toEqual([])
  })
})
