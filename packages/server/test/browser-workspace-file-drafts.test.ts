import type { WorkspaceFilesState } from '../src/browser-workspace-files'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { languageForFilePath } from '../src/browser-code-editor'
import { buildOpenTabs, createWorkspaceFiles } from '../src/browser-workspace-files'

const realFetch = globalThis.fetch
const realStore = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
let disk: { text: string, version: string }
let answer: () => Promise<void>
let full: boolean

beforeEach(() => {
  disk = { text: 'one\n', version: 'v1' }
  answer = async () => {}
  full = false
  const kept = new Map<string, string>()
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem(key: string, value: string) {
      if (full) throw new Error('QuotaExceededError')
      kept.set(key, value)
    },
    removeItem: (key: string) => { kept.delete(key) },
  } })
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    const path = new URL(input, 'http://localhost').searchParams.get('path')
    if (init?.method !== 'PUT') return Response.json({ path, size: 1, kind: 'text', ...disk })
    const { text, version } = JSON.parse(String(init.body))
    await answer()
    if (version !== disk.version) return Response.json({ error: 'Changed', conflict: true }, { status: 409 })
    disk = { text, version: version + '+' }
    return Response.json({ version: disk.version, size: text.length })
  }) as typeof fetch
})
afterEach(() => {
  globalThis.fetch = realFetch
  if (realStore) Object.defineProperty(globalThis, 'sessionStorage', realStore)
  else Reflect.deleteProperty(globalThis, 'sessionStorage')
})

function pane() {
  let state!: WorkspaceFilesState
  const files = createWorkspaceFiles({ session: '4' }, (next) => { state = next })
  return { files, state: () => state }
}

it('keeps unsaved text for its file across files and page loads', async () => {
  const first = pane()
  await first.files.openFile('a.ts')
  first.files.edit()
  first.files.change('mine\n')
  await first.files.openFile('b.ts')
  expect(first.state().draft).toBeNull()
  const second = pane()
  await second.files.openFile('a.ts')
  expect(second.state()).toMatchObject({ draft: { text: 'mine\n', version: 'v1' }, conflict: false })
  second.files.discard()
  await pane().files.openFile('a.ts')
  await second.files.openFile('a.ts')
  expect(second.state().draft).toBeNull()
})

it('keeps unsaved text in the page when the browser store is full', async () => {
  const { files, state } = pane()
  await files.openFile('a.ts')
  files.edit()
  full = true
  files.change('mine\n')
  await files.openFile('b.ts')
  await files.openFile('a.ts')
  expect(state().draft?.text).toBe('mine\n')
})

it('asks before replacing a newer file, and says so when it reopens one', async () => {
  const { files, state } = pane()
  await files.openFile('a.ts')
  files.edit()
  files.change('mine\n')
  disk = { text: 'agent\n', version: 'v2' }
  expect(await files.save()).toBe(false)
  expect(state()).toMatchObject({ conflict: true, saving: false, draft: { text: 'mine\n' } })
  await files.openFile('a.ts')
  expect(state().conflict).toBe(true)
  expect(await files.save(true)).toBe(true)
  expect(disk.text).toBe('mine\n')
  expect(state()).toMatchObject({ conflict: false, draft: null, preview: { text: 'mine\n', version: 'v2+' } })
})

it('keeps what is typed while a save is running', async () => {
  const { files, state } = pane()
  await files.openFile('a.ts')
  files.edit()
  files.change('two\n')
  answer = async () => files.change('two and more\n')
  expect(await files.save()).toBe(true)
  expect(state()).toMatchObject({ draft: { text: 'two and more\n', version: 'v1+' }, preview: { text: 'two\n' } })
  answer = async () => { throw new Error('offline') }
  expect(await files.save()).toBe(false)
  expect(state().saveError).toContain('Your text is kept')
  expect(state().draft?.text).toBe('two and more\n')
})

it('tracks multiple open tabs, disambiguated labels, dirty state, tab switching, and closing', async () => {
  const { files, state } = pane()
  await files.openFile('src/index.ts')
  await files.openFile('test/index.ts')
  await files.openFile('README.md')

  expect(state().tabs.map(tab => tab.label)).toEqual(['src/index.ts', 'test/index.ts', 'README.md'])
  expect(state().tabs.every(tab => !tab.dirty)).toBe(true)

  // Editing marks only the edited tab dirty, even after switching tabs.
  files.edit()
  files.change('updated\n')
  expect(files.isTabDirty('README.md')).toBe(true)
  expect(state().tabs.find(tab => tab.path === 'README.md')?.dirty).toBe(true)

  await files.switchTab(0)
  expect(state().selected).toBe('src/index.ts')
  expect(state().tabs.find(tab => tab.path === 'README.md')?.dirty).toBe(true)
  expect(state().tabs.find(tab => tab.path === 'src/index.ts')?.dirty).toBe(false)

  // Closing the active tab activates its neighbor.
  const next = files.closeTab('src/index.ts')
  expect(next).toBe('test/index.ts')
  expect(state().tabs.map(tab => tab.path)).toEqual(['test/index.ts', 'README.md'])
  expect(state().tabs.find(tab => tab.path === 'test/index.ts')?.label).toBe('index.ts')

  // Closing a background dirty tab clears its draft.
  files.closeTab('README.md')
  expect(files.isTabDirty('README.md')).toBe(false)
  expect(state().tabs.map(tab => tab.path)).toEqual(['test/index.ts'])
})

it('maps file paths to syntax languages and disambiguates duplicate tab names', () => {
  expect(languageForFilePath('src/app.ts')).toBe('typescript')
  expect(languageForFilePath('resources/views/harness.stx')).toBe('html')
  expect(languageForFilePath('config/settings.json')).toBe('json')
  expect(languageForFilePath('Dockerfile')).toBe('dockerfile')
  expect(languageForFilePath('UNKNOWN')).toBe('plaintext')

  const tabs = buildOpenTabs(['a/mod.ts', 'b/mod.ts', 'readme.md'], path => path === 'a/mod.ts', () => undefined)
  expect(tabs).toEqual([
    { path: 'a/mod.ts', name: 'mod.ts', label: 'a/mod.ts', dirty: true },
    { path: 'b/mod.ts', name: 'mod.ts', label: 'b/mod.ts', dirty: false },
    { path: 'readme.md', name: 'readme.md', label: 'readme.md', dirty: false },
  ])
})
