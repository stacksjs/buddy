import { hostSettings } from '@harness/contract'
import { expect, test } from 'bun:test'
import { readSettingsFile, settingsFile } from '../src/settings-transfer'

const storage = (values: Record<string, string>) => ({ getItem: (key: string) => values[key] ?? null })
const look = { appearance: 'dark', diffColors: 'blue-orange' }

test('moves preferences to another machine and leaves private storage behind', () => {
  const file = settingsFile({ ...hostSettings(), followUpBehavior: 'steer', autoSettleAfterDays: null },
    storage({ 'harness.diffLayout': '"split"', 'harness.prompt-stash.v1': 'secret draft', 'harness.environment-pairing.v1': 'secret token' }), look)
  expect(file).not.toContain('secret')
  expect(readSettingsFile(file, hostSettings())).toEqual({
    host: { followUpBehavior: 'steer', autoSettleAfterDays: null },
    device: { ...look, stored: { 'harness.diffLayout': '"split"' } },
  })
})

test('leaves the name of a host on that host', () => {
  const file = settingsFile({ ...hostSettings(), hostName: 'Big Box' }, storage({}), look)
  expect(file).not.toContain('Big Box')
  const edited = JSON.stringify({ ...JSON.parse(file), host: { hostName: 'Big Box', followUpBehavior: 'steer' } })
  expect(readSettingsFile(edited, hostSettings()).host).toEqual({ followUpBehavior: 'steer' })
})

test('keeps what it understands and refuses files that are something else', () => {
  const read = (value: unknown) => readSettingsFile(JSON.stringify(value), hostSettings())
  expect(read({ format: 'harness-settings', version: 1, host: { followUpBehavior: 'shout', keepAwakeWhileAgentsWork: false, later: 1 },
    device: { appearance: 'neon', stored: { 'harness.diffWrap': false, 'harness.token': 'x', 'harness.sidebarWidth': '300' } } })).toEqual({
    host: { keepAwakeWhileAgentsWork: false }, device: { stored: { 'harness.sidebarWidth': '300' } },
  })
  expect(read({ format: 'harness-settings', version: 1 })).toEqual({ host: {}, device: { stored: {} } })
  for (const text of ['{', 'null', '[]', '{"theme":"dark"}', ' '.repeat(300_000)])
    expect(() => readSettingsFile(text, hostSettings())).toThrow('not a Harness settings file')
  expect(() => read({ format: 'harness-settings', version: 2 })).toThrow('newer version')
})
