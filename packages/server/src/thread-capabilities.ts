/** Concise question topic pills and cross-store environment renaming helpers. */

export interface QuestionTopicInput {
  topic?: string | null
  header?: string | null
  question?: string | null
}

/**
 * Derive a concise topic pill label (1 to 4 words, max 28 chars) for a
 * structured agent question card.
 */
export function normalizeQuestionTopic(input: QuestionTopicInput): string {
  const candidate = [input.topic, input.header, input.question]
    .find(value => typeof value === 'string' && value.trim().length > 0) ?? 'Question'

  const cleaned = candidate
    .replace(/[`*_#[\]()]/gu, ' ')
    .replace(/[?!.:;,/\\]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()

  if (!cleaned) return 'Question'

  const words = cleaned.split(' ').slice(0, 4)
  let label = words.join(' ')
  if (label.length > 28) {
    label = label.slice(0, 25).trimEnd() + '...'
  }
  return label
}

export interface EnvironmentRecord {
  id: string
  name: string
  url?: string
}

export interface EnvironmentRenameSnapshot {
  environments: EnvironmentRecord[]
  environmentOverrides?: Record<string, Record<string, unknown>>
  bookmarks?: Array<{ id: string, environmentId: string, environmentName?: string }>
}

export interface EnvironmentRenameResult {
  snapshot: EnvironmentRenameSnapshot
  previousName: string
  newName: string
  updatedBookmarks: number
  preservedOverride: boolean
}

/**
 * Rename an environment across its primary record, scoped preference map, and
 * cached bookmark labels while enforcing uniqueness.
 */
export function renameEnvironmentEverywhere(
  snapshot: EnvironmentRenameSnapshot,
  environmentId: string,
  requestedName: string,
): EnvironmentRenameResult {
  const id = environmentId.trim()
  const newName = requestedName.replace(/\s+/gu, ' ').trim()
  if (!id) throw new Error('environmentId is required.')
  if (!newName) throw new Error('Environment name cannot be empty.')
  if (newName.length > 80) throw new Error('Environment name must be 80 characters or fewer.')

  const target = snapshot.environments.find(env => env.id === id)
  if (!target) throw new Error(`Environment "${id}" was not found.`)

  const duplicate = snapshot.environments.find(
    env => env.id !== id && env.name.trim().toLowerCase() === newName.toLowerCase(),
  )
  if (duplicate) {
    throw new Error(`An environment named "${newName}" already exists.`)
  }

  const previousName = target.name
  const environments = snapshot.environments.map(env =>
    env.id === id ? { ...env, name: newName } : { ...env },
  )

  let updatedBookmarks = 0
  const bookmarks = snapshot.bookmarks?.map((bookmark) => {
    if (bookmark.environmentId !== id) return { ...bookmark }
    updatedBookmarks += 1
    return { ...bookmark, environmentName: newName }
  })

  const environmentOverrides = snapshot.environmentOverrides
    ? { ...snapshot.environmentOverrides }
    : undefined
  const preservedOverride = Boolean(environmentOverrides && Object.prototype.hasOwnProperty.call(environmentOverrides, id))

  return {
    snapshot: {
      environments,
      ...(environmentOverrides ? { environmentOverrides } : {}),
      ...(bookmarks ? { bookmarks } : {}),
    },
    previousName,
    newName,
    updatedBookmarks,
    preservedOverride,
  }
}
