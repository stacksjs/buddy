/** Which languages Buddy knows, and the desktop menu in each. */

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
    appAbout: 'About Buddy',
    settings: 'Settings',
    newThread: 'New Thread',
    searchThreads: 'Search Threads',
    toggleSidebar: 'Toggle Sidebar',
    openLocalEnvironment: 'Open Local Environment',
    quit: 'Quit Buddy',
  },
  de: {
    appAbout: 'Über Buddy',
    settings: 'Einstellungen',
    newThread: 'Neuer Thread',
    searchThreads: 'Threads suchen',
    toggleSidebar: 'Seitenleiste umschalten',
    openLocalEnvironment: 'Lokale Umgebung öffnen',
    quit: 'Buddy beenden',
  },
  es: {
    appAbout: 'Acerca de Buddy',
    settings: 'Ajustes',
    newThread: 'Nuevo hilo',
    searchThreads: 'Buscar hilos',
    toggleSidebar: 'Alternar barra lateral',
    openLocalEnvironment: 'Abrir entorno local',
    quit: 'Salir de Buddy',
  },
  fr: {
    appAbout: 'À propos de Buddy',
    settings: 'Paramètres',
    newThread: 'Nouveau fil',
    searchThreads: 'Rechercher des fils',
    toggleSidebar: 'Afficher la barre latérale',
    openLocalEnvironment: 'Ouvrir l’environnement local',
    quit: 'Quitter Buddy',
  },
  ja: {
    appAbout: 'Buddy について',
    settings: '設定',
    newThread: '新しいスレッド',
    searchThreads: 'スレッドを検索',
    toggleSidebar: 'サイドバーを切り替え',
    openLocalEnvironment: 'ローカル環境を開く',
    quit: 'Buddy を終了',
  },
  ko: {
    appAbout: 'Buddy 정보',
    settings: '설정',
    newThread: '새 스레드',
    searchThreads: '스레드 검색',
    toggleSidebar: '사이드바 전환',
    openLocalEnvironment: '로컬 환경 열기',
    quit: 'Buddy 종료',
  },
  'zh-CN': {
    appAbout: '关于 Buddy',
    settings: '设置',
    newThread: '新建对话',
    searchThreads: '搜索对话',
    toggleSidebar: '切换侧边栏',
    openLocalEnvironment: '打开本地环境',
    quit: '退出 Buddy',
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
