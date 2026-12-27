import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { COMPOSER_SECRET_TTL, ComposerSecrets } from '../src/composer-secrets'
import { assistantPromptText, hideSecretFiles, mentionedSecrets, secretMention, threadDisplayTitle } from '@harness/contract'
import { detectPastedSecret, secretNameProblem, splitPastedSecrets, uniqueSecretName } from '../src/pasted-secrets'

// Built here so no scanner mistakes this file for a leak.
const github = 'ghp' + '_' + 'aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0dFGhIj'
const url = new URL('http://127.0.0.1:3000/composer-secrets')
let root = ''
beforeEach(() => { root = join(mkdtempSync(join(tmpdir(), 'harness-secrets-')), 'db.sqlite.harness-secrets') })
afterEach(() => rmSync(dirname(root), { recursive: true, force: true }))

function post(body: unknown, headers: Record<string, string> = {}): Request {
  const text = JSON.stringify(body)
  return new Request(url, { method: 'POST', body: text, headers: {
    'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)), 'idempotency-key': 'a'.repeat(32), ...headers,
  } })
}
const local = { owner: 'local', canReadReferences: true }

describe('composer secrets', () => {
  it('saves the value in a file only its owner can read', async () => {
    const response = await new ComposerSecrets(root).respond(post({ value: '  s3cret  ' }), url, local)
    expect(response.status).toBe(201)
    const { file } = await response.json() as { file: string }
    expect(readFileSync(file, 'utf8')).toBe('s3cret')
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(statSync(dirname(file)).mode & 0o777).toBe(0o700)
    expect(mentionedSecrets(secretMention('TOKEN', file))).toEqual(['TOKEN'])
  })

  it('gives a retry the first file, and another device its own', async () => {
    const secrets = new ComposerSecrets(root)
    const save = async (value: string, owner: string) =>
      (await (await secrets.respond(post({ value }), url, { owner, canReadReferences: false })).json() as { file: string }).file
    const [first, again] = await Promise.all([save('one', 'local'), save('one', 'local')])
    expect(again).toBe(first)
    expect(await save('two', 'local')).toBe(first)
    expect(readFileSync(first, 'utf8')).toBe('one')
    expect(await save('two', 'phone')).not.toBe(first)
  })

  it('refuses other sites, forms, long values and bad keys', async () => {
    const secrets = new ComposerSecrets(root)
    const status = async (request: Request) => (await secrets.respond(request, url, local)).status
    expect(await status(post({ value: 'x' }, { origin: 'https://example.com' }))).toBe(403)
    expect(await status(post({ value: 'x' }, { 'content-type': 'text/plain' }))).toBe(415)
    expect(await status(post({ value: 'x'.repeat(4097) }))).toBe(413)
    expect(await status(post({ value: 'x'.repeat(40_000) }))).toBe(413)
    expect(await status(post({ value: 'x' }, { 'idempotency-key': '../../x' }))).toBe(400)
    expect(await status(post({ value: '  ' }))).toBe(400)
    expect(existsSync(root)).toBe(false)
  })

  it('reads 1Password only for the host itself', async () => {
    const asked: string[] = []
    const secrets = new ComposerSecrets(root, { readOnePassword: async (reference) => { asked.push(reference); return reference.endsWith('/key') ? 'from-op' : null } })
    const offered = async (canReadReferences: boolean) =>
      (await (await secrets.respond(new Request(url), url, { owner: 'local', canReadReferences })).json() as { references: boolean }).references
    expect(await offered(true)).toBe(true)
    expect(await offered(false)).toBe(false)
    expect((await secrets.respond(post({ reference: 'op://dev/api/key' }), url, { owner: 'phone', canReadReferences: false })).status).toBe(403)
    expect((await secrets.respond(post({ reference: '--help' }), url, local)).status).toBe(400)
    expect(asked).toEqual([])
    const missing = await secrets.respond(post({ reference: 'op://dev/api/other' }), url, local)
    expect(missing.status).toBe(409)
    const { file } = await (await secrets.respond(post({ reference: 'op://dev/api/key' }), url, local)).json() as { file: string }
    expect(readFileSync(file, 'utf8')).toBe('from-op')
  })

  it('deletes files after a day, and nothing else in the folder', async () => {
    const secrets = new ComposerSecrets(root)
    const { file } = await (await secrets.respond(post({ value: 'old' }), url, local)).json() as { file: string }
    const other = join(dirname(file), 'notes.txt')
    writeFileSync(other, 'kept')
    await secrets.sweep()
    expect(existsSync(file)).toBe(true)
    const old = (Date.now() - COMPOSER_SECRET_TTL - 1000) / 1000
    utimesSync(file, old, old)
    utimesSync(other, old, old)
    await secrets.sweep()
    expect(existsSync(file)).toBe(false)
    expect(existsSync(other)).toBe(true)
  })
})

describe('secret mentions', () => {
  it('recognizes whole keys only', () => {
    expect(detectPastedSecret(github)).toEqual({ name: 'GITHUB_TOKEN', value: github })
    expect(detectPastedSecret(`export DEPLOY="${github}" # ci`)).toEqual({ name: 'DEPLOY', value: github })
    for (const text of [`VITE_TOKEN=${github}`, `see ${github}`, 'ghp_' + 'a'.repeat(36), 'sk-learn', '']) expect(detectPastedSecret(text)).toBeNull()
  })

  it('splits a paste around its keys and keeps the other lines', () => {
    expect(splitPastedSecrets(`HOST=example.com\nTOKEN=${github}\n\nDone`)).toEqual({
      secrets: [{ name: 'TOKEN', value: github }], parts: ['HOST=example.com\n', '\n\nDone'],
    })
    expect(splitPastedSecrets('HOST=example.com\nplain')).toBeNull()
  })

  it('names secrets for a shell, once each', () => {
    expect(secretNameProblem('API_KEY')).toBe('')
    for (const name of ['', '1KEY', 'MY-KEY', github]) expect(secretNameProblem(name)).toContain('Use letters')
    expect(secretNameProblem('API_KEY', ['API_KEY'])).toContain('already')
    expect(uniqueSecretName('API_KEY', ['API_KEY', 'API_KEY_2'])).toBe('API_KEY_3')
    expect(uniqueSecretName('A'.repeat(64), ['A'.repeat(64)])).toHaveLength(64)
  })

  it('hides the path in the transcript, for its own files only', () => {
    const file = '/data/db.sqlite.harness-secrets/files/' + 'a'.repeat(32)
    expect(hideSecretFiles(`Use ${secretMention('API_KEY', file)} to deploy`)).toBe('Use API_KEY (secret) to deploy')
    expect(threadDisplayTitle(undefined, secretMention('API_KEY', file))).toBe('API_KEY (secret)')
    expect(assistantPromptText(`Use ${secretMention('API_KEY', file)}`)).toBe('Use API_KEY (secret)')
    const other = secretMention('API_KEY', '/etc/passwd')
    expect(hideSecretFiles(other)).toBe(other)
  })
})
