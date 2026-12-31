import type { RepositoryView } from '../../utils/repository-view'
import type { AgentTool, AgentToolOutput } from '../types'
import { redact } from '../../ai/redact'
import { openRepository } from '../../utils/repository-view'

/** How much one lookup returns. */
const MAX_LINES = 400
const MAX_CHARS = 20_000
const MAX_MATCH_LENGTH = 300

/** The lines of a file to return. */
export interface LineRange {
  startLine?: unknown
  endLine?: unknown
}

/** Schema of a {@link LineRange}, for tools that take one. */
export const LINE_RANGE_PARAMETERS: Record<string, unknown> = {
  startLine: { type: 'integer', description: 'First line to return, counted from 1 (default: 1)' },
  endLine: { type: 'integer', description: 'Last line to return (default: as many as fit)' },
}

/**
 * Take the asked-for lines of a file, as far as they fit.
 *
 * @param text - The whole file
 * @param range - What was asked for, as the model gave it
 * @param limits - What fits, and whether to put its number in front of each line
 * @param limits.maxChars - Characters to return at most
 * @param limits.maxLines - Lines to return at most
 * @param limits.isNumbered - Put its number in front of each line
 * @returns The lines, and where to go on when that was not all
 */
export function takeLines(
  text: string,
  range: LineRange,
  limits: { maxChars: number, maxLines?: number, isNumbered?: boolean },
): AgentToolOutput {
  const lines = text.split('\n')
  // A final newline ends the last line rather than starting another.
  const total = lines.at(-1) === '' && lines.length > 1 ? lines.length - 1 : lines.length
  const first = Math.max(1, asInteger(range.startLine) ?? 1)
  const wanted = Math.min(total, asInteger(range.endLine) ?? total)
  if (first > total)
    return { content: `There is no line ${first}: the file has ${total}`, isError: true }
  if (wanted < first)
    return { content: `endLine ${wanted} is before startLine ${first}`, isError: true }
  if (first === 1 && wanted === total && !limits.isNumbered && text.length <= limits.maxChars && total <= (limits.maxLines ?? Infinity))
    return { content: text }

  const taken: string[] = []
  let room = limits.maxChars
  for (let line = first; line <= wanted && taken.length < (limits.maxLines ?? Infinity); line++) {
    const rendered = `${limits.isNumbered ? `${line}\t` : ''}${lines[line - 1]!}`
    if (rendered.length > room) {
      // One line longer than all there is room for would never be passed.
      if (taken.length === 0)
        taken.push(`${rendered.slice(0, room)} [cut: the line has ${lines[line - 1]!.length} characters]`)
      break
    }
    taken.push(rendered)
    room -= rendered.length + 1
  }

  const last = first + taken.length - 1
  const isAll = first === 1 && last === total
  const more = last < wanted ? `; go on with startLine ${last + 1}` : ''
  return { content: `${taken.join('\n')}${isAll ? '' : `\n\n[lines ${first}-${last} of ${total}${more}]`}` }
}

function asInteger(value: unknown): number | undefined {
  const number = typeof value === 'string' && value.trim() === '' ? Number.NaN : Number(value ?? Number.NaN)
  return Number.isFinite(number) ? Math.trunc(number) : undefined
}

const SEARCH_DEFINITION: Pick<AgentTool, 'name' | 'tier' | 'description' | 'parameters'> = {
  name: 'search_files',
  tier: 'read',
  description: 'Find lines in the files of the repository, for example every caller of a function. Returns path, line number and text of each match.',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'What to find: plain text, case-sensitive' },
      isRegex: { type: 'boolean', description: 'Read the pattern as an extended regular expression' },
      path: { type: 'string', description: 'Only search this directory, file or glob, e.g. src/api or src/**/*.test.ts' },
    },
    required: ['pattern'],
  },
}

async function searchIn(view: RepositoryView, input: Record<string, unknown>): Promise<AgentToolOutput> {
  const pattern = typeof input.pattern === 'string' ? input.pattern : ''
  if (!pattern.trim())
    return { content: 'Missing required string parameter: pattern', isError: true }

  const { matches, isCut } = await view.search({
    pattern,
    isRegex: input.isRegex === true,
    ...(typeof input.path === 'string' ? { path: input.path } : {}),
  })
  if (matches.length === 0)
    return { content: 'No matches.' }

  const lines: string[] = []
  let room = MAX_CHARS
  for (const { path, line, text } of matches) {
    const rendered = `${path}:${line}: ${text.length > MAX_MATCH_LENGTH ? `${text.slice(0, MAX_MATCH_LENGTH)}…` : text}`
    room -= rendered.length + 1
    if (room < 0)
      break
    lines.push(rendered)
  }
  const hasMore = isCut || lines.length < matches.length
  return { content: `${lines.join('\n')}${hasMore ? '\n\n[there are more matches; narrow the search to see them]' : ''}` }
}

/** Search the files of the workspace. */
export const searchFilesTool: AgentTool = {
  ...SEARCH_DEFINITION,
  run: (input, context) => searchIn(openRepository(context.workspace, 'working-tree'), input),
}

/**
 * Tools that look at one version of a repository, whatever is checked out.
 *
 * What they return is marked as third-party text: the version is a pull
 * request's, which anybody may have written.
 *
 * @param view - The version to look at
 */
export function createLookupTools(view: RepositoryView): AgentTool[] {
  const thirdParty = (output: AgentToolOutput): AgentToolOutput =>
    ({ ...output, content: redact(output.content), untrusted: true })

  return [
    { ...SEARCH_DEFINITION, run: async input => thirdParty(await searchIn(view, input)) },
    {
      name: 'read_file',
      tier: 'read',
      description: `Read a text file of the repository, up to ${MAX_LINES} lines at a time. Each line starts with its number.`,
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Repository-relative path, e.g. src/index.ts' }, ...LINE_RANGE_PARAMETERS },
        required: ['path'],
      },
      async run(input) {
        const content = await view.read(String(input.path ?? ''))
        return content === null
          ? { content: `File not found: ${input.path}`, isError: true }
          : thirdParty(takeLines(content, input, { maxChars: MAX_CHARS, maxLines: MAX_LINES, isNumbered: true }))
      },
    },
    {
      name: 'list_dir',
      tier: 'read',
      description: 'List the entries of a directory of the repository.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Repository-relative directory (default: the root)' } },
      },
      async run(input) {
        const entries = await view.list(typeof input.path === 'string' ? input.path : '')
        return thirdParty(takeLines(entries.join('\n'), {}, { maxChars: MAX_CHARS, maxLines: MAX_LINES }))
      },
    },
  ]
}
