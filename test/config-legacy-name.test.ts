import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { getConfig, isStacksProject, resetConfigCache } from '../src/config'

// The rename to `buddy` moved the config lookup to `buddy.ts`. Repositories set
// up before it carry `config/buddy-bot.ts` (Stacks apps among them, where
// `config/buddy.ts` would read as the Stacks CLI's own config), and reading
// none of it falls back to an empty repository - a run that reports success
// against nothing.
describe('config lookup under the pre-rename name', () => {
  let dir: string
  let cwd: string
  // In Actions GITHUB_REPOSITORY names the running repository and wins over
  // the configured one, which would hide which file was read.
  const ambient = process.env.GITHUB_REPOSITORY

  const write = (path: string, name: string) => {
    fs.mkdirSync(join(dir, 'config'), { recursive: true })
    fs.writeFileSync(join(dir, path), `export default { repository: { provider: 'github', owner: 'acme', name: '${name}' } }\n`)
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(join(tmpdir(), 'buddy-legacy-config-'))
    cwd = process.cwd()
    process.chdir(dir)
    delete process.env.GITHUB_REPOSITORY
    resetConfigCache()
  })

  afterEach(() => {
    process.chdir(cwd)
    if (ambient !== undefined)
      process.env.GITHUB_REPOSITORY = ambient
    resetConfigCache()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('reads config/buddy-bot.ts when there is no buddy config', async () => {
    write('config/buddy-bot.ts', 'legacy')
    const config = await getConfig()
    expect(config.repository?.owner).toBe('acme')
    expect(config.repository?.name).toBe('legacy')
  })

  it('prefers config/buddy.ts when both exist', async () => {
    write('config/buddy-bot.ts', 'legacy')
    write('config/buddy.ts', 'current')
    const config = await getConfig()
    expect(config.repository?.name).toBe('current')
  })

  it('ignores Stacks daemon config/buddy.json so config/buddy-bot.ts is not shadowed', async () => {
    write('config/buddy-bot.ts', 'stacks-app')
    fs.writeFileSync(join(dir, 'config', 'buddy.json'), JSON.stringify({
      generation: { enabled: true, autoCommit: false },
    }))
    const config = await getConfig()
    expect(config.repository?.owner).toBe('acme')
    expect(config.repository?.name).toBe('stacks-app')
  })

  it('still loads config/buddy.json when it carries Buddy settings', async () => {
    fs.mkdirSync(join(dir, 'config'), { recursive: true })
    fs.writeFileSync(join(dir, 'config', 'buddy.json'), JSON.stringify({
      repository: { provider: 'github', owner: 'acme', name: 'json-repo' },
    }))
    const config = await getConfig()
    expect(config.repository?.name).toBe('json-repo')
  })

  it('detects Stacks projects without misclassifying non-Stacks projects', () => {
    expect(isStacksProject(dir)).toBe(false)
    fs.writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'plain-app', dependencies: { react: '^19.0.0' } }))
    expect(isStacksProject(dir)).toBe(false)
    fs.mkdirSync(join(dir, 'config'), { recursive: true })
    fs.writeFileSync(join(dir, 'config', 'app.ts'), 'export default {}\n')
    expect(isStacksProject(dir)).toBe(true)
  })
})
