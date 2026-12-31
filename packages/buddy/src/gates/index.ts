export {
  checkDependencies,
  checkDescription,
  checkTitleFormat,
  runGates,
  gateIcon,
  summarizeGates,
} from './checks'
export type { GateConfig, GateInput, GateMode, GateResult } from './checks'
export {
  checkCustomAssertions,
  checkLinkedIssue,
  findLinkedIssues,
  runAiGates,
} from './ai-checks'
export type { AiGateConfig, AiGateInput, CustomAssertion } from './ai-checks'
export { collectGateDependencies, evaluateGates, introducedDependencies } from './dependencies'
export type { IntroducedDependency } from './dependencies'
export { isLicenseAllowed } from './licenses'
export { appendChangelogEntry, isMergeEvent, runPostMerge } from './post-merge'
export type { PostMergeConfig, PostMergeOutcome } from './post-merge'
export { GATE_CHECK_NAME, runGateChecks } from './run'
export type { GateRun } from './run'
