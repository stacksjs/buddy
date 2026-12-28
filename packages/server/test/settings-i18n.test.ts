import { describe, expect, it } from 'bun:test'
import {
  localizedDesktopMenus,
  resolveLocale,
} from '../src/settings-i18n'

describe('localization', () => {
  it('resolves locales and returns localized desktop menus with fallback to English', () => {
    expect(resolveLocale('de-DE')).toBe('de')
    expect(resolveLocale('zh-Hans-CN')).toBe('zh-CN')
    expect(resolveLocale('unknown-XX')).toBe('en')
    expect(localizedDesktopMenus('ja').settings).toBe('設定')
    expect(localizedDesktopMenus('fr').newThread).toBe('Nouveau fil')
  })
})
