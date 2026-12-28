import { expect, it } from 'bun:test'
import { questionNote, questionTopic } from '../src/browser-questions'

const question = 'Which schema should the fixture use?'

it('names a question by the agent’s own topic', () => {
  expect(questionTopic({ question, header: ' Schema ' })).toBe('Schema')
  expect(questionTopic({ question, header: 'Question time zones' })).toBe('Question time zones')
  for (const header of [undefined, '', ' ', 'Question', 'question 2', question])
    expect(questionTopic({ question, header })).toBe('')
})

it('keeps a long header below the question instead of losing it', () => {
  const reason = 'The agent\'s reason: "To list your products." Harness keeps the value out of the conversation.'
  expect(questionTopic({ question, header: reason })).toBe('')
  expect(questionNote({ question, header: reason })).toBe(reason)
  expect(questionNote({ question, header: 'Schema' })).toBe('')
  expect(questionNote({ question: reason, header: reason })).toBe('')
})
