import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectPreparedPages, installPreparedPages, pageStateDirectory } from '../src/prepared-pages'

describe('pages prepared by the build', () => {
  let directory = ''
  beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'buddy-pages-')) })
  afterEach(() => rmSync(directory, { recursive: true, force: true }))

  /** A build whose render left one compiled page and one file it links. */
  function build(name: string, page: string): string {
    const state = join(directory, `${name}-state`)
    mkdirSync(join(state, 'page-plans'), { recursive: true })
    mkdirSync(join(state, 'css-assets'))
    mkdirSync(join(state, 'bundle-tmp'))
    writeFileSync(join(state, 'page-plans', `${name}.json`), page)
    writeFileSync(join(state, 'css-assets/a.css'), '.a{}')
    const output = join(directory, name)
    collectPreparedPages(state, output)
    return output
  }

  it('puts a build in place once, and the next one over it', () => {
    const state = pageStateDirectory(join(directory, 'data'))
    const first = build('one', 'first')
    expect(existsSync(join(first, 'bundle-tmp'))).toBe(false)
    expect(installPreparedPages(first, state)).toBe(true)
    expect(readFileSync(join(state, 'page-plans/one.json'), 'utf8')).toBe('first')
    expect(readFileSync(join(state, 'css-assets/a.css'), 'utf8')).toBe('.a{}')

    // What the app compiled for itself since stays for as long as the version does.
    writeFileSync(join(state, 'page-plans/own.json'), 'own')
    writeFileSync(join(state, 'css-assets/own.css'), '.own{}')
    expect(installPreparedPages(first, state)).toBe(false)
    expect(readdirSync(join(state, 'page-plans')).sort()).toEqual(['one.json', 'own.json'])

    expect(installPreparedPages(build('two', 'second'), state)).toBe(true)
    expect(readdirSync(join(state, 'page-plans'))).toEqual(['two.json'])
    // An open window may still ask for a file of the version before.
    expect(existsSync(join(state, 'css-assets/own.css'))).toBe(true)
  })

  it('leaves a folder alone when the app came without pages', () => {
    const state = pageStateDirectory(join(directory, 'data'))
    expect(installPreparedPages(join(directory, 'missing'), state)).toBe(false)
    expect(existsSync(state)).toBe(false)
  })

  it('refuses a build that compiled nothing', () => {
    expect(() => collectPreparedPages(join(directory, 'empty'), join(directory, 'out'))).toThrow('stx compiled no page.')
  })
})
