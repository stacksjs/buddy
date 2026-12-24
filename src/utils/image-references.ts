import { posix } from 'node:path'

/** A stretch of the file. */
interface Chunk {
  start: number
  end: number
  /** Whether another image is put together from it too, so that it cannot change */
  isShared?: boolean
}

/** A container image a file runs or builds on. */
export interface ImageReference {
  /** Image without its tag, as written */
  name: string
  /** The tag, `latest` when none is written */
  version: string
  digest?: string
  /** Where the tag stands; more than one when a build argument is part of it */
  tagChunks: Chunk[]
  digestChunk?: Chunk
}

/** One character of a reference, and where it stands in the file. */
interface SourceChar {
  char: string
  position: number
}

type Arguments = Map<string, SourceChar[]>

const COMPOSE_FILE = /^(?:docker-)?compose(?:[.-][\w.-]+)?\.ya?ml$/i

/**
 * Whether a file is a Docker Compose file.
 *
 * @param filePath - Path to test; only the name counts
 */
export function isComposeFile(filePath: string): boolean {
  return COMPOSE_FILE.test(posix.basename(filePath.replaceAll('\\', '/')))
}

/**
 * The images a Dockerfile takes from elsewhere: `FROM`, `COPY --from`,
 * `RUN --mount=from=` and the `# syntax=` line, with `ARG` defaults filled in.
 *
 * References to earlier build stages, `scratch`, and anything whose tag is only
 * known at build time are left out.
 *
 * @param content - The Dockerfile
 */
export function dockerfileImages(content: string): ImageReference[] {
  const args: Arguments = new Map()
  const stages = new Set<string>()
  const references: ImageReference[] = []
  let hasStage = false
  let isPreamble = true

  const add = (text: string, position: number, known: Arguments): void => {
    if (text === 'scratch' || stages.has(text.toLowerCase()))
      return
    const reference = toReference(expand(text, position, known))
    if (reference)
      references.push(reference)
  }

  for (const { text, position } of linesOf(content)) {
    const syntax = isPreamble ? /^(\s*#\s*syntax\s*=\s*)(\S+)\s*$/i.exec(text) : null
    if (syntax)
      add(syntax[2]!, position + syntax[1]!.length, new Map())
    // Directives only count before anything else in the file.
    isPreamble = isPreamble && /^\s*#\s*\w+\s*=/.test(text)

    if (!hasStage && /^\s*ARG\s/i.test(text)) {
      const values = /([A-Z_]\w*)=(?:"([^"]*)"|'([^']*)'|(\S*))/gi
      for (const match of text.matchAll(values)) {
        const [whole, name, double, single, bare] = match
        const value = double ?? single ?? bare ?? ''
        const offset = match.index + whole.length - value.length - (bare === undefined ? 1 : 0)
        const expanded = expand(value, position + offset, args)
        if (expanded)
          args.set(name!, expanded)
      }
      continue
    }

    const from = /^(\s*FROM\s+(?:--platform=\S+\s+)?)(\S+)(?:\s+AS\s+([\w.-]+))?\s*$/i.exec(text)
    if (from) {
      hasStage = true
      add(from[2]!, position + from[1]!.length, args)
      if (from[3])
        stages.add(from[3].toLowerCase())
      continue
    }

    // `--from=0` is a stage by number, and one without a tag is most likely a
    // build context given on the command line.
    for (const match of text.matchAll(/(?:^\s*(?:COPY|ADD)\s(?:.*\s)?--from=|--mount=(?:\S*,)?from=)([^\s,]+)/gi)) {
      if (!/^\s*#/.test(text) && match[1]!.includes(':'))
        add(match[1]!, position + match.index + match[0].length - match[1]!.length, new Map())
    }
  }

  return withoutSharedArguments(references)
}

/**
 * The images a Compose file, a workflow or an action pulls.
 *
 * What a Compose service builds is left out: there `image` names the result.
 *
 * @param filePath - Path, which decides how the file is read
 * @param content - The YAML
 */
export function yamlImages(filePath: string, content: string): ImageReference[] {
  let document: unknown
  try {
    document = Bun.YAML.parse(content)
  }
  catch {
    return []
  }

  const wanted = new Set(isComposeFile(filePath) ? composeImages(document) : workflowImages(document))
  if (wanted.size === 0)
    return []

  const references: ImageReference[] = []
  const line = /^([ \t]*(?:-[ \t]+)*["']?(?:image|container|uses)["']?:[ \t]*["']?(?:docker:\/\/)?)([^\s"'#]+)/gm
  for (const match of content.matchAll(line)) {
    if (!wanted.has(match[2]!))
      continue
    const reference = toReference(expand(match[2]!, match.index + match[1]!.length, new Map()))
    if (reference)
      references.push(reference)
  }
  return references
}

/**
 * Put a new tag in place of a reference's own.
 *
 * @param reference - From {@link dockerfileImages} or {@link yamlImages}
 * @param tag - The new tag
 * @param digest - Its digest, for a reference that has one
 * @returns The edits, or null when the tag does not fit the way this one is put together
 */
export function editsFor(reference: ImageReference, tag: string, digest?: string): Array<{ start: number, end: number, text: string }> | null {
  // `${NODE}-alpine`: one part changes, and the tag has to have the others as they are.
  const { version, tagChunks } = reference
  let before = 0
  let changed: { start: number, end: number, text: string } | undefined
  for (const { start, end, isShared } of tagChunks) {
    const after = version.length - before - (end - start)
    if (!isShared && !changed
      && tag.length > before + after
      && tag.startsWith(version.slice(0, before))
      && tag.endsWith(version.slice(version.length - after)))
      changed = { start, end, text: tag.slice(before, tag.length - after) }
    before += end - start
  }
  if (!changed)
    return null

  const edits = [changed]
  if (reference.digestChunk) {
    if (!digest)
      return null
    edits.push({ start: reference.digestChunk.start, end: reference.digestChunk.end, text: digest })
  }
  return edits
}

function* linesOf(content: string): Generator<{ text: string, position: number }> {
  let position = 0
  for (const line of content.split('\n')) {
    yield { text: line.replace(/\r$/, ''), position }
    position += line.length + 1
  }
}

/** Fill in `$NAME`, `${NAME}` and `${NAME:-default}`; null when one has no value. */
function expand(text: string, position: number, args: Arguments): SourceChar[] | null {
  const result: SourceChar[] = []
  for (let index = 0; index < text.length;) {
    if (text[index] !== '$') {
      result.push({ char: text[index]!, position: position + index })
      index++
      continue
    }

    const match = /^\$(?:(\w+)|\{(\w+)(?:(:?-)([^{}$]*))?\})/.exec(text.slice(index))
    if (!match)
      return null
    const [whole, plain, braced, operator, fallback] = match
    const value = args.get((plain ?? braced)!)
    if (value && value.length > 0) {
      result.push(...value)
    }
    else if (operator && fallback) {
      const start = position + index + whole.length - 1 - fallback.length
      result.push(...[...fallback].map((char, i) => ({ char, position: start + i })))
    }
    else {
      return null
    }
    index += whole.length
  }
  return result
}

function toReference(source: SourceChar[] | null): ImageReference | null {
  if (!source || source.length === 0)
    return null

  const text = source.map(({ char }) => char).join('')
  const at = text.indexOf('@')
  const nameAndTag = at === -1 ? text : text.slice(0, at)
  // A colon before the last slash is a registry's port.
  const colon = nameAndTag.indexOf(':', nameAndTag.lastIndexOf('/') + 1)
  const digest = at === -1 ? undefined : text.slice(at + 1)

  if (colon === -1) {
    // Pinned by digest alone: there is no version to move, and calling it
    // `latest` would claim a tag the file does not have.
    return digest ? null : { name: nameAndTag, version: 'latest', tagChunks: [] }
  }

  const tagChunks = chunksOf(source.slice(colon + 1, nameAndTag.length))
  const digestChunks = digest ? chunksOf(source.slice(at + 1)) : []
  if (tagChunks.length === 0 || digestChunks.length > 1)
    return null
  return {
    name: nameAndTag.slice(0, colon),
    version: nameAndTag.slice(colon + 1),
    ...(digest ? { digest, digestChunk: digestChunks[0]! } : {}),
    tagChunks,
  }
}

function chunksOf(source: SourceChar[]): Chunk[] {
  const chunks: Chunk[] = []
  for (const { position } of source) {
    const last = chunks.at(-1)
    if (last?.end === position)
      last.end++
    else
      chunks.push({ start: position, end: position + 1 })
  }
  return chunks
}

/** Mark what different images are put together from, and drop those with nothing of their own. */
function withoutSharedArguments(references: ImageReference[]): ImageReference[] {
  const names = new Map<number, Set<string>>()
  for (const { name, tagChunks } of references) {
    for (const { start } of tagChunks)
      names.set(start, (names.get(start) ?? new Set()).add(name))
  }
  return references
    .map(reference => ({
      ...reference,
      tagChunks: reference.tagChunks.map(chunk => names.get(chunk.start)!.size > 1 ? { ...chunk, isShared: true } : chunk),
    }))
    .filter(({ tagChunks }) => tagChunks.length === 0 || tagChunks.some(chunk => !chunk.isShared))
}

function entriesOf(value: unknown): unknown[] {
  return typeof value === 'object' && value !== null ? Object.values(value) : []
}

function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[name] : undefined
}

function composeImages(document: unknown): string[] {
  return entriesOf(field(document, 'services'))
    .filter(service => field(service, 'build') === undefined)
    .map(service => field(service, 'image'))
    .filter(image => typeof image === 'string')
}

function workflowImages(document: unknown): string[] {
  const jobs = entriesOf(field(document, 'jobs'))
  const runs = field(document, 'runs')
  const pulled = [
    ...jobs.map(job => field(job, 'container')),
    ...jobs.map(job => field(field(job, 'container'), 'image')),
    ...jobs.flatMap(job => entriesOf(field(job, 'services'))).map(service => field(service, 'image')),
  ]
  const used = [
    field(runs, 'image'),
    ...[...jobs, runs].flatMap(job => entriesOf(field(job, 'steps'))).map(step => field(step, 'uses')),
  ].filter(value => typeof value === 'string' && value.startsWith('docker://'))
  return [...pulled, ...used]
    .filter(value => typeof value === 'string')
    .map(value => value.replace(/^docker:\/\//, ''))
}
