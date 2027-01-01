import { expect, it } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { licenseCatalogView, packagedLicenses, packLicenses, readLicenseCatalog } from '../src/open-source-licenses'
import { renderHarnessTemplate } from '../src/views'

it('reads installed runtime versions and complete package notices without exposing host paths', async () => {
  const root = await mkdtemp(join(tmpdir(), 'harness-license-test-'))
  async function fixture(path: string, manifest: object, notice?: string) {
    const folder = join(root, path)
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'package.json'), JSON.stringify(manifest))
    if (notice) await writeFile(join(folder, 'LICENSE.md'), notice)
  }

  try {
    const text = 'First line\n\n  Full attribution for authors. <script>Literal text</script>\n'
    await fixture('.', { name: 'harness', dependencies: { sample: '*', '@iconify-json/sample': '*' }, devDependencies: { ignored: '*' } })
    await fixture('packages/server', { dependencies: { sample: '*' } })
    await fixture('packages/client', { dependencies: { sample: '*' } })
    await fixture('node_modules/sample', { name: 'sample', version: '2.0.0', license: 'MIT', repository: { url: 'git+https://example.org/sample/repo.git?reference=fixture' }, dependencies: { 'extra-package': '*' } }, text)
    await fixture('packages/server/node_modules/sample', { name: 'sample', version: '1.0.0', license: 'ISC' }, 'An older edition.')
    await fixture('node_modules/extra-package', { name: 'extra-package', version: '3.0.0', license: 'BSD-2-Clause' })
    await fixture('node_modules/@iconify-json/sample', { name: '@iconify-json/sample', version: '1.0.0', license: 'MIT', repository: 'javascript:fixture' })
    await writeFile(join(root, 'node_modules/@iconify-json/sample/info.json'), JSON.stringify({
      author: { name: 'Fixture icon authors' },
      license: { url: 'https://example.org/icons/LICENSE' },
    }))
    await fixture('node_modules/ignored', { name: 'ignored', version: '1.0.0' }, 'Development only')
    const catalog = await readLicenseCatalog(root)
    expect(catalog.map(item => item.id)).toEqual(['@iconify-json/sample@1.0.0', 'extra-package@3.0.0', 'sample@1.0.0', 'sample@2.0.0'])

    // A packaged app reads the list it was built with, wherever it is installed.
    const packed = await packLicenses(root)
    expect(packed).not.toContain(tmpdir())
    await mkdir(join(root, packagedLicenses, '..'), { recursive: true })
    await writeFile(join(root, packagedLicenses), packed)
    await writeFile(join(root, 'node_modules/extra-package/package.json'), '{}')
    const readBack = await readLicenseCatalog(root)
    const notices = (entry: { files: Map<string, string> }) => Promise.all([...entry.files.values()].map(path => readFile(path, 'utf8')))
    expect(readBack.map(({ files, ...entry }) => entry)).toEqual(catalog.map(({ files, ...entry }) => entry))
    expect(await Promise.all(readBack.map(notices))).toEqual(await Promise.all(catalog.map(notices)))

    const from = '/s/123?workspace=456#turn-7'
    const list = await licenseCatalogView(catalog, new URLSearchParams({ from, q: 'sample MIT' }))
    const link = list.entries.find(entry => entry.id === 'sample@2.0.0')!
    expect(link.surfaces).toBe('App and framework, Workspace client')
    const selected = await licenseCatalogView(catalog, new URL(link.href, 'http://buddy.local').searchParams)
    expect(selected.notices).toEqual([{ name: 'LICENSE.md', text }])
    expect(new URL(selected.aboutHref, 'http://buddy.local').searchParams.get('from')).toBe(from)
    expect(selected.query).toBe('sample MIT')
    expect(selected.selected?.source).toBe('https://example.org/sample/repo')
    expect(JSON.stringify(selected)).not.toContain(root)
    const template = join(import.meta.dir, '../../../resources/views/buddy-licenses.stx')
    const html = await renderHarnessTemplate(template, { ...selected, __stx_inject_css: false })
    expect(html).toContain('&lt;script&gt;Literal text&lt;/script&gt;')
    expect(html).not.toContain('<script>Literal text</script>')
    expect(html).toContain('href="https://example.org/sample/repo"')

    const icon = await licenseCatalogView(catalog, new URLSearchParams({ package: '@iconify-json/sample@1.0.0' }))
    expect(icon.selected?.source).toBe('')
    expect(icon.selected?.attribution).toEqual({ name: 'Fixture icon authors', licenseUrl: 'https://example.org/icons/LICENSE' })
    const iconHtml = await renderHarnessTemplate(template, { ...icon, __stx_inject_css: false })
    expect(iconHtml).toContain('Icons by Fixture icon authors')
    expect(iconHtml).toContain('href="https://example.org/icons/LICENSE"')
    expect(iconHtml).not.toContain('javascript:fixture')
    expect((await licenseCatalogView(catalog, new URLSearchParams({ package: 'extra-package@3.0.0' }))).notices).toEqual([])

    const missing = await licenseCatalogView(catalog, new URLSearchParams({ package: '../LICENSE.md', from: '//other.example' }))
    expect(missing.missing).toBe(true)
    expect(missing.from).toBe('/')
    expect(missing.notices).toEqual([])
  }
  finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('matches native tool notices to the installed release and keeps unknown versions separate', async () => {
  const root = join(import.meta.dir, '../../..')
  const catalog = await readLicenseCatalog(root, { bun: '1.3.14', craft: '0.0.553', den: '0.2.3' })
  const expected = [
    ['native:bun@1.3.14', 'Bun', 'bun-v1.3.14', /JavaScriptCore/u],
    ['native:craft@0.0.553', 'Craft', 'v0.0.553', /Permission is hereby granted/u],
    ['native:den@0.2.3', 'Den', 'v0.2.3', /Permission is hereby granted/u],
  ] as const
  for (const [id, name, tag, text] of expected) {
    const view = await licenseCatalogView(catalog, new URLSearchParams({ package: id }))
    expect(view.selected?.name).toBe(name)
    expect(view.selected?.upstreamLicense).toEndWith('/blob/' + tag + '/LICENSE.md')
    expect(view.notices[0]?.text).toMatch(text)
  }

  const unknown = await readLicenseCatalog(root, { bun: '99.0.1', den: '' })
  const future = await licenseCatalogView(unknown, new URLSearchParams({ package: 'native:bun@99.0.1' }))
  expect(future.selected?.version).toBe('99.0.1')
  expect(future.selected?.upstreamLicense).toEndWith('/blob/HEAD/LICENSE.md')
  expect(future.notices).toEqual([])
  const unreported = await licenseCatalogView(unknown, new URLSearchParams({ package: 'native:den' }))
  expect(unreported.selected?.version).toBe('')
  expect(unknown.filter(entry => entry.id.startsWith('native:craft'))).toEqual([])
})
