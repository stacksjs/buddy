import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { folderPath } from '../src/browser-file-mentions'
import { createWorkspaceFileSearch } from '../src/workspace-file-search'

let root = ''
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'harness-file-search-')) })
afterEach(() => rmSync(root, { recursive: true, force: true }))

test('finds folders only when asked and never one outside the project', async () => {
  mkdirSync(join(root, 'src/server/routes'), { recursive: true })
  mkdirSync(join(root, 'node_modules/server'), { recursive: true })
  writeFileSync(join(root, 'src/server/routes/users.ts'), '')
  writeFileSync(join(root, 'node_modules/server/index.js'), '')
  symlinkSync(tmpdir(), join(root, 'server-link'))
  const search = createWorkspaceFileSearch()
  expect(await search(root, 'server')).toEqual(['src/server/routes/users.ts'])
  expect(await search(root, 'server', { folders: true })).toEqual(['src/server/', 'src/server/routes/', 'src/server/routes/users.ts'])
  expect(await search(root, 'src/server/', { folders: true })).toContain('src/server/')
})

test('names a folder as code, even with a backtick in it', () => {
  expect(folderPath('src/server/')).toBe('`src/server/`')
  expect(folderPath('a`b/')).toBe('`` a`b/ ``')
})
