/** A command a maintainer addressed to the bot. */
export interface ParsedCommand {
  /** Canonical command name, or `chat` for free-form text */
  name: string
  /** Everything after the command word */
  args: string
  /** The raw mention line, for logging */
  raw: string
}

/** Commands the dispatcher understands, with their aliases. */
export const COMMAND_ALIASES: Record<string, string> = {
  'review': 'review',
  'full-review': 'full-review',
  'full': 'full-review',
  'summary': 'summary',
  'resolve': 'resolve',
  'pause': 'pause',
  'resume': 'resume',
  'ignore': 'ignore',
  'dismiss': 'dismiss',
  'rebase': 'rebase',
  'retry': 'rebase',
  'merge': 'merge',
  'plan': 'plan',
  'fix-ci': 'fix-ci',
  'fix': 'fix-ci',
  'remember': 'remember',
  'help': 'help',
}

/** Commands whose text matters. The others are only commands when nothing else is asked. */
const COMMANDS_WITH_TEXT = new Set(['dismiss', 'plan', 'remember'])

/** What follows these is still the command, as in "please review" or "can you run a review". */
const LEAD_IN = new Set([
  'a', 'also', 'and', 'another', 'can', 'could', 'do', 'fresh', 'give', 'go', 'ahead', 'hey', 'hi', 'just', 'kindly', 'me', 'new',
  'now', 'ok', 'okay', 'please', 'pls', 'post', 'run', 'start', 'then', 'trigger', 'us', 'will', 'would', 'you',
])

/** Words that ask for something, so that the question mark after it is only polite. */
const REQUESTS = new Set(['can', 'could', 'will', 'would'])

/** Words that add nothing to a command, as in "review this again please". */
const FILLER = new Set([
  'a', 'again', 'all', 'and', 'branch', 'can', 'changes', 'could', 'current', 'everything', 'for', 'fully', 'get', 'have', 'if', 'it',
  'just', 'last', 'latest', 'me', 'moment', 'my', 'new', 'now', 'ok', 'once', 'our', 'please', 'pls', 'pr', 'pull', 'quickly', 'request',
  'thank', 'thanks', 'the', 'then', 'these', 'this', 'time', 'to', 'us', 'when', 'whole', 'you', 'your',
])

/** What else a command may name without becoming a sentence, as in "fix the build". */
const OBJECTS: Record<string, string[]> = {
  'review': ['code', 'commit', 'commits', 'diff', 'file', 'files', 'push'],
  'full-review': ['code', 'diff', 'review'],
  'summary': ['review'],
  'resolve': ['comments', 'conversations', 'open', 'threads'],
  'pause': ['review', 'reviewing', 'reviews'],
  'resume': ['review', 'reviewing', 'reviews'],
  'rebase': ['against', 'base', 'develop', 'main', 'master', 'on', 'onto'],
  'merge': ['checks', 'ci', 'green', 'pass', 'passes', 'tests'],
  'fix-ci': [
    'broken', 'build', 'check', 'checks', 'ci', 'error', 'errors', 'failed', 'failing', 'failure', 'failures', 'job', 'jobs', 'lint',
    'pipeline', 'test', 'tests', 'typecheck', 'workflow',
  ],
}

/** After "plan", these make it the plan somebody is talking about. */
const ABOUT_THE_PLAN = /^(?:b|can|could|did|does|had|has|is|lacks|looks|makes|might|misses|missed|needs|reads|seems|should|sounds|was|will|won|works|worked|would)\b/i

/** Commands anyone may run; the rest require write access. */
export const READ_ONLY_COMMANDS: string[] = ['help']

/**
 * Strip fenced blocks, inline code and blockquotes.
 *
 * A mention inside a code fence is almost always someone documenting the bot
 * rather than invoking it, and a mention inside a quote is someone replying to
 * a message that contained one. Acting on either turns a discussion about the
 * bot into a command from it.
 */
export function stripNonCommandContext(body: string): string {
  // Blanked rather than removed, so that positions match the original.
  const blank = (text: string): string => text.replace(/[^\n]/g, ' ')
  return body
    .replace(/(`{3,}|~{3,})[\s\S]*?\1/g, blank)
    .replace(/<!--[\s\S]*?-->/g, blank)
    .replace(/(`+)[^`\n]*?\1/g, blank)
    .split('\n')
    .map(line => line.trimStart().startsWith('>') ? blank(line) : line)
    .join('\n')
}

/**
 * Find a command addressed to the bot in a comment body.
 *
 * @param body - Comment body
 * @param mention - Mention that addresses the bot (default: `@buddy`)
 * @returns The command, or `null` when the comment does not address the bot
 * @example
 * ```ts
 * parseCommand('@buddy review please') // => { name: 'review', args: 'please' }
 * parseCommand('@buddy merge conflicts again, why?') // => { name: 'chat', … }
 * parseCommand('use `@buddy review`')  // => null (documentation, not a command)
 * ```
 */
export function parseCommand(body: string | null | undefined, mention = '@buddy'): ParsedCommand | null {
  if (!body)
    return null

  const cleaned = stripNonCommandContext(body)
  const escaped = mention.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // Require end-of-input, whitespace, or punctuation after the mention so
  // handles like `@buddy-bot` or `@buddy.sh` are not mistaken for `@buddy`.
  // Consume immediate trailing punctuation (`@buddy, review`, `@buddy: rebase`).
  const pattern = new RegExp(`(?:^|\\s)${escaped}(?=$|[\\s,:;!?])[,:;!?]*(.*)`, 'i')

  const match = pattern.exec(cleaned)
  if (!match)
    return null

  const raw = match[0].trim()
  const start = match.index + match[0].length - match[1]!.length
  // A question can continue on the lines below, and be about quoted code.
  const text = body.slice(start).trim()
  if (!text)
    return { name: 'help', args: '', raw }

  const words = [...match[1]!.matchAll(/\S+/g)]
  const lead = words.findIndex(([word]) => !LEAD_IN.has(plainWord(word)))
  const command = words[lead]
  if (command) {
    const isRequest = words.slice(0, lead).some(([word]) => REQUESTS.has(plainWord(word)))
    const key = command[0].toLowerCase().replace(isRequest ? /[.,:;!?]+$/ : /[.,:;!]+$/, '')
    const canonical = Object.hasOwn(COMMAND_ALIASES, key) ? COMMAND_ALIASES[key] : undefined
    // Quoted code before the word makes it part of a sentence.
    const isQuoting = body.slice(start, start + command.index) !== match[1]!.slice(0, command.index)
    const after = body.slice(start + command.index + command[0].length).trim()

    if (canonical !== undefined && !isQuoting) {
      if (COMMANDS_WITH_TEXT.has(canonical) ? isInstruction(canonical, after) : isBareCommand(canonical, words.slice(lead + 1).map(([word]) => word), isRequest))
        return { name: canonical, args: COMMANDS_WITH_TEXT.has(canonical) ? after : words.slice(lead + 1).map(([word]) => word).join(' '), raw }
    }
  }

  // Anything that is not a known command is a question for the bot, not a typo
  // to reject — refusing free-form text would make the mention useless for the
  // conversational half of the feature.
  return { name: 'chat', args: text, raw }
}

/** A word without its punctuation. */
function plainWord(word: string): string {
  return word.toLowerCase().replace(/^\W+|\W+$/g, '')
}

/**
 * Whether the words after a command leave it a command.
 *
 * "merge conflicts keep coming back, why?" starts with one and must not merge.
 */
function isBareCommand(name: string, words: string[], isRequest: boolean): boolean {
  if (!isRequest && words.some(word => word.includes('?')))
    return false
  const allowed = new Set([...FILLER, ...OBJECTS[name] ?? []])
  return words.map(plainWord).every(word => !word || allowed.has(word))
}

/** Whether the text after "plan", "remember" or "dismiss" is for the command, rather than a remark or a question. */
function isInstruction(name: string, text: string): boolean {
  if (name === 'plan')
    return !ABOUT_THE_PLAN.test(text)
  return !text.endsWith('?')
}

/**
 * Whether a command may be run by someone without write access.
 *
 * @param name - Canonical command name
 */
export function isReadOnlyCommand(name: string): boolean {
  return READ_ONLY_COMMANDS.includes(name)
}

/**
 * Whether a comment could possibly contain a command.
 *
 * Used as a cheap pre-filter before a workflow checks out the repository, so
 * ordinary conversation costs nothing.
 *
 * @param body - Comment body
 * @param mention - Mention that addresses the bot
 */
export function mentionsBot(body: string | null | undefined, mention = '@buddy'): boolean {
  return Boolean(body?.toLowerCase().includes(mention.toLowerCase()))
}
