/**
 * Dictation into the message, with the browser's own speech recognition.
 *
 * Where the words land follows T3 Code's composer dictation (MIT).
 */

export type DictationState = 'idle' | 'listening'

export interface SpeechRecognitionLike {
  continuous: boolean
  interimResults: boolean
  lang: string
  // eslint-disable-next-line pickier/no-unused-vars
  onresult: ((event: SpeechRecognitionEventLike) => void) | null
  // eslint-disable-next-line pickier/no-unused-vars
  onerror: ((event: { error: string }) => void) | null
  onend: (() => void) | null
  start: () => void
  stop: () => void
  abort: () => void
}

export interface SpeechRecognitionEventLike {
  resultIndex: number
  results: ArrayLike<{
    isFinal: boolean
    0: { transcript: string }
  }>
}

export interface DictationController {
  state: () => DictationState
  toggle: () => void
  /** Stop listening. The browser may still deliver the last words. */
  stop: () => void
  /** Stop now and keep the words heard so far, for sending while speaking. */
  finish: () => void
  /** Stop now and drop words that are not in the message yet. */
  cancel: () => void
}

export interface DictationUpdate {
  state: DictationState
  /** Words heard but not settled yet. */
  interim: string
  error: string
}

const problems: Record<string, string> = {
  'not-allowed': 'Allow microphone access for this page to dictate.',
  'service-not-allowed': 'Speech recognition is turned off in this browser.',
  'audio-capture': 'No microphone was found.',
  'network': 'The browser could not reach its speech service.',
  'language-not-supported': 'This browser cannot recognize speech in your language.',
}

/** The browser's speech recognition, or null where a page cannot use it. */
export function browserSpeechRecognition(scope: typeof globalThis): (() => SpeechRecognitionLike) | null {
  const { SpeechRecognition, webkitSpeechRecognition } = scope as typeof globalThis & Record<string, (new () => SpeechRecognitionLike) | undefined>
  const Recognition = SpeechRecognition ?? webkitSpeechRecognition
  return Recognition && scope.isSecureContext ? () => new Recognition() : null
}

export function createDictationController(options: {
  factory: () => SpeechRecognitionLike
  lang?: string
  onText: (text: string) => void
  changed: (update: DictationUpdate) => void
}): DictationController {
  let current: SpeechRecognitionLike | null = null
  let interim = ''
  const notify = (error = '') => options.changed({ state: current ? 'listening' : 'idle', interim, error })

  function silence(recognition: SpeechRecognitionLike): void {
    recognition.onresult = recognition.onerror = recognition.onend = null
    try { recognition.abort() }
    catch {}
  }

  function start(): void {
    let recognition: SpeechRecognitionLike
    try { recognition = options.factory() }
    catch {
      notify('Could not start dictation.')
      return
    }
    recognition.continuous = true
    recognition.interimResults = true
    if (options.lang) recognition.lang = options.lang
    recognition.onresult = (event) => {
      let unsettled = ''
      for (let index = event.resultIndex; index < event.results.length; index++) {
        const { isFinal, 0: { transcript } } = event.results[index]!
        if (!isFinal) unsettled += transcript
        else if (transcript.trim()) options.onText(transcript.trim())
      }
      interim = unsettled.trim()
      notify()
    }
    const ended = (error = '') => {
      if (current !== recognition) return
      current = null
      interim = ''
      notify(error)
    }
    // Silence and a stop are ordinary ends.
    recognition.onerror = ({ error }) => ended(error === 'no-speech' || error === 'aborted' ? '' : problems[error] ?? 'Dictation stopped. Try again.')
    recognition.onend = () => ended()
    current = recognition
    interim = ''
    try { recognition.start() }
    catch {
      ended('Could not start dictation.')
      return
    }
    notify()
  }

  function stop(): void {
    try { current?.stop() }
    catch { cancel() }
  }

  function cancel(): void {
    if (!current) return
    silence(current)
    current = null
    interim = ''
    notify()
  }

  return {
    state: () => current ? 'listening' : 'idle',
    toggle: () => current ? stop() : start(),
    stop,
    finish() {
      if (interim) options.onText(interim)
      cancel()
    },
    cancel,
  }
}

const joinsBefore = /[\s([{"'\u201C\u2018\u3000-\u9FFF\uAC00-\uD7AF\uFF00-\uFFEF]$/u
const joinsAfter = /^[\s)\]},.;:?!'"\u201D\u2019\u3000-\u9FFF\uFF00-\uFFEF]/u

/**
 * The edit that puts dictated words into a draft: over a selection, or at the
 * cursor, with a space where words would touch. A fully selected draft stays.
 */
export function dictationEdit(draft: string, start: number, end: number, words: string): { start: number, end: number, text: string } {
  if (start === 0 && end === draft.length) start = end
  const before = draft.slice(0, start)
  const after = draft.slice(end)
  const lead = before && !joinsBefore.test(before) && !joinsAfter.test(words) ? ' ' : ''
  const trail = after && !joinsAfter.test(after) ? ' ' : ''
  return { start, end, text: lead + words + trail }
}
