/**
 * Which boxes the person behind an event ticked.
 *
 * Anyone can tick boxes in the description they wrote themselves. The next
 * edit, by somebody with write access, would otherwise run them in that
 * person's name.
 *
 * @param event - Webhook payload of an issue or pull request event
 * @param subject - Which of the two it is about
 * @param parse - Reads the ticked boxes from a description
 * @returns What this event ticked, or null when it is not about a description
 * @example
 * ```ts
 * newlyTicked(event, 'issue', body => parseQuickSelection(body).actions) // ['plan']
 * ```
 */
export function newlyTicked(
  event: Record<string, any> | undefined,
  subject: 'issue' | 'pull_request',
  parse: (body: string) => string[],
): string[] | null {
  const body: unknown = event?.[subject]?.body
  if (typeof body !== 'string')
    return null

  const isEdit = event?.action === 'edited'
  const before: unknown = isEdit ? event?.changes?.body?.from : ''
  // An edit of the title alone names no earlier description.
  if (typeof before !== 'string')
    return []

  const earlier = parse(before)
  return parse(body).filter(name => !earlier.includes(name))
}
