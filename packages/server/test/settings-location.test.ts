import { describe, expect, it } from 'bun:test'
import { diffColorSchemeFromCookie, writeDiffColorScheme } from '../src/diff-colors'
import { settingsSection, workspaceReturn } from '../src/settings-location'

describe('workspace settings routes', () => {
  it('recognizes the index and the implemented sections', () => {
    expect(settingsSection('/settings')).toBe('general')
    expect(settingsSection('/settings/providers')).toBe('providers')
    expect(settingsSection('/settings/keybindings')).toBe('keybindings')
    expect(settingsSection('/settings/chat')).toBe('chat')
    expect(settingsSection('/settings/diffs')).toBe('diffs')
    expect(settingsSection('/settings/projects')).toBe('projects')
    expect(settingsSection('/settings/archived')).toBe('archived')
    expect(settingsSection('/settings/about')).toBe('about')
    expect(settingsSection('/settings/not-a-section')).toBeNull()
  })

  it('restores a local workspace or thread and ignores external return targets', () => {
    expect(workspaceReturn('/?workspace=91')).toBe('/?workspace=91')
    expect(workspaceReturn('/s/782?profile=105#turn-2')).toBe('/s/782?profile=105#turn-2')
    expect(workspaceReturn('//other.example/out')).toBe('/')
    expect(workspaceReturn('/\\other.example/out')).toBe('/')
    expect(workspaceReturn('/\\[')).toBe('/')
    expect(workspaceReturn('/settings/providers')).toBe('/')
  })
})


it('renders only known diff palettes from the client cookie', () => {
  expect(diffColorSchemeFromCookie(null)).toBe('red-green')
  expect(diffColorSchemeFromCookie('harness_diff_colors=other')).toBe('red-green')
  expect(diffColorSchemeFromCookie('other=harness_diff_colors=blue-orange')).toBe('red-green')
  expect(diffColorSchemeFromCookie('other=value; harness_diff_colors=blue-orange')).toBe('blue-orange')
  const client = { cookie: '', location: { protocol: 'https:' } }
  writeDiffColorScheme(client as unknown as Document, 'blue-orange')
  expect(client.cookie).toBe('harness_diff_colors=blue-orange; Path=/; SameSite=Lax; Max-Age=31536000; Secure')
})
