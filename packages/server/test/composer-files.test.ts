/**
 * Composer attachments across a disconnect.
 *
 * The distinction this file exists for: a host that does not answer is not a
 * host that refused. The first is worth waiting out, because the message is
 * being held anyway; the second is an answer, and retrying it would only get
 * the same answer.
 */

import type { ComposerFileCache } from '../src/browser-composer-file-cache'
import type { ComposerDraftFile } from '../src/browser-composer-files'
import { afterEach, describe, expect, it } from 'bun:test'
import { composerFileCache } from '../src/browser-composer-file-cache'
import { composerFileStatus, createComposerFileActions, uploadComposerFile } from '../src/browser-composer-files'

const realFetch = globalThis.fetch

interface Harness {
  actions: ReturnType<typeof createComposerFileActions>
  files: () => ComposerDraftFile[]
  sources: Map<string, File>
  errors: string[]
}

/** The island's state, as plain values. */
function harness(overrides: { inputBlocked?: () => boolean, cache?: ComposerFileCache, initial?: ComposerDraftFile[], online?: () => boolean, queued?: (key: string) => boolean, drafting?: () => boolean } = {}): Harness {
  let held: ComposerDraftFile[] = overrides.initial ?? []
  const sources = new Map<string, File>()
  const errors: string[] = []
  let keys = 0
  const actions = createComposerFileActions({
    files: () => held,
    upload: () => overrides.drafting?.() === false ? undefined : { scope: 'session:1', draft: 'draft-1' },
    setFiles: (files) => { held = files },
    setError: (message) => { errors.push(message) },
    inputBlocked: overrides.inputBlocked ?? (() => false),
    newKey: () => `k${++keys}`,
    focusEditor: () => {},
    sources,
    scope: 'session:1',
    cache: overrides.cache,
    online: overrides.online,
    queued: overrides.queued,
  })
  return { actions, files: () => held, sources, errors }
}

function attachment(name = 'notes.txt'): File {
  return new File(['hello'], name, { type: 'text/plain' })
}

/** Resolve after the in-flight upload promises settle. */
const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0))

afterEach(() => {
  globalThis.fetch = realFetch
})

describe('composer attachments while the host is away', () => {
  it('holds a file the host could not be reached for, and keeps its bytes', async () => {
    globalThis.fetch = (() => Promise.reject(new TypeError('Failed to fetch'))) as unknown as typeof fetch
    const { actions, files, sources } = harness()

    actions.add([attachment()])
    await settle()

    const [file] = files()
    expect(file?.status).toBe('queued')
    expect(file?.error).toBe('')
    expect(composerFileStatus(file!)).toBe('Waiting for the host. Keep this tab open.')
    // The bytes are still here, which is what makes the retry possible.
    expect(sources.has(file!.key)).toBe(true)
  })

  it('puts a replacement where the old file was and deletes the old upload', async () => {
    const requests: string[] = []
    globalThis.fetch = (((url: string, init: RequestInit) => {
      requests.push(init.method + ' ' + url.split('?')[0])
      return Promise.resolve(Response.json({ id: 'att_new', name: 'drawn.png', size: 5, image: true }))
    }) as unknown) as typeof fetch
    const ready = (id: string) => ({ key: id, id, name: id + '.png', size: 5, image: true, status: 'ready' as const })
    const { actions, files } = harness({ initial: [ready('att_1'), ready('att_2')] })
    actions.add([attachment('drawn.png')], 'att_1')
    await settle()
    await settle()
    expect(files().map(file => file.id)).toEqual(['att_new', 'att_2'])
    expect(requests).toEqual(['DELETE /composer-attachments/att_1', 'POST /composer-attachments'])
  })

  it('uploads what was waiting once the host answers, and lets go of the bytes', async () => {
    globalThis.fetch = (() => Promise.reject(new TypeError('Failed to fetch'))) as unknown as typeof fetch
    const { actions, files, sources } = harness()
    actions.add([attachment()])
    await settle()
    expect(files()[0]?.status).toBe('queued')

    let uploads = 0
    globalThis.fetch = ((() => {
      uploads++
      return Promise.resolve(Response.json({ id: 'att_1', name: 'notes.txt', size: 5, image: false }))
    }) as unknown) as typeof fetch
    await actions.retryPending()

    expect(uploads).toBe(1)
    expect(files()[0]).toMatchObject({ id: 'att_1', status: 'ready', name: 'notes.txt' })
    expect(sources.size).toBe(0)
  })

  it('restores the bytes after reload and discards them after the receipt', async () => {
    const saved = new Map<string, File>()
    const cache: ComposerFileCache = {
      async put({ scope, draft }, key, file) { saved.set(`${scope}/${draft}/${key}`, file) },
      async get({ scope, draft }, key) { return saved.get(`${scope}/${draft}/${key}`) },
      async remove({ scope, draft }, key) { saved.delete(`${scope}/${draft}/${key}`) },
    }
    globalThis.fetch = (() => Promise.reject(new TypeError('Failed to fetch'))) as unknown as typeof fetch
    const draft = harness({ cache })
    draft.actions.add([attachment()])
    await settle()
    expect(draft.files()[0]).toMatchObject({ status: 'queued', durable: true })

    const reloaded = harness({ cache, initial: structuredClone(draft.files()) })
    expect(reloaded.sources.size).toBe(0)
    globalThis.fetch = (() => Promise.resolve(Response.json({ error: 'Retry the upload.' }, { status: 503 }))) as unknown as typeof fetch
    await reloaded.actions.retryPending()
    expect(reloaded.files()[0]).toMatchObject({ status: 'failed', durable: true })
    expect(saved.size).toBe(1)

    globalThis.fetch = (async (_url, init) => {
      expect(new TextDecoder().decode(init?.body as ArrayBuffer)).toBe('hello')
      expect(new Headers(init?.headers).get('Idempotency-Key')).toBe(draft.files()[0]!.key)
      return Response.json({ id: 'att_1', name: 'notes.txt', size: 5, image: false })
    }) as typeof fetch
    await reloaded.actions.retry(draft.files()[0]!.key)
    expect(reloaded.files()[0]).toMatchObject({ id: 'att_1', status: 'ready', durable: false })
    expect(saved.size).toBe(0)
  })

  it('leaves a refusal alone, because retrying it would get the same answer', async () => {
    globalThis.fetch = (() => Promise.resolve(Response.json({ error: 'That file type is not accepted.' }, { status: 415 }))) as unknown as typeof fetch
    const { actions, files } = harness()
    actions.add([attachment('clip.bin')])
    await settle()

    expect(files()[0]?.status).toBe('failed')
    expect(composerFileStatus(files()[0]!)).toBe('That file type is not accepted.')

    let uploads = 0
    globalThis.fetch = ((() => {
      uploads++
      return Promise.resolve(Response.json({ id: 'att_2', name: 'clip.bin', size: 5, image: false }))
    }) as unknown) as typeof fetch
    await actions.retryPending()
    expect(uploads).toBe(0)
    expect(files()[0]?.status).toBe('failed')
  })

  it('retries every waiting file and nothing else', async () => {
    let answer: (() => Promise<Response>) | null = null
    globalThis.fetch = ((() => answer
      ? answer()
      : Promise.reject(new TypeError('Failed to fetch'))) as unknown) as typeof fetch
    const { actions, files } = harness()
    actions.add([attachment('one.txt'), attachment('two.txt')])
    await settle()
    expect(files().map(file => file.status)).toEqual(['queued', 'queued'])

    let uploads = 0
    answer = () => {
      uploads++
      return Promise.resolve(Response.json({ id: `att_${uploads}`, name: 'one.txt', size: 5, image: false }))
    }
    await actions.retryPending()
    expect(uploads).toBe(2)
    expect(files().every(file => file.status === 'ready')).toBe(true)

    // Nothing is waiting now, so a second reconnect uploads nothing again.
    await actions.retryPending()
    expect(uploads).toBe(2)
  })

  it('does nothing while composer input is blocked', async () => {
    globalThis.fetch = (() => Promise.reject(new TypeError('Failed to fetch'))) as unknown as typeof fetch
    const { actions, files } = harness({ inputBlocked: () => true })

    actions.add([attachment()])
    await settle()
    expect(files()).toEqual([])
  })
})

describe('a file kept for a queued message', () => {
  const target = { scope: 'session:1', draft: 'draft-1' }
  const waiting = (): ComposerDraftFile[] => [{ key: 'k1', name: 'notes.txt', size: 5, status: 'queued', durable: true }]

  it('waits for the host instead of trying while it is away', async () => {
    let sent = 0
    globalThis.fetch = (() => { sent++; return Promise.resolve(Response.json({ id: 'att_1', name: 'notes.txt', size: 5 })) }) as unknown as typeof fetch
    let online = false
    const cache: ComposerFileCache = { get: async () => attachment(), put: async () => {}, remove: async () => {} }
    const { actions, files } = harness({ cache, initial: waiting(), online: () => online })
    await actions.retryPending()
    expect(sent).toBe(0)
    expect(files()[0]!.status).toBe('queued')
    online = true
    await actions.retryPending()
    expect(sent).toBe(1)
    expect(files()[0]!.status).toBe('ready')
  })

  it('can be queued offline after a reload cut its upload off', async () => {
    globalThis.fetch = (() => Promise.reject(new TypeError('Failed to fetch'))) as unknown as typeof fetch
    const cache: ComposerFileCache = { get: async () => attachment(), put: async () => {}, remove: async () => {} }
    const { actions, files } = harness({ cache, initial: [{ ...waiting()[0]!, status: 'uploading' }], online: () => false })
    await actions.retryPending()
    expect(files()[0]).toMatchObject({ status: 'queued', durable: true })
  })

  it.each(['before its upload starts', 'while its upload runs'])('keeps its bytes when the message is queued %s', async (moment) => {
    const requests: string[] = []
    let drafting = true
    const queue = () => { drafting = false }
    globalThis.fetch = ((_: string, init: RequestInit) => {
      requests.push(init.method!)
      if (moment === 'while its upload runs') queue()
      return Promise.resolve(Response.json({ id: 'att_1', name: 'notes.txt', size: 5 }))
    }) as unknown as typeof fetch
    const removed: string[] = []
    const cache: ComposerFileCache = {
      get: async () => { if (moment === 'before its upload starts') queue(); return attachment() },
      put: async () => {}, remove: async (_, key) => { removed.push(key) },
    }
    const { actions } = harness({ cache, initial: waiting(), drafting: () => drafting, queued: key => !drafting && key === 'k1' })
    await actions.retryPending()
    await settle()
    expect(removed).toEqual([])
    expect(requests).not.toContain('DELETE')
  })

  it('is not sent when its contents cannot be read', async () => {
    let sent = 0
    globalThis.fetch = (() => { sent++; return Promise.resolve(Response.json({ id: 'att_1' })) }) as unknown as typeof fetch
    const hollow = attachment()
    hollow.arrayBuffer = () => Promise.resolve(new ArrayBuffer(0))
    await expect(uploadComposerFile(target, 'k1', hollow)).rejects.toThrow('Could not read notes.txt. Attach it again.')
    expect(sent).toBe(0)
    await expect(composerFileCache.put(target, 'k1', hollow)).rejects.toThrow('Could not read notes.txt.')
  })

  it('reports a store that will not start instead of waiting for it', async () => {
    const original = globalThis.indexedDB
    let closed = 0
    globalThis.indexedDB = {
      open() {
        const request = { result: { transaction() { throw new Error('The database is closing.') }, close() { closed++ } } } as unknown as IDBOpenDBRequest
        queueMicrotask(() => {
          // A browser reports what a handler throws and carries on.
          try { request.onsuccess?.({} as Event) }
          catch {}
        })
        return request
      },
    } as unknown as IDBFactory
    try {
      const outcome = await Promise.race([composerFileCache.get(target, 'k1').catch(error => error.message), Bun.sleep(200).then(() => 'still waiting')])
      expect(outcome).toBe('The database is closing.')
      expect(closed).toBe(1)
    }
    finally { globalThis.indexedDB = original }
  })
})
