import { prepareReadAloudSegments } from './transcript-read-aloud'

interface ReadAloudOptions {
  speech: Pick<SpeechSynthesis, 'speak' | 'cancel'>
  /** Makes one sentence the browser can speak. */
  utterance: (text: string) => SpeechSynthesisUtterance
  /** The reply being read, or an empty string when nothing is. */
  changed: (reply: string) => void
}

/** Reads one saved reply at a time. Starting another, or the same one again, stops the first. */
export function createReadAloud({ speech, utterance, changed }: ReadAloudOptions) {
  let current = ''

  function stop(): void {
    if (!current) return
    current = ''
    changed('')
    speech.cancel()
  }

  async function toggle(reply: string): Promise<void> {
    const again = current === reply
    stop()
    if (again) return
    current = reply
    changed(reply)
    try {
      const response = await fetch(reply)
      if (!response.ok) throw new Error('Could not read this reply.')
      const segments = prepareReadAloudSegments(await response.text())
      // It was stopped, or another reply was chosen, while this one loaded.
      if (current !== reply) return
      if (!segments.length) return stop()
      for (const [index, { text }] of segments.entries()) {
        const spoken = utterance(text)
        const done = () => { if (current === reply) stop() }
        if (index === segments.length - 1) spoken.onend = done
        spoken.onerror = done
        speech.speak(spoken)
      }
    }
    catch (error) {
      if (current === reply) stop()
      throw error
    }
  }

  return { toggle, stop }
}
