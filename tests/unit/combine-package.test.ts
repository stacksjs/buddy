import { expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { combinePackage, keepPlace } from '../../scripts/support/combine-package'

it('combines a package without splitting its state or losing where its files were', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'combine-')))
  try {
    const dist = join(root, 'dist')
    mkdirSync(join(dist, 'deep'), { recursive: true })
    writeFileSync(join(root, 'package.json'), '{ "type": "module" }')
    writeFileSync(join(dist, 'count.js'), 'let n = 0\nexport const add = () => ++n\n')
    writeFileSync(join(dist, 'index.js'), 'export { add } from "./count.js"\nexport { dir, url, path } from "./deep/place.js"\n')
    writeFileSync(join(dist, 'deep/place.js'), 'export const dir = import.meta.dir, url = import.meta.url, path = import.meta.path\n')
    writeFileSync(join(dist, 'deep/other.js'), 'export { add } from "../count.js"\nexport { join } from "node:path"\n')
    writeFileSync(join(dist, 'unused.js'), 'export const unused = true\n')

    expect(await combinePackage(root, ['index', 'deep/other'])).toBe(4)
    const main = await import(join(dist, 'index.js'))
    const other = await import(join(dist, 'deep/other.js'))
    main.add()
    expect(other.add()).toBe(2)
    expect(other.join('a', 'b')).toBe('a/b')
    expect(main.dir).toBe(join(dist, 'deep'))
    expect(main.path).toBe(join(dist, 'deep/place.js'))
    expect(main.url).toBe(Bun.pathToFileURL(join(dist, 'deep/place.js')).href)
    expect(readdirSync(dist).some(name => name.startsWith('part-'))).toBe(true)
    expect(existsSync(join(dist, 'unused.js'))).toBe(true)
    await expect(combinePackage(root, ['missing'])).rejects.toThrow('has no missing')
  }
  finally { rmSync(root, { recursive: true, force: true }) }
})

it('leaves text about import.meta alone', () => {
  const source = 'const hint = "move `import.meta.url` out", found = /import\\.meta\\.url/.test(page)\n'
  expect(keepPlace(source, 'deep/a.js')).toBe(source)
  expect(keepPlace('import.meta.dir', 'a.js')).toBe('import.meta.dir')
})
