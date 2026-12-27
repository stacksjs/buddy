import { describe, expect, test } from 'bun:test'
import { translateUi, uiCatalogFor } from '../src/i18n-catalog'
import { aggregateProjectRepositories } from '../src/subagents-and-multirepo'

describe('8-locale UI catalog and multi-repo summary', () => {
  test('resolves UI strings across locales with parameter interpolation (#41463)', () => {
    expect(translateUi('ja', 'nav.newThread')).toBe('新規スレッド')
    expect(translateUi('es-MX', 'usage.estimatedValue', { value: '$4.20' })).toBe('Valor API est.: $4.20')
    expect(uiCatalogFor('fr').strings['nav.triage']).toBe('Triage')
    expect(uiCatalogFor('unknown').locale).toBe('en')
    expect(uiCatalogFor('de')).toMatchObject({ locale: 'de', strings: { 'nav.settings': 'Einstellungen' } })
  })

  test('aggregates multi-repo projects (#35925)', () => {
    const multi = aggregateProjectRepositories([
      { name: 'api', path: '/repo/api', branch: 'feat/v2', dirtyFiles: 2, ahead: 1, behind: 0 },
      { name: 'web', path: '/repo/web', branch: 'feat/v2', dirtyFiles: 0, ahead: 0, behind: 0 },
    ])
    expect(multi.overallStatus).toBe('dirty')
    expect(multi.branchesAligned).toBe(true)
    expect(multi.totalDirtyFiles).toBe(2)
  })
})
