/**
 * Browser composer voice dictation state machine.
 *
 * Uses the platform Web Speech API when available and allowed by host policy.
 * Handles interim and final recognition segments cleanly without clobbering
 * existing composer text or cursor position.
 */

export type DictationState = 'idle' | 'listening' | 'unsupported' | 'denied' | 'error'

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
  interimText: () => string
  errorMessage: () => string
  start: () => boolean
  stop: () => void
  toggle: () => boolean
}

export function createDictationController(options: {
  factory?: (() => SpeechRecognitionLike) | null
  allowed?: boolean
  lang?: string
  onFinalText: (text: string) => void
  onStateChange?: (state: DictationState, detail: { interim: string, error: string }) => void
}): DictationController {
  let current: DictationState = options.allowed === false
    ? 'denied'
    : options.factory
      ? 'idle'
      : 'unsupported'
  let interim = ''
  let error = options.allowed === false
    ? 'Voice dictation is disabled by policy.'
    : !options.factory
        ? 'Voice dictation is unavailable in this browser.'
        : ''
  let recognition: SpeechRecognitionLike | null = null

  const notify = () => options.onStateChange?.(current, { interim, error })

  const stop = () => {
    if (recognition) {
      try { recognition.stop() }
      catch {}
      recognition = null
    }
    interim = ''
    if (current === 'listening') {
      current = 'idle'
      notify()
    }
  }

  const start = (): boolean => {
    if (options.allowed === false) {
      current = 'denied'
      error = 'Voice dictation is disabled by policy.'
      notify()
      return false
    }
    if (!options.factory) {
      current = 'unsupported'
      error = 'Voice dictation is unavailable in this browser.'
      notify()
      return false
    }
    if (current === 'listening') return true
    try {
      const instance = options.factory()
      instance.continuous = true
      instance.interimResults = true
      instance.lang = options.lang ?? 'en-US'
      instance.onresult = (event) => {
        let nextInterim = ''
        const finals: string[] = []
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const item = event.results[i]
          const transcript = item?.[0]?.transcript ?? ''
          if (item?.isFinal) finals.push(transcript.trim())
          else nextInterim += transcript
        }
        interim = nextInterim.trim()
        const committed = finals.filter(Boolean).join(' ')
        if (committed) options.onFinalText(committed)
        notify()
      }
      instance.onerror = (ev) => {
        const code = ev.error
        recognition = null
        interim = ''
        if (code === 'not-allowed' || code === 'service-not-allowed') {
          current = 'denied'
          error = 'Microphone permission was denied.'
        }
        else {
          current = 'error'
          error = `Voice dictation stopped (${code || 'unknown error'}).`
        }
        notify()
      }
      instance.onend = () => {
        recognition = null
        interim = ''
        if (current === 'listening') {
          current = 'idle'
          notify()
        }
      }
      recognition = instance
      error = ''
      current = 'listening'
      instance.start()
      notify()
      return true
    }
    catch {
      recognition = null
      current = 'error'
      error = 'Could not start voice dictation.'
      notify()
      return false
    }
  }

  return {
    state: () => current,
    interimText: () => interim,
    errorMessage: () => error,
    start,
    stop,
    toggle: () => current === 'listening' ? (stop(), false) : start(),
  }
}
