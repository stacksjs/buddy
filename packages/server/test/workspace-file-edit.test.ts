import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { workspaceGitEnvironment } from '../src/git-environment'
import { createWorkspaceFile, parseGitDiffGutter, readWorkspaceFileGitDiff, respondWorkspaceFile, saveWorkspaceFile } from '../src/workspace-files'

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
function create(path: string, body: object = {}) {
  const url = at('content', path)
  return createWorkspaceFile(root, url, new Request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }))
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

describe('creating workspace files with strict path confinement', () => {
  it('creates nested files inside the workspace and refuses duplicates', async () => {
    const res = await create('src/nested/new-file.ts', { text: 'export const ok = true\n' })
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body).toMatchObject({ path: 'src/nested/new-file.ts', size: 23 })
    expect(read('src/nested/new-file.ts')).toBe('export const ok = true\n')
    expect((await preview('src/nested/new-file.ts')).version).toBe(body.version)

    const duplicate = await create('src/nested/new-file.ts', { text: 'overwrite\n' })
    expect(duplicate.status).toBe(409)
    expect(read('src/nested/new-file.ts')).toBe('export const ok = true\n')
  })

  it('rejects traversal, vcs directories, null bytes, and symlink directory escapes', async () => {
    const outsideDir = join(base, 'outside-dir')
    mkdirSync(outsideDir, { recursive: true })
    symlinkSync(outsideDir, join(root, 'symdir'))

    for (const bad of ['../pwn.ts', 'src/../../pwn.ts', '/tmp/pwn.ts', '.git/hooks/pre-commit', 'a\0b.ts', 'dir/', 'symdir/pwn.ts', 'src\\win.ts']) {
      const res = await create(bad, { text: 'nope\n' })
      expect(res.status).toBeGreaterThanOrEqual(400)
      expect(res.status).toBeLessThan(500)
    }
    expect(existsSync(join(base, 'pwn.ts'))).toBe(false)
    expect(existsSync(join(outsideDir, 'pwn.ts'))).toBe(false)
    expect((await create('src/bad-type.ts', { text: 123 })).status).toBe(400)
    expect((await create('src/too-big.ts', { text: 'x'.repeat(300 * 1024) })).status).toBe(413)
  })
})

describe('workspace file git diff gutter markers', () => {
  it('parses unified zero-context hunks into added, modified, and deleted lines', () => {
    const patch = [
      '@@ -0,0 +1,2 @@',
      '+first',
      '+second',
      '@@ -5 +5 @@',
      '-old',
      '+new',
      '@@ -10,2 +10,4 @@',
      '-a',
      '-b',
      '+a2',
      '+b2',
      '+c3',
      '+d4',
      '@@ -20,3 +19,0 @@',
      '-x',
      '-y',
      '-z',
    ].join('\n')
    expect(parseGitDiffGutter(patch)).toEqual({
      added: [1, 2, 12, 13],
      modified: [5, 10, 11],
      deleted: [19],
    })
  })

  it('computes live git gutter markers and tree status badges against HEAD', async () => {
    const repo = join(base, 'git-repo')
    mkdirSync(join(repo, 'src'), { recursive: true })
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env: workspaceGitEnvironment(), stdio: 'pipe' })
    git('init')
    git('config', 'user.name', 'Test User')
    git('config', 'user.email', 'test@example.com')
    writeFileSync(join(repo, 'src/app.ts'), 'const a = 1\nconst b = 2\nconst c = 3\n')
    writeFileSync(join(repo, 'clean.ts'), 'export const clean = true\n')
    git('add', '.')
    git('commit', '-m', 'init')

    // Modify line 2 and add line 4; also create an untracked file.
    writeFileSync(join(repo, 'src/app.ts'), 'const a = 1\nconst b = 20\nconst c = 3\nconst d = 4\n')
    writeFileSync(join(repo, 'untracked.ts'), 'export const fresh = 1\n')

    const modifiedDiff = await readWorkspaceFileGitDiff(repo, 'src/app.ts', 4)
    expect(modifiedDiff).toEqual({ status: 'modified', added: [4], modified: [2], deleted: [] })
    expect(await readWorkspaceFileGitDiff(repo, 'clean.ts', 1)).toEqual({ status: 'clean', added: [], modified: [], deleted: [] })
    expect(await readWorkspaceFileGitDiff(repo, 'untracked.ts', 1)).toEqual({ status: 'untracked', added: [1], modified: [], deleted: [] })

    const previewUrl = at('preview', 'src/app.ts')
    const previewJson = await (await respondWorkspaceFile(repo, previewUrl, new Request(previewUrl))).json()
    expect(previewJson.gitDiff).toEqual({ status: 'modified', added: [4], modified: [2], deleted: [] })

    const treeUrl = at('tree', '')
    const treeJson = await (await respondWorkspaceFile(repo, treeUrl, new Request(treeUrl))).json()
    const srcFolder = treeJson.entries.find((entry: { path: string }) => entry.path === 'src')
    const untrackedEntry = treeJson.entries.find((entry: { path: string }) => entry.path === 'untracked.ts')
    expect(srcFolder?.gitStatus).toBe('M')
    expect(untrackedEntry?.gitStatus).toBe('?')

    // Saving returns refreshed gitDiff immediately.
    const saveUrl = at('content', 'src/app.ts')
    const saveRes = await saveWorkspaceFile(repo, saveUrl, new Request(saveUrl, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'const a = 1\nconst b = 2\nconst c = 3\n', version: previewJson.version }),
    }))
    expect(saveRes.status).toBe(200)
    expect((await saveRes.json()).gitDiff).toEqual({ status: 'clean', added: [], modified: [], deleted: [] })
  })
})
