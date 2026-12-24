import type { CommandContext } from '../src/commands/dispatcher'
import { describe, expect, it } from 'bun:test'
import { checkPermission, dispatchCommand, HELP_TEXT } from '../src/commands/dispatcher'
import { isReadOnlyCommand, mentionsBot, parseCommand, stripNonCommandContext } from '../src/commands/parser'
import { Logger } from '../src/utils/logger'

function makeContext(overrides: Partial<CommandContext> = {}): CommandContext {
  return {
    command: { name: 'review', args: '', raw: '@buddy review' },
    actor: { login: 'maintainer', canWrite: true, isBot: false },
    number: 42,
    isPullRequest: true,
    logger: Logger.quiet(),
    ...overrides,
  }
}

describe('command parsing', () => {
  it.each([
    ['please review', 'review', ''],
    ['can you review this?', 'review', 'this?'],
    ['could you please run a review', 'review', ''],
    ['review my latest commit', 'review', 'my latest commit'],
    ['please do a full review', 'full-review', 'review'],
    ['rebase onto main', 'rebase', 'onto main'],
    ['fix the failing test', 'fix-ci', 'the failing test'],
    ['merge when checks pass', 'merge', 'when checks pass'],
    ['please remember that we pin react', 'remember', 'that we pin react'],
    ['dismiss the caller checks this', 'dismiss', 'the caller checks this'],
    ['dismiss', 'dismiss', ''],
    ['plan the move to v5', 'plan', 'the move to v5'],
    ['plan', 'plan', ''],
  ])('success case - "%s" is the command %s', (text, name, args) => {
    expect(parseCommand(`@buddy ${text}`)).toMatchObject({ name, args })
  })

  it.each([
    'plan looks good',
    'plan is missing the migration',
    'remember when we pinned react?',
    'dismiss it, or is it a real bug?',
    'the review missed a bug',
    'can you explain the review?',
    'please',
    'review?',
    'can you merge conflicts for me?',
    'please `flush` review it',
  ])('failure case - "%s" is not a command', (text) => {
    expect(parseCommand(`@buddy ${text}`)).toMatchObject({ name: 'chat', args: text })
  })

  it('success case - parses a bare command', () => {
    expect(parseCommand('@buddy review')).toMatchObject({ name: 'review', args: '' })
  })

  it('success case - parses a command with arguments', () => {
    expect(parseCommand('@buddy remember we pin react to 17')).toMatchObject({
      name: 'remember',
      args: 'we pin react to 17',
    })
  })

  it('success case - resolves aliases', () => {
    expect(parseCommand('@buddy retry')?.name).toBe('rebase')
    expect(parseCommand('@buddy fix')?.name).toBe('fix-ci')
    expect(parseCommand('@buddy full')?.name).toBe('full-review')
  })

  it('success case - is case insensitive', () => {
    expect(parseCommand('@Buddy REVIEW')?.name).toBe('review')
  })

  it('success case - finds a mention mid-sentence', () => {
    expect(parseCommand('thanks, @buddy review this when you can')?.name).toBe('review')
  })

  it('success case - treats unknown text as a question', () => {
    // Refusing free-form text would make the mention useless for chat.
    expect(parseCommand('@buddy why did you pick this version?')).toMatchObject({
      name: 'chat',
      args: 'why did you pick this version?',
    })
  })

  it('success case - polite words do not change a command', () => {
    expect(parseCommand('@buddy review this again please')?.name).toBe('review')
    expect(parseCommand('@buddy merge.')?.name).toBe('merge')
    expect(parseCommand('@buddy fix the failing tests, thanks!')?.name).toBe('fix-ci')
  })

  it('failure case - a sentence that starts with a command word runs nothing', () => {
    for (const body of [
      '@buddy merge conflicts keep coming back',
      '@buddy merge?',
      '@buddy resolve the race in queue.ts before we ship',
      '@buddy review comments say this is unsafe, is it?',
      '@buddy ignore is not a valid key here',
    ])
      expect(parseCommand(body)?.name).toBe('chat')
  })

  it('success case - text on the following lines belongs to the request', () => {
    expect(parseCommand('@buddy plan\n\n- keep the API\n- add tests')).toMatchObject({ name: 'plan', args: '- keep the API\n- add tests' })
    expect(parseCommand('@buddy why does this fail?\n\n```ts\nflush()\n```')?.args).toBe('why does this fail?\n\n```ts\nflush()\n```')
  })

  it('success case - a question keeps the code it quotes', () => {
    expect(parseCommand('@buddy is `flush()` safe?')?.args).toBe('is `flush()` safe?')
    expect(parseCommand('@buddy `flush` review says it races')).toMatchObject({ name: 'chat', args: '`flush` review says it races' })
  })

  it('success case - a bare mention asks for help', () => {
    expect(parseCommand('@buddy')?.name).toBe('help')
  })

  it('failure case - ignores a mention inside a fenced code block', () => {
    // Documenting the bot is not invoking it.
    const body = 'Run this:\n\n```\n@buddy review\n```\n'

    expect(parseCommand(body)).toBeNull()
  })

  it('failure case - ignores a mention in inline code', () => {
    expect(parseCommand('use `@buddy review` to trigger a review')).toBeNull()
  })

  it('failure case - ignores a mention inside a blockquote', () => {
    // Quoting someone else's command is not issuing one.
    expect(parseCommand('> @buddy review\n\nI agree with this')).toBeNull()
  })

  it('failure case - returns null when the bot is not mentioned', () => {
    expect(parseCommand('looks good to me')).toBeNull()
    expect(parseCommand('')).toBeNull()
    expect(parseCommand(null)).toBeNull()
  })

  it('edge case - honours a custom mention name', () => {
    expect(parseCommand('@depbot review', '@depbot')?.name).toBe('review')
    expect(parseCommand('@buddy review', '@depbot')).toBeNull()
  })

  it('edge case - does not match other handles sharing the @buddy prefix', () => {
    expect(parseCommand('@buddy-bot please check')).toBeNull()
    expect(parseCommand('@buddy.sh docs')).toBeNull()
  })

  it('edge case - strips fences without losing surrounding text', () => {
    const stripped = stripNonCommandContext('before\n```\ninside\n```\nafter')

    expect(stripped).toContain('before')
    expect(stripped).toContain('after')
    expect(stripped).not.toContain('inside')
  })
})

describe('mention pre-filter', () => {
  it('success case - detects a mention cheaply', () => {
    expect(mentionsBot('hey @buddy')).toBe(true)
    expect(mentionsBot('nothing here')).toBe(false)
  })

  it('edge case - the pre-filter is deliberately looser than the parser', () => {
    // The workflow guard errs toward running; the parser makes the real call.
    expect(mentionsBot('`@buddy review`')).toBe(true)
    expect(parseCommand('`@buddy review`')).toBeNull()
  })
})

describe('permissions', () => {
  it('success case - a maintainer may run a mutating command', () => {
    expect(checkPermission(makeContext())).toBeNull()
  })

  it('failure case - a non-collaborator may not run a mutating command', () => {
    const context = makeContext({ actor: { login: 'drive-by', canWrite: false, isBot: false } })

    expect(checkPermission(context)).toContain('does not have write access')
  })

  it('success case - anyone may run a read-only command', () => {
    const context = makeContext({
      command: { name: 'help', args: '', raw: '' },
      actor: { login: 'drive-by', canWrite: false, isBot: false },
    })

    expect(checkPermission(context)).toBeNull()
  })

  it('failure case - a bot comment never triggers a command', () => {
    // Otherwise the bot's own replies would re-trigger it.
    const context = makeContext({ actor: { login: 'github-actions[bot]', canWrite: true, isBot: true } })

    expect(checkPermission(context)).toContain('bot')
  })

  it('success case - classifies read-only commands', () => {
    expect(isReadOnlyCommand('help')).toBe(true)
    // `summary` invokes the AI provider and posts a review, so it requires write access.
    expect(isReadOnlyCommand('summary')).toBe(false)
    expect(isReadOnlyCommand('merge')).toBe(false)
  })

  it('edge case - prototype keys in mentions are treated as chat rather than command aliases', () => {
    expect(parseCommand('@buddy constructor is missing a check')?.name).toBe('chat')
    expect(parseCommand('@buddy toString() crashes here')?.name).toBe('chat')
  })
})

describe('dispatch', () => {
  it('success case - routes to the matching handler', async () => {
    let ran = false
    const outcome = await dispatchCommand(makeContext(), {
      review: async () => {
        ran = true
        return { handled: true, reply: 'reviewed' }
      },
    })

    expect(ran).toBe(true)
    expect(outcome).toMatchObject({ handled: true, reply: 'reviewed' })
  })

  it('success case - answers help without a handler', async () => {
    const outcome = await dispatchCommand(
      makeContext({ command: { name: 'help', args: '', raw: '' } }),
      {},
    )

    expect(outcome.reply).toBe(HELP_TEXT)
  })

  it('failure case - refuses before running when permission is denied', async () => {
    let ran = false
    const outcome = await dispatchCommand(
      makeContext({ actor: { login: 'drive-by', canWrite: false, isBot: false } }),
      {
        review: async () => {
          ran = true
          return { handled: true }
        },
      },
    )

    // The permission check must gate execution, not report after the fact.
    expect(ran).toBe(false)
    expect(outcome.handled).toBe(false)
  })

  it('failure case - reports an unimplemented command helpfully', async () => {
    const outcome = await dispatchCommand(
      makeContext({ command: { name: 'plan', args: '', raw: '' } }),
      {},
    )

    expect(outcome.handled).toBe(false)
    expect(outcome.reply).toContain('help')
  })
})
