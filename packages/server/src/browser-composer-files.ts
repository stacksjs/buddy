import type { ComposerAttachment } from '@harness/contract'
import type { ComposerFileCache, ComposerUploadSource } from './browser-composer-file-cache'
import { MAX_COMPOSER_ATTACHMENTS, MAX_QUESTION_FILE_BYTES } from '@harness/contract'
import { composerFileCache } from './browser-composer-file-cache'
import { newComposerDraftId } from './browser-prompt-stash'

export interface ComposerDraftFile {
  key: string
  id?: string
  name: string
  size: number
  image?: boolean
  /** A queued upload is waiting for the host. */
  status: 'uploading' | 'ready' | 'failed' | 'queued'
  error?: string
  durable?: boolean
}

interface ComposerFileOptions {
  files: () => ComposerDraftFile[]
  upload: () => ComposerUploadSource | undefined
  setFiles: (files: ComposerDraftFile[], source: ComposerUploadSource) => void
  setError: (message: string) => void
  inputBlocked: () => boolean
  newKey: () => string
  focusEditor: () => void
  sources: Map<string, File>
  scope: string
  cache?: ComposerFileCache
  /** Whether the host can take an upload now. */
  online?: () => boolean
  /** Whether a queued message holds this file, which then sends and removes it. */
  queued?: (key: string) => boolean
}

function attachmentUrl(upload: ComposerUploadSource, id = '', name = ''): string {
  const params = new URLSearchParams({ scope: upload.scope, draft: upload.draft })
  if (name) params.set('name', name)
  return `/composer-attachments${id ? '/' + id : ''}?${params}`
}

export function composerFileStatus(file: ComposerDraftFile): string {
  if (file.status === 'uploading') return 'Uploading…'
  if (file.status === 'queued') return file.durable ? 'Waiting for the host…' : 'Waiting for the host. Keep this tab open.'
  if (file.status === 'failed') return file.error || 'Upload failed.'
  if (file.size < 1024) return file.size + ' B'
  if (file.size < 1024 * 1024) return Math.round(file.size / 1024) + ' KiB'
  return (file.size / (1024 * 1024)).toFixed(1) + ' MiB'
}

export function releaseComposerUploads(source: ComposerUploadSource, files: Pick<ComposerDraftFile, 'key' | 'id' | 'status' | 'durable'>[]): void {
  for (const file of files) {
    if (file.id) void fetch(attachmentUrl(source, file.id), { method: 'DELETE' }).catch(() => {})
    if (file.durable || file.status === 'uploading') void composerFileCache.remove(source, file.key).catch(() => {})
  }
}

export class ComposerUploadConnectionError extends Error {}

export async function uploadComposerFile(target: ComposerUploadSource, key: string, source: File): Promise<Pick<ComposerAttachment, 'id' | 'name' | 'size' | 'image'>> {
  // The bytes, not the File: on iOS, one put together after the app restarted
  // reached the host with nothing in it.
  const body = await source.arrayBuffer()
  if (body.byteLength !== source.size) throw new Error(`Could not read ${source.name}. Attach it again.`)
  let response: Response
  try {
    response = await fetch(attachmentUrl(target, '', source.name), {
      method: 'POST',
      body,
      headers: { 'Content-Type': source.type || 'application/octet-stream', 'Idempotency-Key': key },
    })
  }
  catch {
    throw new ComposerUploadConnectionError('Could not reach the host to upload this attachment.')
  }
  const file = await response.json().catch(() => null) as (Pick<ComposerAttachment, 'id' | 'name' | 'size' | 'image'> & { error?: string }) | null
  if (!response.ok) throw new Error(file?.error || 'Upload failed. Try again.')
  if (!file?.id) throw new ComposerUploadConnectionError('The host did not return the attachment receipt.')
  return file
}

export function createComposerFileActions(options: ComposerFileOptions) {
  const { files, upload, setFiles, setError, inputBlocked, newKey, focusEditor, sources, scope, cache = composerFileCache, online = () => true, queued = () => false } = options
  const inFlight = new Set<string>()

  async function sendFile(key: string): Promise<void> {
    const target = upload()
    const draftFile = files().find(file => file.key === key)
    if (!target || !draftFile || draftFile.status === 'ready' || inputBlocked() || inFlight.has(key)) return
    const update = (changes: Partial<ComposerDraftFile>): boolean => {
      const current = upload()
      if (current?.draft !== target.draft || current.scope !== target.scope || !files().some(file => file.key === key)) return false
      setFiles(files().map(file => file.key === key ? { ...file, ...changes } : file), target)
      return true
    }
    inFlight.add(key)
    try {
      const memory = sources.get(key)
      const source = memory ?? await cache.get(target, key).catch(() => undefined)
      if (!source) {
        update({ status: 'failed', error: 'Upload interrupted. Attach this file again.', durable: false })
        return
      }
      if (source.size > MAX_QUESTION_FILE_BYTES) throw new Error('This file exceeds the attachment size limit.')
      const durable = draftFile.durable || !memory || await cache.put(target, key, source).then(() => true, () => false)
      if (!update({ status: 'uploading', error: '', durable })) {
        if (!sources.has(key) && !queued(key)) await cache.remove(target, key).catch(() => {})
        return
      }
      const file = await uploadComposerFile(target, key, source)
      if (update({ ...file, status: 'ready', durable: false })) {
        sources.delete(key)
        if (durable) await cache.remove(target, key).catch(() => {})
      }
      else if (!sources.has(key) && !queued(key)) releaseComposerUploads(target, [{ ...draftFile, ...file }])
    }
    catch (cause) {
      if (cause instanceof ComposerUploadConnectionError) update({ status: 'queued', error: '' })
      else update({ status: 'failed', error: cause instanceof Error ? cause.message : 'Upload failed. Try again.' })
    }
    finally {
      inFlight.delete(key)
    }
  }

  function add(incoming: File[], replacing?: string): void {
    if (!incoming.length || inputBlocked()) return
    const current = files()
    const replaced = current.findIndex(file => file.key === replacing)
    if (current.length - (replaced < 0 ? 0 : 1) + incoming.length > MAX_COMPOSER_ATTACHMENTS) {
      setError(`A message can contain up to ${MAX_COMPOSER_ATTACHMENTS} attachments.`)
      return
    }
    const target = upload() ?? {
      draft: newComposerDraftId(),
      scope,
    }
    const added = incoming.map((file): ComposerDraftFile => {
      const key = newKey()
      sources.set(key, file)
      return { key, name: file.name, size: file.size, status: 'uploading' }
    })
    setError('')
    if (replaced >= 0) {
      const { key, id } = current[replaced]!
      sources.delete(key)
      if (id) releaseComposerUploads(target, [current[replaced]!])
      void cache.remove(target, key).catch(() => {})
    }
    setFiles(replaced < 0 ? [...current, ...added] : current.toSpliced(replaced, 1, ...added), target)
    for (const file of added) void sendFile(file.key)
  }

  return {
    add,
    choose(event: Event, replacing?: string) {
      const picker = event.currentTarget as HTMLInputElement
      const incoming = Array.from(picker.files ?? [])
      add(replacing ? incoming.slice(0, 1) : incoming, replacing)
      picker.value = ''
    },
    drop(event: DragEvent) {
      const dropped = event.dataTransfer
      if (!dropped?.files.length) return
      event.preventDefault()
      // A dropped folder arrives as a file that cannot be read.
      const folders = new Set(Array.from(dropped.items).filter(item => item.kind === 'file')
        .map(item => item.webkitGetAsEntry()).filter(entry => entry?.isDirectory).map(entry => entry!.name))
      add(Array.from(dropped.files).filter(file => !folders.has(file.name)))
      if (folders.size) setError('To include a project folder, type @ and its name.')
    },
    paste(event: ClipboardEvent) {
      if (inputBlocked()) return
      const clipboard = event.clipboardData
      const incoming = Array.from(clipboard?.files ?? [])
      if (!incoming.length) {
        const text = clipboard?.getData('text/plain') ?? ''
        if (new Blob([text]).size < 32 * 1024) return
        incoming.push(new File([text], 'pasted-text.txt', { type: 'text/plain' }))
      }
      event.preventDefault()
      add(incoming)
    },
    retry: sendFile,
    /** Every file that was waiting for the host, now that it is back. */
    async retryPending(): Promise<void> {
      // An upload cut off by a reload is tried even offline, which marks it as waiting.
      const waiting = files().filter(file => file.status === 'uploading' || (file.status === 'queued' && online()))
      await Promise.all(waiting.map(file => sendFile(file.key)))
    },
    remove(key: string) {
      if (inputBlocked()) return
      const target = upload()
      const file = files().find(item => item.key === key)
      if (!target || !file) return
      sources.delete(key)
      setError('')
      setFiles(files().filter(item => item.key !== key), target)
      if (file.id) releaseComposerUploads(target, [file])
      void cache.remove(target, key).catch(() => {})
      focusEditor()
    },
    preview(id: string): string | null {
      const target = upload()
      return target ? attachmentUrl(target, id) + '&preview=1' : null
    },
  }
}

export async function restoreRewoundAttachments(sessionId: number, operation: string, upload: ComposerUploadSource): Promise<ComposerDraftFile[]> {
  const query = new URLSearchParams({ session: String(sessionId), operation, ...upload })
  const response = await fetch(`/composer-attachments/rewind?${query}`, { method: 'PUT' })
  if (!response.ok) {
    const error = await response.json().catch(() => null) as { error?: string } | null
    throw new Error(error?.error || 'The host could not restore the earlier prompt attachments.')
  }
  const files = await response.json() as Array<Pick<ComposerAttachment, 'id' | 'name' | 'size' | 'image'>>
  return files.map(file => ({ ...file, key: file.id, status: 'ready' }))
}
