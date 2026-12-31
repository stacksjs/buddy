import type { DictationUpdate, SpeechRecognitionLike } from '../src/browser-voice-dictation'
import { describe, expect, it } from 'bun:test'
import { browserSpeechRecognition, createDictationController, dictationEdit } from '../src/browser-voice-dictation'

function setup() {
  const made: (SpeechRecognitionLike & { calls: string[] })[] = []
  const words: string[] = []
  const updates: DictationUpdate[] = []
  const controller = createDictationController({
    lang: 'de-DE',
    factory() {
      const recognition = {
        continuous: false, interimResults: false, lang: '', onresult: null, onerror: null, onend: null, calls: [] as string[],
        start() { this.calls.push('start') }, stop() { this.calls.push('stop') }, abort() { this.calls.push('abort') },
      }
      made.push(recognition)
      return recognition
    },
    onText: text => words.push(text),
    changed: update => updates.push(update),
  })
  const hear = (at: number, ...results: [string, boolean][]) => made[at]!.onresult?.({
    resultIndex: 0, results: results.map(([transcript, isFinal]) => ({ isFinal, 0: { transcript } })),
  })
  return { controller, made, words, updates, hear }
}

describe('dictation', () => {
  it('adds settled words and shows the others', () => {
    const { controller, made, words, updates, hear } = setup()
    controller.toggle()
    expect(made[0]).toMatchObject({ continuous: true, interimResults: true, lang: 'de-DE' })
    hear(0, [' Fix the test ', true], [' in the server', false])
    expect(words).toEqual(['Fix the test'])
    expect(updates.at(-1)).toEqual({ state: 'listening', interim: 'in the server', error: '' })
  })

  it('takes the last words after a stop', () => {
    const { controller, made, words, updates, hear } = setup()
    controller.toggle()
    controller.toggle()
    expect(made[0]!.calls).toEqual(['start', 'stop'])
    hear(0, ['the end', true])
    made[0]!.onend?.()
    expect(words).toEqual(['the end'])
    expect(updates.at(-1)).toEqual({ state: 'idle', interim: '', error: '' })
  })

  it('keeps what was heard when a message is sent, and nothing after', () => {
    const { controller, made, words, hear } = setup()
    controller.toggle()
    hear(0, ['deploy it', false])
    controller.finish()
    expect(words).toEqual(['deploy it'])
    expect(controller.state()).toBe('idle')
    hear(0, ['deploy it now', true])
    expect(words).toEqual(['deploy it'])
    expect(made[0]!.calls).toEqual(['start', 'abort'])
  })

  it('drops unsettled words on cancel, and an old end leaves a new session alone', () => {
    const { controller, made, words, hear } = setup()
    controller.toggle()
    const end = made[0]!.onend!
    hear(0, ['never mind', false])
    controller.cancel()
    controller.toggle()
    end()
    expect(words).toEqual([])
    expect(controller.state()).toBe('listening')
  })

  it('explains errors, and treats silence as an ordinary end', () => {
    const { controller, made, updates } = setup()
    controller.toggle()
    made[0]!.onerror?.({ error: 'not-allowed' })
    expect(updates.at(-1)).toEqual({ state: 'idle', interim: '', error: 'Allow microphone access for this page to dictate.' })
    controller.toggle()
    made[1]!.onerror?.({ error: 'no-speech' })
    expect(updates.at(-1)?.error).toBe('')
  })

  it('needs a secure page that can recognize speech', () => {
    class Recognition {}
    const scope = (more: object) => more as unknown as typeof globalThis
    expect(browserSpeechRecognition(scope({ isSecureContext: true }))).toBeNull()
    expect(browserSpeechRecognition(scope({ isSecureContext: false, webkitSpeechRecognition: Recognition }))).toBeNull()
    expect(browserSpeechRecognition(scope({ isSecureContext: true, webkitSpeechRecognition: Recognition }))?.()).toBeInstanceOf(Recognition)
  })

  it('puts words where they belong in the draft', () => {
    const put = (draft: string, start: number, end: number, words: string) => {
      const edit = dictationEdit(draft, start, end, words)
      return draft.slice(0, edit.start) + edit.text + draft.slice(edit.end)
    }
    expect(put('', 0, 0, 'Hello')).toBe('Hello')
    expect(put('Fix this', 8, 8, 'today')).toBe('Fix this today')
    expect(put('Fix , please', 4, 4, 'the test')).toBe('Fix the test, please')
    expect(put('Fix old now', 4, 7, 'the new one')).toBe('Fix the new one now')
    expect(put('Keep me', 0, 7, 'and more')).toBe('Keep me and more')
    expect(put('\u4F60\u597D', 2, 2, '\u4E16\u754C')).toBe('\u4F60\u597D\u4E16\u754C')
  })
})
