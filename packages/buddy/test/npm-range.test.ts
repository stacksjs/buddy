import { describe, expect, it } from 'bun:test'
import { setJsonString } from '../src/utils/json-edit'
import { rewriteNpmRange } from '../src/utils/npm-range'

describe('rewriteNpmRange', () => {
  it.each([
    ['^1.2.0', '2.0.0', '^2.0.0'],
    ['~1.2.0', '1.3.4', '~1.3.4'],
    ['1.2.0', '1.3.0', '1.3.0'],
    ['=1.2.0', '1.3.0', '=1.3.0'],
    ['v1.2.0', '1.3.0', 'v1.3.0'],
    ['>=1.2.0', '2.0.0', '>=2.0.0'],
    ['^18', '19.1.0', '^19.1.0'],
    ['^1.0.0-beta.1', '1.0.0', '^1.0.0'],
  ])('keeps the operator of %s', (range, version, expected) => {
    expect(rewriteNpmRange(range, version)).toBe(expected)
  })

  it.each([
    ['1.x', '2.3.4', '2.x'],
    ['1.2.x', '1.3.4', '1.3.x'],
    ['1.*', '2.0.0', '2.*'],
    ['18', '19.1.0', '19'],
    ['~1.2', '1.4.7', '~1.4'],
    ['=1.2', '1.4.7', '=1.4'],
  ])('keeps the precision of %s', (range, version, expected) => {
    expect(rewriteNpmRange(range, version)).toBe(expected)
  })

  it.each([
    ['1.x', '1.9.0'],
    ['18', '18.3.1'],
    ['^17.0.0 || ^18.0.0', '18.2.0'],
    ['1.0.0 - 2.0.0', '1.5.0'],
  ])('has nothing to write when %s already covers %s', (range, version) => {
    expect(rewriteNpmRange(range, version)).toBeNull()
  })

  it.each([
    ['^17.0.0 || ^18.0.0', '19.1.0', '^17.0.0 || ^18.0.0 || ^19.0.0'],
    ['1.0.0 - 2.0.0', '2.4.0', '1.0.0 - 2.4.0'],
    ['>=1.2.0 <2.0.0', '1.9.0', '>=1.9.0 <2.0.0'],
    ['>=1.2.0 <2.0.0', '2.1.0', '>=2.1.0 <3.0.0'],
    ['>=1.2.0 <1.5.0', '1.7.3', '>=1.7.3 <1.8.0'],
    ['>=1.2 <2', '3.0.1', '>=3.0.1 <4'],
    ['>= 1.2.0 <= 1.9.0', '2.0.0', '>=2.0.0 <=2.0.0'],
    ['>1.2.0', '2.0.0', '>=2.0.0'],
  ])('keeps the shape of %s', (range, version, expected) => {
    expect(rewriteNpmRange(range, version)).toBe(expected)
  })

  it.each(['<2.0.0', '<=2.0.0', 'latest', '*', 'workspace:*', 'github:a/b', ''])('leaves %p alone', (range) => {
    expect(rewriteNpmRange(range, '3.0.0')).toBeNull()
  })

  it('widens a peer range instead of raising its floor', () => {
    expect(rewriteNpmRange('^17.0.0', '17.5.0', { widen: true })).toBeNull()
    expect(rewriteNpmRange('>=16', '19.0.0', { widen: true })).toBeNull()
    expect(rewriteNpmRange('^17.0.0', '18.2.0', { widen: true })).toBe('^17.0.0 || ^18.0.0')
    expect(rewriteNpmRange('^0.4.0', '0.5.3', { widen: true })).toBe('^0.4.0 || ^0.5.0')
    expect(rewriteNpmRange('^0.0.3', '0.0.4', { widen: true })).toBe('^0.0.3 || ^0.0.4')
  })
})

describe('setJsonString', () => {
  const manifest = '{\r\n\t"a": { "x": [1, {"dependencies": {"react": "no"}}], "y": "}" },\r\n\t"dependencies": {"re\\u0061ct" : "^18.0.0", "b":true},\r\n\t"devDependencies": { "react": "^18.0.0" }\r\n}\r\n'

  it('changes only the value at the path', () => {
    expect(setJsonString(manifest, ['dependencies', 'react'], '^19.0.0'))
      .toBe(manifest.replace('"re\\u0061ct" : "^18.0.0"', '"re\\u0061ct" : "^19.0.0"'))
  })

  it.each([[['missing']], [['dependencies', 'b']], [['dependencies', 'react', 'deeper']], [['dependencies']]])('returns the document untouched for %j', (path) => {
    expect(setJsonString(manifest, path, 'x')).toBe(manifest)
  })
})
