type JsonObject = Record<string, unknown>

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Rewrite a JSON schema into the subset OpenAI's strict mode accepts.
 *
 * Strict mode requires every property to be listed in `required` and every
 * object to set `additionalProperties: false`, nested schemas included. An
 * optional property therefore becomes a required one that may be `null`;
 * {@link dropUnsetOptionals} reverses that on the way back.
 *
 * @param schema - Schema as the caller wrote it
 */
export function toStrictSchema(schema: JsonObject): JsonObject {
  const result: JsonObject = { ...schema }

  for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
    const branches = result[key]
    if (Array.isArray(branches))
      result[key] = branches.map((branch: unknown) => isObject(branch) ? toStrictSchema(branch) : branch)
  }

  for (const key of ['$defs', 'definitions'] as const) {
    const definitions = result[key]
    if (isObject(definitions)) {
      result[key] = Object.fromEntries(
        Object.entries(definitions).map(([name, value]) => [name, isObject(value) ? toStrictSchema(value) : value]),
      )
    }
  }

  if (result.type === 'array' && isObject(result.items))
    result.items = toStrictSchema(result.items)

  if (result.type === 'object') {
    const required = requiredKeys(result)
    const properties = Object.fromEntries(
      Object.entries(isObject(result.properties) ? result.properties : {}).map(([key, value]) => {
        const child = isObject(value) ? toStrictSchema(value) : value
        return [key, required.has(key) ? child : { anyOf: [child, { type: 'null' }] }]
      }),
    )
    result.properties = properties
    result.required = Object.keys(properties)
    result.additionalProperties = false
  }

  return result
}

/**
 * Remove the `null`s strict mode put in place of omitted optional properties.
 *
 * Without this a caller sees `suggestion: null` where its schema promised a
 * string or nothing, and validation that takes the schema at its word rejects
 * the whole object.
 *
 * @param value - Parsed model output
 * @param schema - Schema as the caller wrote it, before {@link toStrictSchema}
 */
export function dropUnsetOptionals(value: unknown, schema: unknown): unknown {
  if (!isObject(schema))
    return value

  if (Array.isArray(value))
    return isObject(schema.items) ? value.map(item => dropUnsetOptionals(item, schema.items)) : value

  if (!isObject(value) || !isObject(schema.properties))
    return value

  const { properties } = schema
  const required = requiredKeys(schema)
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key, child]) => child !== null || required.has(key) || !(key in properties))
      .map(([key, child]) => [key, dropUnsetOptionals(child, properties[key])]),
  )
}

function requiredKeys(schema: JsonObject): Set<unknown> {
  return new Set(Array.isArray(schema.required) ? schema.required : [])
}
