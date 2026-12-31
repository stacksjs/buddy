type JsonObject = Record<string, unknown>

/** Keywords whose value is a schema, or a list or map of them. */
const NESTED = {
  one: ['items'],
  list: ['anyOf', 'allOf'],
  map: ['properties', '$defs', 'definitions'],
} as const

/** Keywords sent as they are. */
const SUPPORTED = new Set(['type', 'enum', 'const', 'default', 'title', 'description', 'required', '$ref'])

/** Values of `format` the API can enforce. */
const FORMATS = new Set(['date-time', 'time', 'date', 'duration', 'email', 'hostname', 'uri', 'ipv4', 'ipv6', 'uuid'])

/** Notes for tooling, with nothing in them for a model. */
const ANNOTATIONS = new Set(['$schema', '$id', '$comment', 'examples'])

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Rewrite a JSON schema into the subset Anthropic's structured outputs accept.
 *
 * The API answers 400 to an object that allows additional properties and to
 * keywords it cannot enforce, such as `maximum`. A constraint it cannot
 * enforce moves into the description, where the model still sees it.
 *
 * @param schema - Schema as the caller wrote it
 */
export function toAnthropicSchema(schema: JsonObject): JsonObject {
  const result: JsonObject = {}
  const unenforced: JsonObject = {}

  for (const [key, value] of Object.entries(schema)) {
    if (ANNOTATIONS.has(key) || key === 'nullable' || (key === 'additionalProperties' && !isObject(value)))
      continue
    if (SUPPORTED.has(key)
      || (key === 'format' && FORMATS.has(String(value)))
      || (key === 'minItems' && (value === 0 || value === 1))) {
      result[key] = value
    }
    else if (NESTED.one.includes(key as never) && isObject(value)) {
      result[key] = toAnthropicSchema(value)
    }
    else if ((key === 'oneOf' || NESTED.list.includes(key as never)) && Array.isArray(value)) {
      // Exactly one cannot be enforced. At least one can.
      result[key === 'oneOf' ? 'anyOf' : key] = value.map(branch => isObject(branch) ? toAnthropicSchema(branch) : branch)
    }
    else if (NESTED.map.includes(key as never) && isObject(value)) {
      result[key] = Object.fromEntries(
        Object.entries(value).map(([name, child]) => [name, isObject(child) ? toAnthropicSchema(child) : child]),
      )
    }
    else {
      unenforced[key] = value
    }
  }

  if (isObject(result.properties) && result.type === undefined)
    result.type = 'object'
  if (result.type === 'object' || (Array.isArray(result.type) && result.type.includes('object')))
    result.additionalProperties = false

  if (Object.keys(unenforced).length > 0)
    result.description = [result.description, `Constraints: ${JSON.stringify(unenforced)}`].filter(Boolean).join('\n')

  return schema.nullable === true ? { anyOf: [result, { type: 'null' }] } : result
}
