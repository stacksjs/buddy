/**
 * What Buddy can do from a window: each action is one command of the CLI. An
 * action that writes asks first. This file is also bundled for screens, so it
 * imports nothing.
 */
export const actions = {
  'analyze-pr': { title: 'Run static checks', icon: 'checkmark.shield', detail: 'Analyze the checkout’s files touched by this PR.', requires: 'pull', writes: false },
  'review-pr': { title: 'Preview AI review', icon: 'text.magnifyingglass', detail: 'Preview Buddy’s review using your configured AI provider.', requires: 'pull', writes: false },
  'preview-pr-fixes': { title: 'Preview review & fixes', icon: 'wrench.and.screwdriver', detail: 'Run AI review and see proposed patches in Runs.', requires: 'pull', writes: false },
  'post-review': { title: 'Post a review', icon: 'bubble.left', detail: 'Run and publish a review on this pull request.', requires: 'pull', writes: true },
  'diagnose-ci': { title: 'Diagnose CI', icon: 'waveform.path.ecg', detail: 'Find a cause and preview a repair.', requires: 'pull', writes: false },
  'repair-ci': { title: 'Repair CI', icon: 'wrench.and.screwdriver', detail: 'Let Buddy repair a failing workflow for this pull request.', requires: 'pull', writes: true },
  'check-gates': { title: 'Check merge gates', icon: 'checkmark.shield', detail: 'Preview the repository’s merge gates.', requires: 'pull', writes: false },
  'publish-gates': { title: 'Publish merge checks', icon: 'checkmark.seal', detail: 'Publish the gate result to GitHub.', requires: 'pull', writes: true },
  'preview-touch': { title: 'Preview finishing touches', icon: 'sparkle', detail: 'See which finishing touches Buddy will run.', requires: 'pull', writes: false },
  'run-touch': { title: 'Run finishing touches', icon: 'sparkles', detail: 'Run chosen touches and create a stacked pull request.', requires: 'pull', writes: true },
  'rebase-pr': { title: 'Rebase Buddy PR', icon: 'arrow.triangle.branch', detail: 'Refresh a dependency PR against its base.', requires: 'pull', writes: true },
  'preview-issue': { title: 'Preview issue triage', icon: 'list.bullet.rectangle', detail: 'Check the issue’s Buddy quick-link actions.', requires: 'issue', writes: false },
  'triage-issue': { title: 'Run issue triage', icon: 'checklist', detail: 'Run this repository’s configured issue actions.', requires: 'issue', writes: true },
  'review-local': { title: 'Review local changes', icon: 'magnifyingglass', detail: 'Run Buddy on your checkout’s working tree.', requires: 'project', writes: false },
  'fix-local': { title: 'Apply local review fixes', icon: 'square.and.pencil', detail: 'Apply Buddy’s committable suggestions to this checkout.', requires: 'project', writes: true },
  'scan': { title: 'Scan dependencies', icon: 'square.stack.3d.up', detail: 'Find updates and advisories in the checkout.', requires: 'project', writes: false },
  'preview-update': { title: 'Preview dependency PRs', icon: 'arrow.triangle.pull', detail: 'See which update PRs Buddy would create.', requires: 'project', writes: false },
  'update': { title: 'Create dependency PRs', icon: 'arrow.triangle.pull', detail: 'Apply repository policy and open update pull requests.', requires: 'project', writes: true },
  'dashboard': { title: 'Update dependency dashboard', icon: 'rectangle.split.2x2', detail: 'Create or refresh the repository’s GitHub dashboard issue.', requires: 'project', writes: true },
  'report': { title: 'Dependency health report', icon: 'chart.bar.xaxis', detail: 'Summarize dependency health and activity.', requires: 'project', writes: false },
  'vuln-audit': { title: 'Audit vulnerabilities', icon: 'lock.shield', detail: 'Audit direct and transitive lockfile dependencies against OSV advisories.', requires: 'project', writes: false },
  'audit': { title: 'Audit workflows', icon: 'shield', detail: 'Analyze GitHub Actions configuration for risks.', requires: 'project', writes: false },
  'branches': { title: 'List Buddy branches', icon: 'arrow.triangle.branch', detail: 'Inspect managed branches and their status.', requires: 'project', writes: false },
  'cleanup': { title: 'Preview stale branch cleanup', icon: 'trash', detail: 'List what Buddy would remove.', requires: 'project', writes: false },
  'doctor': { title: 'Check project setup', icon: 'stethoscope', detail: 'Check credentials, Git state, and analyzer tooling.', requires: 'project', writes: false },
} as const

export type ActionId = keyof typeof actions

/** The arguments of the `buddy` command that runs an action. */
export function actionArguments(action: ActionId, number: string): string[] {
  switch (action) {
    case 'analyze-pr': return ['review', number, '--light', '--dry-run']
    case 'review-pr': return ['review', number, '--dry-run']
    case 'preview-pr-fixes': return ['review', number, '--preview-fixes']
    case 'post-review': return ['review', number]
    case 'diagnose-ci': return ['fix-ci', '--pr', number, '--dry-run']
    case 'repair-ci': return ['fix-ci', '--pr', number]
    case 'check-gates': return ['gate', number, '--dry-run']
    case 'publish-gates': return ['gate', number]
    case 'preview-touch': return ['touch', number, '--dry-run']
    case 'run-touch': return ['touch', number]
    case 'rebase-pr': return ['rebase', number]
    case 'preview-issue': return ['handle-issue', '--issue', number, '--dry-run']
    case 'triage-issue': return ['handle-issue', '--issue', number]
    case 'review-local': return ['review']
    case 'fix-local': return ['review', '--fix', '--yes']
    case 'scan': return ['scan']
    case 'preview-update': return ['update', '--dry-run']
    case 'update': return ['update']
    case 'dashboard': return ['dashboard']
    case 'report': return ['report']
    case 'vuln-audit': return ['audit', '--format', 'pretty', '--fail-on', 'none']
    case 'audit': return ['security', '--format', 'pretty', '--no-color']
    case 'branches': return ['list-branches']
    case 'cleanup': return ['cleanup', '--dry-run']
    case 'doctor': return ['doctor']
  }
}
