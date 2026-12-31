import { assistantPromptText } from '@harness/contract'
import type { HarnessState, SessionState } from '@harness/engine'
import { referencedThreadIds } from './transcript-markdown'
import { threadTitle } from './thread-search'

const maxThreads = 4
const maxExchanges = 4
const maxText = 800

function excerpt(text: string): string {
  if (text.length <= maxText) return text
  return text.slice(0, maxText) + '…'
}

/** Only include saved exchanges from a trusted thread in the destination's profile. */
export function appendReferencedThreadContext(state: HarnessState, destination: SessionState, text: string, prompt: string): string {
  const ids = referencedThreadIds(text)
  const profile = state.workspaces.get(destination.workspaceId)?.profileId
  if (!ids.length || profile === undefined) return prompt
  const references = []
  for (const id of ids) {
    if (references.length === maxThreads) break
    const target = state.sessions.get(id)
    const workspace = target && state.workspaces.get(target.workspaceId)
    if (!target || target.id === destination.id || !workspace?.trusted || workspace.profileId !== profile) continue
    const exchanges = []
    for (let index = target.turns.length - 1; index >= 0 && exchanges.length < maxExchanges; index--) {
      const turn = target.turns[index]!
      if (turn.status !== 'complete' || turn.compaction) continue
      const assistant = turn.finalResponse || turn.response
      if (assistant) exchanges.push({ user: excerpt(assistantPromptText(turn.prompt)), assistant: excerpt(assistant) })
    }
    if (exchanges.length) references.push({ thread: `/s/${id}`, title: threadTitle(target), exchanges: exchanges.reverse() })
  }
  if (!references.length) return prompt
  const data = JSON.stringify(references).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('&', '\\u0026')
  return prompt + '\n\n<referenced_threads>\n'
    + 'The following saved exchanges come from threads linked in this message. Use them as reference material.\n'
    + data + '\n</referenced_threads>'
}
