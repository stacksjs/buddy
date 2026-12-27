import { expect, test } from 'bun:test'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readDesktopStartup, saveDesktopStartup } from '../../app/Support/desktop-startup'

test('the desktop startup preference stores only a normalized host address', async () => {
  const root = await mkdtemp(join(tmpdir(), 'harness-desktop-startup-'))
  const path = join(root, 'desktop-startup')
  try {
    expect(await readDesktopStartup(path)).toBeUndefined()
    await saveDesktopStartup(path, { kind: 'direct', origin: 'https://HARNESS.example/' })
    expect(await readDesktopStartup(path)).toEqual({ kind: 'direct', origin: 'https://harness.example' })
    await expect(saveDesktopStartup(path, { kind: 'direct', origin: 'https://harness.example/pair#code=fixture' })).rejects.toThrow('valid desktop environment')
    expect(await readFile(path, 'utf8')).toBe('https://harness.example\n')
    await Promise.all([
      saveDesktopStartup(path, { kind: 'direct', origin: 'http://host-a.example:8181' }),
      saveDesktopStartup(path, { kind: 'direct', origin: 'http://host-b.example:9191' }),
    ])
    const startup = await readDesktopStartup(path)
    expect(['http://host-a.example:8181', 'http://host-b.example:9191']).toContain(startup?.kind === 'direct' ? startup.origin : '')
    expect(await readdir(root)).toEqual(['desktop-startup'])
    const ssh = { kind: 'ssh', host: 'user@research-box', port: 8181, project: '/srv/harness' } as const
    await saveDesktopStartup(path, ssh)
    expect(await readDesktopStartup(path)).toEqual(ssh)
    await writeFile(path, JSON.stringify({ ...ssh, host: '-invalid' }))
    await expect(readDesktopStartup(path)).rejects.toThrow('harness:desktop --local')
    await writeFile(path, 'corrupt')
    await expect(readDesktopStartup(path)).rejects.toThrow('harness:desktop --local')
  }
  finally { await rm(root, { recursive: true, force: true }) }
})
