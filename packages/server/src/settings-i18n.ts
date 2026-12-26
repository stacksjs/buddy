/**
 * Scoped settings (environment/host/profile/project), localization catalogs
 * (including desktop menu strings), and safe settings export/import with
 * invalid-preference recovery.
 */

export const SUPPORTED_LOCALES = ['en', 'de', 'es', 'fr', 'ja', 'ko', 'zh-CN'] as const
export type HarnessLocale = typeof SUPPORTED_LOCALES[number]

export interface DesktopMenuCatalog {
  appAbout: string
  settings: string
  newThread: string
  searchThreads: string
  toggleSidebar: string
  openLocalEnvironment: string
  quit: string
}

const DESKTOP_MENUS: Record<HarnessLocale, DesktopMenuCatalog> = {
  en: {
    appAbout: 'About Harness',
    settings: 'Settings',
    newThread: 'New Thread',
    searchThreads: 'Search Threads',
    toggleSidebar: 'Toggle Sidebar',
    openLocalEnvironment: 'Open Local Environment',
    quit: 'Quit Harness',
  },
  de: {
    appAbout: 'Über Harness',
    settings: 'Einstellungen',
    newThread: 'Neuer Thread',
    searchThreads: 'Threads suchen',
    toggleSidebar: 'Seitenleiste umschalten',
    openLocalEnvironment: 'Lokale Umgebung öffnen',
    quit: 'Harness beenden',
  },
  es: {
    appAbout: 'Acerca de Harness',
    settings: 'Ajustes',
    newThread: 'Nuevo hilo',
    searchThreads: 'Buscar hilos',
    toggleSidebar: 'Alternar barra lateral',
    openLocalEnvironment: 'Abrir entorno local',
    quit: 'Salir de Harness',
  },
  fr: {
    appAbout: 'À propos de Harness',
    settings: 'Paramètres',
    newThread: 'Nouveau fil',
    searchThreads: 'Rechercher des fils',
    toggleSidebar: 'Afficher la barre latérale',
    openLocalEnvironment: 'Ouvrir l’environnement local',
    quit: 'Quitter Harness',
  },
  ja: {
    appAbout: 'Harness について',
    settings: '設定',
    newThread: '新しいスレッド',
    searchThreads: 'スレッドを検索',
    toggleSidebar: 'サイドバーを切り替え',
    openLocalEnvironment: 'ローカル環境を開く',
    quit: 'Harness を終了',
  },
  ko: {
    appAbout: 'Harness 정보',
    settings: '설정',
    newThread: '새 스레드',
    searchThreads: '스레드 검색',
    toggleSidebar: '사이드바 전환',
    openLocalEnvironment: '로컬 환경 열기',
    quit: 'Harness 종료',
  },
  'zh-CN': {
    appAbout: '关于 Harness',
    settings: '设置',
    newThread: '新建对话',
    searchThreads: '搜索对话',
    toggleSidebar: '切换侧边栏',
    openLocalEnvironment: '打开本地环境',
    quit: '退出 Harness',
  },
}

export function resolveLocale(requested: string | null | undefined): HarnessLocale {
  if (!requested) return 'en'
  const clean = requested.trim()
  if ((SUPPORTED_LOCALES as readonly string[]).includes(clean)) return clean as HarnessLocale
  const lower = clean.toLowerCase()
  if (lower.startsWith('zh')) return 'zh-CN'
  const prefix = lower.split(/[-_]/)[0]
  if (prefix && (SUPPORTED_LOCALES as readonly string[]).includes(prefix)) return prefix as HarnessLocale
  return 'en'
}

export function localizedDesktopMenus(locale: string | null | undefined): DesktopMenuCatalog {
  return DESKTOP_MENUS[resolveLocale(locale)]
}

export interface EnvironmentScopedPreferences {
  appearance?: 'light' | 'dark' | 'system'
  density?: 'compact' | 'comfortable'
  locale?: HarnessLocale
  diffLayout?: 'stacked' | 'split'
  diffColorScheme?: 'red-green' | 'blue-orange'
  sendBehavior?: 'enter' | 'mod-enter' | 'multiline-mod-enter'
  activityFilter?: 'all' | 'hide-successful' | 'hide-all' | 'zen'
  defaultDriver?: string
  defaultModel?: string
  reduceMotion?: boolean
}

export interface SettingsBundle {
  schemaVersion: 1
  exportedAt: string
  preferences: EnvironmentScopedPreferences
  environmentOverrides: Record<string, Partial<EnvironmentScopedPreferences>>
}

const VALID_APPEARANCE = new Set(['light', 'dark', 'system'])
const VALID_DENSITY = new Set(['compact', 'comfortable'])
const VALID_DIFF_LAYOUT = new Set(['stacked', 'split'])
const VALID_DIFF_COLORS = new Set(['red-green', 'blue-orange'])
const VALID_SEND = new Set(['enter', 'mod-enter', 'multiline-mod-enter'])
const VALID_ACTIVITY = new Set(['all', 'hide-successful', 'hide-all', 'zen'])

function sanitizePreferences(
  input: unknown,
  prefix: string,
  recovered: string[],
): EnvironmentScopedPreferences {
  const out: EnvironmentScopedPreferences = {}
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    if (input !== undefined) recovered.push(`${prefix}: invalid object ignored`)
    return out
  }
  const raw = input as Record<string, unknown>

  if (raw.appearance !== undefined) {
    if (typeof raw.appearance === 'string' && VALID_APPEARANCE.has(raw.appearance))
      out.appearance = raw.appearance as EnvironmentScopedPreferences['appearance']
    else recovered.push(`${prefix}.appearance`)
  }
  if (raw.density !== undefined) {
    if (typeof raw.density === 'string' && VALID_DENSITY.has(raw.density))
      out.density = raw.density as EnvironmentScopedPreferences['density']
    else recovered.push(`${prefix}.density`)
  }
  if (raw.locale !== undefined) {
    if (typeof raw.locale === 'string' && raw.locale.trim())
      out.locale = resolveLocale(raw.locale)
    else recovered.push(`${prefix}.locale`)
  }
  if (raw.diffLayout !== undefined) {
    if (typeof raw.diffLayout === 'string' && VALID_DIFF_LAYOUT.has(raw.diffLayout))
      out.diffLayout = raw.diffLayout as EnvironmentScopedPreferences['diffLayout']
    else recovered.push(`${prefix}.diffLayout`)
  }
  if (raw.diffColorScheme !== undefined) {
    if (typeof raw.diffColorScheme === 'string' && VALID_DIFF_COLORS.has(raw.diffColorScheme))
      out.diffColorScheme = raw.diffColorScheme as EnvironmentScopedPreferences['diffColorScheme']
    else recovered.push(`${prefix}.diffColorScheme`)
  }
  if (raw.sendBehavior !== undefined) {
    if (typeof raw.sendBehavior === 'string' && VALID_SEND.has(raw.sendBehavior))
      out.sendBehavior = raw.sendBehavior as EnvironmentScopedPreferences['sendBehavior']
    else recovered.push(`${prefix}.sendBehavior`)
  }
  if (raw.activityFilter !== undefined) {
    if (typeof raw.activityFilter === 'string' && VALID_ACTIVITY.has(raw.activityFilter))
      out.activityFilter = raw.activityFilter as EnvironmentScopedPreferences['activityFilter']
    else recovered.push(`${prefix}.activityFilter`)
  }
  if (raw.defaultDriver !== undefined) {
    if (typeof raw.defaultDriver === 'string' && /^[a-z0-9_-]{1,48}$/u.test(raw.defaultDriver))
      out.defaultDriver = raw.defaultDriver
    else recovered.push(`${prefix}.defaultDriver`)
  }
  if (raw.defaultModel !== undefined) {
    if (typeof raw.defaultModel === 'string' && raw.defaultModel.trim() && raw.defaultModel.length <= 200)
      out.defaultModel = raw.defaultModel.trim()
    else recovered.push(`${prefix}.defaultModel`)
  }
  if (raw.reduceMotion !== undefined) {
    if (typeof raw.reduceMotion === 'boolean') out.reduceMotion = raw.reduceMotion
    else recovered.push(`${prefix}.reduceMotion`)
  }
  return out
}

/** Export allowlisted settings only (never tokens, credentials, or host paths). */
export function exportSettingsBundle(
  preferences: EnvironmentScopedPreferences,
  environmentOverrides: Record<string, Partial<EnvironmentScopedPreferences>> = {},
  now = Date.now(),
): SettingsBundle {
  const recovered: string[] = []
  const cleanOverrides: Record<string, Partial<EnvironmentScopedPreferences>> = {}
  for (const [envId, override] of Object.entries(environmentOverrides)) {
    if (!/^[\w.-]{1,120}$/u.test(envId)) continue
    cleanOverrides[envId] = sanitizePreferences(override, `env.${envId}`, recovered)
  }
  return {
    schemaVersion: 1,
    exportedAt: new Date(now).toISOString(),
    preferences: sanitizePreferences(preferences, 'preferences', recovered),
    environmentOverrides: cleanOverrides,
  }
}

/** Import settings JSON, recovering gracefully from invalid or unknown fields. */
export function importSettingsBundle(rawJson: string): {
  ok: true
  bundle: SettingsBundle
  recoveredFields: string[]
} | { ok: false, error: string } {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  }
  catch {
    return { ok: false, error: 'Settings file is not valid JSON.' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'Settings bundle must be a JSON object.' }
  }
  const doc = parsed as Record<string, unknown>
  if (doc.schemaVersion !== 1) {
    return { ok: false, error: 'Unsupported settings bundle schema version.' }
  }
  const recoveredFields: string[] = []
  const preferences = sanitizePreferences(doc.preferences, 'preferences', recoveredFields)
  const environmentOverrides: Record<string, Partial<EnvironmentScopedPreferences>> = {}
  if (doc.environmentOverrides && typeof doc.environmentOverrides === 'object' && !Array.isArray(doc.environmentOverrides)) {
    for (const [envId, value] of Object.entries(doc.environmentOverrides as Record<string, unknown>)) {
      if (!/^[\w.-]{1,120}$/u.test(envId)) {
        recoveredFields.push(`environmentOverrides.${envId}`)
        continue
      }
      environmentOverrides[envId] = sanitizePreferences(value, `environmentOverrides.${envId}`, recoveredFields)
    }
  }
  return {
    ok: true,
    bundle: {
      schemaVersion: 1,
      exportedAt: typeof doc.exportedAt === 'string' ? doc.exportedAt : new Date().toISOString(),
      preferences,
      environmentOverrides,
    },
    recoveredFields,
  }
}

/** Merge settings across precedence tiers: defaults < host < environment < profile < project. */
export function resolveScopedPreferences(layers: {
  defaults?: Partial<EnvironmentScopedPreferences>
  host?: Partial<EnvironmentScopedPreferences>
  environment?: Partial<EnvironmentScopedPreferences>
  profile?: Partial<EnvironmentScopedPreferences>
  project?: Partial<EnvironmentScopedPreferences>
}): EnvironmentScopedPreferences {
  return {
    ...layers.defaults,
    ...layers.host,
    ...layers.environment,
    ...layers.profile,
    ...layers.project,
  }
}
