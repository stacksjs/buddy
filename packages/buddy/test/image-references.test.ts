import type { PackageUpdate } from '../src/types'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Buddy } from '../src/buddy'
import { DashboardGenerator } from '../src/dashboard/dashboard-generator'
import { findUnmanagedVersions } from '../src/scanner/unmanaged'
import { imageHomepage } from '../src/registry/oci-client'
import { keepLongTermSupport } from '../src/registry/eol'
import { imageDependencies, updateDockerfile } from '../src/utils/dockerfile-parser'
import { groupUpdates } from '../src/utils/helpers'

const imagesOf = (content: string, path = 'Dockerfile'): string[] =>
  imageDependencies(path, content).map(({ name, currentVersion }) => `${name}:${currentVersion}`)

const update = (name: string, currentVersion: string, newVersion: string, file = 'Dockerfile'): PackageUpdate =>
  ({ name, currentVersion, newVersion, updateType: 'major', dependencyType: 'docker-image', file })

afterEach(() => {
  spyOn(globalThis, 'fetch').mockRestore()
})

describe('images in a Dockerfile', () => {
  it('success case - reads build arguments, and writes the argument', async () => {
    const content = 'ARG NODE=20\nARG BASE="debian:12"\nFROM node:${NODE}-alpine AS build\nFROM $BASE\n'
    expect(imagesOf(content)).toEqual(['node:20-alpine', 'debian:12'])

    const result = await updateDockerfile('Dockerfile', content, [update('node', '20-alpine', '22-alpine'), update('debian', '12', '13')])
    expect(result).toBe('ARG NODE=22\nARG BASE="debian:13"\nFROM node:${NODE}-alpine AS build\nFROM $BASE\n')
  })

  it('success case - an argument built from another, and a default in place', async () => {
    const content = 'ARG V=20\r\nARG TAG=${V}-slim\r\nFROM node:$TAG\r\nFROM redis:${REDIS:-7.2}\r\n'
    expect(imagesOf(content)).toEqual(['node:20-slim', 'redis:7.2'])
    expect(await updateDockerfile('Dockerfile', content, [update('node', '20-slim', '22-slim'), update('redis', '7.2', '7.4')]))
      .toBe('ARG V=22\r\nARG TAG=${V}-slim\r\nFROM node:$TAG\r\nFROM redis:${REDIS:-7.4}\r\n')
  })

  it('success case - stages of one image share an argument', async () => {
    const content = 'ARG V=20\nFROM node:${V} AS build\nFROM node:${V}-slim\n'
    expect(await updateDockerfile('Dockerfile', content, [update('node', '20', '22'), update('node', '20-slim', '22-slim')]))
      .toBe('ARG V=22\nFROM node:${V} AS build\nFROM node:${V}-slim\n')
  })

  it('success case - reads the syntax line and what is copied from other images', async () => {
    const content = '# syntax=docker/dockerfile:1.7\nFROM node:20 AS build\nCOPY --chown=a --from=nginx:1.25 /a /b\nCOPY --from=build /c /d\nRUN --mount=type=bind,from=golang:1.22,target=/go make\n'
    expect(imagesOf(content)).toEqual(['docker/dockerfile:1.7', 'node:20', 'nginx:1.25', 'golang:1.22'])
    expect(await updateDockerfile('Dockerfile', content, [update('nginx', '1.25', '1.27'), update('docker/dockerfile', '1.7', '1.9')]))
      .toBe(content.replace('1.25', '1.27').replace('1.7', '1.9'))
  })

  it.each([
    ['an argument without a value', 'ARG V\nFROM node:$V\n'],
    ['an argument that belongs to a stage', 'FROM scratch\nARG V=20\nFROM node:$V\n'],
    ['one argument for two images', 'ARG V=1\nFROM app:$V\nFROM worker:$V\n'],
    ['an earlier stage', 'FROM scratch AS base\nFROM base\n'],
    ['a comment', '# COPY --from=nginx:1.25 a b\n'],
  ])('edge case - leaves out %s', (_name, content) => {
    expect(imagesOf(content)).toEqual([])
  })

  it('edge case - an argument two images share stays, and the rest of their tags moves', async () => {
    const content = 'ARG ALPINE=3.19\nARG NODE=20\nFROM node:$NODE-alpine$ALPINE\nFROM python:3.12-alpine$ALPINE\n'
    expect(imagesOf(content)).toEqual(['node:20-alpine3.19', 'python:3.12-alpine3.19'])
    expect(await updateDockerfile('Dockerfile', content, [update('node', '20-alpine3.19', '22-alpine3.19'), update('python', '3.12-alpine3.19', '3.12-alpine3.20')]))
      .toBe(content.replace('NODE=20', 'NODE=22'))
  })

  it('failure case - a tag that does not fit around the argument is not written', async () => {
    const content = 'ARG V=20\nFROM node:${V}-alpine3.19\n'
    expect(await updateDockerfile('Dockerfile', content, [update('node', '20-alpine3.19', '22-alpine3.21')])).toBe(content)
  })
})

describe('images in YAML', () => {
  it('success case - Compose services that pull, not those that build', async () => {
    const content = 'services:\n  db:\n    image: "postgres:16" # keep\n  cache:\n    image: redis:${REDIS:-7.2}\n  app:\n    build: .\n    image: me/app:1.0\n'
    expect(imagesOf(content, 'deploy/docker-compose.prod.yml')).toEqual(['postgres:16', 'redis:7.2'])
    expect(await updateDockerfile('compose.yaml', content, [update('postgres', '16', '18'), update('redis', '7.2', '7.4')]))
      .toBe(content.replace(':16"', ':18"').replace('-7.2', '-7.4'))
  })

  it('success case - containers, services and docker steps of a workflow', () => {
    const content = 'jobs:\n  a:\n    container: node:20\n    services:\n      db:\n        image: postgres:16\n    steps:\n      - uses: docker://alpine:3.19\n      - uses: actions/checkout@v4\n      - with:\n          image: not/pulled:1\n  b:\n    container:\n      image: node:${{ matrix.node }}\n'
    expect(imagesOf(content, '.github/workflows/ci.yml')).toEqual(['node:20', 'postgres:16', 'alpine:3.19'])
  })

  it('edge case - an unreadable file names nothing', () => {
    expect(imagesOf('services: [', 'compose.yml')).toEqual([])
    expect(imagesOf('image: a:1', 'values.yml')).toEqual([])
  })
})

describe('long-term support', () => {
  const now = new Date('2026-04-15')
  const cycles = [{ cycle: '26', lts: '2026-10-28' }, { cycle: '25', lts: false }, { cycle: '24', lts: '2025-10-28' }, { cycle: '22', lts: '2024-10-29' }]
  const answer = (response: Response): void => {
    spyOn(globalThis, 'fetch').mockImplementation((async () => response.clone()) as unknown as typeof fetch)
  }

  it('success case - an image on it stays on it', async () => {
    answer(Response.json(cycles))
    expect(await keepLongTermSupport('node', '22-alpine', ['26-alpine', '25-alpine', '24-alpine'], now)).toEqual(['24-alpine'])
    expect(await keepLongTermSupport('node', '22.1', ['26.0', '22.9'], now)).toEqual(['22.9'])
  })

  it('edge case - an image that left it may go anywhere, and others have none', async () => {
    answer(Response.json(cycles))
    expect(await keepLongTermSupport('node', '25', ['26'], now)).toEqual(['26'])
    expect(await keepLongTermSupport('postgres', '16', ['18'], now)).toEqual(['18'])
  })

  it('failure case - does not guess when nobody can say', async () => {
    answer(new Response('', { status: 503 }))
    expect(await keepLongTermSupport('node', '22', ['25'], now)).toBeNull()
  })
})

describe('updating images across a project', () => {
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'buddy-images-'))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  async function write(path: string, content: string): Promise<void> {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await Bun.write(join(root, path), content)
  }

  it('success case - one lookup per image, current ones are not failures, and one write per file', async () => {
    const workflow = 'jobs:\n  a:\n    container: node:22\n    steps:\n      - uses: actions/checkout@v4\n'
    await write('.github/workflows/ci.yml', workflow)
    await write('.github/actions/setup/action.yml', 'runs:\n  using: composite\n  steps:\n    - uses: actions/checkout@v4\n')
    await write('a/Dockerfile', 'FROM node:22\nFROM postgres:18\n')
    await write('compose.yml', 'services:\n  x:\n    image: gone:1\n')
    const asked: string[] = []
    spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input)
      asked.push(url)
      if (url.includes('/library/node/tags'))
        return Response.json({ tags: ['22', '24', '25'] })
      if (url.includes('/library/postgres/tags'))
        return Response.json({ tags: ['17', '18'] })
      if (url.includes('/api/nodejs.json'))
        return Response.json([{ cycle: '25', lts: false }, { cycle: '24', lts: true }, { cycle: '22', lts: true }])
      if (url.includes('/repos/actions/checkout/releases/latest'))
        return Response.json({ tag_name: 'v5' })
      return new Response('', { status: 404 })
    }) as unknown as typeof fetch)

    const buddy = new Buddy({ logLevel: 'silent', repository: { provider: 'github', owner: 'o', name: 'r', token: 't' }, security: { enabled: false } }, root)
    const scan = await buddy.scanForUpdates()
    const summary = scan.updates.map(found => `${found.file} ${found.name} ${found.newVersion}`).sort()
    expect(summary).toEqual([
      '.github/actions/setup/action.yml actions/checkout v5',
      '.github/workflows/ci.yml actions/checkout v5',
      '.github/workflows/ci.yml node 24',
      'a/Dockerfile node 24',
    ])
    expect([...buddy['context'].unchecked]).toEqual(['gone'])
    expect(asked.filter(url => url.includes('/library/node/tags'))).toHaveLength(1)
    expect(asked.filter(url => url.includes('/releases/latest'))).toHaveLength(1)

    const changes = await buddy.generateAllFileUpdates(scan.updates, root)
    expect(changes.filter(({ path }) => path === '.github/workflows/ci.yml').map(({ content }) => content))
      .toEqual([workflow.replace('node:22', 'node:24').replace('@v4', '@v5')])
  })
})

describe('versions Buddy does not write', () => {
  it('success case - finds them, and the dashboard names them', async () => {
    const root = await mkdtemp(join(tmpdir(), 'buddy-unmanaged-'))
    await Bun.write(join(root, 'package.json'), JSON.stringify({ packageManager: 'pnpm@9.1.0+sha512.abc', dependencies: { old: 'npm:react@^17.0.0', react: '^19.0.0' } }))
    await Bun.write(join(root, '.nvmrc'), 'v22.1.0\n')
    await Bun.write(join(root, 'a/.tool-versions'), '# tools\nnodejs 22.1.0\nzig\n')
    await Bun.write(join(root, 'b/package.json'), '{')
    const found = await findUnmanagedVersions(root)
    await rm(root, { recursive: true, force: true })

    expect(found.map(({ file, name, version }) => `${file} ${name} ${version}`).sort()).toEqual([
      '.nvmrc node v22.1.0',
      'a/.tool-versions nodejs 22.1.0',
      'package.json old npm:react@^17.0.0',
      'package.json pnpm 9.1.0',
    ])
    const { body } = new DashboardGenerator().generateDashboard({
      repository: { owner: 'o', name: 'r', provider: 'github' },
      openPRs: [],
      detectedDependencies: { packageJson: [], dependencyFiles: [], githubActions: [] },
      lastUpdated: new Date(0),
      unmanagedVersions: found,
    })
    expect(body).toContain('## Not updated by Buddy')
    expect(body).toContain('`pnpm` `9.1.0` in `package.json`')
  })
})

describe('grouping', () => {
  it('keeps every file that declares a dependency, and each catalog', () => {
    const same = { ...update('x', '1.0.0', '2.0.0'), dependencyType: 'python' as const }
    const files = ['requirements/base.txt', 'requirements/dev.txt', 'deps.yaml', 'apps/a/deps.yaml', 'uv.lock']
    const kept = groupUpdates(files.map(file => ({ ...same, file }))).flatMap(group => group.updates.map(({ file }) => file))
    expect(kept.sort()).toEqual(['apps/a/deps.yaml', 'deps.yaml', 'requirements/base.txt', 'requirements/dev.txt'])

    const catalogs = ['default', 'next', 'next'].map(catalog => ({ ...same, dependencyType: 'catalog' as const, file: 'pnpm-workspace.yaml', resolved: { catalog } }))
    expect(groupUpdates(catalogs).flatMap(group => group.updates)).toHaveLength(2)
  })

  it('links images on Docker Hub only', () => {
    expect(imageHomepage('node')).toBe('https://hub.docker.com/_/node')
    expect(imageHomepage('bitnami/redis')).toBe('https://hub.docker.com/r/bitnami/redis')
    expect(imageHomepage('ghcr.io/o/r')).toBeNull()
  })
})
