import { afterEach, beforeEach, expect, it } from 'bun:test'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBuddyCommand } from '../src/buddy-command'

let root = ''
const file = (path: string, mode = 0o755) => {
  mkdirSync(join(root, path, '..'), { recursive: true })
  writeFileSync(join(root, path), '#!/bin/sh\necho "$0"\n', { mode })
  return join(root, path)
}
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'buddy-command-'))) })
afterEach(() => {
  chmodSync(join(root), 0o755)
  rmSync(root, { recursive: true, force: true })
})

function setup(asAdministrator?: (command: string) => Promise<void>) {
  const script = file('Applications/Buddy.app/Contents/Resources/buddy')
  const home = join(root, 'home')
  const bin = join(home, '.local/bin')
  const shared = join(root, 'shared folder/bin')
  mkdirSync(bin, { recursive: true })
  return { script, bin, shared, make: (path: string) => createBuddyCommand({ script, home, shared, path, asAdministrator }) }
}

it('adds the command to a folder on the PATH, and removes it again', async () => {
  const { script, bin, make } = setup(async () => { throw new Error('No password is needed here.') })
  const command = make(`/nowhere:${bin}`)
  expect(command.status()).toMatchObject({ action: 'install', label: 'Add to terminal' })
  expect(await command.act('install')).toMatchObject({ action: 'remove', failed: false })
  expect(readlinkSync(join(bin, 'buddy'))).toBe(script)
  expect(Bun.spawnSync(['buddy'], { env: { PATH: `${bin}:/usr/bin:/bin` } }).exitCode).toBe(0)
  expect(await command.act('remove')).toMatchObject({ action: 'install', failed: false })
  expect(existsSync(join(bin, 'buddy'))).toBe(false)
  expect(await command.act('erase')).toBeNull()
})

it('leaves a buddy that something else installed', async () => {
  const { bin, make } = setup()
  const other = file('other/buddy')
  const command = make(`${join(root, 'other')}:${bin}`)
  expect(command.status()).toMatchObject({ action: null, sentence: `Your terminal already has a buddy command, at ${other}. Buddy leaves it as it is.` })
  await command.act('install')
  await command.act('remove')
  expect(existsSync(join(bin, 'buddy'))).toBe(false)
  expect(lstatSync(other).isFile()).toBe(true)
})

it('does not replace a file that cannot run', async () => {
  const { bin, make } = setup()
  const other = file('home/.local/bin/buddy', 0o644)
  expect(await make(bin).act('install')).toMatchObject({ failed: true, sentence: `There is already a file at ${other}.` })
  expect(readFileSync(other, 'utf8')).toContain('echo')
})

it('points a link left by a moved app at this one', async () => {
  const { script, bin, make } = setup()
  symlinkSync(join(root, 'Old/Buddy.app/Contents/Resources/buddy'), join(bin, 'buddy'))
  const command = make(bin)
  expect(command.status().action).toBe('install')
  await command.act('install')
  expect(readlinkSync(join(bin, 'buddy'))).toBe(script)
})

it('asks for an administrator only when no folder can be written to, and checks again then', async () => {
  const asked: string[] = []
  const { script, shared, make } = setup(async (command) => {
    asked.push(command)
    if (Bun.spawnSync(['/bin/sh', '-c', command]).exitCode !== 0) throw new Error('macOS did not allow the change.')
  })
  const command = make('/usr/bin:/bin')
  expect(await command.act('install')).toMatchObject({ action: 'remove', failed: false })
  expect(asked).toHaveLength(1)
  expect(readlinkSync(join(shared, 'buddy'))).toBe(script)
  expect(await command.act('remove')).toMatchObject({ action: 'install' })

  // Something else took the place while the dialog was open.
  rmSync(shared, { recursive: true })
  const late = setup(async (text) => {
    file('shared folder/bin/buddy', 0o644)
    if (Bun.spawnSync(['/bin/sh', '-c', text]).exitCode !== 0) throw new Error('macOS did not allow the change.')
  })
  expect(await late.make('/usr/bin:/bin').act('install')).toMatchObject({ failed: true })
  expect(lstatSync(join(shared, 'buddy')).isSymbolicLink()).toBe(false)
})

it('waits until the app is in a place that lasts', () => {
  const command = createBuddyCommand({ script: '/Volumes/Buddy/Buddy.app/Contents/Resources/buddy', path: '/nowhere', home: root, shared: join(root, 'none') })
  expect(command.status()).toMatchObject({ action: null, sentence: 'Move Buddy to the Applications folder to use buddy in a terminal.' })
})
