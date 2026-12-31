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

  it('failure case - a config that cannot be used stops the run and is named', async () => {
    const broken = {
      'throws': 'throw new Error("no such setting")\n',
      'syntax': 'export default { packages: \n',
      'nothing': 'const config = { verbose: true }\n',
      'import': 'import { missing } from "./not-there"\nexport default { verbose: missing }\n',
    }
    for (const [name, content] of Object.entries(broken)) {
      const root = join(dir, name)
      fs.mkdirSync(root)
      fs.writeFileSync(join(root, 'buddy.config.ts'), content)
      process.chdir(root)
      resetConfigCache()
      expect(getConfig()).rejects.toThrow('Could not load buddy.config.ts')
    }
    process.chdir(dir)
  })

  it('edge case - leaves the project\'s own config.ts and buddy.ts alone', async () => {
    fs.writeFileSync(join(dir, 'config.ts'), 'throw new Error("ran")\n')
    fs.writeFileSync(join(dir, 'buddy.ts'), 'throw new Error("ran")\n')
    expect((await getConfig()).packages?.strategy).toBe('all')
  })

  it('success case - reads package.json and BUDDY_ variables', async () => {
    fs.writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', buddy: { packages: { strategy: 'minor' } } }))
    process.env.BUDDY_PACKAGES_INCLUDEPRERELEASE = 'true'
    process.env.BUDDY_PACKAGES_STRATEGY = 'patch'
    const { packages } = await getConfig()
    delete process.env.BUDDY_PACKAGES_INCLUDEPRERELEASE
    delete process.env.BUDDY_PACKAGES_STRATEGY
    expect(packages).toMatchObject({ strategy: 'minor', includePrerelease: true, respectLatest: true })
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
