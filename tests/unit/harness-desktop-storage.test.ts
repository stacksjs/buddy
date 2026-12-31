import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { carryWindowStorage } from '../../app/Support/desktop-storage'

const homes: string[] = []
afterEach(() => homes.splice(0).forEach(home => rmSync(home, { recursive: true, force: true })))

function savedHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'buddy-storage-'))
  homes.push(home)
  mkdirSync(join(home, 'Library/WebKit/harness/WebsiteData'), { recursive: true })
  mkdirSync(join(home, 'Library/HTTPStorages'), { recursive: true })
  writeFileSync(join(home, 'Library/WebKit/harness/WebsiteData/drafts'), 'unsent')
  writeFileSync(join(home, 'Library/HTTPStorages/harness.binarycookies'), 'signed in')
  return home
}

describe('what a window saved under the earlier name', () => {
  it('is copied once and left in place', () => {
    const home = savedHome()
    carryWindowStorage('harness', 'Buddy', home, 'darwin')
    expect(readFileSync(join(home, 'Library/WebKit/Buddy/WebsiteData/drafts'), 'utf8')).toBe('unsent')
    expect(readFileSync(join(home, 'Library/HTTPStorages/Buddy.binarycookies'), 'utf8')).toBe('signed in')
    expect(existsSync(join(home, 'Library/WebKit/harness/WebsiteData/drafts'))).toBe(true)

    writeFileSync(join(home, 'Library/WebKit/Buddy/WebsiteData/drafts'), 'newer')
    carryWindowStorage('harness', 'Buddy', home, 'darwin')
    expect(readFileSync(join(home, 'Library/WebKit/Buddy/WebsiteData/drafts'), 'utf8')).toBe('newer')
    expect(readdirSync(join(home, 'Library/WebKit')).sort()).toEqual(['Buddy', 'harness'])
  })

  it('is left alone where windows do not use WebKit folders', () => {
    const home = savedHome()
    carryWindowStorage('harness', 'Buddy', home, 'linux')
    expect(existsSync(join(home, 'Library/WebKit/Buddy'))).toBe(false)
  })
})
