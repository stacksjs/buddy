import { afterEach, expect, it } from 'bun:test'
import { createReadAloud } from '../src/browser-read-aloud'
import { prepareReadAloudSegments } from '../src/transcript-read-aloud'

const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch })

function reader(replies: Record<string, string>) {
  globalThis.fetch = (async (url: string) => url in replies ? new Response(replies[url]) : new Response(null, { status: 404 })) as unknown as typeof fetch
  const spoken: SpeechSynthesisUtterance[] = []
  const states: string[] = []
  let cancels = 0
  const player = createReadAloud({
    speech: { speak: sentence => void spoken.push(sentence), cancel: () => { cancels++ } },
    utterance: text => ({ text }) as SpeechSynthesisUtterance,
    changed: reply => void states.push(reply),
  })
  return { player, spoken, states, cancels: () => cancels }
}

it('reads a reply to its end and says when it is done', async () => {
  const { player, spoken, states } = reader({ '/a': 'First point. Second point.' })
  await player.toggle('/a')
  expect(spoken.map(sentence => sentence.text)).toEqual(['First point.', 'Second point.'])
  expect(states).toEqual(['/a'])
  spoken[1]!.onend!({} as SpeechSynthesisEvent)
  expect(states).toEqual(['/a', ''])
})

it('stops when pressed again and never speaks a reply that was replaced while it loaded', async () => {
  const { player, spoken, states, cancels } = reader({ '/a': 'One.', '/b': 'Two.' })
  await Promise.all([player.toggle('/a'), player.toggle('/b')])
  expect(spoken.map(sentence => sentence.text)).toEqual(['Two.'])
  await player.toggle('/b')
  expect(states.at(-1)).toBe('')
  expect(cancels()).toBe(2)
})

it('recovers when the reply cannot be read', async () => {
  const { player, states } = reader({})
  await expect(player.toggle('/gone')).rejects.toThrow('Could not read this reply.')
  expect(states).toEqual(['/gone', ''])
})

it('keeps underscores that belong to a name', () => {
  expect(prepareReadAloudSegments('Set _really_ MAX_OLD_SPACE and __init__ here').map(segment => segment.text)).toEqual(['Set really MAX_OLD_SPACE and init here'])
})
