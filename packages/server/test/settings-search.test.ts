import { expect, test } from 'bun:test'
import { searchSettings } from '../src/settings-location'

const settings = { appearance: ['Appearance', 'Text size'], threads: ['Permissions', 'Days before auto-settle'], projects: ['Permissions for new threads'] }
const ids = (query: string) => searchSettings(query, settings).map(match => match.id)

test('settings are found by section, by their own name, and by what people call them', () => {
  expect(ids('appear')).toEqual(['appearance'])
  expect(searchSettings('text size', settings)[0]).toEqual({ id: 'appearance', setting: 'Text size' })
  expect(ids('theme')).toEqual(['appearance'])
  expect(ids('Permission')).toEqual(['projects', 'threads'])
  expect(ids('shortcuts')).toContain('keybindings')
  expect(ids('settle days')).toEqual(['threads'])
  expect(ids('zebra')).toEqual([])
})

test('a section name wins over a setting that shares the word', () => {
  expect(searchSettings('threads', settings)[0]).toEqual({ id: 'threads' })
})
