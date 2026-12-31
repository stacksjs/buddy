import type { ComposerUploads } from '@harness/contract'

export type ComposerUploadSource = Pick<ComposerUploads, 'scope' | 'draft'>

export interface ComposerFileCache {
  put(source: ComposerUploadSource, key: string, file: File): Promise<void>
  get(source: ComposerUploadSource, key: string): Promise<File | undefined>
  remove(source: ComposerUploadSource, key: string): Promise<void>
}

interface CachedFile {
  name: string
  type: string
  bytes: ArrayBuffer
}

const storeName = 'files'

function access<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('harness-composer-files', 1)
    request.onupgradeneeded = () => request.result.createObjectStore(storeName)
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result
      try {
        const transaction = db.transaction(storeName, mode)
        const operation = work(transaction.objectStore(storeName))
        transaction.oncomplete = () => {
          db.close()
          resolve(operation.result)
        }
        transaction.onabort = () => {
          db.close()
          reject(transaction.error)
        }
      }
      catch (error) {
        // An error thrown in this handler would reach nobody, and a queued
        // message would wait for this file for good.
        db.close()
        reject(error)
      }
    }
  })
}

export const composerFileCache: ComposerFileCache = {
  async put({ scope, draft }, key, file) {
    // WebKit does not reliably clone files obtained through drag and drop.
    const record = { name: file.name, type: file.type, bytes: await file.arrayBuffer() }
    if (record.bytes.byteLength !== file.size) throw new Error(`Could not read ${file.name}.`)
    await access('readwrite', store => store.put(record, [scope, draft, key]))
  },
  async get({ scope, draft }, key) {
    const record = await access('readonly', store => store.get([scope, draft, key])) as CachedFile | undefined
    if (record) return new File([record.bytes], record.name, { type: record.type })
  },
  async remove({ scope, draft }, key) {
    await access('readwrite', store => store.delete([scope, draft, key]))
  },
}
