import { ensurePrivateDirectory, readPrivateFile, replacePrivateFile } from '@harness/drivers'
import { randomUUID } from 'node:crypto'
import { unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { addSavedProvider, kiroCredentialPattern, SavedProviderInstances } from './provider-instances'
import { readRepositoryInput } from './repository-commit'

function keyValue(value: unknown): string | undefined {
  if (typeof value !== 'string') return
  const key = value.trim()
  if (key.length >= 8 && key.length <= 2048 && !/[\s\0]/u.test(key)) return key
}

export function kiroCredentialDirectory(): string {
  return join(homedir(), '.harness', 'credentials', 'kiro')
}

export class KiroCredentialStore {
  constructor(private readonly directory: string) {}

  private path(id: string, suffix: 'json' | 'home'): string {
    if (!kiroCredentialPattern.test(id)) throw new Error('The Kiro account is invalid.')
    return join(this.directory, `${id}.${suffix}`)
  }

  async read(id: string): Promise<{ apiKey: string, version: string } | null> {
    await ensurePrivateDirectory(this.directory, 'Kiro credential')
    const content = await readPrivateFile(this.path(id, 'json'), 'Kiro credential')
    if (content === null) return null
    try {
      const stored = JSON.parse(content)
      const apiKey = keyValue(stored?.apiKey)
      if (apiKey && typeof stored.version === 'string' && kiroCredentialPattern.test(stored.version))
        return { apiKey, version: stored.version }
    }
    catch { /* A failed read is reported without any part of the stored value. */ }
    throw new Error('The saved Kiro API key could not be read.')
  }

  async home(id: string): Promise<string> {
    await ensurePrivateDirectory(this.directory, 'Kiro credential')
    const path = this.path(id, 'home')
    await ensurePrivateDirectory(path, 'Kiro account')
    return path
  }

  async connection(id: string) {
    const credential = await this.read(id)
    return credential ? { ...credential, home: await this.home(id) } : null
  }

  async save(id: string, apiKey: string): Promise<void> {
    const value = keyValue(apiKey)
    if (!value) throw new Error('Enter a Kiro API key.')
    await this.home(id)
    await replacePrivateFile(this.path(id, 'json'), JSON.stringify({ apiKey: value, version: randomUUID() }))
  }

  async remove(id: string): Promise<void> {
    await ensurePrivateDirectory(this.directory, 'Kiro credential')
    await unlink(this.path(id, 'json')).catch((error: unknown) => {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    })
  }
}

/** The caller has already authenticated the local host and resolved the profile. */
export async function respondKiroAccounts(
  request: Request,
  url: URL,
  profileId: number,
  databasePath: string,
  accounts: SavedProviderInstances,
  store: KiroCredentialStore,
): Promise<Response> {
  const headers = { 'cache-control': 'private, no-store' }
  const respond = (body: object, status = 200) => Response.json(body, { headers, status })
  try {
    if (request.method === 'PUT' || request.method === 'DELETE') {
      const id = Number(url.searchParams.get('account'))
      const credential = accounts.find(id, profileId, 'kiro')?.kiroCredentialId
      if (!credential) return respond({ error: 'Choose a Kiro API key account in this profile.' }, 404)
      if (request.method === 'DELETE') {
        await store.remove(credential)
        return respond({ id })
      }
      const body = await readRepositoryInput(request, 4096)
      const apiKey = keyValue(body?.apiKey)
      if (!apiKey) return respond({ error: 'Enter a Kiro API key.' }, 400)
      await store.save(credential, apiKey)
      if (accounts.find(id, profileId, 'kiro')?.kiroCredentialId !== credential) {
        await store.remove(credential)
        return respond({ error: 'This account was removed.' }, 404)
      }
      return respond({ id })
    }
    if (request.method !== 'POST') return new Response(null, { headers, status: 405 })
    const body = await readRepositoryInput(request, 4096)
    const name = typeof body?.name === 'string' ? body.name.trim() : ''
    const apiKey = keyValue(body?.apiKey)
    if (!name || name.length > 80 || !apiKey)
      return respond({ error: 'Enter an account name and a Kiro API key.' }, 400)

    const existing = accounts.list(profileId, process.cwd()).find(row => row.kind === 'kiro' && row.name.toLowerCase() === name.toLowerCase())
    if (existing) {
      const key = existing.launch.kiroCredentialId && await store.read(existing.launch.kiroCredentialId)
      if (key && key.apiKey === apiKey) return respond({ id: existing.id })
      return respond({ error: 'A Kiro account already uses that name.' }, 409)
    }

    const credential = randomUUID()
    await store.save(credential, apiKey)
    try {
      const id = addSavedProvider(databasePath, profileId, { kind: 'kiro', name, kiroCredentialId: credential })
      return respond({ id }, 201)
    }
    catch {
      await store.remove(credential)
      // A simultaneous create can win between the catalog read and the insert.
      const created = accounts.list(profileId, process.cwd()).find(row => row.kind === 'kiro' && row.name.toLowerCase() === name.toLowerCase())
      if (!created) throw new Error('Could not save the Kiro account.')
      const key = created.launch.kiroCredentialId && await store.read(created.launch.kiroCredentialId)
      if (key && key.apiKey === apiKey) return respond({ id: created.id })
      return respond({ error: 'A Kiro account already uses that name.' }, 409)
    }
  }
  catch {
    return respond({ error: 'Could not update the private Kiro credentials on this host.' }, 500)
  }
}
