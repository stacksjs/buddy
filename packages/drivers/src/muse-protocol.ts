/**
 * How Muse Code's models, approvals, and questions map to Harness.
 *
 * Ported from packages/provider-muse/src/server/{modelCatalog,protocol,adapter}.ts
 * in T3 Code at 54edf6af83e72fefa86c2977afdd762b9075101c. See T3CODE-LICENSE.md.
 */

import type { ApprovalScope, InputAnswer, InputQuestion, ToolApprovalChoice } from '@harness/contract'
import type { ProviderModel, ResolvedMcpServer } from './types'

const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
const FALLBACK_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
const MAX_CUSTOM_ANSWER = 500

export function museModels(catalog: any): ProviderModel[] {
  if (catalog?.providerId !== 'meta' || !Array.isArray(catalog.models)) return []
  const seen = new Set<string>()
  const models: ProviderModel[] = []
  for (const model of catalog.models) {
    const id = model?.modelId
    if (typeof id !== 'string' || !id || model.providerId !== 'meta' || seen.has(id)) continue
    seen.add(id)
    const label = typeof model.displayLabel === 'string' && model.displayLabel.trim() || id
    const reported = Array.isArray(model.variants)
    const efforts: string[] = (reported ? model.variants : FALLBACK_EFFORTS).filter((effort: unknown) => EFFORTS.includes(effort as string))
    const preferred = reported ? model.defaultReasoningEffort : 'high'
    const standard = efforts.includes(preferred) ? preferred : efforts[0]
    models.push({
      id,
      name: label === id && id.startsWith('muse-')
        ? id.replaceAll('-', ' ').replace(/\b[a-z]/gu, letter => letter.toUpperCase())
        : label,
      isDefault: model.isDefault === true,
      reasoningEfforts: efforts,
      ...(standard ? { defaultReasoningEffort: standard } : {}),
      speedTiers: [],
    })
  }
  return models
}

/** Muse has no transport for the older SSE servers, so those are left out. */
export function museMcpServers(servers: ResolvedMcpServer[] | undefined): Record<string, unknown> | undefined {
  const entries = (servers ?? []).flatMap((server): Array<[string, unknown]> => {
    // A server that fails to start must not stop the conversation.
    if (server.type === 'stdio')
      return [[server.name, { transport: 'stdio', mode: 'optional', command: server.command, args: server.args, env: server.env }]]
    return server.type === 'http'
      ? [[server.name, { transport: 'streamableHttp', mode: 'optional', url: server.url, headers: server.headers }]] : []
  })
  return entries.length ? Object.fromEntries(entries) : undefined
}

const scopes: Record<string, ApprovalScope> = { once: 'once', session: 'session', localPersistent: 'workspace' }
const CHOICE_ID = 'muse:'

/**
 * The choices Muse offered, in Harness's terms.
 *
 * A choice with an unknown effect is left out rather than shown under a wrong
 * label. Shell approvals offer `abort` instead of `denied`, so it stands in for
 * a denial when there is no other.
 */
export function museApprovalChoices(offered: unknown): ToolApprovalChoice[] {
  if (!Array.isArray(offered)) return []
  const canDeny = offered.some(choice => choice?.decision === 'denied')
  const choices: ToolApprovalChoice[] = []
  // A plain choice wins over one that also writes a rule with the same reach.
  const plainFirst = [...offered].sort((left, right) => Number(/Amendment$/u.test(left?.decision)) - Number(/Amendment$/u.test(right?.decision)))
  for (const choice of plainFirst) {
    if (typeof choice?.choiceId !== 'string' || !choice.choiceId) continue
    let decision: ToolApprovalChoice['decision']
    let scope: ApprovalScope | undefined = scopes[choice.scope]
    switch (choice.decision) {
      case 'approved': decision = 'allowed'; break
      case 'approvedForSession': decision = 'allowed'; scope = 'session'; break
      case 'approvedPolicyAmendment':
        decision = 'allowed'
        if (scope === 'once') scope = undefined
        break
      case 'denied':
      case 'deniedPolicyAmendment': decision = 'denied'; break
      case 'abort': decision = canDeny ? 'cancelled' : 'denied'; scope = 'once'; break
      default: continue
    }
    if (!scope || choices.some(other => other.decision === decision && other.scope === scope)) continue
    choices.push({
      id: CHOICE_ID + choice.choiceId,
      decision,
      scope,
      label: typeof choice.label === 'string' && choice.label.trim().slice(0, 150) || choice.choiceId,
      ...(typeof choice.rulePreview === 'string' && choice.rulePreview !== choice.label ? { detail: choice.rulePreview } : {}),
    })
  }
  const order = ['allowed', 'denied', 'cancelled']
  return choices.sort((left, right) => order.indexOf(left.decision) - order.indexOf(right.decision))
}

export function museChoiceId(choice: ToolApprovalChoice): string {
  return choice.id.slice(CHOICE_ID.length)
}

interface MuseQuestion {
  id: string
  header?: string
  question: string
  options?: Array<{ label: string, description?: string }>
  selection?: { mode?: string, minSelections?: number, maxSelections?: number }
}

export function museInputQuestions(questions: MuseQuestion[]): InputQuestion[] {
  return questions.map((question) => {
    const options = (question.options ?? []).map(option => ({
      value: option.label, label: option.label, ...(option.description ? { description: option.description } : {}),
    }))
    const multiple = question.selection?.mode === 'multiple'
    return {
      id: question.id,
      ...(question.header ? { header: question.header } : {}),
      question: question.question,
      kind: !options.length ? 'text' : multiple ? 'multiple' : 'choice',
      options,
      maxLength: MAX_CUSTOM_ANSWER,
      ...(options.length ? { allowOther: true } : {}),
      ...(multiple && question.selection?.minSelections !== undefined ? { minSelections: question.selection.minSelections } : {}),
      ...(multiple && question.selection?.maxSelections !== undefined ? { maxSelections: question.selection.maxSelections } : {}),
    }
  })
}

export function museInputAnswers(questions: InputQuestion[], answers: InputAnswer[]): Array<Record<string, unknown>> {
  return questions.map((question) => {
    const values = [...new Set(answers.find(answer => answer.questionId === question.id)?.values ?? [])]
    const selected = values.filter(value => question.options.some(option => option.value === value))
    const custom = values.filter(value => !selected.includes(value)).join('\n').trim()
    if (custom.length > MAX_CUSTOM_ANSWER) throw new Error(`Muse Code accepts at most ${MAX_CUSTOM_ANSWER} characters in a custom answer.`)
    if (!custom && !selected.length) throw new Error('Answer every question before sending.')
    return {
      questionId: question.id,
      ...(selected.length ? question.kind === 'multiple' ? { selectedLabels: selected } : { selectedLabel: selected[0] } : {}),
      ...(custom ? selected.length ? { note: custom } : { freeText: custom } : {}),
    }
  })
}
