/**
 * Secrets added to a message, or given to an agent that asked for one. The value
 * goes into a private file on this host and only its path is passed on, so it
 * never reaches the event log.
 *
 * Adapted from T3 Code pull request #60929 and its SecretRequests service (MIT).
 */
import { randomBytes } from 'node:crypto'
import { mkdir, open, readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { isValidOnePasswordReference, resolveSecretString } from './secret-references'

export const COMPOSER_SECRET_TTL = 24 * 60 * 60 * 1000
export const MAX_SECRET_LENGTH = 4096
/** JSON can spend six bytes on one escaped character. */
const MAX_BODY_BYTES = MAX_SECRET_LENGTH * 6 + 256
const keyPattern = /^[a-f\d]{32}$/u
const filePattern = /^[a-f\d]{32}$/u

class SecretError extends Error {
  constructor(message: string, readonly status = 400) { super(message) }
}

export interface ComposerSecretAccess {
  owner: string
  /** Reading from the host's own 1Password account is for whoever sits at the host. */
  canReadReferences: boolean
  relayedOrigin?: boolean
}

export interface ComposerSecretOptions {
  readOnePassword?: (reference: string) => Promise<string | null>
  hasOnePassword?: () => boolean
  now?: () => number
}

export class ComposerSecrets {
  private readonly directory: string
  private readonly pending = new Map<string, Promise<string>>()

  constructor(root: string, private readonly options: ComposerSecretOptions = {}) {
    this.directory = join(root, 'files')
  }

  private hasOnePassword(): boolean {
    return this.options.hasOnePassword?.() ?? Boolean(this.options.readOnePassword || Bun.which('op'))
  }

  async respond(request: Request, url: URL, access: ComposerSecretAccess): Promise<Response> {
    const headers = { 'Cache-Control': 'private, no-store' }
    if (request.method === 'GET')
      return Response.json({ references: access.canReadReferences && this.hasOnePassword() }, { headers })
    if (request.method !== 'POST') return new Response(null, { status: 405, headers })
    const origin = request.headers.get('origin')
    if (origin !== null && origin !== url.origin && !access.relayedOrigin) return new Response(null, { status: 403, headers })
    try {
      if (request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json')
        throw new SecretError('Send the secret as JSON.', 415)
      const length = Number(request.headers.get('content-length') ?? Number.NaN)
      if (!(length <= MAX_BODY_BYTES)) throw new SecretError('This secret is too long.', 413)
      const key = request.headers.get('idempotency-key') ?? ''
      if (!keyPattern.test(key)) throw new SecretError('This secret key is invalid.')
      const input = await request.json().catch(() => null) as { value?: unknown, reference?: unknown } | null
      const file = await this.save(access, key, input)
      return Response.json({ file }, { status: 201, headers })
    }
    catch (cause) {
      return Response.json({ error: cause instanceof SecretError ? cause.message : 'Could not save the secret.' }, {
        status: cause instanceof SecretError ? cause.status : 500,
        headers,
      })
    }
  }

  /** Keeps a value the user gave an agent, and returns the file its commands can read. */
  async keep(value: string): Promise<string> {
    return this.write(join(this.directory, randomBytes(16).toString('hex')), { owner: 'agent', canReadReferences: false }, { value })
  }

  /** A retry gets the file the first call wrote, so a command already holding the path never reads another value. */
  private save(access: ComposerSecretAccess, key: string, input: { value?: unknown, reference?: unknown } | null): Promise<string> {
    const name = new Bun.CryptoHasher('sha256').update(JSON.stringify([access.owner, key])).digest('hex').slice(0, 32)
    const running = this.pending.get(name)
    if (running) return running
    const task = this.write(join(this.directory, name), access, input).finally(() => this.pending.delete(name))
    this.pending.set(name, task)
    return task
  }

  private async write(path: string, access: ComposerSecretAccess, input: { value?: unknown, reference?: unknown } | null): Promise<string> {
    if (await Bun.file(path).exists()) return path
    const value = await this.read(access, input)
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const file = await open(path, 'wx', 0o600)
    try { await file.writeFile(value) }
    catch (cause) {
      await rm(path, { force: true })
      throw cause
    }
    finally { await file.close() }
    return path
  }

  private async read(access: ComposerSecretAccess, input: { value?: unknown, reference?: unknown } | null): Promise<string> {
    if (typeof input?.reference === 'string') {
      if (!access.canReadReferences) throw new SecretError('Only the host itself can read from 1Password.', 403)
      const reference = input.reference.trim()
      if (!isValidOnePasswordReference(reference)) throw new SecretError('Use a reference like op://vault/item/field.')
      // Unlocking 1Password can take a person a while.
      const { value } = await resolveSecretString(reference, { readOnePassword: this.options.readOnePassword, timeoutMs: 60_000 })
      if (!value) throw new SecretError('Could not read this from 1Password. Unlock it and try again, or enter the value.', 409)
      if (value.length > MAX_SECRET_LENGTH) throw new SecretError('This secret is too long.', 413)
      return value
    }
    const value = typeof input?.value === 'string' ? input.value.trim() : ''
    if (!value) throw new SecretError('Enter the secret.')
    if (value.length > MAX_SECRET_LENGTH) throw new SecretError('This secret is too long.', 413)
    return value
  }

  /** Deletes files older than a day. */
  async sweep(): Promise<void> {
    const now = (this.options.now ?? Date.now)()
    for (const name of await readdir(this.directory).catch(() => [] as string[])) {
      if (!filePattern.test(name)) continue
      const path = join(this.directory, name)
      const saved = await stat(path).catch(() => undefined)
      if (saved && now - saved.mtimeMs > COMPOSER_SECRET_TTL) await rm(path, { force: true })
    }
  }
}
