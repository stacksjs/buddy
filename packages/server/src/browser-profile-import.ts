/**
 * Local browser profile discovery for preview session import (adapted
 * conceptually from T3 Code's browserImport.ts).
 *
 * Inspects standard browser user-data directories read-only and reports exact
 * availability states without touching keychains or bypassing OS permissions.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const BROWSER_IMPORT_SOURCE_IDS = [
  'chrome',
  'chromium',
  'edge',
  'brave',
  'vivaldi',
  'opera',
  'arc',
  'helium',
  'firefox',
  'zen',
  'safari',
] as const

export type BrowserImportSourceId = typeof BROWSER_IMPORT_SOURCE_IDS[number]

export type BrowserImportStatus =
  | 'ready'
  | 'notInstalled'
  | 'needsFullDiskAccess'
  | 'unsupportedPlatform'

export interface BrowserImportProfileEntry {
  directory: string
  displayName: string
}

export interface BrowserImportSourceReport {
  id: BrowserImportSourceId
  label: string
  status: BrowserImportStatus
  profiles: BrowserImportProfileEntry[]
}

const SOURCE_LABELS: Record<BrowserImportSourceId, string> = {
  chrome: 'Google Chrome',
  chromium: 'Chromium',
  edge: 'Microsoft Edge',
  brave: 'Brave',
  vivaldi: 'Vivaldi',
  opera: 'Opera',
  arc: 'Arc',
  helium: 'Helium',
  firefox: 'Firefox',
  zen: 'Zen Browser',
  safari: 'Safari',
}

function browserDataDir(id: BrowserImportSourceId, platform: NodeJS.Platform, home: string): string | null {
  if (platform === 'darwin') {
    const appSupport = join(home, 'Library', 'Application Support')
    switch (id) {
      case 'chrome': return join(appSupport, 'Google', 'Chrome')
      case 'chromium': return join(appSupport, 'Chromium')
      case 'edge': return join(appSupport, 'Microsoft Edge')
      case 'brave': return join(appSupport, 'BraveSoftware', 'Brave-Browser')
      case 'vivaldi': return join(appSupport, 'Vivaldi')
      case 'opera': return join(appSupport, 'com.operasoftware.Opera')
      case 'arc': return join(appSupport, 'Arc', 'User Data')
      case 'helium': return join(appSupport, 'net.imput.helium')
      case 'firefox': return join(appSupport, 'Firefox')
      case 'zen': return join(appSupport, 'zen')
      case 'safari': return join(home, 'Library', 'Safari')
    }
  }
  if (platform === 'linux') {
    const config = join(home, '.config')
    switch (id) {
      case 'chrome': return join(config, 'google-chrome')
      case 'chromium': return join(config, 'chromium')
      case 'edge': return join(config, 'microsoft-edge')
      case 'brave': return join(config, 'BraveSoftware', 'Brave-Browser')
      case 'vivaldi': return join(config, 'vivaldi')
      case 'opera': return join(config, 'opera')
      case 'firefox': return join(home, '.mozilla', 'firefox')
      case 'zen': return join(home, '.zen')
      case 'arc': case 'helium': case 'safari': return null
    }
  }
  return null
}

function readChromiumProfiles(userDataDir: string): BrowserImportProfileEntry[] {
  const localState = join(userDataDir, 'Local State')
  if (existsSync(localState)) {
    try {
      const parsed = JSON.parse(readFileSync(localState, 'utf8')) as {
        profile?: { info_cache?: Record<string, { name?: string }> }
      }
      const cache = parsed.profile?.info_cache
      if (cache && typeof cache === 'object') {
        return Object.entries(cache).map(([directory, info]) => ({
          directory,
          displayName: typeof info?.name === 'string' && info.name.trim() ? info.name.trim() : directory,
        }))
      }
    }
    catch {}
  }

  try {
    return readdirSync(userDataDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && (entry.name === 'Default' || /^Profile \d+$/u.test(entry.name)))
      .map(entry => ({ directory: entry.name, displayName: entry.name }))
  }
  catch {
    return []
  }
}

function readFirefoxProfiles(rootDir: string): BrowserImportProfileEntry[] {
  const iniPath = join(rootDir, 'profiles.ini')
  if (!existsSync(iniPath)) return []
  try {
    const text = readFileSync(iniPath, 'utf8')
    const profiles: BrowserImportProfileEntry[] = []
    let currentName = ''
    let currentPath = ''
    const flush = () => {
      if (currentPath) {
        profiles.push({ directory: currentPath, displayName: currentName || currentPath })
      }
      currentName = ''
      currentPath = ''
    }
    for (const line of text.split(/\r?\n/u)) {
      const trimmed = line.trim()
      if (trimmed.startsWith('[')) {
        flush()
      }
      else if (trimmed.startsWith('Name=')) {
        currentName = trimmed.slice(5).trim()
      }
      else if (trimmed.startsWith('Path=')) {
        currentPath = trimmed.slice(5).trim()
      }
    }
    flush()
    return profiles
  }
  catch {
    return []
  }
}

export function discoverBrowserProfiles(options: {
  platform?: NodeJS.Platform
  homeDir?: string
} = {}): BrowserImportSourceReport[] {
  const platform = options.platform ?? process.platform
  const home = options.homeDir ?? homedir()

  return BROWSER_IMPORT_SOURCE_IDS.map((id) => {
    const dir = browserDataDir(id, platform, home)
    if (!dir) {
      return { id, label: SOURCE_LABELS[id], status: 'unsupportedPlatform', profiles: [] }
    }
    if (!existsSync(dir)) {
      return { id, label: SOURCE_LABELS[id], status: 'notInstalled', profiles: [] }
    }
    if (id === 'safari') {
      try {
        readdirSync(dir)
        return {
          id,
          label: SOURCE_LABELS[id],
          status: 'ready',
          profiles: [{ directory: 'Default', displayName: 'Default' }],
        }
      }
      catch {
        return { id, label: SOURCE_LABELS[id], status: 'needsFullDiskAccess', profiles: [] }
      }
    }

    const profiles = (id === 'firefox' || id === 'zen')
      ? readFirefoxProfiles(dir)
      : readChromiumProfiles(dir)

    return {
      id,
      label: SOURCE_LABELS[id],
      status: profiles.length > 0 ? 'ready' : 'notInstalled',
      profiles,
    }
  })
}
