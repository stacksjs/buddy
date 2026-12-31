import type { UpdateGroup } from '../types'

const START = '<!-- buddy:waiting -->'
const END = '<!-- /buddy:waiting -->'
const SECTION = new RegExp(`${START}[\\s\\S]*?${END}\\n*`)

/** What the footer of a dashboard starts with; the section goes in front of it. */
const FOOTER = /(?:^|\n)---\n\n- \[[ x]\] <!-- manual job -->/i

/**
 * List the updates a run had no room for.
 *
 * @param groups - Groups `maxPRsPerRun` held back
 * @param limit - The limit that held them back
 * @returns The section, empty when nothing waits
 */
export function renderWaiting(groups: Array<Pick<UpdateGroup, 'title' | 'updates'>>, limit: number): string {
  if (groups.length === 0)
    return ''
  const items = groups.map(({ title, updates }) => {
    const names = [...new Set(updates.map(update => `\`${update.name}\``))]
    const shown = names.length > 10 ? `${names.slice(0, 10).join(', ')} and ${names.length - 10} more` : names.join(', ')
    return ` - ${title} (${shown})`
  })
  return `${START}
## Waiting

A run opens at most ${limit} pull request(s), set by \`maxPRsPerRun\`. These updates come with the next runs.

${items.join('\n')}
${END}`
}

/**
 * The section {@link renderWaiting} wrote into a dashboard.
 *
 * @param body - Dashboard as it is now
 */
export function waitingSection(body: string): string {
  return SECTION.exec(body)?.[0].trimEnd() ?? ''
}

/**
 * Put the section into a dashboard in place of an earlier one.
 *
 * @param body - Dashboard to change
 * @param section - From {@link renderWaiting} or {@link waitingSection}
 */
export function withWaitingSection(body: string, section: string): string {
  const rest = body.replace(SECTION, '')
  if (!section)
    return rest
  const footer = FOOTER.exec(rest)
  if (!footer)
    return `${rest.trimEnd()}\n\n${section}\n`
  return `${rest.slice(0, footer.index).trimEnd()}\n\n${section}\n\n${rest.slice(footer.index).trimStart()}`
}
