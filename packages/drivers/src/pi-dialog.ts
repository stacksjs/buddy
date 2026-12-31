import type { InputQuestion, ToolApprovalChoice } from '@harness/contract'
import type { PiRecord } from './pi-rpc'
import { inputAnswerLength, MAX_INPUT_ANSWER_LENGTH } from '@harness/contract'

export const piConfirmationChoices: ToolApprovalChoice[] = [
  { id: 'confirm-once', decision: 'allowed', scope: 'once', label: 'Allow once' },
  { id: 'confirm-session', decision: 'allowed', scope: 'session', label: 'Allow for this session' },
  { id: 'deny-once', decision: 'denied', scope: 'once', label: 'Deny' },
]

export type PiDialog =
  | { kind: 'approval', title: string, detail?: string }
  | { kind: 'input', question: InputQuestion }

export function isPiDialog(event: PiRecord): event is PiRecord & { id: string } {
  return typeof event.id === 'string' && event.id.length > 0
    && (event.method === 'confirm' || event.method === 'select' || event.method === 'input' || event.method === 'editor')
}

export function readPiDialog(event: PiRecord & { id: string }): PiDialog | undefined {
  const title = typeof event.title === 'string' && event.title.trim() ? event.title.slice(0, 4096) : 'Pi extension question'
  if (event.method === 'confirm') {
    const detail = typeof event.message === 'string' ? event.message.slice(0, 4096) : undefined
    return { kind: 'approval', title, detail }
  }
  const fields = { id: event.id, question: title }
  if (event.method === 'select') {
    if (!Array.isArray(event.options)) return
    const options = [...new Set(event.options.filter((value): value is string =>
      typeof value === 'string' && value.length <= MAX_INPUT_ANSWER_LENGTH))]
    if (!options.length) return
    return { kind: 'input', question: { ...fields, kind: 'choice', options: options.map(value => ({ label: value || 'Empty value', value })) } }
  }
  const question: InputQuestion = { ...fields, kind: 'text', options: [], textEntry: {} }
  if (event.method === 'editor') {
    question.textEntry = { multiline: true }
    if (typeof event.prefill === 'string') {
      if (event.prefill.length > inputAnswerLength(question)) return
      question.textEntry.initialValue = event.prefill
    }
  }
  else if (typeof event.placeholder === 'string') {
    question.textEntry = { placeholder: event.placeholder.slice(0, 512) }
  }
  return { kind: 'input', question }
}
