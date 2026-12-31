/** A thread as rows of one native list, so a long one scrolls smoothly. */

import type { CompanionThreadDetail, CompanionTurn } from '@harness/contract'
import type { ReplyBlock, Span } from './reply-blocks'
import { replyBlocks } from './reply-blocks'

export type ThreadRow = {
  key: string
  text: string
} & (
  | { kind: 'earlier' | 'prompt' | 'note' | 'working' | 'end' }
  | { kind: 'tools', turnId: number, open: boolean, tools: CompanionTurn['tools'] }
  | ({ kind: 'text' | 'heading' | 'item' | 'quote' | 'code' | 'rule', spans: Span[] } & Pick<ReplyBlock, 'marker' | 'depth' | 'language'>)
  | { kind: 'approval', approval: CompanionThreadDetail['approvals'][number] }
  | { kind: 'question', request: CompanionThreadDetail['questions'][number] }
  | { kind: 'queued', id: string }
)

function toolLine(turn: CompanionTurn): string {
  const count = turn.tools.length + turn.earlierTools
  const failed = turn.tools.filter(tool => tool.ok === false).length
  const running = turn.tools.findLast(tool => tool.ok === null)
  if (running) return `Running ${running.name}`
  return `${count} ${count === 1 ? 'step' : 'steps'}${failed ? `, ${failed} failed` : ''}`
}

/** Remembers each finished reply's rows. Only the reply being written is read again. */
export function createThreadRows() {
  const read = new Map<number, { response: string, rows: ThreadRow[] }>()

  function reply(turn: CompanionTurn): ThreadRow[] {
    const held = read.get(turn.id)
    if (held?.response === turn.response) return held.rows
    const rows = replyBlocks(turn.response).map(({ kind, ...block }, index): ThreadRow => ({ ...block, kind, key: `${turn.id}-reply-${index}` }))
    read.set(turn.id, { response: turn.response, rows })
    return rows
  }

  return (thread: CompanionThreadDetail | null, turns: CompanionTurn[], earlier: boolean, open: ReadonlySet<number>): ThreadRow[] => {
    const rows: ThreadRow[] = []
    if (earlier) rows.push({ kind: 'earlier', key: 'earlier', text: 'Show earlier messages' })
    for (const turn of turns) {
      const prompt = [turn.prompt, ...turn.attachments.map(name => `Attached: ${name}`)].filter(Boolean).join('\n')
      if (prompt) rows.push({ kind: 'prompt', key: `${turn.id}-prompt`, text: prompt })
      for (const [index, text] of turn.added.entries()) rows.push({ kind: 'prompt', key: `${turn.id}-added-${index}`, text })
      if (turn.tools.length) rows.push({ kind: 'tools', key: `${turn.id}-tools`, text: toolLine(turn), turnId: turn.id, open: open.has(turn.id), tools: open.has(turn.id) ? turn.tools : [] })
      rows.push(...reply(turn))
      if (turn.status === 'interrupted') rows.push({ kind: 'note', key: `${turn.id}-note`, text: 'Stopped' })
      if (turn.status === 'failed' && turn !== turns.at(-1)) rows.push({ kind: 'note', key: `${turn.id}-note`, text: 'Failed' })
    }
    if (!thread) return rows
    if (thread.error && !thread.working) rows.push({ kind: 'note', key: 'error', text: thread.error })
    for (const approval of thread.approvals) rows.push({ kind: 'approval', key: `approval-${approval.id}`, text: approval.tool, approval })
    for (const request of thread.questions) rows.push({ kind: 'question', key: `question-${request.requestId}`, text: '', request })
    if (thread.working && !thread.approvals.length && !thread.questions.length) rows.push({ kind: 'working', key: 'working', text: 'Working' })
    for (const entry of thread.queue) rows.push({ kind: 'queued', key: `queued-${entry.id}`, text: entry.text, id: entry.id })
    rows.push({ kind: 'end', key: 'end', text: '' })
    return rows
  }
}

export type AnswerDraft = Record<string, string[]>

/** One tap on an option. A single choice replaces the last one, several add up. */
export function toggleAnswer(draft: AnswerDraft, question: { id: string, kind: string, maxSelections?: number }, value: string): AnswerDraft {
  const held = draft[question.id] ?? []
  if (question.kind !== 'multiple') return { ...draft, [question.id]: [value] }
  if (held.includes(value)) return { ...draft, [question.id]: held.filter(other => other !== value) }
  return question.maxSelections !== undefined && held.length >= question.maxSelections ? draft : { ...draft, [question.id]: [...held, value] }
}

/** The answers to send, or what is still missing. */
export function questionAnswers(request: CompanionThreadDetail['questions'][number], draft: AnswerDraft): { answers: Array<{ questionId: string, values: string[] }> } | { missing: string } {
  const answers = []
  for (const question of request.questions) {
    const values = (draft[question.id] ?? (question.textEntry?.initialValue !== undefined ? [question.textEntry.initialValue] : []))
      .map(value => question.textEntry ? value : value.trim()).filter(value => value || question.textEntry)
    if (!values.length) {
      if (question.optional) continue
      return { missing: `Answer "${question.header ?? question.question}" first.` }
    }
    if ((question.kind === 'number' && !Number.isFinite(Number(values[0]))) || (question.kind === 'integer' && !/^[-+]?\d+$/u.test(values[0]!)))
      return { missing: `Enter a ${question.kind === 'integer' ? 'whole ' : ''}number for "${question.header ?? question.question}".` }
    if (question.kind === 'multiple' && values.length < (question.minSelections ?? 1)) return { missing: `Choose at least ${question.minSelections ?? 1} for "${question.header ?? question.question}".` }
    answers.push({ questionId: question.id, values })
  }
  return { answers }
}
