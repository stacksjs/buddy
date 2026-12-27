import type { ClientCommand, ComposerUploads, QueuedFollowUp, TerminalExcerpt } from '@harness/contract'
import type { ComposerUploadSource } from './browser-composer-file-cache'
import type { ComposerDraftFile } from './browser-composer-files'
import { assistantPromptText, composeWithAssistantCitations, splitAssistantCitations, terminalExcerptLabel } from '@harness/contract'
import { composerFileCache } from './browser-composer-file-cache'
import { ComposerUploadConnectionError, releaseComposerUploads, uploadComposerFile } from './browser-composer-files'

interface LocalFollowUp extends QueuedFollowUp {
  uploads?: ComposerUploads
  deferredUploads?: { source: ComposerUploadSource, files: ComposerDraftFile[] }
  fileNames?: string[]
  attempted?: boolean
  error?: string
}

interface Writable<T> {
  (): T
  set(value: T): void
}

interface FollowUpOptions {
  sessionId: number
  online: () => boolean
  inputBlocked: () => boolean
  editor: () => HTMLTextAreaElement | undefined
  setText: (text: string) => void
  rememberDraft: () => void
  restoreDraft: () => void
  restoreOrphan: (prompt: string) => void
  hasDraft: () => boolean
  editing: Writable<QueuedFollowUp | null>
  local: Writable<LocalFollowUp[]>
  persistLocal: (entries: LocalFollowUp[]) => void
  sending: Writable<string>
  pending: Writable<boolean>
  send: (command: ClientCommand, id?: string) => Promise<void>
  alert: (message: string) => void
  transcript: () => HTMLElement | undefined
  steeringMessage: () => HTMLTemplateElement | undefined
}

export function createFollowUpActions(options: FollowUpOptions) {
  const { sessionId, editing, local, online, sending, pending, send } = options
  let originalExcerptIds: string[] = []
  let originalText = ''
  let retry: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  let flushing: Promise<Set<string>> | undefined

  function beginEdit(entry: QueuedFollowUp): void {
    const box = options.editor()
    if (!box || options.inputBlocked()) return
    if (!editing()) options.rememberDraft()
    originalExcerptIds = (entry.terminalExcerpts ?? []).map(excerpt => excerpt.id)
    originalText = entry.text
    editing.set({ ...entry })
    const { text } = splitAssistantCitations(entry.text)
    box.value = text
    options.setText(text)
    box.setSelectionRange(text.length, text.length)
    box.focus()
  }

  function endEdit(saveOrphan = false): void {
    const box = options.editor()
    const entry = editing()
    if (!entry || !box) return
    const text = box.value
    editing.set(null)
    box.value = ''
    options.setText('')
    const citations = splitAssistantCitations(entry.text).citations
    const edited = composeWithAssistantCitations(text, citations)
    if (saveOrphan && !options.hasDraft() && edited !== originalText) {
      options.restoreOrphan(edited)
      return
    }
    options.restoreDraft()
    box.focus({ preventScroll: true })
  }

  async function saveEdit(text: string): Promise<void> {
    const entry = editing()
    if (!entry) return
    const excerpts = entry.terminalExcerpts ?? []
    const changed = excerpts.length !== originalExcerptIds.length || excerpts.some((excerpt, index) => excerpt.id !== originalExcerptIds[index])
    await send({ type: 'session.queue.edit', sessionId, id: entry.id, text, previousText: originalText,
      ...(changed ? { terminalExcerpts: excerpts, previousTerminalExcerptIds: originalExcerptIds } : {}),
    })
    endEdit()
  }

  async function updateQueue(command: ClientCommand): Promise<void> {
    if (pending() || !online()) return
    pending.set(true)
    try {
      await send(command)
    }
    catch (error) {
      options.alert(error instanceof Error ? error.message : 'Could not update the queue.')
    }
    finally {
      pending.set(false)
    }
  }

  async function run(action: 'move' | 'remove' | 'send', id?: string, direction?: 'up' | 'down'): Promise<void> {
    if (action === 'send') await updateQueue({ type: 'session.queue.send', sessionId, id })
    else if (action === 'remove' && id) await updateQueue({ type: 'session.queue.remove', sessionId, id })
    else if (action === 'move' && id && direction) await updateQueue({ type: 'session.queue.move', sessionId, id, direction })
  }

  function steerQueued(id: string, turnId: number): Promise<void> {
    return updateQueue({ type: 'session.turn.steer', sessionId, turnId, id })
  }

  function resend(id: string): Promise<void> {
    return updateQueue({ type: 'session.queue.send', sessionId, id, confirmResend: true })
  }

  function showDelivery(turnId: number, text: string, excerpts?: TerminalExcerpt[]): void {
    const history = options.transcript()?.querySelector(`[data-turn="${turnId}"] [data-steering-history]`)
    const template = options.steeringMessage()
    if (!history || !template) return
    const fragment = template.content.cloneNode(true) as DocumentFragment
    const message = fragment.querySelector('[data-steering-text]')
    if (!message) return
    message.textContent = assistantPromptText(text)
    const document = history.ownerDocument
    for (const excerpt of excerpts ?? []) {
      const details = document.createElement('details')
      details.dataset.sentTerminalExcerpt = ''
      const summary = document.createElement('summary')
      summary.textContent = terminalExcerptLabel(excerpt)
      const output = document.createElement('pre')
      output.tabIndex = 0
      output.setAttribute('aria-label', 'Captured terminal output')
      output.textContent = excerpt.text
      details.append(summary, output)
      message.parentElement?.append(details)
    }
    history.append(fragment)
  }

  function updateLocal(id: string, changes: Partial<LocalFollowUp>, durable = false): void {
    const entries = local().map(item => item.id === id ? { ...item, ...changes } : item)
    if (durable) options.persistLocal(entries)
    local.set(entries)
  }

  async function prepareUploads(entry: LocalFollowUp): Promise<ComposerUploads | undefined> {
    if (!entry.deferredUploads) return entry.uploads
    const { source, files } = entry.deferredUploads
    const prepared = [...files]
    for (const [index, file] of files.entries()) {
      if (file.id) continue
      if (disposed || !online()) throw new ComposerUploadConnectionError('The host is disconnected.')
      const cached = await composerFileCache.get(source, file.key)
      if (cached?.size !== file.size) throw new Error(`Could not recover ${file.name}. Remove this queued message and attach the file again.`)
      const uploaded = await uploadComposerFile(source, file.key, cached)
      prepared[index] = { ...file, ...uploaded, status: 'ready' }
      if (!disposed) updateLocal(entry.id, { deferredUploads: { source, files: [...prepared] } }, true)
    }
    const uploads = { ...source, ids: prepared.map(file => file.id!) }
    if (!disposed) {
      updateLocal(entry.id, { deferredUploads: undefined, uploads }, true)
      for (const file of prepared) {
        if (file.durable) void composerFileCache.remove(source, file.key).catch(() => {})
      }
    }
    return uploads
  }

  async function flushPending(retryFailed: boolean): Promise<Set<string>> {
    const accepted = new Set<string>()
    if (disposed || !online()) return accepted
    clearTimeout(retry)
    let entry = local()?.[0]
    while (entry && !disposed && online() && (!entry.error || retryFailed)) {
      const { id, text, codexSelection, modelSelection, freshContext, terminalExcerpts } = entry
      sending.set(id)
      try {
        const uploads = await prepareUploads(entry)
        if (disposed || !online()) return accepted
        updateLocal(id, { attempted: true, error: undefined })
        await send({ type: 'session.queue.add', sessionId, text, ...(terminalExcerpts?.length ? { terminalExcerpts } : {}), ...(uploads ? { uploads } : {}), ...(codexSelection ? { codexSelection } : {}), ...(modelSelection ? { modelSelection } : {}), ...(freshContext ? { freshContext } : {}) }, id)
        accepted.add(id)
        local.set(local().filter(item => item.id !== id))
      }
      catch (error) {
        if (error instanceof ComposerUploadConnectionError || (error instanceof Error && error.name === 'CommandConnectionError')) {
          if (!disposed && online()) retry = setTimeout(() => void flush(), 1500)
        }
        else {
          const message = error instanceof Error ? error.message : 'Could not queue the message.'
          if (!disposed) updateLocal(id, { error: message })
        }
        return accepted
      }
      finally {
        sending.set('')
      }
      retryFailed = false
      entry = local()?.[0]
    }
    return accepted
  }

  function flush(retryFailed = false): Promise<Set<string>> {
    // A send that will leave the thread needs the receipt from the active
    // flush, including when earlier messages are already being submitted.
    flushing ??= flushPending(retryFailed).finally(() => { flushing = undefined })
    return flushing
  }

  function stage(entry: LocalFollowUp): Promise<boolean> {
    const entries = local() || []
    if (!entries.some(item => item.id === entry.id)) {
      const staged = [...entries, entry]
      if (entry.deferredUploads) options.persistLocal(staged)
      local.set(staged)
    }
    return flush().then(accepted => accepted.has(entry.id))
  }

  function removeLocal(id: string): void {
    const entry = local().find(item => item.id === id)
    if (!entry || sending() === id || (entry.attempted && !entry.error)) return
    const remaining = local().filter(item => item.id !== id)
    if (entry.deferredUploads || entry.uploads) {
      try { options.persistLocal(remaining) }
      catch {
        options.alert('Could not save the change to the queue. The message is still there.')
        return
      }
    }
    local.set(remaining)
    if (entry.deferredUploads) releaseComposerUploads(entry.deferredUploads.source, entry.deferredUploads.files)
    else if (entry.uploads) {
      const files = entry.uploads.ids.map(id => ({ key: id, id, status: 'ready' as const }))
      releaseComposerUploads(entry.uploads, files)
    }
    void flush()
  }

  return {
    beginEdit, endEdit, saveEdit, run, steerQueued, resend, showDelivery, flush, stage, removeLocal,
    dispose() {
      disposed = true
      clearTimeout(retry)
    },
  }
}
