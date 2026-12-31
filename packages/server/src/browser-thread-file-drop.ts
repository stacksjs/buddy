import { newComposerDraftId } from './browser-prompt-stash'

const storeName = 'drops'
const pendingKey = 'harness.thread-file-drop'
const lifetime = 60_000

interface DroppedFile {
  name: string
  type: string
  bytes: ArrayBuffer
}

// Keep the transfer available across document navigation. Store bytes one file
// at a time because WebKit cannot always clone dragged File objects to IndexedDB.
function withDrops(work: (store: IDBObjectStore) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('harness-thread-file-drops', 1)
    request.onupgradeneeded = () => request.result.createObjectStore(storeName)
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result
      const transaction = db.transaction(storeName, 'readwrite')
      transaction.oncomplete = () => {
        db.close()
        resolve()
      }
      transaction.onabort = () => {
        db.close()
        reject(transaction.error)
      }
      work(transaction.objectStore(storeName))
    }
  })
}

function dropRange(token: string): IDBKeyRange {
  return IDBKeyRange.bound(`${token}:`, `${token}:\uFFFF`)
}

export async function stageThreadFileDrop(sessionId: number, files: File[]): Promise<void> {
  const now = Date.now()
  const token = `${now}:${newComposerDraftId()}`
  const previous = sessionStorage.getItem(pendingKey)?.split('|')[1]
  try {
    await withDrops(store => store.delete(IDBKeyRange.upperBound(`${now - lifetime}:`)))
    for (const [index, file] of files.entries()) {
      const record: DroppedFile = { name: file.name, type: file.type, bytes: await file.arrayBuffer() }
      await withDrops(store => store.put(record, `${token}:${String(index).padStart(3, '0')}`))
    }
    sessionStorage.setItem(pendingKey, `${sessionId}|${token}`)
  }
  catch (error) {
    await withDrops(store => store.delete(dropRange(token))).catch(() => {})
    throw error
  }
  if (previous) void withDrops(store => store.delete(dropRange(previous))).catch(() => {})
}

export async function takeThreadFileDrop(sessionId: number): Promise<File[]> {
  let pending: string | null
  try { pending = sessionStorage.getItem(pendingKey) }
  catch { return [] }
  if (!pending) return []
  const [destination, token] = pending.split('|')
  if (!token) return []
  const fresh = Date.now() - Number(token.split(':', 1)[0]) < lifetime
  if (fresh && destination !== String(sessionId)) return []

  const files: File[] = []
  await withDrops((store) => {
    const range = dropRange(token)
    if (!fresh) {
      store.delete(range)
      return
    }
    const request = store.openCursor(range)
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor) {
        store.delete(range)
        return
      }
      const { name, type, bytes } = cursor.value as DroppedFile
      files.push(new File([bytes], name, { type }))
      cursor.continue()
    }
  })
  if (sessionStorage.getItem(pendingKey) === pending) sessionStorage.removeItem(pendingKey)
  return files
}
