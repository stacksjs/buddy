import { afterEach, describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installCraft } from '../../scripts/support/craft'

const folders: string[] = []
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }) })

function folder(): string {
  const path = mkdtempSync(join(tmpdir(), 'harness-craft-'))
  folders.push(path)
  return path
}

function release(changed = false) {
  const source = folder()
  writeFileSync(join(source, 'craft-webview'), 'the program')
  chmodSync(join(source, 'craft-webview'), 0o755)
  Bun.spawnSync(['zip', '-q', 'release.zip', 'craft-webview'], { cwd: source })
  const archive = readFileSync(join(source, 'release.zip'))
  const sha256 = createHash('sha256').update(archive).digest('hex')
  const asked: string[] = []
  return { asked, download: async (url: string) => {
    asked.push(url)
    if (url.endsWith('/release-manifest.json')) return Response.json({ assets: [{ name: 'craft-darwin-arm64.zip', sha256: changed ? '0'.repeat(64) : sha256 }] })
    return url.endsWith('/craft-darwin-arm64.zip') ? new Response(archive) : new Response(null, { status: 404 })
  } }
}

describe('installing the Craft a release carries', () => {
  it('takes the named version once', async () => {
    const directory = folder()
    const { asked, download } = release()
    const options = { version: '1.2.3', arch: 'arm64', directory, download }
    const program = await installCraft(options)
    expect(readFileSync(program, 'utf8')).toBe('the program')
    expect(asked.every(url => url.startsWith('https://github.com/craft-native/craft/releases/download/v1.2.3/'))).toBe(true)
    expect(await installCraft(options)).toBe(program)
    expect(asked).toHaveLength(2)
    expect(readdirSync(directory)).toEqual(['craft-1.2.3-arm64'])
  })

  it('refuses a download that does not match its checksum', async () => {
    const directory = folder()
    await expect(installCraft({ version: '1.2.3', arch: 'arm64', directory, download: release(true).download })).rejects.toThrow('published checksum')
    expect(readdirSync(directory)).toEqual([])
  })

  it('says which file a release lacks', async () => {
    const directory = folder()
    await expect(installCraft({ version: '1.2.3', arch: 'x64', directory, download: release().download })).rejects.toThrow('Craft 1.2.3 has no craft-darwin-x64.zip (HTTP 404).')
    expect(existsSync(join(directory, 'craft-1.2.3-x64'))).toBe(false)
  })
})
