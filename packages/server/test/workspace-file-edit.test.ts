import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { respondWorkspaceFile, saveWorkspaceFile } from '../src/workspace-files'

let base: string
let root: string
beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'harness-file-edit-'))
  root = join(base, 'project')
  mkdirSync(join(root, 'src'), { recursive: true })
})
afterAll(() => rmSync(base, { recursive: true, force: true }))

const at = (action: string, path: string) => new URL(`http://localhost/workspace-files/${action}?${new URLSearchParams({ path })}`)
const read = (path: string) => readFileSync(join(root, path), 'utf8')
async function preview(path: string) {
  return await (await respondWorkspaceFile(root, at('preview', path), new Request(at('preview', path)))).json()
}
async function page(path: string) {
  const response = await respondWorkspaceFile(root, at('content', path), new Request(at('content', path)))
  return { response, html: await response.text() }
}
function save(path: string, body: object) {
  const url = at('content', path)
  return saveWorkspaceFile(root, url, new Request(url, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }))
}

describe('editing a workspace file', () => {
  it('replaces the text and keeps the mode, the line endings, and the byte order mark', async () => {
    writeFileSync(join(root, 'src/run.sh'), '\uFEFFecho one\r\necho two\r\n')
    chmodSync(join(root, 'src/run.sh'), 0o755)
    const { text, version } = await preview('src/run.sh')
    expect(text).toBe('echo one\necho two\n')
    const saved = await save('src/run.sh', { text: 'echo one\necho three\n', version })
    expect(saved.status).toBe(200)
    expect(read('src/run.sh')).toBe('\uFEFFecho one\r\necho three\r\n')
    expect(statSync(join(root, 'src/run.sh')).mode & 0o777).toBe(0o755)
    expect(readdirSync(join(root, 'src'))).toEqual(['run.sh'])
    // The returned version is the one the next save has to name.
    const { version: next } = await saved.json()
    expect((await preview('src/run.sh')).version).toBe(next)
  })

  it('refuses to replace a change made since the file was opened', async () => {
    writeFileSync(join(root, 'notes.txt'), 'first\n')
    const { version } = await preview('notes.txt')
    writeFileSync(join(root, 'notes.txt'), 'changed by the agent\n')
    const refused = await save('notes.txt', { text: 'mine\n', version })
    expect(refused.status).toBe(409)
    expect(await refused.json()).toMatchObject({ conflict: true })
    expect(read('notes.txt')).toBe('changed by the agent\n')
  })

  it('edits a link target inside the project and nothing outside it', async () => {
    writeFileSync(join(root, 'real.txt'), 'one\n')
    symlinkSync('real.txt', join(root, 'link.txt'))
    writeFileSync(join(base, 'outside.txt'), 'private\n')
    symlinkSync(join(base, 'outside.txt'), join(root, 'escape.txt'))
    expect((await save('link.txt', { text: 'two\n', version: (await preview('link.txt')).version })).status).toBe(200)
    expect(read('real.txt')).toBe('two\n')
    expect(statSync(join(root, 'link.txt')).isFile()).toBe(true)
    for (const path of ['escape.txt', '../outside.txt', '.git/config', '']) expect((await save(path, { text: 'x', version: 'x' })).status).toBe(404)
    expect(readFileSync(join(base, 'outside.txt'), 'utf8')).toBe('private\n')
  })

  it('offers editing only for text it can write back unchanged', async () => {
    writeFileSync(join(root, 'mixed.txt'), 'a\r\nb\n')
    writeFileSync(join(root, 'long.txt'), 'x'.repeat(300 * 1024))
    writeFileSync(join(root, 'latin.txt'), Buffer.from([0x63, 0x61, 0x66, 0xE9, 0x0A]))
    writeFileSync(join(root, 'empty.txt'), '')
    for (const path of ['mixed.txt', 'long.txt', 'latin.txt']) {
      expect((await preview(path)).version).toBeUndefined()
      expect((await save(path, { text: 'x', version: 'x' })).status).toBe(409)
    }
    expect((await save('empty.txt', { text: 'now full\n', version: (await preview('empty.txt')).version })).status).toBe(200)
    expect((await save('empty.txt', { text: 'y'.repeat(300 * 1024), version: (await preview('empty.txt')).version })).status).toBe(413)
    expect(read('empty.txt')).toBe('now full\n')
    expect((await save('empty.txt', { text: 7 })).status).toBe(400)
  })
})

describe('reading a workspace file as a page', () => {
  it('formats Markdown without scripts, links, or the app’s buttons', async () => {
    writeFileSync(join(root, 'README.md'), '# Title\n\n<script>alert(1)</script>\n\n[site](https://example.com)\n\n```ts\nconst a = 1\n```\n')
    expect(await preview('README.md')).toMatchObject({ kind: 'text', rendered: true })
    const { response, html } = await page('README.md')
    expect(response.headers.get('content-security-policy')).toStartWith('sandbox;')
    expect(html).toContain('<h1>Title</h1>')
    expect(html).toContain('const a = 1')
    expect(html).not.toMatch(/<script|href=|<button/u)
  })

  it('shows notebook cells with their output', async () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 13, 10, 26, 10]), Buffer.alloc(16)]).toString('base64')
    writeFileSync(join(root, 'chart.ipynb'), JSON.stringify({ cells: [
      { cell_type: 'markdown', source: ['## Sales'] },
      { cell_type: 'code', source: 'plot("<b>")', execution_count: 3, outputs: [
        { output_type: 'stream', text: 'done' }, { output_type: 'display_data', data: { 'image/png': png } },
        { output_type: 'error', ename: 'ValueError', evalue: '<i>bad</i>' },
      ] },
    ] }))
    const { html } = await page('chart.ipynb')
    expect(html).toContain('<h2>Sales</h2>')
    expect(html).toContain('In [3]')
    expect(html).toContain('plot(&quot;&lt;b&gt;&quot;)')
    expect(html).toContain(`src="data:image/png;base64,${png}"`)
    expect(html).toContain('ValueError: &lt;i&gt;bad&lt;/i&gt;')
    writeFileSync(join(root, 'broken.ipynb'), 'not json')
    expect((await page('broken.ipynb')).html).toContain('could not be parsed')
  })

  it('explains a book it cannot open', async () => {
    writeFileSync(join(root, 'bad.epub'), Buffer.from([0x50, 0x4B, 0, 0, 1, 2]))
    expect(await preview('bad.epub')).toMatchObject({ kind: 'binary', rendered: true })
    const { response, html } = await page('bad.epub')
    expect(response.status).toBe(200)
    expect(html).toContain('could not be opened')
  })
})
