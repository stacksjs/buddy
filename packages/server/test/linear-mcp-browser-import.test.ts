import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { discoverBrowserProfiles } from '../src/browser-profile-import'

describe('Browser profile discovery', () => {
  test('discovers local Chromium and Firefox browser profiles read-only', () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'harness-browser-home-'))
    try {
      const chromeDir = join(fakeHome, 'Library', 'Application Support', 'Google', 'Chrome')
      mkdirSync(chromeDir, { recursive: true })
      writeFileSync(join(chromeDir, 'Local State'), JSON.stringify({
        profile: { info_cache: { 'Default': { name: 'Personal' }, 'Profile 1': { name: 'Work' } } },
      }))

      const ffDir = join(fakeHome, 'Library', 'Application Support', 'Firefox')
      mkdirSync(ffDir, { recursive: true })
      writeFileSync(join(ffDir, 'profiles.ini'), '[Profile0]\nName=default-release\nPath=Profiles/abc.default\n')

      const sources = discoverBrowserProfiles({ platform: 'darwin', homeDir: fakeHome })
      const chrome = sources.find(s => s.id === 'chrome')
      const firefox = sources.find(s => s.id === 'firefox')
      const arc = sources.find(s => s.id === 'arc')

      expect(chrome?.status).toBe('ready')
      expect(chrome?.profiles.map(p => p.displayName)).toEqual(['Personal', 'Work'])
      expect(firefox?.status).toBe('ready')
      expect(firefox?.profiles[0]?.directory).toBe('Profiles/abc.default')
      expect(arc?.status).toBe('notInstalled')
    }
    finally {
      rmSync(fakeHome, { recursive: true, force: true })
    }
  })
})
