import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { setEnv } from '@stacksjs/env'
import cloud from '../../config/cloud'
import { maskCommands, outputLines, readReleaseKeys, RELEASE_KEYS } from '../../scripts/release-keys'

const ROOT = resolve(import.meta.dir, '../..')
const SCRIPT = join(ROOT, 'scripts/release-keys.ts')
const PEM = '-----BEGIN PRIVATE KEY-----\nbGluZSBvbmU\nbGluZSB0d28\n-----END PRIVATE KEY-----'
const dir = mkdtempSync(join(tmpdir(), 'harness-keys-'))
let privateKey = ''

// A checkout's own .env holds keys, and setEnv would use them instead of making new ones.
const ownKeys = Object.entries(process.env).filter(([name]) => name.startsWith('DOTENV_'))

beforeAll(() => {
  for (const [name] of ownKeys)
    delete process.env[name]
  writeFileSync(join(dir, '.env.production'), '')
  const values: Record<string, string> = { APP_KEY: 'not for the release' }
  for (const name of RELEASE_KEYS)
    values[name] = name === 'APP_STORE_CONNECT_PRIVATE_KEY' ? PEM : `value of ${name}`
  for (const [name, value] of Object.entries(values))
    expect(setEnv(name, value, { cwd: dir, file: '.env.production' }).success).toBe(true)
  privateKey = readFileSync(join(dir, '.env.keys'), 'utf8').match(/^DOTENV_PRIVATE_KEY_PRODUCTION="?([^"\n]+)/m)![1]!
  rmSync(join(dir, '.env.keys'))
})
afterAll(() => {
  Object.assign(process.env, Object.fromEntries(ownKeys))
  rmSync(dir, { recursive: true, force: true })
})

function run(key?: string) {
  const output = join(dir, 'output')
  writeFileSync(output, '')
  const { DOTENV_PRIVATE_KEY_PRODUCTION: _, DOTENV_PRIVATE_KEY: __, ...env } = process.env
  const done = Bun.spawnSync([process.execPath, SCRIPT], { cwd: dir, env: { ...env, GITHUB_OUTPUT: output, ...(key ? { DOTENV_PRIVATE_KEY_PRODUCTION: key } : {}) } })
  return { code: done.exitCode, log: done.stdout.toString() + done.stderr.toString(), output: readFileSync(output, 'utf8') }
}

describe('the keys that sign a release', () => {
  test('each key is handed on, and every line of it is hidden from the log', () => {
    const { code, log, output } = run(privateKey)
    expect(log).toContain(`Read from .env.production: ${RELEASE_KEYS.join(', ')}`)
    expect(code).toBe(0)
    expect([...output.matchAll(/^(\w+)<</gm)].map(match => match[1]!)).toEqual([...RELEASE_KEYS])
    expect(output).toMatch(new RegExp(`^APP_STORE_CONNECT_PRIVATE_KEY<<(\\S+)\\n${PEM}\\n\\1$`, 'm'))
    expect(output).not.toContain('not for the release')
    for (const line of [...PEM.split('\n'), 'value of APP_STORE_CONNECT_ISSUER_ID'])
      expect(log.split('\n').filter(shown => shown.includes(line))).toEqual([`::add-mask::${line}`])
  })

  test('nothing is handed on without the right private key', () => {
    for (const key of [undefined, 'a'.repeat(64)]) {
      const { code, log, output } = run(key)
      expect(code).toBe(1)
      expect(log).toContain('::error::')
      expect(output).toBe('')
    }
  })

  test('a missing key stops the release and is named', () => {
    writeFileSync(join(dir, '.env.none'), RELEASE_KEYS.slice(1).map(name => `${name}="x"\n`).join(''))
    expect(() => readReleaseKeys('.env.none', dir)).toThrow(`.env.none has no ${RELEASE_KEYS[0]}.`)
  })

  test('several lines survive the way GitHub passes them on', () => {
    expect(outputLines({ A: 'one\ntwo' }, 'END')).toBe('A<<END\none\ntwo\nEND\n')
    expect(maskCommands({ A: 'one\n\ntwo' })).toEqual(['::add-mask::one', '::add-mask::two'])
  })
})

describe('where the signing keys go', () => {
  const workflow = readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8')

  test('the release reads them from .env.production, not from GitHub secrets', () => {
    expect([...new Set([...workflow.matchAll(/secrets\.(\w+)/g)].map(match => match[1]!))].sort()).toEqual(['DOTENV_PRIVATE_KEY_PRODUCTION', 'GITHUB_TOKEN', 'NPM_TOKEN'])
    const used = [...new Set([...workflow.matchAll(/steps\.keys\.outputs\.(\w+)/g)].map(match => match[1]!))]
    expect(used.sort()).toEqual([...RELEASE_KEYS].sort())
  })

  test('no deploy sends them to a server', () => {
    expect([...(cloud.deployOnlyEnv as string[])].sort()).toEqual([...RELEASE_KEYS].sort())
  })

  test('.env.production, which anybody can read, holds nothing unencrypted', () => {
    const lines = readFileSync(join(ROOT, '.env.production'), 'utf8').split('\n').filter(line => /^\s*(?:export )?\w+=/.test(line))
    expect(lines.filter(line => !/^\w+="?encrypted:/.test(line)).map(line => line.split('=')[0])).toEqual(['DOTENV_PUBLIC_KEY_PRODUCTION'])
  })
})
