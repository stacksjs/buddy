import type { EcosystemAdapter } from '../src/ecosystems'
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pythonAdapter } from '../src/ecosystems/python'
import { rubyAdapter } from '../src/ecosystems/ruby'
import { rustAdapter } from '../src/ecosystems/rust'
import { scanEcosystems } from '../src/ecosystems/scan'
import { Logger } from '../src/utils/logger'

/** Where each dependency of a manifest comes from; the public registry is `undefined`. */
async function sources(adapter: EcosystemAdapter, file: string, content: string): Promise<Record<string, string | undefined>> {
  return Object.fromEntries((await adapter.parse(file, content)).map(({ name, registry }) => [name, registry]))
}

describe('where Python packages come from', () => {
  it('success case - uv sources', async () => {
    expect(await sources(pythonAdapter, 'pyproject.toml', `
[project]
dependencies = ["requests>=2.0", "acme-core>=1.0", "Acme_Utils>=1.0", "local>=1.0", "forked>=1.0"]

[tool.uv.sources]
acme-core = { index = "acme" }
acme-utils = [{ index = "acme", marker = "sys_platform == 'linux'" }]
local = { workspace = true }
forked = { git = "https://github.com/acme/forked" }

[[tool.uv.index]]
name = "acme"
url = "https://pypi.acme.test/simple"
explicit = true
`)).toEqual({ 'requests': undefined, 'acme-core': 'https://pypi.acme.test/simple', 'Acme_Utils': 'https://pypi.acme.test/simple' })
  })

  it('success case - an index that replaces PyPI is where everything comes from', async () => {
    const uv = '[project]\ndependencies = ["requests>=2.0"]\n[[tool.uv.index]]\nurl = "https://pypi.acme.test/simple"\ndefault = true\n'
    const poetry = '[tool.poetry.dependencies]\nrequests = "^2.0"\n[[tool.poetry.source]]\nname = "acme"\nurl = "https://pypi.acme.test/simple"\n'

    expect(await sources(pythonAdapter, 'pyproject.toml', uv)).toEqual({ requests: 'https://pypi.acme.test/simple' })
    expect(await sources(pythonAdapter, 'pyproject.toml', poetry)).toEqual({ requests: 'https://pypi.acme.test/simple' })
    for (const option of ['--index-url https://pypi.acme.test/simple', '-i "https://pypi.acme.test/simple"', '--index-url=https://pypi.acme.test/simple'])
      expect(await sources(pythonAdapter, 'requirements.txt', `${option}\nrequests==2.0\n`)).toEqual({ requests: 'https://pypi.acme.test/simple' })
  })

  it('success case - Poetry names a source per dependency', async () => {
    expect(await sources(pythonAdapter, 'pyproject.toml', `
[tool.poetry.dependencies]
requests = "^2.0"
acme = { version = "^1.0", source = "acme" }
nearby = { version = "^1.0", path = "../nearby" }

[tool.poetry.group.dev.dependencies]
acme-lint = { version = "^1.0", source = "acme" }

[[tool.poetry.source]]
name = "acme"
url = "https://pypi.acme.test/simple"
priority = "explicit"
`)).toEqual({ 'requests': undefined, 'acme': 'https://pypi.acme.test/simple', 'acme-lint': 'https://pypi.acme.test/simple' })
  })

  it('edge case - PyPI under any name is still PyPI', async () => {
    expect(await sources(pythonAdapter, 'requirements.txt', '--index-url https://pypi.org/simple\nrequests==2.0\n')).toEqual({ requests: undefined })
  })
})

describe('where gems come from', () => {
  it('success case - blocks, options and other hosts', async () => {
    expect(await sources(rubyAdapter, 'Gemfile', `
source 'https://rubygems.org'
gem 'rails', '~> 7.0'
gem 'billing', '~> 1.0', source: 'https://gems.acme.test'
gem 'old-style', '~> 1.0', :git => 'https://github.com/acme/old-style'
gem 'split', '~> 1.0',
  git: 'https://github.com/acme/split'
source 'https://gems.acme.test' do
  group :test do
    gem 'acme-test', '~> 2.0'
  end
end
path 'engines' do
  gem 'engine', '~> 1.0'
end
gem 'puma', '~> 6.0'
`)).toEqual({ 'rails': undefined, 'billing': 'https://gems.acme.test', 'acme-test': 'https://gems.acme.test', 'puma': undefined })
  })

  it('success case - a Gemfile that does not use RubyGems at all', async () => {
    expect(await sources(rubyAdapter, 'Gemfile', 'source "https://gems.acme.test"\ngem "rails", "~> 7.0"\n')).toEqual({ rails: 'https://gems.acme.test' })
  })
})

it('success case - crates from another registry', async () => {
  expect(await sources(rustAdapter, 'Cargo.toml', `
[dependencies]
serde = "1.0"
acme = { version = "1.0", registry = "acme" }

[dependencies.acme-core]
version = "1.0"
registry = "acme"
`)).toEqual({ 'serde': undefined, 'acme': 'registry acme', 'acme-core': 'registry acme' })
})

describe('looking packages up where they come from', () => {
  let root: string
  let asked: string[]

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'buddy-registries-'))
    asked = []
    spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL) => {
      const { host, pathname } = new URL(String(input))
      asked.push(host)
      if (host !== 'pypi.acme.test' || pathname !== '/simple/acme-core/')
        return new Response('not here', { status: 404 })
      return Response.json({
        files: [
          { 'filename': 'acme_core-1.0-py3-none-any.whl' },
          { 'filename': 'acme-core-1.4.0.tar.gz', 'upload-time': '2026-01-02T00:00:00Z', 'hashes': { sha256: 'aa' } },
          { filename: 'acme_core-1.4.0-py3-none-any.whl', hashes: { sha256: 'bb' } },
          { filename: 'acme_core-1.5.0-py3-none-any.whl', yanked: 'broken' },
          { filename: 'acme_core-2.0.0rc1-py3-none-any.whl' },
        ],
      })
    }) as unknown as typeof fetch)
  })

  afterEach(async () => {
    mock.restore()
    await rm(root, { recursive: true, force: true })
  })

  async function scan(files: Record<string, string>) {
    for (const [path, content] of Object.entries(files))
      await Bun.write(join(root, path), content)
    return scanEcosystems({ dir: root, logger: Logger.silent() })
  }

  it('success case - finds updates on the index a manifest names', async () => {
    const { updates, unchecked } = await scan({ 'requirements.txt': '-i https://pypi.acme.test/simple/\nacme-core==1.0\n' })

    expect(updates).toMatchObject([{ name: 'acme-core', newVersion: '1.4.0', publishedAt: new Date('2026-01-02T00:00:00Z') }])
    expect(unchecked).toEqual([])
    expect(asked).toEqual(['pypi.acme.test'])
  })

  it('failure case - never asks a public registry, and says what it could not check', async () => {
    const { updates, unchecked } = await scan({
      'requirements.txt': '--index-url https://ann:secret@pypi.acme.test/simple\nwith-login==1.0\n',
      'py/requirements.txt': '--index-url https://pypi.acme.test/simple\nmissing==1.0\n',
      'Gemfile': 'source "https://gems.acme.test"\ngem "billing", "~> 1.0"\n',
      'Cargo.toml': '[dependencies]\nacme = { version = "1.0", registry = "acme" }\n',
    })

    expect(updates).toEqual([])
    expect(unchecked.sort()).toEqual(['acme', 'billing', 'missing', 'with-login'])
    expect(asked.sort()).toEqual(['gems.acme.test', 'pypi.acme.test'])
  })
})
