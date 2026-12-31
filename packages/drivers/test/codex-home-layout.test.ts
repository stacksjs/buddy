import { describe, expect, it } from 'bun:test'
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { codexEnvironment, nativeProviderAuth } from '../src/account-environment'
import { CodexDriver } from '../src/codex'
import { prepareCodexHome } from '../src/codex-home-layout'

describe('shared Codex session homes', () => {
  it('probes private accounts independently and resumes through shared sessions', async () => {
    const workspacePath = await mkdtemp(join(tmpdir(), 'harness-shared-codex-'))
    const binaryPath = join(workspacePath, 'fixture codex')
    const first = { workspacePath, binaryPath, home: './first', codexSharedHome: './shared' }
    const second = { ...first, home: './second' }
    try {
      await Promise.all([prepareCodexHome(first), prepareCodexHome(first), prepareCodexHome(second)])
      await writeFile(join(workspacePath, 'first/auth.json'), 'fixture-login-one')
      await writeFile(join(workspacePath, 'first/sessions/shared-thread'), 'fixture history')
      await writeFile(binaryPath, `#!${process.execPath}
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
if (process.argv.includes('--version')) { console.log('codex fixture'); process.exit(0) }
if (!process.argv.includes('cli_auth_credentials_store="file"')) process.exit(1)
const home = process.env.CODEX_HOME
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) continue
  const reply = result => console.log(JSON.stringify({ id, result }))
  if (method === 'initialize') reply({})
  else if (method === 'account/read') reply({
    account: existsSync(join(home, 'auth.json')) ? { type: 'chatgpt' } : null,
    requiresOpenaiAuth: true,
  })
  else if (method === 'thread/resume' && existsSync(join(home, 'sessions', params.threadId)))
    reply({ thread: { id: params.threadId } })
  else if (method === 'turn/start') reply({ turn: { id: 'continued-turn' } })
  else console.log(JSON.stringify({ id, error: { message: 'unexpected request' } }))
}
`, { mode: 0o700 })
      expect(await CodexDriver.probe(first)).toMatchObject({ status: 'ready' })
      expect(await CodexDriver.probe(second)).toMatchObject({ status: 'unauthenticated' })
      await writeFile(join(workspacePath, 'second/auth.json'), 'fixture-login-two')
      expect(await CodexDriver.probe(second)).toMatchObject({ status: 'ready' })
      expect(await readFile(join(workspacePath, 'first/auth.json'), 'utf8')).toBe('fixture-login-one')
      expect(await readFile(join(workspacePath, 'second/sessions/shared-thread'), 'utf8')).toBe('fixture history')
      expect(nativeProviderAuth('codex', second, 'logout').argv)
        .toEqual([binaryPath, '-c', 'cli_auth_credentials_store="file"', 'logout'])
      const env = codexEnvironment(second, { HOME: '/host', OPENAI_API_KEY: 'inherited-fixture' })
      expect(env).toEqual({ HOME: '/host', CODEX_HOME: join(workspacePath, 'second') })

      const instance = await CodexDriver.create(second)
      try {
        const turn = instance.startTurn({ text: 'Continue', providerSessionId: 'shared-thread' })[Symbol.asyncIterator]()
        expect((await turn.next()).value).toEqual({ type: 'steering-ready' })
      }
      finally {
        await instance.stop()
      }
    }
    finally {
      await rm(workspacePath, { recursive: true, force: true })
    }
  })

  it('preserves existing files and rejects path aliases and linked authentication files', async () => {
    const workspacePath = await mkdtemp(join(tmpdir(), 'harness-codex-conflict-'))
    const config = { workspacePath, home: './private', codexSharedHome: './shared' }
    const privateHome = join(workspacePath, 'private')
    const shared = join(workspacePath, 'shared')
    try {
      await Promise.all([mkdir(privateHome), mkdir(shared)])
      const secret = join(shared, 'auth.json')
      await writeFile(secret, 'shared-login-fixture')
      const privateAuth = join(privateHome, 'auth.json')
      await symlink(secret, privateAuth)
      await expect(prepareCodexHome(config)).rejects.toThrow('private regular file')
      await rm(privateAuth)
      await link(secret, privateAuth)
      await expect(prepareCodexHome(config)).rejects.toThrow('private regular file')
      await rm(privateAuth)
      await symlink(shared, join(workspacePath, 'alias'), 'dir')
      await expect(prepareCodexHome({ ...config, home: './alias' })).rejects.toThrow('separate directories')
      await mkdir(join(privateHome, 'sessions'))
      await writeFile(join(privateHome, 'sessions/keep'), 'private history')
      await expect(prepareCodexHome(config)).rejects.toThrow('different sessions entry')
      expect(await readFile(join(privateHome, 'sessions/keep'), 'utf8')).toBe('private history')
      expect(await readFile(secret, 'utf8')).toBe('shared-login-fixture')
    }
    finally {
      await rm(workspacePath, { recursive: true, force: true })
    }
  })
})
