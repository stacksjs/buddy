import type { AuditOptions, AuditResult, Finding, ParsedWorkflow } from './types'
import { loadWorkflowFiles } from './loader'
import { rules as defaultRules } from './rules'

/**
 * Top-level entry point: discover workflows under `root` and run every
 * rule against each one. Failure is determined by the presence of any
 * `error`-severity finding so callers can `process.exit` on it.
 */
export async function audit(root: string, options: AuditOptions = {}): Promise<AuditResult> {
  const { workflows, unreadable } = await loadWorkflowFiles(root, options.ignorePaths)
  const result = auditParsed(workflows, options)
  if (unreadable.length === 0 || options.ignore?.includes(UNREADABLE_WORKFLOW))
    return result

  // Passing over it would report a file nobody checked as one without problems.
  return {
    ...result,
    findings: [...result.findings, ...unreadable.map((file): Finding => ({
      ruleId: UNREADABLE_WORKFLOW,
      severity: 'error',
      message: 'Workflow could not be read as YAML, so nothing in it was checked.',
      file,
      fix: 'Fix the syntax. `actionlint` names the line.',
    }))],
    failed: true,
  }
}

/** Rule ID of a workflow file that no rule could look at. */
export const UNREADABLE_WORKFLOW = 'unreadable-workflow'

/**
 * Run rules against an already-loaded set of workflows. Useful when the
 * caller (e.g. buddy) has its own loader or supplies fixtures.
 */
export function auditParsed(workflows: ParsedWorkflow[], options: AuditOptions = {}): AuditResult {
  const rules = (options.rules ?? defaultRules).filter((r) => {
    return !options.ignore?.includes(r.id)
  })

  const findings: Finding[] = []

  for (const wf of workflows) {
    for (const rule of rules) {
      const out = rule.check(wf)
      for (const f of out)
        findings.push(f)
    }
  }

  const failed = findings.some(f => f.severity === 'error')
  return { workflows, findings, failed }
}
