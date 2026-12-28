import { describe, expect, test } from 'bun:test'
import { translateUi, uiCatalogFor } from '../src/i18n-catalog'

describe('8-locale UI catalog', () => {
  test('resolves UI strings across locales with parameter interpolation (#41463)', () => {
    expect(translateUi('ja', 'nav.newThread')).toBe('新規スレッド')
    expect(translateUi('es-MX', 'usage.estimatedValue', { value: '$4.20' })).toBe('Valor API est.: $4.20')
    expect(uiCatalogFor('fr').strings['nav.triage']).toBe('Triage')
    expect(uiCatalogFor('unknown').locale).toBe('en')
    expect(uiCatalogFor('de')).toMatchObject({ locale: 'de', strings: { 'nav.settings': 'Einstellungen' } })
  })
})
