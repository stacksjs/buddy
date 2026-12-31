import type { ProviderEvent } from '@harness/drivers'

/** How long streamed text may wait for more before it is saved and shown. */
export const TEXT_BATCH_MS = 50

/**
 * Joins streamed reply text, so a fast model does not cost a database row and a
 * socket message for every few characters. The first text passes at once. Text
 * after it waits up to `intervalMs`, and any other event sends it on first, so
 * the order never changes.
 *
 * Adapted from T3 Code's ProviderTextDeltaCoalescer (MIT).
 */
export async function* batchText(events: AsyncIterable<ProviderEvent>, intervalMs = TEXT_BATCH_MS): AsyncGenerator<ProviderEvent> {
  const source = events[Symbol.asyncIterator]()
  let next: Promise<IteratorResult<ProviderEvent>> | undefined
  let text = ''
  /** Settles when the waiting text has waited long enough. */
  let due: Promise<undefined> | undefined
  let sentAt = Number.NEGATIVE_INFINITY
  let ended = false
  const read = () => {
    if (!next) {
      next = source.next()
      // It may fail while earlier text is still being handled. The await below reports it.
      next.catch(() => {})
    }
    return next
  }
  const take = (): ProviderEvent => {
    const event: ProviderEvent = { type: 'assistant-delta', text }
    text = ''
    due = undefined
    sentAt = performance.now()
    return event
  }

  try {
    while (true) {
      let result: IteratorResult<ProviderEvent> | undefined
      try {
        result = await (due ? Promise.race([read(), due]) : read())
      }
      catch (error) {
        ended = true
        if (text) yield take()
        throw error
      }
      if (!result) {
        yield take()
        continue
      }
      next = undefined
      if (!result.done && result.value.type === 'assistant-delta') {
        text += result.value.text
        const wait = sentAt + intervalMs - performance.now()
        if (!text) continue
        if (wait <= 0) yield take()
        else due ??= Bun.sleep(wait).then(() => undefined)
        continue
      }
      ended = result.done === true
      if (text) yield take()
      if (result.done) return
      yield result.value
    }
  }
  finally {
    // The reader stopped early. A generator only closes once its pending read
    // settles, so do not hold the reader up for that.
    if (!ended) {
      const closed = source.return?.()
      if (next) closed?.catch(() => {})
      else await closed
    }
  }
}
