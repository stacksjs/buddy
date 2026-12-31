import { describe, expect, it } from 'bun:test'
import { toAnthropicSchema } from '../src/ai/anthropic-schema'
import { toStrictSchema } from '../src/ai/strict-schema'
import { FOLLOW_UP_REVIEW_SCHEMA } from '../src/review/findings'

/** Keywords the API answers 400 to. */
const REJECTED = /"(?:oneOf|not|minimum|maximum|multipleOf|minLength|maxLength|maxItems|uniqueItems|pattern|nullable|\$schema)":/

describe('toAnthropicSchema', () => {
  it('success case - closes every object and leaves optional properties optional', () => {
    expect(toAnthropicSchema({
      type: 'object',
      properties: { a: { type: 'string' }, b: { type: 'array', items: { type: 'object', properties: { c: { type: 'integer' } } } } },
      required: ['a'],
    })).toEqual({
      type: 'object',
      properties: {
        a: { type: 'string' },
        b: { type: 'array', items: { type: 'object', properties: { c: { type: 'integer' } }, additionalProperties: false } },
      },
      required: ['a'],
      additionalProperties: false,
    })
  })

  it('failure case - moves what the API rejects into the description', () => {
    const schema = toAnthropicSchema({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        score: { type: 'integer', minimum: 1, maximum: 5, description: 'How sure' },
        tags: { type: 'array', items: { type: 'string', pattern: '^x' }, minItems: 1, maxItems: 3 },
        kind: { oneOf: [{ const: 'a' }, { type: 'object', properties: {}, not: {} }] },
        note: { type: 'string', nullable: true },
      },
    })
    const { score, tags, kind, note } = schema.properties as Record<string, Record<string, unknown>>

    expect(JSON.stringify(schema).replaceAll('\\"', '')).not.toMatch(REJECTED)
    expect(score.description).toBe('How sure\nConstraints: {"minimum":1,"maximum":5}')
    expect(tags.minItems).toBe(1)
    expect(kind.anyOf).toHaveLength(2)
    expect(note).toEqual({ anyOf: [{ type: 'string' }, { type: 'null' }] })
  })

  it('edge case - a property may be named like a keyword', () => {
    const schema = toAnthropicSchema({ type: 'object', properties: { pattern: { type: 'string' }, minimum: { type: 'integer' } } })
    expect(Object.keys(schema.properties as object)).toEqual(['pattern', 'minimum'])
  })

  it('edge case - leaves schemas that are already accepted as they are', () => {
    expect(toAnthropicSchema(FOLLOW_UP_REVIEW_SCHEMA)).toEqual(FOLLOW_UP_REVIEW_SCHEMA)
    const strict = toStrictSchema(FOLLOW_UP_REVIEW_SCHEMA)
    expect(toAnthropicSchema(strict)).toEqual(strict)
  })
})
