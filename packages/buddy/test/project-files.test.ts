import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PackageScanner } from '../src/scanner/package-scanner'
import { Logger } from '../src/utils/logger'
import { listProjectFiles, listWorkflowFiles } from '../src/utils/project-files'

describe('project files', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'buddy-project-files-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  function write(...paths: string[]): void {
    for (const path of paths) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), '{}')
    }
  }

  it('success case - lists owned files at any depth, in a stable order', async () => {
    write('z.txt', 'packages/b/package.json', 'packages/a/package.json', '.devcontainer/Dockerfile')

    expect(await listProjectFiles(root)).toEqual([
      '.devcontainer/Dockerfile',
      'packages/a/package.json',
      'packages/b/package.json',
      'z.txt',
    ])
  })

  it('failure case - leaves out dependencies, build output and runtime caches', async () => {
    write('node_modules/x/package.json', 'dist/package.json', '.git/config', 'storage/framework/cache/package.json')

    expect(await listProjectFiles(root)).toEqual([])
  })

  it('edge case - does not follow links', async () => {
    write('real/package.json')
    symlinkSync(join(root, 'real'), join(root, 'linked'))
    symlinkSync(join(root, 'real/package.json'), join(root, 'package.json'))
    symlinkSync(join(root, 'nowhere'), join(root, 'broken'))

    expect(await listProjectFiles(root)).toEqual(['real/package.json'])
  })

  it('edge case - a missing directory has no files', async () => {
    expect(await listProjectFiles(join(root, 'nope'))).toEqual([])
    expect(await listWorkflowFiles(root)).toEqual([])
  })

  it('success case - lists workflows, which live in a dot directory', async () => {
    write('.github/workflows/ci.yml', '.github/dependabot.yml')

    expect(await listWorkflowFiles(root)).toEqual(['.github/workflows/ci.yml'])
  })

  it('failure case - does not read workflows through a link', async () => {
    write('elsewhere/workflows/ci.yml')
    symlinkSync(join(root, 'elsewhere'), join(root, '.github'))

    expect(await listWorkflowFiles(root)).toEqual([])
  })

  it('success case - a scan reports each file once, with ignored paths left out', async () => {
    write('package.json', 'app/composer.json', 'ignored/package.json')
    writeFileSync(join(root, 'deps.yaml'), 'dependencies:\n  bun.com: ^1.2.0\n')

    const files = await new PackageScanner(root, Logger.quiet(), ['ignored/**']).scanProject()

    expect(files.map(file => file.path)).toEqual(['package.json', 'deps.yaml', 'app/composer.json'])
  })
})
