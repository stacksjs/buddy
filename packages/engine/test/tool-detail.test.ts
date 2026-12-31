import { describe, expect, it } from 'bun:test'
import { toolDetail } from '../src/tool-detail'

describe('toolDetail', () => {
  it('names what each kind of call worked on', () => {
    expect(toolDetail('Bash', { command: 'bun test', description: 'Run tests' }, '/work')).toBe('bun test')
    expect(toolDetail('shell', { command: ['git', 'status'], cwd: '/work' })).toBe('git status')
    expect(toolDetail('Read', { file_path: '/work/src/a.ts' }, '/work')).toBe('src/a.ts')
    expect(toolDetail('Read', { file_path: '/worktree/a.ts' }, '/work')).toBe('/worktree/a.ts')
    expect(toolDetail('Grep', { pattern: 'TODO', path: '/work/src' }, '/work')).toBe('TODO in src')
    expect(toolDetail('WebFetch', { url: 'https://example.com' })).toBe('https://example.com')
    expect(toolDetail('Task', { description: 'Review the parser', prompt: 'long instructions' })).toBe('Review the parser')
    expect(toolDetail('edit', { changes: ['a', 'b', 'c', 'd'].map(path => ({ path, diff: 'secret' })) })).toBe('a, b, c and 1 more')
    expect(toolDetail('edit', { changes: { 'a.ts': { type: 'add', content: 'secret' } } })).toBe('a.ts')
  })

  it('leaves out contents, repeats, and shapes it does not know', () => {
    expect(toolDetail('Write', { content: 'secret' })).toBeUndefined()
    expect(toolDetail('ls', { command: 'ls' })).toBeUndefined()
    expect(toolDetail('x', null)).toBeUndefined()
    expect(toolDetail('x', { command: 7, changes: 3, path: '' })).toBeUndefined()
    expect(toolDetail('Bash', { command: 'x'.repeat(900) })).toHaveLength(503)
  })
})
